/**
 * EvolutionStore — file-backed KV for facts / skills / modifications / audit.
 *
 * Persistence layout (under `ctx.storage.domain("evolution").mount({ root })`):
 *
 *     evolution/
 *       facts/<fact_id>.json        # EvolutionFact records
 *       skills/<skill_id>.json      # EvolutionSkill records
 *       modifications/<mod_id>.json # EvolutionModification records
 *       audit/<event_id>.jsonl      # append-only audit events (one event per line)
 *
 * Files are atomic writes (temp + rename) so a partial write never corrupts
 * an existing record. The audit log is append-only by convention; the
 * DSH outbox pattern is the source of truth for ordered events, and
 * each line is independently content-hashed.
 */
import { randomUUID } from "node:crypto";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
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
  /** Root directory for evolution data. Defaults to `.dsh/evolution`. */
  root: string;
  /**
   * If true, every write emits an EvolutionAuditEvent. Required by DSH
   * protocol — never silent. Default true.
   */
  requireAudit: boolean;
  /**
   * Optional storageDomain KV seam (goal #8). When present, every audit event
   * is ALSO mirrored into the domain keyed by event id; the file backend
   * remains the source of truth. `ctx.storageDomain.mount(form)` returns a
   * facility whose `.set(key, value)` / `.get(key)` the host exposes — we
   * accept the minimal surface here.
   */
  storageDomain?: {
    set(key: string, value: unknown): Promise<void> | void;
  };
  /**
   * v0.4.3 · audit 保留天数。0 = 永久保留（默认，维持"只追加审计链"承诺）。
   * >0 时启动合并后按 occurredAt 清理超期事件（合规/磁盘约束下显式开启）。
   */
  auditRetentionDays?: number;
}

const DEFAULT_CONFIG: StoreConfig = {
  root: ".dsh/evolution",
  requireAudit: true,
};

/**
 * Record ids become file names / primary keys — reject anything that could
 * escape the dir. Shared by the file and SQLite backends so both reject the
 * exact same ids.
 */
export function assertSafeId(id: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) {
    throw new Error(`unsafe record id: ${JSON.stringify(id)}`);
  }
}

export class EvolutionStore {
  private readonly rootDir: string;
  private readonly config: StoreConfig;

  /**
   * v0.3 写入缓存：启动时全量加载，写入时同步更新。listFacts/listSkills
   * 直接读缓存（O(N) 内存遍历），不再每次 readdir + 逐文件读——这是
   * reindex / staleness 复验的 O(N) I/O 热路径瓶颈。
   * 单进程假设：外部直接改文件不会反映到缓存（重启自愈）。
   */
  private factsCache = new Map<string, EvolutionFact>();
  private skillsCache = new Map<string, EvolutionSkill>();
  private cacheLoaded = false;
  /** v2.4.2 · per-workspace RSI state store (F-02). */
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

  /** 档案根目录（只读访问器；RSI loop 用它定位评测任务文件）。 */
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
    await this.ensureCache();
  }

  /** 惰性加载写入缓存（init 或首次 list 时触发；之后写入同步维护）。 */
  private async ensureCache(): Promise<void> {
    if (this.cacheLoaded) return;
    const [facts, skills] = await Promise.all([
      this.loadDir<EvolutionFact>("facts"),
      this.loadDir<EvolutionSkill>("skills"),
    ]);
    this.factsCache = new Map(facts.map((f) => [f.factId, f]));
    this.skillsCache = new Map(skills.map((s) => [s.skillId, s]));
    this.cacheLoaded = true;
  }

  /** 读目录下全部 JSON 记录（损坏记录跳过，与 list* 同口径）。 */
  private async loadDir<T>(sub: string): Promise<T[]> {
    const dir = path.join(this.rootDir, sub);
    const files = await readdir(dir).catch(() => []);
    const out: T[] = [];
    for (const file of files) {
      const full = path.join(dir, file);
      const rec = await readJsonOrNull<T>(full);
      if (!rec) continue;
      // v0.4.3 · 加载时重算 contentHash：防手改 JSON（或仍然合法的损坏
      // 写入）把任意事实注入记忆——旧实现 contentHash 只在写入时计算，
      // 之后从不复验。不匹配 → 跳过并大声警告（与损坏记录同口径）。
      const verdict = verifyStoredRecord(sub, rec);
      if (verdict === false) {
        console.warn(
          `[self-evolution] skipping tampered record ${file}: contentHash mismatch`,
        );
        continue;
      }
      if (verdict === "legacy" && sub === "skills") {
        // v0.4.3 · 自愈迁移：旧代码变更 skill 未重算哈希，按当前完整状态
        // 重写记录（新哈希覆盖 utility/followMisses 等可变字段），之后
        // 该记录走严格校验。
        const skill = rec as unknown as EvolutionSkill;
        const migrated: EvolutionSkill = {
          ...skill,
          contentHash: contentHash(skillPayloadForHash(skill)),
        };
        await this.atomicWrite(`skills/${migrated.skillId}.json`, migrated);
        // eslint-disable-next-line no-console
        console.warn(
          `[self-evolution] migrated legacy skill record ${file} (hash recomputed)`,
        );
        out.push(migrated as unknown as T);
        continue;
      }
      out.push(rec);
    }
    return out;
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
      throw new Error(
        "at least one evidence reference is required (DSH protocol)",
      );
    }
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
      hardConstraints:
        input.hardConstraints ?? [...DEFAULT_HARD_CONSTRAINTS],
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
    await this.atomicWrite(`facts/${fact.factId}.json`, fact);
    this.factsCache.set(fact.factId, fact);
    await this.appendAudit({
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
    });
    return fact;
  }

  async getFact(factId: string): Promise<EvolutionFact | null> {
    assertSafeId(factId);
    await this.ensureCache();
    return this.factsCache.get(factId) ?? null;
  }

  async listFacts(
    options: { limit: number; experimentId?: string },
  ): Promise<EvolutionFact[]> {
    // limit 必填（v0.4.1）：默认截断曾让 reflector 的 reindexRecall 静默把
    // 索引缩成"最新 200 条"（524 条的库里 62% 召不回）。limit: 0 = 不截断
    // （reindex / staleness / 聚类等必须看全量的路径）；需要分页的调用方
    // 显式传正数。让编译器强制每个调用点声明意图。
    const { limit, experimentId } = options;
    // v0.3：读写入缓存（启动加载 + 写入同步维护），不再 readdir + 逐文件读。
    await this.ensureCache();
    const out: EvolutionFact[] = [];
    for (const rec of this.factsCache.values()) {
      if (experimentId !== undefined && (rec.experimentId ?? DEFAULT_EXPERIMENT_ID) !== experimentId) {
        continue;
      }
      out.push(rec);
    }
    // Newest first.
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
      throw new Error(
        "skill promotion requires at least one sourceFactIds (provenance)",
      );
    }
    if (!input.evidenceRefs.length) {
      throw new Error("skill promotion requires at least one evidence reference");
    }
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
      contentHash: contentHash(payload),
      source: payload.source,
      sourceUri: payload.sourceUri,
      sourceFactIds: payload.sourceFactIds,
      createdAt,
      evidenceRefs: payload.evidenceRefs,
      hardConstraints: payload.hardConstraints,
      ...(input.evalStatus ? { evalStatus: input.evalStatus } : {}),
    };
    await this.atomicWrite(`skills/${skill.skillId}.json`, skill);
    this.skillsCache.set(skill.skillId, skill);
    await this.appendAudit({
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
    });
    return skill;
  }

  /**
   * v2.1 S3 · G2 三态翻转（pending-eval → verified | tombstoned）。
   * 幂等：已是目标态时 no-op；只允许从 pending-eval 出发（防止反复横跳）。
   * 失败（skill 不存在 / 非法转移）抛错，不静默。
   */
  /**
   * v0.4.3 fix · 变更后重算 contentHash：防篡改加载校验（loadDir →
   * verifyStoredRecord）按记录的当前完整状态重建 payload 比对哈希。
   * 此前各变更路径（evalStatus/utility/followMisses/evaluatedAt）直接
   * atomicWrite 旧哈希，重启后被误判为"篡改记录"而跳过——skill 全部消失。
   * 所有 skill 变更必须经此函数落盘。
   */
  private async touchSkill(updated: EvolutionSkill): Promise<EvolutionSkill> {
    const withHash: EvolutionSkill = {
      ...updated,
      contentHash: contentHash(skillPayloadForHash(updated)),
    };
    await this.atomicWrite(`skills/${withHash.skillId}.json`, withHash);
    this.skillsCache.set(withHash.skillId, withHash);
    return withHash;
  }

  async updateSkillEvalStatus(
    skillId: string,
    next: "verified" | "tombstoned",
  ): Promise<EvolutionSkill> {
    assertSafeId(skillId);
    const existing = await this.getSkill(skillId);
    if (!existing) {
      throw new Error(`skill ${skillId} not found for eval transition`);
    }
    const current = existing.evalStatus ?? "verified";
    if (current === next) return existing; // 幂等 no-op
    if (current !== "pending-eval") {
      throw new Error(
        `skill ${skillId} is ${current}; only pending-eval can transition`,
      );
    }
    const updated = await this.touchSkill({
      ...existing,
      evalStatus: next,
      // v0.4：翻转时间——周期性重评的调度依据（tombstone 无需时间戳）。
      ...(next === "verified" ? { evaluatedAt: new Date().toISOString() } : {}),
    });
    await this.appendAudit({
      eventType: "evolution.skill.evaluated",
      aggregateId: skillId,
      experimentId: updated.experimentId,
      source: "g2-eval",
      evidenceRefs: updated.evidenceRefs,
      hardConstraints: updated.hardConstraints,
      payload: {
        from: current,
        to: next,
        skillName: updated.name,
      },
    });
    return updated;
  }

  /**
   * v0.4 · 周期性重评：verified → pending-eval（重开评测）。只有 verified
   * 能重开（pending-eval 已在评测中、tombstoned 已淘汰，均无意义）。
   * 重开后 skill 在注入层不可见（isSkillVisible），直到 G2 判分重新翻转。
   */
  async reopenSkillEval(
    skillId: string,
    reason: string,
  ): Promise<EvolutionSkill> {
    assertSafeId(skillId);
    const existing = await this.getSkill(skillId);
    if (!existing) {
      throw new Error(`skill ${skillId} not found for eval reopen`);
    }
    const current = existing.evalStatus ?? "verified";
    if (current !== "verified") {
      throw new Error(
        `skill ${skillId} is ${current}; only verified can be reopened`,
      );
    }
    const updated = await this.touchSkill({
      ...existing,
      evalStatus: "pending-eval",
    });
    await this.appendAudit({
      eventType: "evolution.skill.evaluated",
      aggregateId: skillId,
      experimentId: updated.experimentId,
      source: "reeval-scheduler",
      evidenceRefs: updated.evidenceRefs,
      hardConstraints: updated.hardConstraints,
      payload: {
        from: current,
        to: "pending-eval",
        reason,
        skillName: updated.name,
      },
    });
    return updated;
  }

  /**
   * v0.4 · 跟随率信号：记录「注入但未被遵循」的连续窗口数。
   * followed=true 归零；false +1。值不变时不写盘（每轮每 skill 一次的
   * 写放大只发生在计数变化时）。不写审计——逐窗审计会刷爆只追加链，
   * 淘汰时的 retireSkill 自带审计。
   */
  async recordSkillFollow(
    skillId: string,
    followed: boolean,
  ): Promise<EvolutionSkill> {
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

  async listSkills(
    options: { limit: number; experimentId?: string },
  ): Promise<EvolutionSkill[]> {
    // limit 必填，理由同 listFacts。
    const { limit, experimentId } = options;
    // v0.3：读写入缓存（与 listFacts 同口径）。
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

  // ─── outcomes + utility（v0.2.2 · P2 效用闭环） ─────────────────────

  /**
   * 写入一条工作区结果记录（OutcomeRecord）。与 putFact 同构：原子写 +
   * contentHash + 审计事件（evolution.outcome.recorded）。
   */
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
    await this.atomicWrite(`outcomes/${outcome.outcomeId}.json`, outcome);
    await this.appendAudit({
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

  /**
   * 效用淘汰（P2）：把 skill 标记为 tombstoned。与 updateSkillEvalStatus
   * 的区别：允许从 verified 出发（效用差可以淘汰已通过评测的 skill），
   * 已是 tombstoned 时幂等 no-op。失败（不存在）抛错。
   */
  async retireSkill(skillId: string, reason: string): Promise<EvolutionSkill> {
    assertSafeId(skillId);
    const existing = await this.getSkill(skillId);
    if (!existing) {
      throw new Error(`skill ${skillId} not found for utility retirement`);
    }
    const current = existing.evalStatus ?? "verified";
    if (current === "tombstoned") return existing; // 幂等 no-op
    const updated = await this.touchSkill({
      ...existing,
      evalStatus: "tombstoned",
    });
    await this.appendAudit({
      eventType: "evolution.skill.evaluated",
      aggregateId: skillId,
      experimentId: updated.experimentId,
      source: "utility-loop",
      evidenceRefs: updated.evidenceRefs,
      hardConstraints: updated.hardConstraints,
      payload: {
        from: current,
        to: "tombstoned",
        channel: "utility",
        reason,
        skillName: updated.name,
      },
    });
    return updated;
  }

  /**
   * 更新 skill 的效用 EWMA（P2）。v0.4.3 起 contentHash 随每次变更重算
   * （touchSkill）——防篡改加载校验按记录当前完整状态比对，哈希必须
   * 覆盖 utility 等可变字段，否则重启后被误判为篡改记录。
   */
  async updateSkillUtility(
    skillId: string,
    utility: SkillUtility,
  ): Promise<EvolutionSkill> {
    assertSafeId(skillId);
    const existing = await this.getSkill(skillId);
    if (!existing) {
      throw new Error(`skill ${skillId} not found for utility update`);
    }
    const updated = await this.touchSkill({
      ...existing,
      utility,
    });
    await this.appendAudit({
      eventType: "evolution.skill.utility-updated",
      aggregateId: skillId,
      experimentId: updated.experimentId,
      source: "utility-loop",
      evidenceRefs: updated.evidenceRefs,
      hardConstraints: updated.hardConstraints,
      payload: {
        ewma: utility.ewma,
        samples: utility.samples,
        lastUpdatedAt: utility.lastUpdatedAt,
      },
    });
    return updated;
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
    const modificationId =
      input.modificationId ?? `mod_${randomUUID().slice(0, 12)}`;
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
    await this.atomicWrite(
      `modifications/${modification.modificationId}.json`,
      modification,
    );
    const eventType =
      modification.status === "applied"
        ? "evolution.modification.applied"
        : modification.status === "rejected"
          ? "evolution.modification.rejected"
          : "evolution.modification.proposed";
    await this.appendAudit({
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

  /**
   * Record a rejected fact write (G1 evidence gate failure). No fact state
   * changes — only an audit trail so the rejection is observable and
   * reviewable. No-ops if auditing is disabled.
   */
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
    // v0.4.3 · 按天 jsonl 追加：旧实现一事件一文件（本机 767 个且只增不减，
    // listAudit 全目录读）。单行一次 write（O_APPEND 语义），按天分文件。
    const line = stableStringify(event) + "\n";
    const file = path.join(this.rootDir, "audit", `${dayOf(occurredAt)}.jsonl`);
    await writeFile(file, line, { encoding: "utf8", flag: "a", mode: 0o644 });

    // Mirror into the storageDomain KV seam (when provided). This is the
    // outbox-style side channel: the file is authoritative, the KV gives
    // cross-session/cross-process visibility via the DSH domain facility.
    if (this.config.storageDomain) {
      try {
        await this.config.storageDomain.set(`audit/${eventId}`, event);
      } catch (error) {
        // The file event is committed; a best-effort mirror failure cannot roll it back.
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
    // v0.4.3 · 双布局读取：按天 jsonl（新）+ 一事件一文件（旧，合并前）+
    // 月度归档；按 eventId 去重（合并中途崩溃可能短暂双份）。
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
            continue; // 半行（崩溃残留）跳过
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

  /**
   * v0.4.3 · 启动合并：把旧布局（一事件一文件 `ev_*.jsonl`）追加进月度
   * 归档 `archive-YYYY-MM.jsonl` 后删除原文件。追加先于删除，崩溃只可能
   * 产生 eventId 双份（listAudit 去重），不丢事件。返回合并的事件数。
   */
  async compactAudit(): Promise<number> {
    const dir = path.join(this.rootDir, "audit");
    const files = await readdir(dir).catch(() => []);
    const legacy = files.filter((f) => /^ev_.+\.jsonl$/.test(f));
    if (legacy.length === 0) return 0;
    const appended = new Map<string, string[]>(); // month → lines
    const mergedFiles: string[] = [];
    let merged = 0;
    for (const file of legacy) {
      const rec = await readJsonOrNull<EvolutionAuditEvent>(path.join(dir, file));
      // v0.4.3 fix：解析失败的旧文件**不删除**（只追加审计链承诺——不可读
      // 不等于可丢弃，留待人工检查）；只有成功合并的文件才进入删除清单。
      if (!rec) continue;
      const month = rec.occurredAt.slice(0, 7); // YYYY-MM
      const lines = appended.get(month) ?? [];
      lines.push(stableStringify(rec) + "\n");
      appended.set(month, lines);
      mergedFiles.push(file);
      merged += 1;
    }
    for (const [month, lines] of appended) {
      const target = path.join(dir, `archive-${month}.jsonl`);
      // 归档里已有的 eventId 不重复追加（幂等）。
      const existing = new Set<string>();
      const prev = await readFile(target, "utf8").catch(() => "");
      for (const line of prev.split("\n")) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line) as EvolutionAuditEvent;
          if (rec) existing.add(rec.eventId);
        } catch {
          // 半行忽略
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
      await writeFile(target, fresh.join(""), {
        encoding: "utf8",
        flag: "a",
        mode: 0o644,
      });
    }
    // 全部追加成功后删除**已合并**的旧文件（解析失败的不动）。
    for (const file of mergedFiles) {
      await rm(path.join(dir, file), { force: true });
    }
    return merged;
  }

  /** v0.4.3 · 按保留期清理超期 audit（0 = 不清理）。返回删除的文件数。 */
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
      // 按天文件 / 月度归档：文件名日期即上界，直接比较；旧布局：读事件。
      const daily = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(file);
      const archive = /^archive-(\d{4}-\d{2})\.jsonl$/.exec(file);
      let stale: boolean;
      if (daily) {
        stale = daily[1]! < cutoffDay;
      } else if (archive) {
        // 归档月任意事件都可能落在月末——用次月 1 日作上界。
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

  // ─── RSI 档案（v0.5.0 · Darwin Loop） ────────────────────────────────

  /**
   * 写入一个候选变体（DGM archive entry：失败同样入档）。
   * 与 putSkill 同口径：原子写 + contentHash + 审计
   * （evolution.variant.recorded / .evaluated 由调用方按 status 追加）。
   * 注：variants 记录加载时不复验哈希（同 modifications 的宽口径）——
   * 档案是可再生数据（可由评测重跑重建），防篡改优先级低于 facts/skills。
   */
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
    await this.atomicWrite(`variants/${variantId}.json`, rec);
    await this.appendAudit({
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
      const rec = await readJsonOrNull<EvolutionVariant>(
        path.join(dir, file),
      );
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

  /**
   * 翻转变体状态（accepted/rejected/applied）。重算 contentHash 并审计
   * （v0.4.4 的教训：变更路径必须重算哈希，否则加载时被判篡改）。
   */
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
    await this.atomicWrite(`variants/${variantId}.json`, updated);
    await this.appendAudit({
      eventType:
        status === "applied"
          ? "evolution.variant.applied"
          : "evolution.variant.evaluated",
      aggregateId: variantId,
      experimentId: existing.experimentId,
      source: "rsi-loop",
      evidenceRefs: existing.evidenceRefs,
      hardConstraints: existing.hardConstraints,
      payload: { from: existing.status, to: status },
    });
    return updated;
  }

  /** 删除一个变体文件（档案容量修剪用；审计留痕）。 */
  async deleteVariant(variantId: string): Promise<void> {
    assertSafeId(variantId);
    await rm(path.join(this.rootDir, "variants", `${variantId}.json`), {
      force: true,
    });
  }

  /** v0.5.0 · skill-only 应用模式：把验证通过的候选内容写回既有 skill。 */
  async updateSkillContent(
    name: string,
    next: {
      content: string;
      description?: string;
      source?: string;
      /** 写回后重置为 pending-eval 以触发 G2 复评；回滚时恢复 verified。 */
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
    const updated = await this.touchSkill({
      ...target,
      content: next.content,
      ...(next.description !== undefined ? { description: next.description } : {}),
      ...(next.source ? { source: next.source } : {}),
      ...(next.evalStatus ? { evalStatus: next.evalStatus } : {}),
    });
    await this.appendAudit({
      eventType: "evolution.skill.evaluated",
      aggregateId: updated.skillId,
      experimentId: updated.experimentId,
      source: "rsi-loop",
      sourceUri: updated.sourceUri,
      evidenceRefs: updated.evidenceRefs,
      hardConstraints: updated.hardConstraints,
      payload: {
        action: "rsi-apply-content",
        name: updated.name,
        contentHash: updated.contentHash,
      },
    });
    return updated;
  }

  /**
   * 读取/写入 RSI 循环状态（v2.4.2：按工作区隔离 + 跨进程文件锁，F-02/F-13）。
   * 不传 experimentId 时读写 legacy `state.json`（default 作用域）。
   */
  async getRsiState(experimentId?: string): Promise<RsiLoopState> {
    const rec = await this.rsiStateStore.get(experimentId);
    return { ...rec, generation: rec.generation ?? 0, totalTicks: rec.totalTicks ?? 0, elites: rec.elites ?? {} };
  }

  async putRsiState(state: RsiLoopState, experimentId?: string): Promise<void> {
    await this.rsiStateStore.put(state, experimentId);
  }

  /** v2.5.2: 跨进程文件锁保护的原子读改写，彻底消除多进程并发丢 tick。 */
  async updateRsiState(
    experimentId: string | undefined,
    updater: (current: RsiLoopState) => Promise<RsiLoopState> | RsiLoopState,
  ): Promise<RsiLoopState> {
    return this.rsiStateStore.update(experimentId, updater);
  }

  /**
   * clowder 写前账本（write-ahead ledger）：自动写回前先落 pending，
   * 完成后落 done/aborted/rolled-back。崩溃恢复与人工审计可据此重放。
   */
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

  /** clowder 隔离区：写回/回滚前把旧版本快照存入可恢复区（永不自动硬删）。 */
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
    await this.atomicWrite(`rsi/runs/${run.runId}.json`, run);
    await this.appendAudit({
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

  async listRsiRuns(
    options: { limit: number; experimentId?: string },
  ): Promise<RsiRunRecord[]> {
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

/**
 * v0.4.3 · 从存储记录重建写入时的 payload 并复验 contentHash。
 * payload 键集与 putFact/putSkill 严格一致（canonicalize 排序 +
 * 丢 undefined，键序无关）。verify 失败 = 记录被手改或写入损坏。
 */
/** v0.5.0 · variant 哈希形态：全量字段（status 变更即重算，见 updateVariantStatus）。 */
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

function skillPayloadForHash(k: EvolutionSkill): unknown {
  // v0.4.3 fix: contentHash 现在在每次变更时重算（见 touchSkill），因此
  // 哈希覆盖的是记录的**当前**完整状态——包括 evalStatus / evaluatedAt /
  // utility / followMisses 等可变字段。这里按当前记录全量重建 payload
  // （与 touchSkill 的哈希输入同构）。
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

/**
 * v0.4.3 · skill 哈希候选形态。旧代码的变更路径（evalStatus/utility/
 * followMisses）不重算 contentHash，存量记录的哈希停留在 putSkill 时代：
 *  - "pending-eval"：promote 写入时的原始状态（之后被 G2/效用变更过）
 *  - 无 evalStatus 键：evalStatus 字段引入之前的最老记录
 * 加载时依次尝试；命中旧形态 → 接受并由 loadDir 重写为新哈希（一次性
 * 自愈迁移）。全部不匹配才判篡改。实测本机 21 个存量 skill：19 个命中
 * pending-eval 形态、2 个命中无 evalStatus 形态、0 个真篡改。
 */
function skillPayloadCandidates(k: EvolutionSkill): unknown[] {
  const base = {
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
  return [
    // 当前形态（v0.4.3 起变更即重算哈希）
    skillPayloadForHash(k),
    // 旧形态：无可变字段，evalStatus 按存储值
    { ...base, ...(k.evalStatus ? { evalStatus: k.evalStatus } : {}) },
    // 旧形态：写入时 pending-eval（之后被变更过）
    { ...base, evalStatus: "pending-eval" },
    // 最老形态：无 evalStatus 键
    base,
  ];
}

/** 返回匹配到的形态：'current' | 'legacy' | false（篡改/损坏）。 */
function verifyStoredRecord(
  sub: string,
  rec: unknown,
): "current" | "legacy" | false {
  if (typeof rec !== "object" || rec === null) return false;
  const r = rec as Record<string, unknown>;
  const declared = r["contentHash"];
  if (typeof declared !== "string") return false;
  try {
    if (sub === "facts") {
      // facts 写入后不可变，单一形态严格校验。
      return contentHash(factPayloadForHash(rec as EvolutionFact)) === declared
        ? "current"
        : false;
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
  // modifications/outcomes 等：无独立 payload 复核（结构不同），按原样接受。
  return "current";
}

/** ISO 时间 → audit 按天文件名（YYYY-MM-DD）。 */
function dayOf(iso: string): string {
  return iso.slice(0, 10);
}

async function readJsonOrNull<T>(file: string): Promise<T | null> {
  try {
    const text = await readFile(file, "utf8");
    return JSON.parse(text) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    // A single corrupt record must not take down whole-store listing;
    // surface it loudly but keep the store readable.
    if (err instanceof SyntaxError) {
      console.warn(`[self-evolution] skipping corrupt record ${file}: ${err.message}`);
      return null;
    }
    throw err;
  }
}
