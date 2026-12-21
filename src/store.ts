/**
 * EvolutionStore — file-backed KV for facts / skills / modifications / audit (v2.7.1).
 *
 * 记录构造、指纹口径与审计事件组装统一委托给 `src/store-records.ts`，
 * 本模块专注于两阶段可恢复提交（R26）、跨进程版本热同步（R06）与历史记录平滑迁移。
 */
import { randomUUID } from "node:crypto";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import { DEFAULT_EXPERIMENT_ID, DEFAULT_HARD_CONSTRAINTS } from "./types.js";
import { contentHash, stableStringify } from "./security.js";
import { ScopedRsiStateStore } from "./rsi/state-scope.js";
import {
  assertSafeId,
  buildAuditEvent,
  buildFactRecord,
  buildModificationRecord,
  buildOutcomeRecord,
  buildSkillRecord,
  buildVariantRecord,
  factPayloadForHash,
  skillContentForHash,
  variantPayloadForHash,
  type AuditEventInput,
  type PutFactInput,
  type PutModificationInput,
  type PutOutcomeInput,
  type PutSkillInput,
  type PutVariantInput,
  type RsiLedgerEntry,
  type RsiQuarantineSnapshot,
  type SkillContentForHash,
  type VariantStatusPatch,
} from "./store-records.js";
import type {
  EvidenceRef,
  EvolutionAuditEvent,
  EvolutionFact,
  EvolutionModification,
  EvolutionSkill,
  EvolutionVariant,
  OutcomeRecord,
  RsiLoopState,
  RsiRunRecord,
  SkillEvalStatus,
  SkillUtility,
} from "./types.js";

export {
  assertSafeId,
  skillContentForHash,
  variantPayloadForHash,
  type SkillContentForHash,
};

export interface StoreConfig {
  root: string;
  requireAudit: boolean;
  storageDomain?: {
    set(key: string, value: unknown): Promise<void> | void;
  };
  auditRetentionDays?: number;
}

const DEFAULT_CONFIG: StoreConfig = {
  root: ".dsh/evolution",
  requireAudit: true,
};

export class EvolutionStore {
  private readonly rootDir: string;
  private readonly config: StoreConfig;

  private factsCache = new Map<string, EvolutionFact>();
  private skillsCache = new Map<string, EvolutionSkill>();
  private cacheLoaded = false;
  /** R06：跨进程热同步签名（.revision + facts/skills 目录 mtime）。 */
  private loadedRevision = "";
  private loadedFactsMtime = -1;
  private loadedSkillsMtime = -1;
  private readonly rsiStateStore: ScopedRsiStateStore;

  constructor(rootOrConfig: string | StoreConfig = DEFAULT_CONFIG.root) {
    this.config =
      typeof rootOrConfig === "string"
        ? { ...DEFAULT_CONFIG, root: rootOrConfig }
        : { ...DEFAULT_CONFIG, ...rootOrConfig };
    this.rootDir = path.resolve(this.config.root);
    this.rsiStateStore = new ScopedRsiStateStore(path.join(this.rootDir, "rsi"));
  }

  get root(): string {
    return this.rootDir;
  }

  async init(): Promise<void> {
    await Promise.all([
      mkdir(path.join(this.rootDir, "facts"), { recursive: true }),
      mkdir(path.join(this.rootDir, "skills"), { recursive: true }),
      mkdir(path.join(this.rootDir, "modifications"), { recursive: true }),
      mkdir(path.join(this.rootDir, "outcomes"), { recursive: true }),
      mkdir(path.join(this.rootDir, "audit"), { recursive: true }),
      mkdir(path.join(this.rootDir, "variants"), { recursive: true }),
      mkdir(path.join(this.rootDir, "rsi", "runs"), { recursive: true }),
    ]);
    // R26：启动清理崩溃残留的未提交暂存文件
    await rm(path.join(this.rootDir, ".staging"), { recursive: true, force: true }).catch(
      () => undefined,
    );
    await this.ensureCache();
  }

  /** R06：返回当前存储的版本签名，供常驻 DSH 进程感知外部 MCP 写入。 */
  async getRevision(): Promise<string> {
    const sig = await this.readDiskSignature();
    return `${sig.revision}|${sig.factsMtime}|${sig.skillsMtime}`;
  }

  // ─── facts ──────────────────────────────────────────────────────────

  async putFact(input: PutFactInput): Promise<EvolutionFact> {
    await this.ensureCache();
    const { fact, audit } = buildFactRecord(input);
    await this.writeWithAudit(`facts/${fact.factId}.json`, fact, audit, () => {
      this.factsCache.set(fact.factId, fact);
    });
    return fact;
  }

  async getFact(factId: string): Promise<EvolutionFact | null> {
    assertSafeId(factId);
    await this.ensureCache();
    return this.factsCache.get(factId) ?? null;
  }

  async listFacts(options: { limit: number; experimentId?: string }): Promise<EvolutionFact[]> {
    await this.ensureCache();
    return filterAndSort(
      this.factsCache.values(),
      options.experimentId,
      options.limit,
      (a, b) => b.createdAt.localeCompare(a.createdAt),
    );
  }

  // ─── skills ─────────────────────────────────────────────────────────

  async putSkill(input: PutSkillInput): Promise<EvolutionSkill> {
    await this.ensureCache();
    const { skill, audit } = buildSkillRecord(input);
    await this.writeWithAudit(`skills/${skill.skillId}.json`, skill, audit, () => {
      this.skillsCache.set(skill.skillId, skill);
    });
    return skill;
  }

  async updateSkillEvalStatus(
    skillId: string,
    next: "verified" | "tombstoned",
    expectedContentHash?: string,
  ): Promise<EvolutionSkill> {
    assertSafeId(skillId);
    const existing = await this.getSkill(skillId);
    if (!existing) {
      throw new Error(`skill ${skillId} not found for eval transition`);
    }
    if (expectedContentHash !== undefined && existing.contentHash !== expectedContentHash) {
      throw new Error(
        `stale skill version for ${skillId}: expected ${expectedContentHash}, actual ${existing.contentHash}`,
      );
    }
    const current = existing.evalStatus ?? "verified";
    if (current === next) return existing;
    if (current !== "pending-eval") {
      throw new Error(`skill ${skillId} is ${current}; only pending-eval can transition`);
    }
    return this.persistSkillUpdate(
      {
        ...existing,
        evalStatus: next,
        ...(next === "verified" ? { evaluatedAt: new Date().toISOString() } : {}),
      },
      (persisted) => ({
        eventType: "evolution.skill.evaluated",
        aggregateId: skillId,
        experimentId: persisted.experimentId,
        source: "g2-eval",
        evidenceRefs: persisted.evidenceRefs,
        hardConstraints: persisted.hardConstraints,
        payload: { from: current, to: next, skillName: persisted.name },
      }),
    );
  }

  async reopenSkillEval(skillId: string, reason: string): Promise<EvolutionSkill> {
    assertSafeId(skillId);
    const existing = await this.getSkill(skillId);
    if (!existing) {
      throw new Error(`skill ${skillId} not found for eval reopen`);
    }
    const current = existing.evalStatus ?? "verified";
    if (current !== "verified") {
      throw new Error(`skill ${skillId} is ${current}; only verified can be reopened`);
    }
    return this.persistSkillUpdate(
      { ...existing, evalStatus: "pending-eval" },
      (persisted) => ({
        eventType: "evolution.skill.evaluated",
        aggregateId: skillId,
        experimentId: persisted.experimentId,
        source: "reeval-scheduler",
        evidenceRefs: persisted.evidenceRefs,
        hardConstraints: persisted.hardConstraints,
        payload: { from: current, to: "pending-eval", reason, skillName: persisted.name },
      }),
    );
  }

  async recordSkillFollow(skillId: string, followed: boolean): Promise<EvolutionSkill> {
    assertSafeId(skillId);
    const existing = await this.getSkill(skillId);
    if (!existing) {
      throw new Error(`skill ${skillId} not found for follow tracking`);
    }
    const current = existing.followMisses ?? 0;
    const next = followed ? 0 : current + 1;
    if (next === current) return existing;
    const withHash: EvolutionSkill = {
      ...existing,
      followMisses: next,
      contentHash: contentHash(skillContentForHash(existing)),
    };
    await this.atomicWrite(`skills/${withHash.skillId}.json`, withHash);
    this.skillsCache.set(withHash.skillId, withHash);
    await this.bumpRevision();
    return withHash;
  }

  async getSkill(skillId: string): Promise<EvolutionSkill | null> {
    assertSafeId(skillId);
    await this.ensureCache();
    return this.skillsCache.get(skillId) ?? null;
  }

  async listSkills(options: { limit: number; experimentId?: string }): Promise<EvolutionSkill[]> {
    await this.ensureCache();
    return filterAndSort(
      this.skillsCache.values(),
      options.experimentId,
      options.limit,
      (a, b) => b.createdAt.localeCompare(a.createdAt),
    );
  }

  async retireSkill(skillId: string, reason: string): Promise<EvolutionSkill> {
    assertSafeId(skillId);
    const existing = await this.getSkill(skillId);
    if (!existing) {
      throw new Error(`skill ${skillId} not found for utility retirement`);
    }
    const current = existing.evalStatus ?? "verified";
    if (current === "tombstoned") return existing;
    return this.persistSkillUpdate(
      { ...existing, evalStatus: "tombstoned" },
      (persisted) => ({
        eventType: "evolution.skill.evaluated",
        aggregateId: skillId,
        experimentId: persisted.experimentId,
        source: "utility-loop",
        evidenceRefs: persisted.evidenceRefs,
        hardConstraints: persisted.hardConstraints,
        payload: {
          from: current,
          to: "tombstoned",
          channel: "utility",
          reason,
          skillName: persisted.name,
        },
      }),
    );
  }

  async updateSkillUtility(skillId: string, utility: SkillUtility): Promise<EvolutionSkill> {
    assertSafeId(skillId);
    const existing = await this.getSkill(skillId);
    if (!existing) {
      throw new Error(`skill ${skillId} not found for utility update`);
    }
    return this.persistSkillUpdate(
      { ...existing, utility },
      (persisted) => ({
        eventType: "evolution.skill.utility-updated",
        aggregateId: skillId,
        experimentId: persisted.experimentId,
        source: "utility-loop",
        evidenceRefs: persisted.evidenceRefs,
        hardConstraints: persisted.hardConstraints,
        payload: {
          ewma: utility.ewma,
          samples: utility.samples,
          lastUpdatedAt: utility.lastUpdatedAt,
        },
      }),
    );
  }

  async updateSkillContent(
    name: string,
    next: {
      content: string;
      description?: string;
      source?: string;
      evalStatus?: SkillEvalStatus;
      experimentId?: string;
    },
  ): Promise<EvolutionSkill> {
    const all = await this.listSkills({
      limit: 0,
      ...(next.experimentId ? { experimentId: next.experimentId } : {}),
    });
    const target = all.find((s) => s.name === name);
    if (!target) throw new Error(`skill not found for rsi apply: ${name}`);
    return this.persistSkillUpdate(
      {
        ...target,
        content: next.content,
        ...(next.description !== undefined ? { description: next.description } : {}),
        ...(next.source ? { source: next.source } : {}),
        ...(next.evalStatus ? { evalStatus: next.evalStatus } : {}),
      },
      (persisted) => ({
        eventType: "evolution.skill.evaluated",
        aggregateId: persisted.skillId,
        experimentId: persisted.experimentId,
        source: "rsi-loop",
        sourceUri: persisted.sourceUri,
        evidenceRefs: persisted.evidenceRefs,
        hardConstraints: persisted.hardConstraints,
        payload: {
          action: "rsi-apply-content",
          name: persisted.name,
          contentHash: persisted.contentHash,
        },
      }),
    );
  }

  // ─── outcomes & modifications ───────────────────────────────────────

  async putOutcome(input: PutOutcomeInput): Promise<OutcomeRecord> {
    const { outcome, audit } = buildOutcomeRecord(input);
    await this.writeWithAudit(`outcomes/${outcome.outcomeId}.json`, outcome, audit);
    return outcome;
  }

  async putModification(input: PutModificationInput): Promise<EvolutionModification> {
    const { modification, audit } = buildModificationRecord(input);
    await this.writeWithAudit(
      `modifications/${modification.modificationId}.json`,
      modification,
      audit,
    );
    return modification;
  }

  async listModifications(
    options: { limit?: number; experimentId?: string } = {},
  ): Promise<EvolutionModification[]> {
    const { limit = 100, experimentId } = options;
    return this.listJsonDir<EvolutionModification>(
      "modifications",
      experimentId,
      limit,
      (a, b) => b.createdAt.localeCompare(a.createdAt),
    );
  }

  // ─── audit ──────────────────────────────────────────────────────────

  async recordRejectedFact(input: {
    reason: string;
    source: string;
    sourceUri?: string;
    evidenceRefs: EvidenceRef[];
    experimentId?: string;
    subject?: string;
  }): Promise<void> {
    if (!this.config.requireAudit) return;
    await this.appendAudit({
      eventType: "evolution.fact.rejected",
      aggregateId: `rejected_${randomUUID().slice(0, 8)}`,
      experimentId: input.experimentId,
      source: input.source,
      sourceUri: input.sourceUri,
      evidenceRefs: input.evidenceRefs,
      hardConstraints: [],
      payload: {
        reason: input.reason,
        ...(input.subject ? { subject: input.subject } : {}),
      },
    });
  }

  async listAudit(
    options: { limit?: number; experimentId?: string } = {},
  ): Promise<EvolutionAuditEvent[]> {
    const { limit = 200, experimentId } = options;
    const dir = path.join(this.rootDir, "audit");
    const files = await readdir(dir).catch(() => []);
    const byId = new Map<string, EvolutionAuditEvent>();
    for (const file of files) {
      const full = path.join(dir, file);
      if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(file) || /^archive-\d{4}-\d{2}\.jsonl$/.test(file)) {
        const text = await readFile(full, "utf8").catch(() => "");
        for (const line of text.split("\n")) {
          if (!line.trim()) continue;
          try {
            const rec = JSON.parse(line) as EvolutionAuditEvent;
            if (rec && !byId.has(rec.eventId)) byId.set(rec.eventId, rec);
          } catch {
            continue;
          }
        }
      } else {
        const rec = await readJsonOrNull<EvolutionAuditEvent>(full);
        if (rec && !byId.has(rec.eventId)) byId.set(rec.eventId, rec);
      }
    }
    return filterAndSort(
      byId.values(),
      experimentId,
      limit,
      (a, b) => b.occurredAt.localeCompare(a.occurredAt),
    );
  }

  async compactAudit(): Promise<number> {
    const dir = path.join(this.rootDir, "audit");
    const files = await readdir(dir).catch(() => []);
    const legacy = files.filter((f) => /^ev_.+\.jsonl$/.test(f));
    if (legacy.length === 0) return 0;
    const appended = new Map<string, string[]>();
    const mergedFiles: string[] = [];
    let merged = 0;
    for (const file of legacy) {
      const rec = await readJsonOrNull<EvolutionAuditEvent>(path.join(dir, file));
      if (!rec) continue;
      const month = rec.occurredAt.slice(0, 7);
      const lines = appended.get(month) ?? [];
      lines.push(stableStringify(rec) + "\n");
      appended.set(month, lines);
      mergedFiles.push(file);
      merged += 1;
    }
    for (const [month, lines] of appended) {
      const target = path.join(dir, `archive-${month}.jsonl`);
      const existing = new Set<string>();
      const prev = await readFile(target, "utf8").catch(() => "");
      for (const line of prev.split("\n")) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line) as EvolutionAuditEvent;
          if (rec) existing.add(rec.eventId);
        } catch {
          // ignore
        }
      }
      const fresh = lines.filter((l) => {
        try {
          return !existing.has((JSON.parse(l) as EvolutionAuditEvent).eventId);
        } catch {
          return false;
        }
      });
      if (fresh.length === 0) continue;
      await writeFile(target, fresh.join(""), { encoding: "utf8", flag: "a", mode: 0o644 });
    }
    for (const file of mergedFiles) {
      await rm(path.join(dir, file), { force: true });
    }
    return merged;
  }

  async pruneAudit(retentionDays: number): Promise<number> {
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) return 0;
    const dir = path.join(this.rootDir, "audit");
    const files = await readdir(dir).catch(() => []);
    const cutoffDay = new Date(Date.now() - retentionDays * 86_400_000)
      .toISOString()
      .slice(0, 10);
    let removed = 0;
    for (const file of files) {
      const full = path.join(dir, file);
      const daily = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(file);
      const archive = /^archive-(\d{4}-\d{2})\.jsonl$/.exec(file);
      let stale: boolean;
      if (daily) {
        stale = daily[1]! < cutoffDay;
      } else if (archive) {
        const [y, mo] = archive[1]!.split("-").map(Number) as [number, number];
        const nextMonth = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, "0")}`;
        stale = `${nextMonth}-01` <= cutoffDay;
      } else {
        const rec = await readJsonOrNull<EvolutionAuditEvent>(full);
        if (rec === null) continue;
        stale = rec.occurredAt.slice(0, 10) < cutoffDay;
      }
      if (stale) {
        await rm(full, { force: true });
        removed += 1;
      }
    }
    return removed;
  }

  // ─── RSI archive ────────────────────────────────────────────────────

  async putVariant(input: PutVariantInput): Promise<EvolutionVariant> {
    const { variant, audit } = buildVariantRecord(input);
    await this.writeWithAudit(`variants/${variant.variantId}.json`, variant, audit);
    return variant;
  }

  async getVariant(variantId: string): Promise<EvolutionVariant | null> {
    assertSafeId(variantId);
    return readJsonOrNull<EvolutionVariant>(
      path.join(this.rootDir, "variants", `${variantId}.json`),
    );
  }

  async listVariants(options: {
    limit: number;
    experimentId?: string;
  }): Promise<EvolutionVariant[]> {
    return this.listJsonDir<EvolutionVariant>(
      "variants",
      options.experimentId,
      options.limit,
      (a, b) => b.createdAt.localeCompare(a.createdAt),
    );
  }

  async updateVariantStatus(
    variantId: string,
    status: EvolutionVariant["status"],
    patch: VariantStatusPatch = {},
  ): Promise<EvolutionVariant> {
    assertSafeId(variantId);
    const existing = await this.getVariant(variantId);
    if (!existing) throw new Error(`variant ${variantId} not found`);
    const updated: EvolutionVariant = { ...existing, ...patch, status };
    updated.contentHash = contentHash(variantPayloadForHash(updated));
    await this.writeWithAudit(`variants/${variantId}.json`, updated, {
      eventType:
        status === "applied" ? "evolution.variant.applied" : "evolution.variant.evaluated",
      aggregateId: variantId,
      experimentId: existing.experimentId,
      source: "rsi-loop",
      evidenceRefs: existing.evidenceRefs,
      hardConstraints: existing.hardConstraints,
      payload: { from: existing.status, to: status },
    });
    return updated;
  }

  async deleteVariant(variantId: string): Promise<void> {
    assertSafeId(variantId);
    await rm(path.join(this.rootDir, "variants", `${variantId}.json`), { force: true });
  }

  async getRsiState(experimentId?: string): Promise<RsiLoopState> {
    const rec = await this.rsiStateStore.get(experimentId);
    return {
      ...rec,
      generation: rec.generation ?? 0,
      totalTicks: rec.totalTicks ?? 0,
      elites: rec.elites ?? {},
    };
  }

  async putRsiState(state: RsiLoopState, experimentId?: string): Promise<void> {
    await this.rsiStateStore.put(state, experimentId);
  }

  async updateRsiState(
    experimentId: string | undefined,
    updater: (current: RsiLoopState) => Promise<RsiLoopState> | RsiLoopState,
  ): Promise<RsiLoopState> {
    return this.rsiStateStore.update(experimentId, updater);
  }

  async putRsiLedger(entry: RsiLedgerEntry): Promise<void> {
    assertSafeId(entry.id);
    await this.atomicWrite(`rsi/ledger/${entry.id}.json`, entry);
  }

  async getRsiLedger(id: string): Promise<RsiLedgerEntry | null> {
    assertSafeId(id);
    return readJsonOrNull<RsiLedgerEntry>(path.join(this.rootDir, "rsi", "ledger", `${id}.json`));
  }

  async putRsiQuarantine(snapshot: RsiQuarantineSnapshot): Promise<void> {
    assertSafeId(snapshot.id);
    await this.atomicWrite(`rsi/quarantine/${snapshot.id}.json`, snapshot);
  }

  async putRsiRun(run: RsiRunRecord): Promise<void> {
    assertSafeId(run.runId);
    await this.writeWithAudit(`rsi/runs/${run.runId}.json`, run, {
      eventType: "evolution.rsi.tick.completed",
      aggregateId: run.runId,
      experimentId: run.experimentId,
      source: "rsi-loop",
      evidenceRefs: [],
      hardConstraints: [...DEFAULT_HARD_CONSTRAINTS],
      payload: {
        tickIndex: run.tickIndex,
        proposals: run.proposals,
        accepted: run.accepted,
        rejected: run.rejected,
        errors: run.errors.length,
      },
    });
  }

  async listRsiRuns(options: { limit: number; experimentId?: string }): Promise<RsiRunRecord[]> {
    return this.listJsonDir<RsiRunRecord>(
      path.join("rsi", "runs"),
      options.experimentId,
      options.limit,
      (a, b) => b.startedAt.localeCompare(a.startedAt),
    );
  }

  // ─── internals ──────────────────────────────────────────────────────

  private async persistSkillUpdate(
    nextRec: EvolutionSkill,
    buildAudit: (persisted: EvolutionSkill) => AuditEventInput,
  ): Promise<EvolutionSkill> {
    const withHash: EvolutionSkill = {
      ...nextRec,
      contentHash: contentHash(skillContentForHash(nextRec)),
    };
    await this.writeWithAudit(
      `skills/${withHash.skillId}.json`,
      withHash,
      buildAudit(withHash),
      () => {
        this.skillsCache.set(withHash.skillId, withHash);
      },
    );
    return withHash;
  }

  private async listJsonDir<T extends { experimentId?: string }>(
    subDir: string,
    experimentId: string | undefined,
    limit: number,
    compare: (a: T, b: T) => number,
  ): Promise<T[]> {
    const dir = path.join(this.rootDir, subDir);
    const files = await readdir(dir).catch(() => []);
    const out: T[] = [];
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      const rec = await readJsonOrNull<T>(path.join(dir, file));
      if (!rec) continue;
      if (
        experimentId !== undefined &&
        (rec.experimentId ?? DEFAULT_EXPERIMENT_ID) !== experimentId
      ) {
        continue;
      }
      out.push(rec);
    }
    out.sort(compare);
    return limit > 0 ? out.slice(0, limit) : out;
  }

  private async readDiskSignature(): Promise<{
    revision: string;
    factsMtime: number;
    skillsMtime: number;
  }> {
    const [rev, fStat, sStat] = await Promise.all([
      readFile(path.join(this.rootDir, ".revision"), "utf8").catch(() => ""),
      stat(path.join(this.rootDir, "facts")).catch(() => null),
      stat(path.join(this.rootDir, "skills")).catch(() => null),
    ]);
    return {
      revision: rev.trim(),
      factsMtime: fStat ? fStat.mtimeMs : 0,
      skillsMtime: sStat ? sStat.mtimeMs : 0,
    };
  }

  private async bumpRevision(): Promise<string> {
    const rev = `${Date.now()}-${randomUUID().slice(0, 8)}`;
    const revFile = path.join(this.rootDir, ".revision");
    const tmp = `${revFile}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, rev, "utf8");
      await rename(tmp, revFile);
    } catch {
      await rm(tmp, { force: true }).catch(() => undefined);
    }
    const sig = await this.readDiskSignature();
    this.loadedRevision = sig.revision || rev;
    this.loadedFactsMtime = sig.factsMtime;
    this.loadedSkillsMtime = sig.skillsMtime;
    return this.loadedRevision;
  }

  private async ensureCache(): Promise<void> {
    const sig = await this.readDiskSignature();
    if (
      this.cacheLoaded &&
      sig.revision === this.loadedRevision &&
      sig.factsMtime === this.loadedFactsMtime &&
      sig.skillsMtime === this.loadedSkillsMtime
    ) {
      return;
    }
    const [facts, skills] = await Promise.all([
      this.loadDir<EvolutionFact>("facts"),
      this.loadDir<EvolutionSkill>("skills"),
    ]);
    this.factsCache = new Map(facts.map((f) => [f.factId, f]));
    this.skillsCache = new Map(skills.map((s) => [s.skillId, s]));
    this.loadedRevision = sig.revision;
    this.loadedFactsMtime = sig.factsMtime;
    this.loadedSkillsMtime = sig.skillsMtime;
    this.cacheLoaded = true;
  }

  private async loadDir<T extends EvolutionFact | EvolutionSkill>(sub: string): Promise<T[]> {
    const dir = path.join(this.rootDir, sub);
    const files = await readdir(dir).catch(() => []);
    const out: T[] = [];
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      const full = path.join(dir, file);
      const rec = await readJsonOrNull<T>(full);
      if (!rec) continue;
      const verdict = verifyStoredRecord(sub, rec);
      if (verdict === false) {
        console.warn(`[self-evolution] skipping tampered record ${file}: contentHash mismatch`);
        continue;
      }
      if (verdict === "legacy" && sub === "skills" && "skillId" in rec) {
        const migrated: EvolutionSkill = {
          ...rec,
          contentHash: contentHash(skillContentForHash(rec)),
        };
        await this.atomicWrite(`skills/${migrated.skillId}.json`, migrated);
        // eslint-disable-next-line no-console
        console.warn(`[self-evolution] migrated legacy skill record ${file} (hash recomputed)`);
        out.push(migrated as T);
        continue;
      }
      out.push(rec);
    }
    return out;
  }

  /**
   * R26 · 两阶段可恢复提交：.staging/ → appendAudit() → 原子 rename → 更新缓存与版本号。
   */
  private async writeWithAudit<T>(
    relPath: string,
    record: T,
    auditInput: AuditEventInput,
    onCommitted?: () => void,
  ): Promise<void> {
    const target = path.join(this.rootDir, relPath);
    const stageDir = path.join(this.rootDir, ".staging");
    await mkdir(path.dirname(target), { recursive: true });
    await mkdir(stageDir, { recursive: true });
    const stagePath = path.join(stageDir, `${process.pid}-${randomUUID()}.tmp`);
    await writeFile(stagePath, stableStringify(record), {
      encoding: "utf8",
      mode: 0o644,
      flag: "wx",
    });
    try {
      await this.appendAudit(auditInput);
      await rename(stagePath, target);
      onCommitted?.();
      await this.bumpRevision();
    } catch (err) {
      await rm(stagePath, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  private async appendAudit(input: AuditEventInput): Promise<void> {
    if (!this.config.requireAudit) return;
    const event = buildAuditEvent(input);
    const line = stableStringify(event) + "\n";
    const file = path.join(this.rootDir, "audit", `${event.occurredAt.slice(0, 10)}.jsonl`);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, line, { encoding: "utf8", flag: "a", mode: 0o644 });

    if (this.config.storageDomain) {
      try {
        await this.config.storageDomain.set(`audit/${event.eventId}`, event);
      } catch (error) {
        console.warn(
          `[self-evolution] audit mirror failed for ${event.eventId}: ${(error as Error).message}`,
        );
      }
    }
  }

  private async atomicWrite(relPath: string, value: unknown): Promise<void> {
    const target = path.join(this.rootDir, relPath);
    await mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(tmp, stableStringify(value), {
      encoding: "utf8",
      mode: 0o644,
      flag: "wx",
    });
    try {
      await rename(tmp, target);
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
  }
}

function filterAndSort<T extends { experimentId?: string }>(
  items: Iterable<T>,
  experimentId: string | undefined,
  limit: number,
  compare: (a: T, b: T) => number,
): T[] {
  const out: T[] = [];
  for (const rec of items) {
    if (
      experimentId !== undefined &&
      (rec.experimentId ?? DEFAULT_EXPERIMENT_ID) !== experimentId
    ) {
      continue;
    }
    out.push(rec);
  }
  out.sort(compare);
  return limit > 0 ? out.slice(0, limit) : out;
}

/** v2.5.2 及更早的指纹口径（含运行时遥测），仅用于校验历史落盘记录。 */
function legacySkillPayloadForHash(k: EvolutionSkill): unknown {
  return {
    ...skillContentForHash(k),
    ...(k.evalStatus ? { evalStatus: k.evalStatus } : {}),
    ...(k.evaluatedAt ? { evaluatedAt: k.evaluatedAt } : {}),
    ...(k.utility ? { utility: k.utility } : {}),
    ...(k.followMisses !== undefined ? { followMisses: k.followMisses } : {}),
  };
}

function skillPayloadCandidates(k: EvolutionSkill): unknown[] {
  const base = skillContentForHash(k);
  return [
    base,
    { ...base, ...(k.evalStatus ? { evalStatus: k.evalStatus } : {}) },
    { ...base, evalStatus: "pending-eval" },
    legacySkillPayloadForHash(k),
  ];
}

function verifyStoredRecord(sub: string, rec: unknown): "current" | "legacy" | false {
  if (typeof rec !== "object" || rec === null) return false;
  const declared = (rec as Record<string, unknown>)["contentHash"];
  if (typeof declared !== "string") return false;
  try {
    if (sub === "facts") {
      return contentHash(factPayloadForHash(rec as EvolutionFact)) === declared ? "current" : false;
    }
    if (sub === "skills") {
      const candidates = skillPayloadCandidates(rec as EvolutionSkill);
      for (let i = 0; i < candidates.length; i++) {
        if (contentHash(candidates[i]) === declared) {
          return i === 0 ? "current" : "legacy";
        }
      }
      return false;
    }
  } catch {
    return false;
  }
  return "current";
}

async function readJsonOrNull<T>(file: string): Promise<T | null> {
  try {
    const text = await readFile(file, "utf8");
    return JSON.parse(text) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    if (err instanceof SyntaxError) {
      console.warn(`[self-evolution] skipping corrupt record ${file}: ${err.message}`);
      return null;
    }
    throw err;
  }
}
