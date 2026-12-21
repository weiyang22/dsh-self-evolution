/**
 * SqliteStore — SQLite-backed twin of EvolutionStore (v2.7.1).
 *
 * 记录构造、指纹计算与审计载荷组装统一委托给 `src/store-records.ts`，
 * 本模块专注于 SQLite 事务、WAL 并发控制与语句缓存。
 */
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { contentHash, stableStringify } from "./security.js";
import {
  assertSafeId,
  buildAuditEvent,
  buildFactRecord,
  buildModificationRecord,
  buildOutcomeRecord,
  buildSkillRecord,
  buildVariantRecord,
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
  type VariantStatusPatch,
} from "./store-records.js";
import { DEFAULT_EXPERIMENT_ID, DEFAULT_HARD_CONSTRAINTS } from "./types.js";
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

let cachedCtor: typeof DatabaseSync | undefined;
function databaseSyncCtor(): typeof DatabaseSync {
  cachedCtor ??= (
    createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite")
  ).DatabaseSync;
  return cachedCtor;
}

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

interface CachedStmt {
  all: (...args: unknown[]) => unknown[];
  get: (...args: unknown[]) => unknown;
  run: (...args: unknown[]) => unknown;
}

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
  private readonly stmtCache = new Map<string, CachedStmt>();

  constructor(rootOrConfig: string | SqliteStoreConfig = DEFAULT_CONFIG.root) {
    this.config =
      typeof rootOrConfig === "string"
        ? { ...DEFAULT_CONFIG, root: rootOrConfig }
        : { ...DEFAULT_CONFIG, ...rootOrConfig };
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

  get root(): string {
    if (this.config.root === ":memory:") return path.resolve(".");
    return path.dirname(path.resolve(this.config.root));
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

  // ─── facts ──────────────────────────────────────────────────────────

  async putFact(input: PutFactInput): Promise<EvolutionFact> {
    const { fact, audit } = buildFactRecord(input);
    this.withTransaction(() => {
      this.prepareCached(
        "INSERT OR REPLACE INTO facts (fact_id, experiment_id, created_at, payload) VALUES (?, ?, ?, ?)",
      ).run(
        fact.factId,
        fact.experimentId ?? DEFAULT_EXPERIMENT_ID,
        fact.createdAt,
        stableStringify(fact),
      );
      this.appendAudit(audit);
      this.bumpRevisionInTx();
    });
    return fact;
  }

  async getFact(factId: string): Promise<EvolutionFact | null> {
    assertSafeId(factId);
    return this.readById<EvolutionFact>("facts", "fact_id", factId);
  }

  async listFacts(options: { limit: number; experimentId?: string }): Promise<EvolutionFact[]> {
    return this.listByTable<EvolutionFact>("facts", "created_at", options.experimentId, options.limit);
  }

  // ─── skills ─────────────────────────────────────────────────────────

  async putSkill(input: PutSkillInput): Promise<EvolutionSkill> {
    const { skill, audit } = buildSkillRecord(input);
    this.withTransaction(() => {
      this.prepareCached(
        "INSERT OR REPLACE INTO skills (skill_id, experiment_id, created_at, payload) VALUES (?, ?, ?, ?)",
      ).run(
        skill.skillId,
        skill.experimentId ?? DEFAULT_EXPERIMENT_ID,
        skill.createdAt,
        stableStringify(skill),
      );
      this.appendAudit(audit);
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
      const existing = this.readById<EvolutionSkill>("skills", "skill_id", skillId);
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
      const persisted = this.updateSkillRow({
        ...existing,
        evalStatus: next,
        ...(next === "verified" ? { evaluatedAt: new Date().toISOString() } : {}),
      });
      this.appendAudit({
        eventType: "evolution.skill.evaluated",
        aggregateId: skillId,
        experimentId: persisted.experimentId,
        source: "g2-eval",
        evidenceRefs: persisted.evidenceRefs,
        hardConstraints: persisted.hardConstraints,
        payload: { from: current, to: next, skillName: persisted.name },
      });
      this.bumpRevisionInTx();
      return persisted;
    });
  }

  async reopenSkillEval(skillId: string, reason: string): Promise<EvolutionSkill> {
    assertSafeId(skillId);
    return this.withTransaction(() => {
      const existing = this.readById<EvolutionSkill>("skills", "skill_id", skillId);
      if (!existing) {
        throw new Error(`skill ${skillId} not found for eval reopen`);
      }
      const current = existing.evalStatus ?? "verified";
      if (current !== "verified") {
        throw new Error(`skill ${skillId} is ${current}; only verified can be reopened`);
      }
      const persisted = this.updateSkillRow({ ...existing, evalStatus: "pending-eval" });
      this.appendAudit({
        eventType: "evolution.skill.evaluated",
        aggregateId: skillId,
        experimentId: persisted.experimentId,
        source: "reeval-scheduler",
        evidenceRefs: persisted.evidenceRefs,
        hardConstraints: persisted.hardConstraints,
        payload: { from: current, to: "pending-eval", reason, skillName: persisted.name },
      });
      this.bumpRevisionInTx();
      return persisted;
    });
  }

  async recordSkillFollow(skillId: string, followed: boolean): Promise<EvolutionSkill> {
    assertSafeId(skillId);
    return this.withTransaction(() => {
      const existing = this.readById<EvolutionSkill>("skills", "skill_id", skillId);
      if (!existing) {
        throw new Error(`skill ${skillId} not found for follow tracking`);
      }
      const current = existing.followMisses ?? 0;
      const next = followed ? 0 : current + 1;
      if (next === current) return existing;
      const persisted = this.updateSkillRow({ ...existing, followMisses: next });
      this.bumpRevisionInTx();
      return persisted;
    });
  }

  async getSkill(skillId: string): Promise<EvolutionSkill | null> {
    assertSafeId(skillId);
    return this.readById<EvolutionSkill>("skills", "skill_id", skillId);
  }

  async listSkills(options: { limit: number; experimentId?: string }): Promise<EvolutionSkill[]> {
    return this.listByTable<EvolutionSkill>("skills", "created_at", options.experimentId, options.limit);
  }

  /** v2.7.0 SQL 下推：按 evalStatus 直接在 SQLite 侧过滤，避免全表反序列化。 */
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

  async retireSkill(skillId: string, reason: string): Promise<EvolutionSkill> {
    assertSafeId(skillId);
    return this.withTransaction(() => {
      const existing = this.readById<EvolutionSkill>("skills", "skill_id", skillId);
      if (!existing) {
        throw new Error(`skill ${skillId} not found for utility retirement`);
      }
      const current = existing.evalStatus ?? "verified";
      if (current === "tombstoned") return existing;
      const persisted = this.updateSkillRow({ ...existing, evalStatus: "tombstoned" });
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
      const existing = this.readById<EvolutionSkill>("skills", "skill_id", skillId);
      if (!existing) {
        throw new Error(`skill ${skillId} not found for utility update`);
      }
      const persisted = this.updateSkillRow({ ...existing, utility });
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
      const persisted = this.updateSkillRow({
        ...target,
        content: next.content,
        ...(next.description !== undefined ? { description: next.description } : {}),
        ...(next.source ? { source: next.source } : {}),
        ...(next.evalStatus ? { evalStatus: next.evalStatus } : {}),
      });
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

  // ─── outcomes & modifications ───────────────────────────────────────

  async putOutcome(input: PutOutcomeInput): Promise<OutcomeRecord> {
    const { outcome, audit } = buildOutcomeRecord(input);
    this.withTransaction(() => {
      this.prepareCached(
        "INSERT OR REPLACE INTO outcomes (outcome_id, experiment_id, created_at, payload) VALUES (?, ?, ?, ?)",
      ).run(
        outcome.outcomeId,
        outcome.experimentId ?? DEFAULT_EXPERIMENT_ID,
        outcome.createdAt,
        stableStringify(outcome),
      );
      this.appendAudit(audit);
    });
    return outcome;
  }

  async listOutcomes(
    options: { limit?: number; experimentId?: string } = {},
  ): Promise<OutcomeRecord[]> {
    const { limit = 100, experimentId } = options;
    return this.listByTable<OutcomeRecord>("outcomes", "created_at", experimentId, limit);
  }

  async putModification(input: PutModificationInput): Promise<EvolutionModification> {
    const { modification, audit } = buildModificationRecord(input);
    this.withTransaction(() => {
      this.prepareCached(
        "INSERT OR REPLACE INTO modifications (modification_id, experiment_id, created_at, payload) VALUES (?, ?, ?, ?)",
      ).run(
        modification.modificationId,
        modification.experimentId ?? DEFAULT_EXPERIMENT_ID,
        modification.createdAt,
        stableStringify(modification),
      );
      this.appendAudit(audit);
    });
    return modification;
  }

  async listModifications(
    options: { limit?: number; experimentId?: string } = {},
  ): Promise<EvolutionModification[]> {
    const { limit = 100, experimentId } = options;
    return this.listByTable<EvolutionModification>("modifications", "created_at", experimentId, limit);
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
    return this.listByTable<EvolutionAuditEvent>("audit", "occurred_at", experimentId, limit);
  }

  async compactAudit(): Promise<number> {
    return 0;
  }

  async pruneAudit(retentionDays: number): Promise<number> {
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) return 0;
    const cutoff = new Date(Date.now() - retentionDays * 86_400_000).toISOString();
    const res = this.prepareCached("DELETE FROM audit WHERE occurred_at < ?").run(cutoff) as {
      changes?: number | bigint;
    };
    return Number(res.changes ?? 0);
  }

  // ─── RSI archive / state / ledger ───────────────────────────────────

  async putVariant(input: PutVariantInput): Promise<EvolutionVariant> {
    const { variant, audit } = buildVariantRecord(input);
    this.withTransaction(() => {
      this.insertVariant(variant);
      this.appendAudit(audit);
    });
    return variant;
  }

  async getVariant(variantId: string): Promise<EvolutionVariant | null> {
    assertSafeId(variantId);
    return this.readById<EvolutionVariant>("variants", "variant_id", variantId);
  }

  async listVariants(options: {
    limit: number;
    experimentId?: string;
  }): Promise<EvolutionVariant[]> {
    return this.listByTable<EvolutionVariant>(
      "variants",
      "created_at",
      options.experimentId,
      options.limit,
    );
  }

  async deleteVariant(variantId: string): Promise<void> {
    assertSafeId(variantId);
    this.withTransaction(() => {
      this.prepareCached("DELETE FROM variants WHERE variant_id = ?").run(variantId);
    });
  }

  async updateVariantStatus(
    variantId: string,
    status: EvolutionVariant["status"],
    patch: VariantStatusPatch = {},
  ): Promise<EvolutionVariant> {
    assertSafeId(variantId);
    return this.withTransaction(() => {
      const existing = this.readById<EvolutionVariant>("variants", "variant_id", variantId);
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

  async getRsiState(experimentId: string = DEFAULT_EXPERIMENT_ID): Promise<RsiLoopState> {
    const rec = this.readById<RsiLoopState>("rsi_state", "experiment_id", experimentId);
    return { generation: 0, totalTicks: 0, elites: {}, ...(rec ?? {}) };
  }

  async putRsiState(
    state: RsiLoopState,
    experimentId: string = DEFAULT_EXPERIMENT_ID,
  ): Promise<void> {
    this.prepareCached(
      "INSERT OR REPLACE INTO rsi_state (experiment_id, updated_at, payload) VALUES (?, ?, ?)",
    ).run(experimentId, new Date().toISOString(), stableStringify(state));
  }

  async updateRsiState(
    experimentId: string | undefined,
    updater: (current: RsiLoopState) => RsiLoopState,
  ): Promise<RsiLoopState> {
    const scope = experimentId?.trim() || DEFAULT_EXPERIMENT_ID;
    return this.withTransaction(() => {
      const existing = this.readById<RsiLoopState>("rsi_state", "experiment_id", scope);
      const cur: RsiLoopState = { generation: 0, totalTicks: 0, elites: {}, ...(existing ?? {}) };
      const next = updater(cur);
      this.prepareCached(
        "INSERT OR REPLACE INTO rsi_state (experiment_id, updated_at, payload) VALUES (?, ?, ?)",
      ).run(scope, new Date().toISOString(), stableStringify(next));
      return next;
    });
  }

  async putRsiLedger(entry: RsiLedgerEntry): Promise<void> {
    assertSafeId(entry.id);
    this.prepareCached(
      "INSERT OR REPLACE INTO rsi_ledger (id, updated_at, payload) VALUES (?, ?, ?)",
    ).run(entry.id, entry.updatedAt, stableStringify(entry));
  }

  async getRsiLedger(id: string): Promise<RsiLedgerEntry | null> {
    assertSafeId(id);
    return this.readById<RsiLedgerEntry>("rsi_ledger", "id", id);
  }

  async putRsiQuarantine(snapshot: RsiQuarantineSnapshot): Promise<void> {
    assertSafeId(snapshot.id);
    this.prepareCached(
      "INSERT OR REPLACE INTO rsi_quarantine (id, saved_at, payload) VALUES (?, ?, ?)",
    ).run(snapshot.id, snapshot.savedAt, stableStringify(snapshot));
  }

  async putRsiRun(run: RsiRunRecord): Promise<void> {
    assertSafeId(run.runId);
    this.withTransaction(() => {
      this.prepareCached(
        "INSERT OR REPLACE INTO rsi_runs (run_id, experiment_id, started_at, payload) VALUES (?, ?, ?, ?)",
      ).run(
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
    return this.listByTable<RsiRunRecord>(
      "rsi_runs",
      "started_at",
      options.experimentId,
      options.limit,
    );
  }

  // ─── internals ──────────────────────────────────────────────────────

  private prepareCached(sql: string): CachedStmt {
    let stmt = this.stmtCache.get(sql);
    if (stmt === undefined) {
      stmt = this.db.prepare(sql) as unknown as CachedStmt;
      this.stmtCache.set(sql, stmt);
    }
    return stmt;
  }

  private createSchema(): void {
    this.db.exec(SCHEMA_SQL);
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

  private readById<T>(table: string, idColumn: string, id: string): T | null {
    const row = this.prepareCached(`SELECT payload FROM ${table} WHERE ${idColumn} = ?`).get(
      id,
    ) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as T) : null;
  }

  private listByTable<T>(
    table: string,
    orderColumn: string,
    experimentId?: string,
    limit?: number,
  ): T[] {
    const rows = this.selectPayloads(table, orderColumn, experimentId, limit);
    const out = rows.map((row) => JSON.parse(row.payload) as T);
    return limit !== undefined && limit > 0 ? out.slice(0, limit) : out;
  }

  private selectPayloads(
    table: string,
    orderColumn: string,
    experimentId?: string,
    limit?: number,
  ): { payload: string }[] {
    const hasLimit = limit !== undefined && limit > 0;
    if (experimentId !== undefined) {
      const sql = hasLimit
        ? `SELECT payload FROM ${table} WHERE experiment_id = ? ORDER BY ${orderColumn} DESC LIMIT ?`
        : `SELECT payload FROM ${table} WHERE experiment_id = ? ORDER BY ${orderColumn} DESC`;
      const stmt = this.prepareCached(sql);
      return (hasLimit ? stmt.all(experimentId, limit) : stmt.all(experimentId)) as {
        payload: string;
      }[];
    }
    const sql = hasLimit
      ? `SELECT payload FROM ${table} ORDER BY ${orderColumn} DESC LIMIT ?`
      : `SELECT payload FROM ${table} ORDER BY ${orderColumn} DESC`;
    const stmt = this.prepareCached(sql);
    return (hasLimit ? stmt.all(limit) : stmt.all()) as { payload: string }[];
  }

  private insertVariant(variant: EvolutionVariant): void {
    this.prepareCached(
      "INSERT OR REPLACE INTO variants (variant_id, experiment_id, created_at, payload) VALUES (?, ?, ?, ?)",
    ).run(
      variant.variantId,
      variant.experimentId ?? DEFAULT_EXPERIMENT_ID,
      variant.createdAt,
      stableStringify(variant),
    );
  }

  private updateSkillRow(skill: EvolutionSkill): EvolutionSkill {
    const withHash: EvolutionSkill = {
      ...skill,
      contentHash: contentHash(skillContentForHash(skill)),
    };
    this.prepareCached("UPDATE skills SET payload = ? WHERE skill_id = ?").run(
      stableStringify(withHash),
      withHash.skillId,
    );
    return withHash;
  }

  private appendAudit(input: AuditEventInput): void {
    if (!this.config.requireAudit) return;
    const event = buildAuditEvent(input);
    this.prepareCached(
      "INSERT INTO audit (event_id, experiment_id, occurred_at, payload) VALUES (?, ?, ?, ?)",
    ).run(event.eventId, event.experimentId, event.occurredAt, stableStringify(event));

    if (this.config.storageDomain) {
      try {
        const mirrored = this.config.storageDomain.set(`audit/${event.eventId}`, event);
        Promise.resolve(mirrored).catch((error: unknown) => {
          console.warn(
            `[self-evolution] audit mirror failed for ${event.eventId}: ${(error as Error).message}`,
          );
        });
      } catch (error) {
        console.warn(
          `[self-evolution] audit mirror failed for ${event.eventId}: ${(error as Error).message}`,
        );
      }
    }
  }
}
