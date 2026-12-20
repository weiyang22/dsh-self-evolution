/**
 * EvolutionStore — file-backed KV for facts / skills / modifications / audit
 * (v2.6.0 · R06 跨进程变更序号同步 + R18 技能版本乐观校验 + R26 两阶段审计提交).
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

import {
  DEFAULT_EXPERIMENT_ID,
  DEFAULT_HARD_CONSTRAINTS,
  SCHEMA_VERSIONS,
} from "./types.js";
import { contentHash, stableStringify } from "./security.js";
import { ScopedRsiStateStore } from "./rsi/state-scope.js";
import type { EvolutionAuditEvent } from "./types.js";

import type {
  EvidenceRef,
  EvalReport,
  EvolutionFact,
  EvolutionModification,
  EvolutionSkill,
  EvolutionVariant,
  OutcomeRecord,
  RsiLoopState,
  RsiRunRecord,
  SkillEvalStatus,
  SkillUtility,
  VariantKind,
  VariantMetrics,
} from "./types.js";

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

export function assertSafeId(id: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) {
    throw new Error(`unsafe record id: ${JSON.stringify(id)}`);
  }
}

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
    if (typeof rootOrConfig === "string") {
      this.config = { ...DEFAULT_CONFIG, root: rootOrConfig };
    } else {
      this.config = { ...DEFAULT_CONFIG, ...rootOrConfig };
    }
    this.rootDir = path.resolve(this.config.root);
    this.rsiStateStore = new ScopedRsiStateStore(path.join(this.rootDir, "rsi"));
  }

  get root(): string {
    return this.rootDir;
  }

  async init(): Promise<void> {
    await mkdir(path.join(this.rootDir, "facts"), { recursive: true });
    await mkdir(path.join(this.rootDir, "skills"), { recursive: true });
    await mkdir(path.join(this.rootDir, "modifications"), { recursive: true });
    await mkdir(path.join(this.rootDir, "outcomes"), { recursive: true });
    await mkdir(path.join(this.rootDir, "audit"), { recursive: true });
    await mkdir(path.join(this.rootDir, "variants"), { recursive: true });
    await mkdir(path.join(this.rootDir, "rsi", "runs"), { recursive: true });
    // R26：启动清理崩溃残留的未提交暂存文件
    await rm(path.join(this.rootDir, ".staging"), { recursive: true, force: true }).catch(
      () => undefined,
    );
    await this.ensureCache();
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

  /** R06：返回当前存储的版本签名，供常驻 DSH 进程感知外部 MCP 写入。 */
  async getRevision(): Promise<string> {
    const sig = await this.readDiskSignature();
    return `${sig.revision}|${sig.factsMtime}|${sig.skillsMtime}`;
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

  private async loadDir<T>(sub: string): Promise<T[]> {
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
      if (verdict === "legacy" && sub === "skills") {
        const skill = rec as unknown as EvolutionSkill;
        const migrated: EvolutionSkill = {
          ...skill,
          contentHash: contentHash(skillPayloadForHash(skill)),
        };
        await this.atomicWrite(`skills/${migrated.skillId}.json`, migrated);
        // eslint-disable-next-line no-console
        console.warn(`[self-evolution] migrated legacy skill record ${file} (hash recomputed)`);
        out.push(migrated as unknown as T);
        continue;
      }
      out.push(rec);
    }
    return out;
  }

  /**
   * R26 · 两阶段可恢复提交：
   * 1) 先把记录写到隔离暂存区 `.staging/`（不可见于 `loadDir`）；
   * 2) 执行审计追加 `appendAudit()`；若失败则删除暂存文件并抛错，正式目录与内存缓存零残留；
   * 3) 审计落盘后再原子 `rename` 到目标路径并更新内存缓存与变更版本号。
   */
  private async writeWithAudit<T>(
    relPath: string,
    record: T,
    auditInput: Parameters<EvolutionStore["appendAudit"]>[0],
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

  // ─── facts ──────────────────────────────────────────────────────────

  async putFact(input: {
    subject: string;
    statement: string;
    source: string;
    sourceUri?: string;
    tags?: string[];
    evidenceRefs: EvidenceRef[];
    supersedes?: string[];
    hardConstraints?: string[];
    factId?: string;
    experimentId?: string;
  }): Promise<EvolutionFact> {
    if (!input.evidenceRefs.length) {
      throw new Error("at least one evidence reference is required (DSH protocol)");
    }
    await this.ensureCache();
    const factId = input.factId ?? `fact_${randomUUID().slice(0, 12)}`;
    assertSafeId(factId);
    const experimentId = input.experimentId ?? DEFAULT_EXPERIMENT_ID;
    const createdAt = new Date().toISOString();
    const payload = {
      factId,
      experimentId,
      subject: input.subject,
      statement: input.statement,
      source: input.source,
      sourceUri: input.sourceUri,
      tags: input.tags ?? [],
      evidenceRefs: input.evidenceRefs,
      supersedes: input.supersedes ?? [],
      hardConstraints: input.hardConstraints ?? [...DEFAULT_HARD_CONSTRAINTS],
      createdAt,
    };
    const fact: EvolutionFact = {
      factId: payload.factId,
      experimentId: payload.experimentId,
      subject: payload.subject,
      statement: payload.statement,
      tags: payload.tags,
      schemaVersion: SCHEMA_VERSIONS.fact,
      contentHash: contentHash(payload),
      source: payload.source,
      sourceUri: payload.sourceUri,
      createdAt,
      evidenceRefs: payload.evidenceRefs,
      supersedes: payload.supersedes,
      hardConstraints: payload.hardConstraints,
    };
    await this.writeWithAudit(
      `facts/${fact.factId}.json`,
      fact,
      {
        eventType: "evolution.fact.recorded",
        aggregateId: fact.factId,
        experimentId,
        source: fact.source,
        sourceUri: fact.sourceUri,
        evidenceRefs: fact.evidenceRefs,
        hardConstraints: fact.hardConstraints,
        payload: {
          subject: fact.subject,
          contentHash: fact.contentHash,
        },
      },
      () => {
        this.factsCache.set(fact.factId, fact);
      },
    );
    return fact;
  }

  async getFact(factId: string): Promise<EvolutionFact | null> {
    assertSafeId(factId);
    await this.ensureCache();
    return this.factsCache.get(factId) ?? null;
  }

  async listFacts(options: { limit: number; experimentId?: string }): Promise<EvolutionFact[]> {
    const { limit, experimentId } = options;
    await this.ensureCache();
    const out: EvolutionFact[] = [];
    for (const rec of this.factsCache.values()) {
      if (experimentId !== undefined && (rec.experimentId ?? DEFAULT_EXPERIMENT_ID) !== experimentId) {
        continue;
      }
      out.push(rec);
    }
    out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return limit > 0 ? out.slice(0, limit) : out;
  }

  // ─── skills ─────────────────────────────────────────────────────────

  async putSkill(input: {
    name: string;
    description: string;
    content: string;
    invocation: { modelInvocable: boolean; userInvocable: boolean };
    sourceFactIds: string[];
    evidenceRefs: EvidenceRef[];
    source?: string;
    sourceUri?: string;
    hardConstraints?: string[];
    skillId?: string;
    experimentId?: string;
    evalStatus?: SkillEvalStatus;
  }): Promise<EvolutionSkill> {
    if (!input.sourceFactIds.length) {
      throw new Error("skill promotion requires at least one sourceFactIds (provenance)");
    }
    if (!input.evidenceRefs.length) {
      throw new Error("skill promotion requires at least one evidence reference");
    }
    await this.ensureCache();
    const skillId = input.skillId ?? `skill_${randomUUID().slice(0, 12)}`;
    assertSafeId(skillId);
    const experimentId = input.experimentId ?? DEFAULT_EXPERIMENT_ID;
    const createdAt = new Date().toISOString();
    const payload = {
      skillId,
      experimentId,
      name: input.name,
      description: input.description,
      content: input.content,
      invocation: input.invocation,
      sourceFactIds: input.sourceFactIds,
      evidenceRefs: input.evidenceRefs,
      source: input.source ?? "promoter:v1alpha1",
      sourceUri: input.sourceUri,
      hardConstraints: input.hardConstraints ?? [...DEFAULT_HARD_CONSTRAINTS],
      createdAt,
      ...(input.evalStatus ? { evalStatus: input.evalStatus } : {}),
    };
    const skill: EvolutionSkill = {
      skillId: payload.skillId,
      experimentId: payload.experimentId,
      name: payload.name,
      description: payload.description,
      content: payload.content,
      invocation: payload.invocation,
      schemaVersion: SCHEMA_VERSIONS.skill,
      // 新建技能同样只按不可变内容指纹计算，`evalStatus` 不参与；否则
      // pending-eval → verified 会让指纹漂移（与 updateSkillEvalStatus 口径冲突）。
      contentHash: contentHash(skillContentForHash(payload)),
      source: payload.source,
      sourceUri: payload.sourceUri,
      sourceFactIds: payload.sourceFactIds,
      createdAt,
      evidenceRefs: payload.evidenceRefs,
      hardConstraints: payload.hardConstraints,
      ...(input.evalStatus ? { evalStatus: input.evalStatus } : {}),
    };
    await this.writeWithAudit(
      `skills/${skill.skillId}.json`,
      skill,
      {
        eventType: "evolution.skill.promoted",
        aggregateId: skill.skillId,
        experimentId,
        source: skill.source,
        sourceUri: skill.sourceUri,
        evidenceRefs: skill.evidenceRefs,
        hardConstraints: skill.hardConstraints,
        payload: {
          name: skill.name,
          sourceFactIds: skill.sourceFactIds,
          contentHash: skill.contentHash,
          ...(skill.evalStatus ? { evalStatus: skill.evalStatus } : {}),
        },
      },
      () => {
        this.skillsCache.set(skill.skillId, skill);
      },
    );
    return skill;
  }

  private async touchSkill(updated: EvolutionSkill): Promise<EvolutionSkill> {
    const withHash: EvolutionSkill = {
      ...updated,
      contentHash: contentHash(skillPayloadForHash(updated)),
    };
    await this.atomicWrite(`skills/${withHash.skillId}.json`, withHash);
    this.skillsCache.set(withHash.skillId, withHash);
    await this.bumpRevision();
    return withHash;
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
    // R18：绑定不可变内容哈希，防止旧评测结果误标后来已更新的内容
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
    const nextRec: EvolutionSkill = {
      ...existing,
      evalStatus: next,
      ...(next === "verified" ? { evaluatedAt: new Date().toISOString() } : {}),
    };
    const withHash: EvolutionSkill = {
      ...nextRec,
      contentHash: contentHash(skillPayloadForHash(nextRec)),
    };
    await this.writeWithAudit(
      `skills/${withHash.skillId}.json`,
      withHash,
      {
        eventType: "evolution.skill.evaluated",
        aggregateId: skillId,
        experimentId: withHash.experimentId,
        source: "g2-eval",
        evidenceRefs: withHash.evidenceRefs,
        hardConstraints: withHash.hardConstraints,
        payload: {
          from: current,
          to: next,
          skillName: withHash.name,
        },
      },
      () => {
        this.skillsCache.set(withHash.skillId, withHash);
      },
    );
    return withHash;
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
    const nextRec: EvolutionSkill = {
      ...existing,
      evalStatus: "pending-eval",
    };
    const withHash: EvolutionSkill = {
      ...nextRec,
      contentHash: contentHash(skillPayloadForHash(nextRec)),
    };
    await this.writeWithAudit(
      `skills/${withHash.skillId}.json`,
      withHash,
      {
        eventType: "evolution.skill.evaluated",
        aggregateId: skillId,
        experimentId: withHash.experimentId,
        source: "reeval-scheduler",
        evidenceRefs: withHash.evidenceRefs,
        hardConstraints: withHash.hardConstraints,
        payload: {
          from: current,
          to: "pending-eval",
          reason,
          skillName: withHash.name,
        },
      },
      () => {
        this.skillsCache.set(withHash.skillId, withHash);
      },
    );
    return withHash;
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
    return this.touchSkill({
      ...existing,
      followMisses: next,
    });
  }

  async getSkill(skillId: string): Promise<EvolutionSkill | null> {
    assertSafeId(skillId);
    await this.ensureCache();
    return this.skillsCache.get(skillId) ?? null;
  }

  async listSkills(options: { limit: number; experimentId?: string }): Promise<EvolutionSkill[]> {
    const { limit, experimentId } = options;
    await this.ensureCache();
    const out: EvolutionSkill[] = [];
    for (const rec of this.skillsCache.values()) {
      if (experimentId !== undefined && (rec.experimentId ?? DEFAULT_EXPERIMENT_ID) !== experimentId) {
        continue;
      }
      out.push(rec);
    }
    out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return limit > 0 ? out.slice(0, limit) : out;
  }

  // ─── outcomes + utility ─────────────────────────────────────────────

  async putOutcome(input: {
    metric: string;
    value: number;
    direction: OutcomeRecord["direction"];
    creditedSkillIds: string[];
    zScore: number;
    source: string;
    sourceUri?: string;
    evidenceRefs: EvidenceRef[];
    createdAt?: string;
    outcomeId?: string;
    experimentId?: string;
  }): Promise<OutcomeRecord> {
    const outcomeId = input.outcomeId ?? `outcome_${randomUUID().slice(0, 12)}`;
    assertSafeId(outcomeId);
    const experimentId = input.experimentId ?? DEFAULT_EXPERIMENT_ID;
    const createdAt = input.createdAt ?? new Date().toISOString();
    const payload = {
      outcomeId,
      experimentId,
      metric: input.metric,
      value: input.value,
      direction: input.direction,
      creditedSkillIds: input.creditedSkillIds,
      zScore: input.zScore,
      source: input.source,
      sourceUri: input.sourceUri,
      evidenceRefs: input.evidenceRefs,
      hardConstraints: [...DEFAULT_HARD_CONSTRAINTS],
      createdAt,
    };
    const outcome: OutcomeRecord = {
      outcomeId: payload.outcomeId,
      experimentId: payload.experimentId,
      metric: payload.metric,
      value: payload.value,
      direction: payload.direction,
      creditedSkillIds: payload.creditedSkillIds,
      zScore: payload.zScore,
      schemaVersion: SCHEMA_VERSIONS.outcome,
      contentHash: contentHash(payload),
      source: payload.source,
      sourceUri: payload.sourceUri,
      createdAt,
      evidenceRefs: payload.evidenceRefs,
      hardConstraints: payload.hardConstraints,
    };
    await this.writeWithAudit(`outcomes/${outcome.outcomeId}.json`, outcome, {
      eventType: "evolution.outcome.recorded",
      aggregateId: outcome.outcomeId,
      experimentId,
      source: outcome.source,
      sourceUri: outcome.sourceUri,
      evidenceRefs: outcome.evidenceRefs,
      hardConstraints: outcome.hardConstraints,
      payload: {
        metric: outcome.metric,
        value: outcome.value,
        direction: outcome.direction,
        zScore: outcome.zScore,
        creditedSkillIds: outcome.creditedSkillIds,
        contentHash: outcome.contentHash,
      },
    });
    return outcome;
  }

  async retireSkill(skillId: string, reason: string): Promise<EvolutionSkill> {
    assertSafeId(skillId);
    const existing = await this.getSkill(skillId);
    if (!existing) {
      throw new Error(`skill ${skillId} not found for utility retirement`);
    }
    const current = existing.evalStatus ?? "verified";
    if (current === "tombstoned") return existing;
    const nextRec: EvolutionSkill = {
      ...existing,
      evalStatus: "tombstoned",
    };
    const withHash: EvolutionSkill = {
      ...nextRec,
      contentHash: contentHash(skillPayloadForHash(nextRec)),
    };
    await this.writeWithAudit(
      `skills/${withHash.skillId}.json`,
      withHash,
      {
        eventType: "evolution.skill.evaluated",
        aggregateId: skillId,
        experimentId: withHash.experimentId,
        source: "utility-loop",
        evidenceRefs: withHash.evidenceRefs,
        hardConstraints: withHash.hardConstraints,
        payload: {
          from: current,
          to: "tombstoned",
          channel: "utility",
          reason,
          skillName: withHash.name,
        },
      },
      () => {
        this.skillsCache.set(withHash.skillId, withHash);
      },
    );
    return withHash;
  }

  async updateSkillUtility(skillId: string, utility: SkillUtility): Promise<EvolutionSkill> {
    assertSafeId(skillId);
    const existing = await this.getSkill(skillId);
    if (!existing) {
      throw new Error(`skill ${skillId} not found for utility update`);
    }
    const nextRec: EvolutionSkill = { ...existing, utility };
    const withHash: EvolutionSkill = {
      ...nextRec,
      contentHash: contentHash(skillPayloadForHash(nextRec)),
    };
    await this.writeWithAudit(
      `skills/${withHash.skillId}.json`,
      withHash,
      {
        eventType: "evolution.skill.utility-updated",
        aggregateId: skillId,
        experimentId: withHash.experimentId,
        source: "utility-loop",
        evidenceRefs: withHash.evidenceRefs,
        hardConstraints: withHash.hardConstraints,
        payload: {
          ewma: utility.ewma,
          samples: utility.samples,
          lastUpdatedAt: utility.lastUpdatedAt,
        },
      },
      () => {
        this.skillsCache.set(withHash.skillId, withHash);
      },
    );
    return withHash;
  }

  // ─── modifications ──────────────────────────────────────────────────

  async putModification(input: {
    targetPath: string;
    proposedChange: string;
    source: string;
    sourceUri?: string;
    evidenceRefs: EvidenceRef[];
    status: "proposed" | "applied" | "rejected";
    protectedPathCheck: EvolutionModification["protectedPathCheck"];
    modificationId?: string;
    experimentId?: string;
  }): Promise<EvolutionModification> {
    const modificationId = input.modificationId ?? `mod_${randomUUID().slice(0, 12)}`;
    assertSafeId(modificationId);
    const experimentId = input.experimentId ?? DEFAULT_EXPERIMENT_ID;
    const createdAt = new Date().toISOString();
    const payload = {
      modificationId,
      experimentId,
      targetPath: input.targetPath,
      proposedChange: input.proposedChange,
      status: input.status,
      source: input.source,
      sourceUri: input.sourceUri,
      evidenceRefs: input.evidenceRefs,
      hardConstraints: [...DEFAULT_HARD_CONSTRAINTS],
      protectedPathCheck: input.protectedPathCheck,
      createdAt,
    };
    const modification: EvolutionModification = {
      modificationId: payload.modificationId,
      experimentId: payload.experimentId,
      targetPath: payload.targetPath,
      proposedChange: payload.proposedChange,
      status: payload.status,
      schemaVersion: SCHEMA_VERSIONS.modification,
      contentHash: contentHash(payload),
      source: payload.source,
      sourceUri: payload.sourceUri,
      createdAt,
      evidenceRefs: payload.evidenceRefs,
      hardConstraints: payload.hardConstraints,
      protectedPathCheck: payload.protectedPathCheck,
    };
    const eventType =
      modification.status === "applied"
        ? "evolution.modification.applied"
        : modification.status === "rejected"
          ? "evolution.modification.rejected"
          : "evolution.modification.proposed";
    await this.writeWithAudit(`modifications/${modification.modificationId}.json`, modification, {
      eventType,
      aggregateId: modification.modificationId,
      experimentId,
      source: modification.status === "proposed" ? input.source : "tool-cordis",
      sourceUri: input.sourceUri,
      evidenceRefs: modification.evidenceRefs,
      hardConstraints: modification.hardConstraints,
      payload: {
        targetPath: modification.targetPath,
        contentHash: modification.contentHash,
        protectedPathCheck: modification.protectedPathCheck,
      },
    });
    return modification;
  }

  async listModifications(
    options: { limit?: number; experimentId?: string } = {},
  ): Promise<EvolutionModification[]> {
    const { limit = 100, experimentId } = options;
    const dir = path.join(this.rootDir, "modifications");
    const files = await readdir(dir).catch(() => []);
    const out: EvolutionModification[] = [];
    for (const file of files) {
      const rec = await readJsonOrNull<EvolutionModification>(path.join(dir, file));
      if (!rec) continue;
      if (experimentId !== undefined && (rec.experimentId ?? DEFAULT_EXPERIMENT_ID) !== experimentId) {
        continue;
      }
      out.push(rec);
    }
    out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return limit > 0 ? out.slice(0, limit) : out;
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

  private async appendAudit(input: {
    eventType: EvolutionAuditEvent["eventType"];
    aggregateId: string;
    experimentId?: string;
    source: string;
    sourceUri?: string;
    evidenceRefs: EvidenceRef[];
    hardConstraints: string[];
    payload: Record<string, unknown>;
  }): Promise<void> {
    if (!this.config.requireAudit) return;
    const eventId = `ev_${randomUUID().slice(0, 12)}`;
    const experimentId = input.experimentId ?? DEFAULT_EXPERIMENT_ID;
    const occurredAt = new Date().toISOString();
    const innerPayload = {
      eventId,
      experimentId,
      eventType: input.eventType,
      aggregateId: input.aggregateId,
      source: input.source,
      sourceUri: input.sourceUri,
      evidenceRefs: input.evidenceRefs,
      hardConstraints: input.hardConstraints,
      occurredAt,
      payload: input.payload,
    };
    const event: EvolutionAuditEvent = {
      eventId,
      experimentId,
      eventType: input.eventType,
      aggregateId: input.aggregateId,
      schemaVersion: SCHEMA_VERSIONS.audit,
      contentHash: contentHash(innerPayload),
      occurredAt,
      source: input.source,
      sourceUri: input.sourceUri,
      evidenceRefs: input.evidenceRefs,
      hardConstraints: input.hardConstraints,
      payload: input.payload,
    };
    const line = stableStringify(event) + "\n";
    const file = path.join(this.rootDir, "audit", `${dayOf(occurredAt)}.jsonl`);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, line, { encoding: "utf8", flag: "a", mode: 0o644 });

    if (this.config.storageDomain) {
      try {
        await this.config.storageDomain.set(`audit/${eventId}`, event);
      } catch (error) {
        console.warn(
          `[self-evolution] audit mirror failed for ${eventId}: ${(error as Error).message}`,
        );
      }
    }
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
          let rec: EvolutionAuditEvent | null = null;
          try {
            rec = JSON.parse(line) as EvolutionAuditEvent;
          } catch {
            continue;
          }
          if (rec && !byId.has(rec.eventId)) byId.set(rec.eventId, rec);
        }
      } else {
        const rec = await readJsonOrNull<EvolutionAuditEvent>(full);
        if (rec && !byId.has(rec.eventId)) byId.set(rec.eventId, rec);
      }
    }
    const out = [...byId.values()].filter(
      (rec) =>
        experimentId === undefined ||
        (rec.experimentId ?? DEFAULT_EXPERIMENT_ID) === experimentId,
    );
    out.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
    return limit > 0 ? out.slice(0, limit) : out;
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
        if (stale) {
          await rm(full, { force: true });
          removed += 1;
        }
        continue;
      }
      if (stale) {
        await rm(full, { force: true });
        removed += 1;
      }
    }
    return removed;
  }

  // ─── RSI archive ────────────────────────────────────────────────────

  async putVariant(input: {
    kind: VariantKind;
    target: string;
    payload: string;
    changesDescription: string;
    metrics: VariantMetrics;
    status: "evaluated" | "accepted" | "rejected" | "applied";
    islandId: number;
    featureCell: string;
    evalReport: EvalReport;
    parentId?: string;
    generation: number;
    source: string;
    evidenceRefs: EvidenceRef[];
    experimentId?: string;
    variantId?: string;
    createdAt?: string;
    publicMetrics?: Record<string, number>;
    privateMetrics?: Record<string, number>;
    artifact?: { failedTaskIds: string[]; errorSummary?: string };
    snapshotBefore?: string;
    descriptionBefore?: string;
    appliedAt?: string;
    migrant?: boolean;
    inspirationIds?: string[];
  }): Promise<EvolutionVariant> {
    const variantId = input.variantId ?? `var_${randomUUID().slice(0, 12)}`;
    assertSafeId(variantId);
    const createdAt = input.createdAt ?? new Date().toISOString();
    const rec: EvolutionVariant = {
      variantId,
      ...(input.experimentId ? { experimentId: input.experimentId } : {}),
      ...(input.parentId ? { parentId: input.parentId } : {}),
      generation: input.generation,
      kind: input.kind,
      target: input.target,
      payload: input.payload,
      changesDescription: input.changesDescription,
      metrics: input.metrics,
      status: input.status,
      islandId: input.islandId,
      featureCell: input.featureCell,
      evalReport: input.evalReport,
      ...(input.publicMetrics ? { publicMetrics: input.publicMetrics } : {}),
      ...(input.privateMetrics ? { privateMetrics: input.privateMetrics } : {}),
      ...(input.artifact ? { artifact: input.artifact } : {}),
      ...(input.snapshotBefore !== undefined ? { snapshotBefore: input.snapshotBefore } : {}),
      ...(input.descriptionBefore !== undefined ? { descriptionBefore: input.descriptionBefore } : {}),
      ...(input.appliedAt ? { appliedAt: input.appliedAt } : {}),
      ...(input.migrant ? { migrant: true } : {}),
      ...(input.inspirationIds?.length ? { inspirationIds: [...input.inspirationIds] } : {}),
      schemaVersion: SCHEMA_VERSIONS.variant,
      contentHash: "",
      source: input.source,
      createdAt,
      evidenceRefs: input.evidenceRefs,
      hardConstraints: [...DEFAULT_HARD_CONSTRAINTS],
    };
    rec.contentHash = contentHash(variantPayloadForHash(rec));
    await this.writeWithAudit(`variants/${variantId}.json`, rec, {
      eventType: input.status === "rejected" ? "evolution.variant.rejected" : "evolution.variant.recorded",
      aggregateId: variantId,
      experimentId: input.experimentId,
      source: input.source,
      evidenceRefs: input.evidenceRefs,
      hardConstraints: [...DEFAULT_HARD_CONSTRAINTS],
      payload: {
        kind: input.kind,
        target: input.target,
        status: input.status,
        quality: input.metrics.quality,
        novelty: input.metrics.novelty,
      },
    });
    return rec;
  }

  async getVariant(variantId: string): Promise<EvolutionVariant | null> {
    assertSafeId(variantId);
    return readJsonOrNull<EvolutionVariant>(
      path.join(this.rootDir, "variants", `${variantId}.json`),
    );
  }

  async listVariants(
    options: { limit: number; experimentId?: string },
  ): Promise<EvolutionVariant[]> {
    const dir = path.join(this.rootDir, "variants");
    const files = await readdir(dir).catch(() => []);
    const out: EvolutionVariant[] = [];
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      const rec = await readJsonOrNull<EvolutionVariant>(path.join(dir, file));
      if (!rec) continue;
      if (
        options.experimentId !== undefined &&
        (rec.experimentId ?? DEFAULT_EXPERIMENT_ID) !== options.experimentId
      ) {
        continue;
      }
      out.push(rec);
    }
    out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return options.limit > 0 ? out.slice(0, options.limit) : out;
  }

  async updateVariantStatus(
    variantId: string,
    status: EvolutionVariant["status"],
    patch: Partial<
      Pick<
        EvolutionVariant,
        | "snapshotBefore"
        | "descriptionBefore"
        | "appliedAt"
        | "publicMetrics"
        | "privateMetrics"
        | "artifact"
        | "inspirationIds"
      >
    > = {},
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
    await rm(path.join(this.rootDir, "variants", `${variantId}.json`), {
      force: true,
    });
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
    const nextRec: EvolutionSkill = {
      ...target,
      content: next.content,
      ...(next.description !== undefined ? { description: next.description } : {}),
      ...(next.source ? { source: next.source } : {}),
      ...(next.evalStatus ? { evalStatus: next.evalStatus } : {}),
    };
    const withHash: EvolutionSkill = {
      ...nextRec,
      contentHash: contentHash(skillPayloadForHash(nextRec)),
    };
    await this.writeWithAudit(
      `skills/${withHash.skillId}.json`,
      withHash,
      {
        eventType: "evolution.skill.evaluated",
        aggregateId: withHash.skillId,
        experimentId: withHash.experimentId,
        source: "rsi-loop",
        sourceUri: withHash.sourceUri,
        evidenceRefs: withHash.evidenceRefs,
        hardConstraints: withHash.hardConstraints,
        payload: {
          action: "rsi-apply-content",
          name: withHash.name,
          contentHash: withHash.contentHash,
        },
      },
      () => {
        this.skillsCache.set(withHash.skillId, withHash);
      },
    );
    return withHash;
  }

  async getRsiState(experimentId?: string): Promise<RsiLoopState> {
    const rec = await this.rsiStateStore.get(experimentId);
    return { ...rec, generation: rec.generation ?? 0, totalTicks: rec.totalTicks ?? 0, elites: rec.elites ?? {} };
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

  async putRsiLedger(entry: {
    id: string;
    action: "apply-skill" | "rollback-skill";
    target: string;
    variantId: string;
    status: "pending" | "done" | "aborted" | "rolled-back";
    detail?: string;
    updatedAt: string;
  }): Promise<void> {
    assertSafeId(entry.id);
    await this.atomicWrite(`rsi/ledger/${entry.id}.json`, entry);
  }

  async getRsiLedger(
    id: string,
  ): Promise<{
    id: string;
    action: "apply-skill" | "rollback-skill";
    target: string;
    variantId: string;
    status: "pending" | "done" | "aborted" | "rolled-back";
    detail?: string;
    updatedAt: string;
  } | null> {
    assertSafeId(id);
    return readJsonOrNull(path.join(this.rootDir, "rsi", "ledger", `${id}.json`));
  }

  async putRsiQuarantine(snapshot: {
    id: string;
    skillName: string;
    content: string;
    description: string;
    savedAt: string;
    reason: string;
  }): Promise<void> {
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
    const dir = path.join(this.rootDir, "rsi", "runs");
    const files = await readdir(dir).catch(() => []);
    const out: RsiRunRecord[] = [];
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      const rec = await readJsonOrNull<RsiRunRecord>(path.join(dir, file));
      if (!rec) continue;
      if (
        options.experimentId !== undefined &&
        (rec.experimentId ?? DEFAULT_EXPERIMENT_ID) !== options.experimentId
      ) {
        continue;
      }
      out.push(rec);
    }
    out.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    return options.limit > 0 ? out.slice(0, options.limit) : out;
  }

  // ─── I/O ────────────────────────────────────────────────────────────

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

export function variantPayloadForHash(v: EvolutionVariant): unknown {
  return {
    variantId: v.variantId,
    experimentId: v.experimentId,
    parentId: v.parentId,
    generation: v.generation,
    kind: v.kind,
    target: v.target,
    payload: v.payload,
    changesDescription: v.changesDescription,
    metrics: v.metrics,
    status: v.status,
    islandId: v.islandId,
    featureCell: v.featureCell,
    evalReport: v.evalReport,
    publicMetrics: v.publicMetrics,
    privateMetrics: v.privateMetrics,
    artifact: v.artifact,
    snapshotBefore: v.snapshotBefore,
    descriptionBefore: v.descriptionBefore,
    appliedAt: v.appliedAt,
    migrant: v.migrant,
    inspirationIds: v.inspirationIds,
    schemaVersion: v.schemaVersion,
    source: v.source,
    sourceUri: v.sourceUri,
    createdAt: v.createdAt,
    evidenceRefs: v.evidenceRefs,
    hardConstraints: v.hardConstraints,
  };
}

function factPayloadForHash(f: EvolutionFact): unknown {
  return {
    factId: f.factId,
    experimentId: f.experimentId,
    subject: f.subject,
    statement: f.statement,
    source: f.source,
    sourceUri: f.sourceUri,
    tags: f.tags,
    evidenceRefs: f.evidenceRefs,
    supersedes: f.supersedes,
    hardConstraints: f.hardConstraints,
    createdAt: f.createdAt,
  };
}

/**
 * 不可变内容指纹（v2.6.0 收口）：只覆盖技能内容与其来源元数据，**绝不**包含
 * 运行时遥测（`utility` / `evalStatus` / `evaluatedAt` / `followMisses`）。
 *
 * 遥测字段参与哈希会带来两个实证缺陷：
 *  1. utility / evalStatus 的写入会改变 `contentHash`，与「contentHash 覆盖技能
 *     内容、不覆盖运行时遥测」的契约相反（`updateSkillUtility` 回归）；
 *  2. R18 依赖 `expectedContentHash` 判定「评测期间内容是否漂移」，遥测写入会被
 *     误判成内容变更，导致有效评测结果被丢弃。
 */
export type SkillContentForHash = Pick<
  EvolutionSkill,
  | "skillId"
  | "experimentId"
  | "name"
  | "description"
  | "content"
  | "invocation"
  | "sourceFactIds"
  | "evidenceRefs"
  | "source"
  | "sourceUri"
  | "hardConstraints"
  | "createdAt"
>;

export function skillContentForHash(k: SkillContentForHash): Record<string, unknown> {
  return {
    skillId: k.skillId,
    experimentId: k.experimentId,
    name: k.name,
    description: k.description,
    content: k.content,
    invocation: k.invocation,
    sourceFactIds: k.sourceFactIds,
    evidenceRefs: k.evidenceRefs,
    source: k.source,
    sourceUri: k.sourceUri,
    hardConstraints: k.hardConstraints,
    createdAt: k.createdAt,
  };
}

/** 当前指纹口径 = 不可变内容指纹。 */
function skillPayloadForHash(k: EvolutionSkill): unknown {
  return skillContentForHash(k);
}

/** v2.5.2 及更早的指纹口径（含运行时遥测），仅用于校验历史落盘记录。 */
function legacySkillPayloadForHash(k: EvolutionSkill): unknown {
  return {
    skillId: k.skillId,
    experimentId: k.experimentId,
    name: k.name,
    description: k.description,
    content: k.content,
    invocation: k.invocation,
    sourceFactIds: k.sourceFactIds,
    evidenceRefs: k.evidenceRefs,
    source: k.source,
    sourceUri: k.sourceUri,
    hardConstraints: k.hardConstraints,
    createdAt: k.createdAt,
    ...(k.evalStatus ? { evalStatus: k.evalStatus } : {}),
    ...(k.evaluatedAt ? { evaluatedAt: k.evaluatedAt } : {}),
    ...(k.utility ? { utility: k.utility } : {}),
    ...(k.followMisses !== undefined ? { followMisses: k.followMisses } : {}),
  };
}

function skillPayloadCandidates(k: EvolutionSkill): unknown[] {
  const base = skillContentForHash(k);
  return [
    skillPayloadForHash(k),
    { ...base, ...(k.evalStatus ? { evalStatus: k.evalStatus } : {}) },
    { ...base, evalStatus: "pending-eval" },
    legacySkillPayloadForHash(k),
    base,
  ];
}

function verifyStoredRecord(sub: string, rec: unknown): "current" | "legacy" | false {
  if (typeof rec !== "object" || rec === null) return false;
  const r = rec as Record<string, unknown>;
  const declared = r["contentHash"];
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

function dayOf(iso: string): string {
  return iso.slice(0, 10);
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
