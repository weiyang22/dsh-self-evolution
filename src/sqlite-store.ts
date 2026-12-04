/**
 * SqliteStore — SQLite-backed twin of EvolutionStore (duck-type compatible:
 * same public method surface, no inheritance).
 *
 * Persistence layout: a single SQLite database file (default
 * `<storageRoot>/evolution.db`, or `:memory:` for ephemeral use). Each
 * record kind lives in its own table. The full record is stored as
 * canonical JSON in the `payload` column — the same `stableStringify` form
 * the file backend writes — while the scalar columns exist purely so
 * indexes can filter/sort list queries without parsing JSON:
 *
 *     facts         (fact_id, experiment_id, created_at, payload)
 *     skills        (skill_id, experiment_id, created_at, payload)
 *     outcomes      (outcome_id, experiment_id, created_at, payload)
 *     modifications (modification_id, experiment_id, created_at, payload)
 *     audit         (event_id, experiment_id, occurred_at, payload)
 *
 * Parity contract with EvolutionStore (see store.ts):
 * - `contentHash` is computed over the identical payload literals using the
 *   shared `contentHash` helper, so hashes are byte-identical to the file
 *   backend for the same input.
 * - Every write emits the identical audit event (same construction as
 *   `EvolutionStore.appendAudit`).
 * - Each write (record + its audit event) runs inside one transaction
 *   (BEGIN … COMMIT, ROLLBACK on error), so a record is never persisted
 *   without its audit event — strictly more atomic than the file backend,
 *   where a failed audit append leaves the record behind.
 * - `updateSkillEvalStatus` / `updateSkillUtility` / `retireSkill` are
 *   transactional read-modify-writes that touch only the affected payload
 *   fields; `retireSkill` keeps the file backend's tombstone + audit
 *   semantics (idempotent, verified → tombstoned allowed).
 *
 * Built on Node 22's built-in `node:sqlite` — zero native dependencies.
 * The `ExperimentalWarning: SQLite is an experimental feature` emitted on
 * load is expected and acceptable.
 */
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

// node:sqlite 是较新的内建模块，Vite 5.4 的解析器不认识（会剥离 node:
// 前缀去找 `sqlite` npm 包 → "Failed to load url sqlite"）。用
// createRequire 走 Node 原生解析绕过，类型仍由 @types/node 提供。
// 惰性加载：只在构造 SqliteStore 时才 require（file 后端用户不触发
// ExperimentalWarning）。
let cachedCtor: typeof DatabaseSync | undefined;
function databaseSyncCtor(): typeof DatabaseSync {
  cachedCtor ??= (
    createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite")
  ).DatabaseSync;
  return cachedCtor;
}

import { assertSafeId } from "./store.js";

/** v0.4.3 · 与 store.ts skillPayloadForHash 同构（按当前完整状态重建）。 */
function skillPayloadForHash(k: EvolutionSkill): unknown {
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
import { contentHash, stableStringify } from "./security.js";
import {
  DEFAULT_EXPERIMENT_ID,
  DEFAULT_HARD_CONSTRAINTS,
  SCHEMA_VERSIONS,
} from "./types.js";

import type {
  EvidenceRef,
  EvolutionAuditEvent,
  EvolutionFact,
  EvolutionModification,
  EvolutionSkill,
  OutcomeRecord,
  SkillEvalStatus,
  SkillUtility,
} from "./types.js";

export interface SqliteStoreConfig {
  /**
   * Path to the SQLite database file (e.g. `<storageRoot>/evolution.db`),
   * or `:memory:` for an ephemeral in-process database. Parent directories
   * of a file path are created as needed.
   */
  root: string;
  /**
   * If true, every write emits an EvolutionAuditEvent. Required by DSH
   * protocol — never silent. Default true.
   */
  requireAudit: boolean;
  /**
   * Optional storageDomain KV seam (goal #8), same semantics as the file
   * backend: each audit event is ALSO mirrored best-effort into the domain
   * keyed by `audit/<eventId>`; the database remains the source of truth.
   */
  storageDomain?: {
    set(key: string, value: unknown): Promise<void> | void;
  };
}

const DEFAULT_CONFIG: SqliteStoreConfig = {
  root: ".dsh/evolution/evolution.db",
  requireAudit: true,
};

/**
 * Schema DDL. Table/column names below are internal constants (never user
 * input), so the `${table}` interpolation in the query helpers is safe.
 * `created_at` / `occurred_at` are ISO-8601 UTC strings, so BINARY string
 * ordering matches the file backend's `localeCompare` sort exactly.
 */
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS facts (
  fact_id       TEXT PRIMARY KEY,
  experiment_id TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  payload       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_facts_experiment_created
  ON facts (experiment_id, created_at DESC);
-- v0.4.2：无 experiment 过滤的 list（reindex / dedup / staleness 全量路径）
-- 走 created_at 单列索引，避免退化为临时 B-tree 排序。
CREATE INDEX IF NOT EXISTS idx_facts_created
  ON facts (created_at DESC);

CREATE TABLE IF NOT EXISTS skills (
  skill_id      TEXT PRIMARY KEY,
  experiment_id TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  payload       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_skills_experiment_created
  ON skills (experiment_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_skills_created
  ON skills (created_at DESC);
-- v0.3.1（N-1）：eval_status 投影列从未被任何 SELECT 使用（可见性过滤
-- 是 NULL|verified 的二值 OR，且读取全走 payload），每次 skill 写入还要
-- 维护它 + 索引，纯开销——移除。老库的残留列不再写入（可空，无害），
-- 索引在此清理。
DROP INDEX IF EXISTS idx_skills_eval_status;

CREATE TABLE IF NOT EXISTS outcomes (
  outcome_id    TEXT PRIMARY KEY,
  experiment_id TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  payload       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outcomes_experiment_created
  ON outcomes (experiment_id, created_at DESC);

CREATE TABLE IF NOT EXISTS modifications (
  modification_id TEXT PRIMARY KEY,
  experiment_id   TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  payload         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_modifications_experiment_created
  ON modifications (experiment_id, created_at DESC);

CREATE TABLE IF NOT EXISTS audit (
  event_id      TEXT PRIMARY KEY,
  experiment_id TEXT NOT NULL,
  occurred_at   TEXT NOT NULL,
  payload       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_experiment_occurred
  ON audit (experiment_id, occurred_at DESC);
`;

export class SqliteStore {
  private readonly config: SqliteStoreConfig;
  private readonly db: DatabaseSync;
  /**
   * v0.4.2 · 预编译语句缓存：node:sqlite 每次 prepare 都重新 parse/plan，
   * 热路径（recordSkillFollow / list* / dedup 的 listFacts）原先每次调用
   * 都重新 prepare。语句按 SQL 文本缓存，连接生命周期内复用。
   */
  private readonly stmtCache = new Map<string, unknown>();

  private prepareCached(sql: string): {
    all: (...args: unknown[]) => unknown[];
    get: (...args: unknown[]) => unknown;
    run: (...args: unknown[]) => unknown;
  } {
    let stmt = this.stmtCache.get(sql) as
      | { all: (...args: unknown[]) => unknown[]; get: (...args: unknown[]) => unknown; run: (...args: unknown[]) => unknown }
      | undefined;
    if (stmt === undefined) {
      stmt = this.db.prepare(sql) as never;
      this.stmtCache.set(sql, stmt);
    }
    return stmt;
  }

  constructor(rootOrConfig: string | SqliteStoreConfig = DEFAULT_CONFIG.root) {
    if (typeof rootOrConfig === "string") {
      this.config = { ...DEFAULT_CONFIG, root: rootOrConfig };
    } else {
      this.config = { ...DEFAULT_CONFIG, ...rootOrConfig };
    }
    const isMemory = this.config.root === ":memory:";
    const file = path.resolve(this.config.root);
    if (!isMemory) {
      // SQLite refuses to create the database file when its parent
      // directory is missing — mirror the file backend's mkdir behavior.
      mkdirSync(path.dirname(file), { recursive: true });
    }
    this.db = new (databaseSyncCtor())(isMemory ? ":memory:" : file);
    this.createSchema();
  }

  /**
   * Create tables/indexes if missing. Idempotent; also run once from the
   * constructor, so a freshly constructed store is already usable.
   */
  async init(): Promise<void> {
    this.createSchema();
  }

  /** Close the underlying database handle (mostly useful for file roots). */
  close(): void {
    this.db.close();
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
    // Payload literal identical to EvolutionStore.putFact — contentHash
    // parity between backends depends on it.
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
    this.withTransaction(() => {
      this.insertFact(fact);
      this.appendAudit({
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
    });
    return fact;
  }

  async getFact(factId: string): Promise<EvolutionFact | null> {
    assertSafeId(factId);
    return this.readFact(factId);
  }

  async listFacts(
    options: { limit: number; experimentId?: string },
  ): Promise<EvolutionFact[]> {
    // limit 必填（v0.4.1）：与文件后端同口径，见 store.listFacts 注释。
    const { limit, experimentId } = options;
    const rows = this.selectPayloads("facts", "created_at", experimentId, limit);
    const out = rows.map((row) => JSON.parse(row.payload) as EvolutionFact);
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
    this.withTransaction(() => {
      this.insertSkill(skill);
      this.appendAudit({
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
    });
    return skill;
  }

  /**
   * v2.1 S3 · G2 三态翻转（pending-eval → verified | tombstoned）。
   * 幂等：已是目标态时 no-op；只允许从 pending-eval 出发（防止反复横跳）。
   * 失败（skill 不存在 / 非法转移）抛错，不静默。读-改-写在事务内完成。
   */
  async updateSkillEvalStatus(
    skillId: string,
    next: "verified" | "tombstoned",
  ): Promise<EvolutionSkill> {
    assertSafeId(skillId);
    return this.withTransaction(() => {
      const existing = this.readSkill(skillId);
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
      const updated: EvolutionSkill = {
        ...existing,
        evalStatus: next,
        // v0.4：翻转时间——周期性重评的调度依据（tombstone 无需时间戳）。
        ...(next === "verified" ? { evaluatedAt: new Date().toISOString() } : {}),
      };
      this.updateSkillRow(updated);
      this.appendAudit({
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
    });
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
    return this.withTransaction(() => {
      const existing = this.readSkill(skillId);
      if (!existing) {
        throw new Error(`skill ${skillId} not found for eval reopen`);
      }
      const current = existing.evalStatus ?? "verified";
      if (current !== "verified") {
        throw new Error(
          `skill ${skillId} is ${current}; only verified can be reopened`,
        );
      }
      const updated: EvolutionSkill = {
        ...existing,
        evalStatus: "pending-eval",
      };
      this.updateSkillRow(updated);
      this.appendAudit({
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
    });
  }

  /**
   * v0.4 · 跟随率信号：记录「注入但未被遵循」的连续窗口数。
   * followed=true 归零；false +1。值不变时不写盘。不写审计——逐窗审计
   * 会刷爆只追加链，淘汰时的 retireSkill 自带审计。
   */
  async recordSkillFollow(
    skillId: string,
    followed: boolean,
  ): Promise<EvolutionSkill> {
    assertSafeId(skillId);
    return this.withTransaction(() => {
      const existing = this.readSkill(skillId);
      if (!existing) {
        throw new Error(`skill ${skillId} not found for follow tracking`);
      }
      const current = existing.followMisses ?? 0;
      const next = followed ? 0 : current + 1;
      if (next === current) return existing;
      const updated: EvolutionSkill = {
        ...existing,
        followMisses: next,
      };
      this.updateSkillRow(updated);
      return updated;
    });
  }

  async getSkill(skillId: string): Promise<EvolutionSkill | null> {
    assertSafeId(skillId);
    return this.readSkill(skillId);
  }

  async listSkills(
    options: { limit: number; experimentId?: string },
  ): Promise<EvolutionSkill[]> {
    // limit 必填，理由同 listFacts。
    const { limit, experimentId } = options;
    const rows = this.selectPayloads("skills", "created_at", experimentId, limit);
    const out = rows.map((row) => JSON.parse(row.payload) as EvolutionSkill);
    return limit > 0 ? out.slice(0, limit) : out;
  }

  // ─── outcomes + utility（v0.2.2 · P2 效用闭环） ─────────────────────

  /**
   * 写入一条工作区结果记录（OutcomeRecord）。与 putFact 同构：事务写 +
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
    this.withTransaction(() => {
      this.insertOutcome(outcome);
      this.appendAudit({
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
    });
    return outcome;
  }

  /**
   * List outcome records, newest first. The file backend has no
   * `listOutcomes` (outcomes were only readable via the ingestion
   * pipeline), so this follows the shared list convention: `limit` 0 = no
   * truncation, `experimentId` filter.
   */
  async listOutcomes(
    options: { limit?: number; experimentId?: string } = {},
  ): Promise<OutcomeRecord[]> {
    const { limit = 100, experimentId } = options;
    const rows = this.selectPayloads("outcomes", "created_at", experimentId);
    const out = rows.map((row) => JSON.parse(row.payload) as OutcomeRecord);
    return limit > 0 ? out.slice(0, limit) : out;
  }

  /**
   * 效用淘汰（P2）：把 skill 标记为 tombstoned。与 updateSkillEvalStatus
   * 的区别：允许从 verified 出发（效用差可以淘汰已通过评测的 skill），
   * 已是 tombstoned 时幂等 no-op。失败（不存在）抛错。
   */
  async retireSkill(skillId: string, reason: string): Promise<EvolutionSkill> {
    assertSafeId(skillId);
    return this.withTransaction(() => {
      const existing = this.readSkill(skillId);
      if (!existing) {
        throw new Error(`skill ${skillId} not found for utility retirement`);
      }
      const current = existing.evalStatus ?? "verified";
      if (current === "tombstoned") return existing; // 幂等 no-op
      const updated: EvolutionSkill = {
        ...existing,
        evalStatus: "tombstoned",
      };
      this.updateSkillRow(updated);
      this.appendAudit({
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
    });
  }

  /**
   * 更新 skill 的效用 EWMA（P2）。contentHash 保持不变——它覆盖的是
   * skill 内容，utility 是运行期遥测，不属于内容签名。
   */
  async updateSkillUtility(
    skillId: string,
    utility: SkillUtility,
  ): Promise<EvolutionSkill> {
    assertSafeId(skillId);
    return this.withTransaction(() => {
      const existing = this.readSkill(skillId);
      if (!existing) {
        throw new Error(`skill ${skillId} not found for utility update`);
      }
      const updated: EvolutionSkill = {
        ...existing,
        utility,
      };
      this.updateSkillRow(updated);
      this.appendAudit({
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
    });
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
    const eventType =
      modification.status === "applied"
        ? "evolution.modification.applied"
        : modification.status === "rejected"
          ? "evolution.modification.rejected"
          : "evolution.modification.proposed";
    this.withTransaction(() => {
      this.insertModification(modification);
      this.appendAudit({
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
    });
    return modification;
  }

  async listModifications(
    options: { limit?: number; experimentId?: string } = {},
  ): Promise<EvolutionModification[]> {
    const { limit = 100, experimentId } = options;
    const rows = this.selectPayloads("modifications", "created_at", experimentId);
    const out = rows.map(
      (row) => JSON.parse(row.payload) as EvolutionModification,
    );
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
    this.withTransaction(() => {
      this.appendAudit({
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
    });
  }

  async listAudit(
    options: { limit?: number; experimentId?: string } = {},
  ): Promise<EvolutionAuditEvent[]> {
    const { limit = 200, experimentId } = options;
    // v0.4.3：LIMIT 下推（与 listFacts/listSkills 同口径）。
    const rows = this.selectPayloads("audit", "occurred_at", experimentId, limit);
    const out = rows.map((row) => JSON.parse(row.payload) as EvolutionAuditEvent);
    return out;
  }

  /** v0.4.3 · 单文件存储无旧布局可合并（与文件后端同接口，幂等 no-op）。 */
  async compactAudit(): Promise<number> {
    return 0;
  }

  /** v0.4.3 · 按保留期清理超期 audit（0 = 不清理）。返回删除的行数。 */
  async pruneAudit(retentionDays: number): Promise<number> {
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) return 0;
    const cutoff = new Date(Date.now() - retentionDays * 86_400_000).toISOString();
    const stmt = this.prepareCached("DELETE FROM audit WHERE occurred_at < ?");
    const res = stmt.run(cutoff) as { changes?: number | bigint };
    return Number(res.changes ?? 0);
  }

  // ─── internals ──────────────────────────────────────────────────────

  private createSchema(): void {
    this.db.exec(SCHEMA_SQL);
  }

  /**
   * Run `fn` inside a transaction. Every write (record + its audit event)
   * commits atomically: either both land, or neither does.
   */
  private withTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // The transaction may already have been terminated (e.g. by an
        // automatic rollback); nothing further to do.
      }
      throw err;
    }
  }

  /**
   * Read the `payload` column of `table` ordered by `orderColumn` (newest
   * first), optionally scoped to an experiment. `table`/`orderColumn` are
   * internal constants, never user input.
   */
  private selectPayloads(
    table: string,
    orderColumn: string,
    experimentId?: string,
    limit?: number,
  ): { payload: string }[] {
    // v0.4.2：LIMIT 下推 SQL——旧实现全表取回 + 全量 JSON.parse 后在 JS
    // 里 slice，limit=200 的查询在 4000 行表上多付 20× 的解析开销。
    // limit undefined/0 = 不截断（reindex / 全量路径）。
    if (experimentId !== undefined) {
      const sql = limit !== undefined && limit > 0
        ? `SELECT payload FROM ${table} WHERE experiment_id = ? ORDER BY ${orderColumn} DESC LIMIT ?`
        : `SELECT payload FROM ${table} WHERE experiment_id = ? ORDER BY ${orderColumn} DESC`;
      const stmt = this.prepareCached(sql);
      return (limit !== undefined && limit > 0
        ? stmt.all(experimentId, limit)
        : stmt.all(experimentId)) as { payload: string }[];
    }
    const sql = limit !== undefined && limit > 0
      ? `SELECT payload FROM ${table} ORDER BY ${orderColumn} DESC LIMIT ?`
      : `SELECT payload FROM ${table} ORDER BY ${orderColumn} DESC`;
    const stmt = this.prepareCached(sql);
    return (limit !== undefined && limit > 0
      ? stmt.all(limit)
      : stmt.all()) as { payload: string }[];
  }

  private readFact(factId: string): EvolutionFact | null {
    const row = this.db
      .prepare("SELECT payload FROM facts WHERE fact_id = ?")
      .get(factId) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as EvolutionFact) : null;
  }

  private readSkill(skillId: string): EvolutionSkill | null {
    const row = this.db
      .prepare("SELECT payload FROM skills WHERE skill_id = ?")
      .get(skillId) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as EvolutionSkill) : null;
  }

  /**
   * Persist a new record row. `INSERT OR REPLACE` mirrors the file
   * backend's atomicWrite, which silently overwrites an existing record
   * with the same id.
   */
  private insertFact(fact: EvolutionFact): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO facts (fact_id, experiment_id, created_at, payload) VALUES (?, ?, ?, ?)",
      )
      .run(
        fact.factId,
        fact.experimentId ?? DEFAULT_EXPERIMENT_ID,
        fact.createdAt,
        stableStringify(fact),
      );
  }

  private insertSkill(skill: EvolutionSkill): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO skills (skill_id, experiment_id, created_at, payload) VALUES (?, ?, ?, ?)",
      )
      .run(
        skill.skillId,
        skill.experimentId ?? DEFAULT_EXPERIMENT_ID,
        skill.createdAt,
        stableStringify(skill),
      );
  }

  private insertOutcome(outcome: OutcomeRecord): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO outcomes (outcome_id, experiment_id, created_at, payload) VALUES (?, ?, ?, ?)",
      )
      .run(
        outcome.outcomeId,
        outcome.experimentId ?? DEFAULT_EXPERIMENT_ID,
        outcome.createdAt,
        stableStringify(outcome),
      );
  }

  private insertModification(modification: EvolutionModification): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO modifications (modification_id, experiment_id, created_at, payload) VALUES (?, ?, ?, ?)",
      )
      .run(
        modification.modificationId,
        modification.experimentId ?? DEFAULT_EXPERIMENT_ID,
        modification.createdAt,
        stableStringify(modification),
      );
  }

  /**
   * Read-modify-write helper for an existing skill row: rewrites the
   * payload (the eval_status projection column was removed in v0.3.1 —
   * nothing ever queried it). Used by the eval-status and utility
   * transitions (payload already carries the updated fields).
   */
  private updateSkillRow(skill: EvolutionSkill): void {
    // v0.4.3 fix：与文件后端 touchSkill 同口径——变更后重算 contentHash，
    // 否则按当前完整状态重建 payload 的防篡改校验会误判（见 store.ts）。
    const withHash: EvolutionSkill = {
      ...skill,
      contentHash: contentHash(skillPayloadForHash(skill)),
    };
    this.db
      .prepare("UPDATE skills SET payload = ? WHERE skill_id = ?")
      .run(stableStringify(withHash), withHash.skillId);
  }

  /**
   * Append an audit event. MUST be called inside a transaction. The event
   * construction is identical to `EvolutionStore.appendAudit`; only the
   * persistence differs (INSERT INTO audit vs an append-only file line).
   */
  private appendAudit(input: {
    eventType: EvolutionAuditEvent["eventType"];
    aggregateId: string;
    experimentId?: string;
    source: string;
    sourceUri?: string;
    evidenceRefs: EvidenceRef[];
    hardConstraints: string[];
    payload: Record<string, unknown>;
  }): void {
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
    this.db
      .prepare(
        "INSERT INTO audit (event_id, experiment_id, occurred_at, payload) VALUES (?, ?, ?, ?)",
      )
      .run(event.eventId, experimentId, occurredAt, stableStringify(event));

    // Mirror into the storageDomain KV seam (when provided). Best-effort
    // outbox-style side channel: the DB row is authoritative; a mirror
    // failure is logged, never fatal — same contract as the file backend.
    if (this.config.storageDomain) {
      try {
        const mirrored = this.config.storageDomain.set(
          `audit/${eventId}`,
          event,
        );
        Promise.resolve(mirrored).catch((error: unknown) => {
          console.warn(
            `[self-evolution] audit mirror failed for ${eventId}: ${(error as Error).message}`,
          );
        });
      } catch (error) {
        console.warn(
          `[self-evolution] audit mirror failed for ${eventId}: ${(error as Error).message}`,
        );
      }
    }
  }
}
