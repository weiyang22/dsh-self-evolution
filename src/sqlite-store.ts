/**
 * SqliteStore — SQLite-backed twin of EvolutionStore (v2.6.0 · R06 变更序号 + R18 事务内版本校验).
 */
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

let cachedCtor: typeof DatabaseSync | undefined;
function databaseSyncCtor(): typeof DatabaseSync {
  cachedCtor ??= (
    createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite")
  ).DatabaseSync;
  return cachedCtor;
}

import { assertSafeId, skillContentForHash, variantPayloadForHash } from "./store.js";

// 指纹口径与文件后端完全统一（R09 同口径精神）：只覆盖不可变内容，
// 绝不包含 utility / evalStatus / evaluatedAt / followMisses 等运行时遥测。
// 遥测参与哈希会让 updateSkillUtility 改写 contentHash，并使 R18 的
// expectedContentHash 版本校验把遥测写入误判为「内容漂移」。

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
  EvolutionVariant,
  OutcomeRecord,
  RsiLoopState,
  RsiRunRecord,
  SkillEvalStatus,
  SkillUtility,
} from "./types.js";

export interface SqliteStoreConfig {
  root: string;
  requireAudit: boolean;
  storageDomain?: {
    set(key: string, value: unknown): Promise<void> | void;
  };
}

const DEFAULT_CONFIG: SqliteStoreConfig = {
  root: ".dsh/evolution/evolution.db",
  requireAudit: true,
};

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS store_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS facts (
  fact_id TEXT PRIMARY KEY,
  experiment_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_facts_experiment_created
  ON facts (experiment_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_facts_created
  ON facts (created_at DESC);

CREATE TABLE IF NOT EXISTS skills (
  skill_id TEXT PRIMARY KEY,
  experiment_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_skills_experiment_created
  ON skills (experiment_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_skills_created
  ON skills (created_at DESC);
DROP INDEX IF EXISTS idx_skills_eval_status;

CREATE TABLE IF NOT EXISTS outcomes (
  outcome_id TEXT PRIMARY KEY,
  experiment_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outcomes_experiment_created
  ON outcomes (experiment_id, created_at DESC);

CREATE TABLE IF NOT EXISTS modifications (
  modification_id TEXT PRIMARY KEY,
  experiment_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_modifications_experiment_created
  ON modifications (experiment_id, created_at DESC);

CREATE TABLE IF NOT EXISTS audit (
  event_id TEXT PRIMARY KEY,
  experiment_id TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_experiment_occurred
  ON audit (experiment_id, occurred_at DESC);

CREATE TABLE IF NOT EXISTS variants (
  variant_id TEXT PRIMARY KEY,
  experiment_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_variants_experiment_created
  ON variants (experiment_id, created_at DESC);

CREATE TABLE IF NOT EXISTS rsi_runs (
  run_id TEXT PRIMARY KEY,
  experiment_id TEXT NOT NULL,
  started_at TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rsi_runs_experiment_started
  ON rsi_runs (experiment_id, started_at DESC);

CREATE TABLE IF NOT EXISTS rsi_state (
  experiment_id TEXT PRIMARY KEY,
  updated_at TEXT NOT NULL,
  payload TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rsi_ledger (
  id TEXT PRIMARY KEY,
  updated_at TEXT NOT NULL,
  payload TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rsi_quarantine (
  id TEXT PRIMARY KEY,
  saved_at TEXT NOT NULL,
  payload TEXT NOT NULL
);
`;

export class SqliteStore {
  private readonly config: SqliteStoreConfig;
  private readonly db: DatabaseSync;
  private readonly stmtCache = new Map<string, unknown>();

  private prepareCached(sql: string): {
    all: (...args: unknown[]) => unknown[];
    get: (...args: unknown[]) => unknown;
    run: (...args: unknown[]) => unknown;
  } {
    let stmt = this.stmtCache.get(sql) as
      | {
          all: (...args: unknown[]) => unknown[];
          get: (...args: unknown[]) => unknown;
          run: (...args: unknown[]) => unknown;
        }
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
      mkdirSync(path.dirname(file), { recursive: true });
    }
    this.db = new (databaseSyncCtor())(isMemory ? ":memory:" : file);
    if (!isMemory) {
      this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    }
    this.createSchema();
  }

  async init(): Promise<void> {
    this.createSchema();
  }

  close(): void {
    this.db.close();
  }

  /** R06：返回跨进程可见的单调写入版本号，供常驻 DSH 刷新 Recall 索引。 */
  async getRevision(): Promise<string> {
    const row = this.prepareCached("SELECT value FROM store_meta WHERE key = 'revision'").get() as
      | { value: string }
      | undefined;
    return row?.value ?? "0";
  }

  private bumpRevisionInTx(): void {
    const row = this.prepareCached("SELECT value FROM store_meta WHERE key = 'revision'").get() as
      | { value: string }
      | undefined;
    const next = (Number.parseInt(row?.value ?? "0", 10) || 0) + 1;
    this.prepareCached(
      "INSERT OR REPLACE INTO store_meta (key, value) VALUES ('revision', ?)",
    ).run(String(next));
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
      this.bumpRevisionInTx();
    });
    return fact;
  }

  async getFact(factId: string): Promise<EvolutionFact | null> {
    assertSafeId(factId);
    return this.readFact(factId);
  }

  async listFacts(options: { limit: number; experimentId?: string }): Promise<EvolutionFact[]> {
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
      throw new Error("skill promotion requires at least one sourceFactIds (provenance)");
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
      // 与文件后端同口径：新建技能只按不可变内容指纹计算，`evalStatus` 不参与。
      contentHash: contentHash(skillContentForHash(payload)),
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
      this.bumpRevisionInTx();
    });
    return skill;
  }

  async updateSkillEvalStatus(
    skillId: string,
    next: "verified" | "tombstoned",
    expectedContentHash?: string,
  ): Promise<EvolutionSkill> {
    assertSafeId(skillId);
    return this.withTransaction(() => {
      const existing = this.readSkill(skillId);
      if (!existing) {
        throw new Error(`skill ${skillId} not found for eval transition`);
      }
      // R18：事务内比较不可变版本，防止旧评测误标新内容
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
      const updated: EvolutionSkill = {
        ...existing,
        evalStatus: next,
        ...(next === "verified" ? { evaluatedAt: new Date().toISOString() } : {}),
      };
      const persisted = this.updateSkillRow(updated);
      this.appendAudit({
        eventType: "evolution.skill.evaluated",
        aggregateId: skillId,
        experimentId: persisted.experimentId,
        source: "g2-eval",
        evidenceRefs: persisted.evidenceRefs,
        hardConstraints: persisted.hardConstraints,
        payload: {
          from: current,
          to: next,
          skillName: persisted.name,
        },
      });
      this.bumpRevisionInTx();
      return persisted;
    });
  }

  async reopenSkillEval(skillId: string, reason: string): Promise<EvolutionSkill> {
    assertSafeId(skillId);
    return this.withTransaction(() => {
      const existing = this.readSkill(skillId);
      if (!existing) {
        throw new Error(`skill ${skillId} not found for eval reopen`);
      }
      const current = existing.evalStatus ?? "verified";
      if (current !== "verified") {
        throw new Error(`skill ${skillId} is ${current}; only verified can be reopened`);
      }
      const persisted = this.updateSkillRow({
        ...existing,
        evalStatus: "pending-eval",
      });
      this.appendAudit({
        eventType: "evolution.skill.evaluated",
        aggregateId: skillId,
        experimentId: persisted.experimentId,
        source: "reeval-scheduler",
        evidenceRefs: persisted.evidenceRefs,
        hardConstraints: persisted.hardConstraints,
        payload: {
          from: current,
          to: "pending-eval",
          reason,
          skillName: persisted.name,
        },
      });
      this.bumpRevisionInTx();
      return persisted;
    });
  }

  async recordSkillFollow(skillId: string, followed: boolean): Promise<EvolutionSkill> {
    assertSafeId(skillId);
    return this.withTransaction(() => {
      const existing = this.readSkill(skillId);
      if (!existing) {
        throw new Error(`skill ${skillId} not found for follow tracking`);
      }
      const current = existing.followMisses ?? 0;
      const next = followed ? 0 : current + 1;
      if (next === current) return existing;
      const persisted = this.updateSkillRow({
        ...existing,
        followMisses: next,
      });
      this.bumpRevisionInTx();
      return persisted;
    });
  }

  async getSkill(skillId: string): Promise<EvolutionSkill | null> {
    assertSafeId(skillId);
    return this.readSkill(skillId);
  }

  async listSkills(options: { limit: number; experimentId?: string }): Promise<EvolutionSkill[]> {
    const { limit, experimentId } = options;
    const rows = this.selectPayloads("skills", "created_at", experimentId, limit);
    const out = rows.map((row) => JSON.parse(row.payload) as EvolutionSkill);
    return limit > 0 ? out.slice(0, limit) : out;
  }

  /**
   * v2.7.0 SQL 下推：按 evalStatus 直接在 SQLite 侧过滤，
   * 避免启动期 tombstoned 对账等场景全表反序列化全部 skills。
   */
  async listSkillsByStatus(
    status: SkillEvalStatus,
    experimentId?: string,
  ): Promise<EvolutionSkill[]> {
    const sql =
      experimentId !== undefined
        ? "SELECT payload FROM skills WHERE experiment_id = ? AND COALESCE(json_extract(payload, '$.evalStatus'), 'verified') = ? ORDER BY created_at DESC"
        : "SELECT payload FROM skills WHERE COALESCE(json_extract(payload, '$.evalStatus'), 'verified') = ? ORDER BY created_at DESC";
    const stmt = this.prepareCached(sql);
    const rows = (
      experimentId !== undefined ? stmt.all(experimentId, status) : stmt.all(status)
    ) as { payload: string }[];
    return rows.map((row) => JSON.parse(row.payload) as EvolutionSkill);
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

  async listOutcomes(
    options: { limit?: number; experimentId?: string } = {},
  ): Promise<OutcomeRecord[]> {
    const { limit = 100, experimentId } = options;
    const rows = this.selectPayloads("outcomes", "created_at", experimentId);
    const out = rows.map((row) => JSON.parse(row.payload) as OutcomeRecord);
    return limit > 0 ? out.slice(0, limit) : out;
  }

  async retireSkill(skillId: string, reason: string): Promise<EvolutionSkill> {
    assertSafeId(skillId);
    return this.withTransaction(() => {
      const existing = this.readSkill(skillId);
      if (!existing) {
        throw new Error(`skill ${skillId} not found for utility retirement`);
      }
      const current = existing.evalStatus ?? "verified";
      if (current === "tombstoned") return existing;
      const persisted = this.updateSkillRow({
        ...existing,
        evalStatus: "tombstoned",
      });
      this.appendAudit({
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
      });
      this.bumpRevisionInTx();
      return persisted;
    });
  }

  async updateSkillUtility(skillId: string, utility: SkillUtility): Promise<EvolutionSkill> {
    assertSafeId(skillId);
    return this.withTransaction(() => {
      const existing = this.readSkill(skillId);
      if (!existing) {
        throw new Error(`skill ${skillId} not found for utility update`);
      }
      const persisted = this.updateSkillRow({
        ...existing,
        utility,
      });
      this.appendAudit({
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
      });
      this.bumpRevisionInTx();
      return persisted;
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
    const out = rows.map((row) => JSON.parse(row.payload) as EvolutionModification);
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
    const rows = this.selectPayloads("audit", "occurred_at", experimentId, limit);
    return rows.map((row) => JSON.parse(row.payload) as EvolutionAuditEvent);
  }

  async compactAudit(): Promise<number> {
    return 0;
  }

  async pruneAudit(retentionDays: number): Promise<number> {
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) return 0;
    const cutoff = new Date(Date.now() - retentionDays * 86_400_000).toISOString();
    const stmt = this.prepareCached("DELETE FROM audit WHERE occurred_at < ?");
    const res = stmt.run(cutoff) as { changes?: number | bigint };
    return Number(res.changes ?? 0);
  }

  // ─── RSI archive / state / ledger ───────────────────────────────────

  get root(): string {
    if (this.config.root === ":memory:") return path.resolve(".");
    return path.dirname(path.resolve(this.config.root));
  }

  async putVariant(input: {
    parentId?: string;
    generation: number;
    kind: EvolutionVariant["kind"];
    target: EvolutionVariant["target"];
    payload: string;
    changesDescription: string;
    metrics: EvolutionVariant["metrics"];
    status: EvolutionVariant["status"];
    islandId: number;
    featureCell: string;
    evalReport: EvolutionVariant["evalReport"];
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
    this.withTransaction(() => {
      this.insertVariant(rec);
      this.appendAudit({
        eventType:
          input.status === "rejected"
            ? "evolution.variant.rejected"
            : "evolution.variant.recorded",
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
    });
    return rec;
  }

  async getVariant(variantId: string): Promise<EvolutionVariant | null> {
    assertSafeId(variantId);
    return this.readVariant(variantId);
  }

  async listVariants(options: {
    limit: number;
    experimentId?: string;
  }): Promise<EvolutionVariant[]> {
    const rows = this.selectPayloads(
      "variants",
      "created_at",
      options.experimentId,
      options.limit,
    );
    return rows.map((row) => JSON.parse(row.payload) as EvolutionVariant);
  }

  async deleteVariant(variantId: string): Promise<void> {
    assertSafeId(variantId);
    this.withTransaction(() => {
      this.db.prepare("DELETE FROM variants WHERE variant_id = ?").run(variantId);
    });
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
    return this.withTransaction(() => {
      const existing = this.readVariant(variantId);
      if (!existing) throw new Error(`variant ${variantId} not found`);
      const updated: EvolutionVariant = { ...existing, ...patch, status };
      updated.contentHash = contentHash(variantPayloadForHash(updated));
      this.insertVariant(updated);
      this.appendAudit({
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
    return this.withTransaction(() => {
      const rows = this.selectPayloads("skills", "created_at", next.experimentId);
      const target = rows
        .map((row) => JSON.parse(row.payload) as EvolutionSkill)
        .find((skill) => skill.name === name);
      if (!target) throw new Error(`skill not found for rsi apply: ${name}`);
      const updated: EvolutionSkill = {
        ...target,
        content: next.content,
        ...(next.description !== undefined ? { description: next.description } : {}),
        ...(next.source ? { source: next.source } : {}),
        ...(next.evalStatus ? { evalStatus: next.evalStatus } : {}),
      };
      const persisted = this.updateSkillRow(updated);
      this.appendAudit({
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
      });
      this.bumpRevisionInTx();
      return persisted;
    });
  }

  async getRsiState(experimentId: string = DEFAULT_EXPERIMENT_ID): Promise<RsiLoopState> {
    const row = this.db
      .prepare("SELECT payload FROM rsi_state WHERE experiment_id = ?")
      .get(experimentId) as { payload: string } | undefined;
    const rec = row ? (JSON.parse(row.payload) as RsiLoopState) : null;
    return { generation: 0, totalTicks: 0, elites: {}, ...(rec ?? {}) };
  }

  async putRsiState(
    state: RsiLoopState,
    experimentId: string = DEFAULT_EXPERIMENT_ID,
  ): Promise<void> {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO rsi_state (experiment_id, updated_at, payload) VALUES (?, ?, ?)",
      )
      .run(experimentId, new Date().toISOString(), stableStringify(state));
  }

  async updateRsiState(
    experimentId: string | undefined,
    updater: (current: RsiLoopState) => RsiLoopState,
  ): Promise<RsiLoopState> {
    const scope = experimentId?.trim() || DEFAULT_EXPERIMENT_ID;
    return this.withTransaction(() => {
      const row = this.db
        .prepare("SELECT payload FROM rsi_state WHERE experiment_id = ?")
        .get(scope) as { payload: string } | undefined;
      const cur: RsiLoopState = {
        generation: 0,
        totalTicks: 0,
        elites: {},
        ...(row ? (JSON.parse(row.payload) as RsiLoopState) : {}),
      };
      const next = updater(cur);
      this.db
        .prepare(
          "INSERT OR REPLACE INTO rsi_state (experiment_id, updated_at, payload) VALUES (?, ?, ?)",
        )
        .run(scope, new Date().toISOString(), stableStringify(next));
      return next;
    });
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
    this.db
      .prepare(
        "INSERT OR REPLACE INTO rsi_ledger (id, updated_at, payload) VALUES (?, ?, ?)",
      )
      .run(entry.id, entry.updatedAt, stableStringify(entry));
  }

  async getRsiLedger(id: string): Promise<{
    id: string;
    action: "apply-skill" | "rollback-skill";
    target: string;
    variantId: string;
    status: "pending" | "done" | "aborted" | "rolled-back";
    detail?: string;
    updatedAt: string;
  } | null> {
    assertSafeId(id);
    const row = this.db
      .prepare("SELECT payload FROM rsi_ledger WHERE id = ?")
      .get(id) as { payload: string } | undefined;
    return row
      ? (JSON.parse(row.payload) as {
          id: string;
          action: "apply-skill" | "rollback-skill";
          target: string;
          variantId: string;
          status: "pending" | "done" | "aborted" | "rolled-back";
          detail?: string;
          updatedAt: string;
        })
      : null;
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
    this.db
      .prepare(
        "INSERT OR REPLACE INTO rsi_quarantine (id, saved_at, payload) VALUES (?, ?, ?)",
      )
      .run(snapshot.id, snapshot.savedAt, stableStringify(snapshot));
  }

  async putRsiRun(run: RsiRunRecord): Promise<void> {
    assertSafeId(run.runId);
    this.withTransaction(() => {
      this.db
        .prepare(
          "INSERT OR REPLACE INTO rsi_runs (run_id, experiment_id, started_at, payload) VALUES (?, ?, ?, ?)",
        )
        .run(
          run.runId,
          run.experimentId ?? DEFAULT_EXPERIMENT_ID,
          run.startedAt,
          stableStringify(run),
        );
      this.appendAudit({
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
    });
  }

  async listRsiRuns(options: {
    limit: number;
    experimentId?: string;
  }): Promise<RsiRunRecord[]> {
    const rows = this.selectPayloads(
      "rsi_runs",
      "started_at",
      options.experimentId,
      options.limit,
    );
    return rows.map((row) => JSON.parse(row.payload) as RsiRunRecord);
  }

  // ─── internals ──────────────────────────────────────────────────────

  private createSchema(): void {
    this.db.exec(SCHEMA_SQL);
  }

  private withTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // already rolled back
      }
      throw err;
    }
  }

  private selectPayloads(
    table: string,
    orderColumn: string,
    experimentId?: string,
    limit?: number,
  ): { payload: string }[] {
    if (experimentId !== undefined) {
      const sql =
        limit !== undefined && limit > 0
          ? `SELECT payload FROM ${table} WHERE experiment_id = ? ORDER BY ${orderColumn} DESC LIMIT ?`
          : `SELECT payload FROM ${table} WHERE experiment_id = ? ORDER BY ${orderColumn} DESC`;
      const stmt = this.prepareCached(sql);
      return (
        limit !== undefined && limit > 0 ? stmt.all(experimentId, limit) : stmt.all(experimentId)
      ) as { payload: string }[];
    }
    const sql =
      limit !== undefined && limit > 0
        ? `SELECT payload FROM ${table} ORDER BY ${orderColumn} DESC LIMIT ?`
        : `SELECT payload FROM ${table} ORDER BY ${orderColumn} DESC`;
    const stmt = this.prepareCached(sql);
    return (limit !== undefined && limit > 0 ? stmt.all(limit) : stmt.all()) as {
      payload: string;
    }[];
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

  private readVariant(variantId: string): EvolutionVariant | null {
    const row = this.db
      .prepare("SELECT payload FROM variants WHERE variant_id = ?")
      .get(variantId) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as EvolutionVariant) : null;
  }

  private insertVariant(variant: EvolutionVariant): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO variants (variant_id, experiment_id, created_at, payload) VALUES (?, ?, ?, ?)",
      )
      .run(
        variant.variantId,
        variant.experimentId ?? DEFAULT_EXPERIMENT_ID,
        variant.createdAt,
        stableStringify(variant),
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

  private updateSkillRow(skill: EvolutionSkill): EvolutionSkill {
    const withHash: EvolutionSkill = {
      ...skill,
      contentHash: contentHash(skillContentForHash(skill)),
    };
    this.db
      .prepare("UPDATE skills SET payload = ? WHERE skill_id = ?")
      .run(stableStringify(withHash), withHash.skillId);
    return withHash;
  }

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

    if (this.config.storageDomain) {
      try {
        const mirrored = this.config.storageDomain.set(`audit/${eventId}`, event);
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
