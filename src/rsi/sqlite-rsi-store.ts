/**
 * v2.5.2 · SQLite RSI 存储适配器（WAL + busy_timeout + BEGIN IMMEDIATE 原子 RMW）。
 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { contentHash, stableStringify } from "../security.js";
import {
  DEFAULT_EXPERIMENT_ID,
  DEFAULT_HARD_CONSTRAINTS,
  SCHEMA_VERSIONS,
  type EvolutionVariant,
  type RsiLoopState,
  type RsiRunRecord,
} from "../types.js";

const EMPTY_RSI_STATE: RsiLoopState = {
  generation: 0,
  totalTicks: 0,
  elites: {},
  bandit: {},
};

export class SqliteRsiStore {
  constructor(private readonly db: DatabaseSync) {
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS variants (
        variant_id TEXT PRIMARY KEY,
        experiment_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_variants_exp_created
        ON variants (experiment_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS rsi_runs (
        run_id TEXT PRIMARY KEY,
        experiment_id TEXT NOT NULL,
        started_at TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_rsi_runs_exp_started
        ON rsi_runs (experiment_id, started_at DESC);

      CREATE TABLE IF NOT EXISTS rsi_state (
        experiment_id TEXT PRIMARY KEY,
        updated_at TEXT NOT NULL,
        payload TEXT NOT NULL
      );
    `);
  }

  private runImmediateTx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const res = fn();
      this.db.exec("COMMIT");
      return res;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // already rolled back
      }
      throw err;
    }
  }

  async putVariant(
    input: Omit<EvolutionVariant, "variantId" | "schemaVersion" | "contentHash" | "createdAt" | "hardConstraints"> & {
      variantId?: string;
      createdAt?: string;
      hardConstraints?: string[];
    },
  ): Promise<EvolutionVariant> {
    const variantId = input.variantId ?? `var_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    const experimentId = input.experimentId ?? DEFAULT_EXPERIMENT_ID;
    const createdAt = input.createdAt ?? new Date().toISOString();
    const hardConstraints = input.hardConstraints ?? [...DEFAULT_HARD_CONSTRAINTS];

    const base = {
      ...input,
      variantId,
      experimentId,
      createdAt,
      hardConstraints,
      schemaVersion: SCHEMA_VERSIONS.variant,
    };
    const record: EvolutionVariant = {
      ...base,
      contentHash: contentHash(base),
    };

    this.db
      .prepare(`INSERT OR REPLACE INTO variants (variant_id, experiment_id, created_at, payload) VALUES (?, ?, ?, ?)`)
      .run(variantId, experimentId, createdAt, stableStringify(record));
    return record;
  }

  async getVariant(variantId: string): Promise<EvolutionVariant | null> {
    const row = this.db
      .prepare(`SELECT payload FROM variants WHERE variant_id = ?`)
      .get(variantId) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as EvolutionVariant) : null;
  }

  async listVariants(options: {
    limit: number;
    experimentId?: string;
  }): Promise<EvolutionVariant[]> {
    const { limit, experimentId } = options;
    const sql = experimentId
      ? limit > 0
        ? `SELECT payload FROM variants WHERE experiment_id = ? ORDER BY created_at DESC LIMIT ?`
        : `SELECT payload FROM variants WHERE experiment_id = ? ORDER BY created_at DESC`
      : limit > 0
        ? `SELECT payload FROM variants ORDER BY created_at DESC LIMIT ?`
        : `SELECT payload FROM variants ORDER BY created_at DESC`;

    const stmt = this.db.prepare(sql);
    const rows = (
      experimentId
        ? limit > 0
          ? stmt.all(experimentId, limit)
          : stmt.all(experimentId)
        : limit > 0
          ? stmt.all(limit)
          : stmt.all()
    ) as Array<{ payload: string }>;

    return rows.map((r) => JSON.parse(r.payload) as EvolutionVariant);
  }

  async deleteVariant(variantId: string): Promise<boolean> {
    const res = this.db.prepare(`DELETE FROM variants WHERE variant_id = ?`).run(variantId);
    return Number(res.changes) > 0;
  }

  async getRsiState(experimentId: string = DEFAULT_EXPERIMENT_ID): Promise<RsiLoopState> {
    const row = this.db
      .prepare(`SELECT payload FROM rsi_state WHERE experiment_id = ?`)
      .get(experimentId) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as RsiLoopState) : { ...EMPTY_RSI_STATE };
  }

  async putRsiState(
    state: RsiLoopState,
    experimentId: string = DEFAULT_EXPERIMENT_ID,
  ): Promise<void> {
    this.db
      .prepare(`INSERT OR REPLACE INTO rsi_state (experiment_id, updated_at, payload) VALUES (?, ?, ?)`)
      .run(experimentId, new Date().toISOString(), stableStringify(state));
  }

  async updateRsiState(
    experimentId: string | undefined,
    updater: (current: RsiLoopState) => RsiLoopState,
  ): Promise<RsiLoopState> {
    const scope = experimentId?.trim() || DEFAULT_EXPERIMENT_ID;
    return this.runImmediateTx(() => {
      const row = this.db
        .prepare(`SELECT payload FROM rsi_state WHERE experiment_id = ?`)
        .get(scope) as { payload: string } | undefined;
      const cur = row ? (JSON.parse(row.payload) as RsiLoopState) : { ...EMPTY_RSI_STATE };
      const next = updater(cur);
      this.db
        .prepare(`INSERT OR REPLACE INTO rsi_state (experiment_id, updated_at, payload) VALUES (?, ?, ?)`)
        .run(scope, new Date().toISOString(), stableStringify(next));
      return next;
    });
  }

  async putRsiRun(run: RsiRunRecord): Promise<RsiRunRecord> {
    const experimentId = run.experimentId ?? DEFAULT_EXPERIMENT_ID;
    this.db
      .prepare(`INSERT OR REPLACE INTO rsi_runs (run_id, experiment_id, started_at, payload) VALUES (?, ?, ?, ?)`)
      .run(run.runId, experimentId, run.startedAt, stableStringify(run));
    return run;
  }

  async listRsiRuns(options: {
    limit: number;
    experimentId?: string;
  }): Promise<RsiRunRecord[]> {
    const { limit, experimentId } = options;
    const sql = experimentId
      ? limit > 0
        ? `SELECT payload FROM rsi_runs WHERE experiment_id = ? ORDER BY started_at DESC LIMIT ?`
        : `SELECT payload FROM rsi_runs WHERE experiment_id = ? ORDER BY started_at DESC`
      : limit > 0
        ? `SELECT payload FROM rsi_runs ORDER BY started_at DESC LIMIT ?`
        : `SELECT payload FROM rsi_runs ORDER BY started_at DESC`;
    const stmt = this.db.prepare(sql);
    const rows = (
      experimentId
        ? limit > 0
          ? stmt.all(experimentId, limit)
          : stmt.all(experimentId)
        : limit > 0
          ? stmt.all(limit)
          : stmt.all()
    ) as Array<{ payload: string }>;
    return rows.map((r) => JSON.parse(r.payload) as RsiRunRecord);
  }
}
