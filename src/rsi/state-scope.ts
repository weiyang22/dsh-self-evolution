/**
 * v2.5.2 · 工作区作用域、跨进程原子锁状态存储与安全 Bandit 原语。
 */
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  PROPOSAL_STRATEGIES,
  ucb1Update,
  updateContextualBandit,
  type BanditContext,
  type BanditState,
  type ProposalStrategy,
} from "./bandit.js";
import { sanitizeScopeDirName } from "../g2-provider.js";
import { withFileLock, type FileLockOptions } from "../file-lock.js";
import { stableStringify } from "../security.js";
import type { RsiLoopState } from "../types.js";

const VALID_STRATEGIES = new Set<string>(PROPOSAL_STRATEGIES);

export function sanitizeScopeSegment(experimentId: string): string {
  return sanitizeScopeDirName(experimentId);
}

export function assertRsiStoreSupported(store: Record<string, unknown>): void {
  const required = [
    "putVariant",
    "getVariant",
    "listVariants",
    "getRsiState",
    "putRsiState",
    "putRsiRun",
    "listRsiRuns",
  ];
  const missing = required.filter((m) => typeof store[m] !== "function");
  if (missing.length > 0) {
    throw new Error(
      `RSI loop requires a store implementing [${missing.join(", ")}]. ` +
        `Wire SqliteRsiStore into SqliteStore or set storageBackend: "file" when rsiEnabled: true.`,
    );
  }
}

export function rsiStateFilename(experimentId?: string): string {
  const trimmed = experimentId?.trim();
  if (!trimmed || trimmed === "default") return "state.json";
  return `state-${sanitizeScopeDirName(trimmed)}.json`;
}

export function updateBanditSafe(
  state: BanditState,
  strategy: ProposalStrategy | "fix" | string,
  reward: number,
  options?: { discount?: number; context?: BanditContext },
): BanditState {
  if (!VALID_STRATEGIES.has(strategy)) {
    return state;
  }
  const safeReward = Number.isFinite(reward) ? Math.max(0, Math.min(1, reward)) : 0;
  if (options?.context) {
    return updateContextualBandit(
      state,
      strategy,
      safeReward,
      options.context,
      options.discount ?? 0.92,
    );
  }
  return ucb1Update(state, strategy, safeReward, options?.discount ?? 1);
}

function normalizeState(parsed: Partial<RsiLoopState>): RsiLoopState {
  return {
    generation:
      typeof parsed.generation === "number" && Number.isFinite(parsed.generation)
        ? parsed.generation
        : 0,
    totalTicks:
      typeof parsed.totalTicks === "number" && Number.isFinite(parsed.totalTicks)
        ? parsed.totalTicks
        : 0,
    ...(parsed.lastTickAt ? { lastTickAt: parsed.lastTickAt } : {}),
    ...(parsed.bestVariantId ? { bestVariantId: parsed.bestVariantId } : {}),
    ...(typeof parsed.bestQuality === "number" && Number.isFinite(parsed.bestQuality)
      ? { bestQuality: parsed.bestQuality }
      : {}),
    elites: parsed.elites ?? {},
    bandit: parsed.bandit ?? {},
  };
}

function emptyState(): RsiLoopState {
  return { generation: 0, totalTicks: 0, elites: {}, bandit: {} };
}

export class ScopedRsiStateStore {
  constructor(private readonly rsiDir: string) {}

  filePath(experimentId?: string): string {
    return path.join(this.rsiDir, rsiStateFilename(experimentId));
  }

  private async readUnlocked(file: string, quarantineCorrupt: boolean): Promise<RsiLoopState> {
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return emptyState();
      throw err;
    }
    try {
      return normalizeState(JSON.parse(raw) as Partial<RsiLoopState>);
    } catch {
      if (quarantineCorrupt) {
        await rename(file, `${file}.corrupt-${Date.now()}`).catch(() => undefined);
      }
      return emptyState();
    }
  }

  private async writeUnlocked(file: string, state: RsiLoopState): Promise<void> {
    await mkdir(this.rsiDir, { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
    try {
      await writeFile(tmp, stableStringify(state), "utf8");
      await rename(tmp, file);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  async get(experimentId?: string): Promise<RsiLoopState> {
    return this.readUnlocked(this.filePath(experimentId), false);
  }

  async put(
    state: RsiLoopState,
    experimentId?: string,
    lockOptions?: FileLockOptions,
  ): Promise<void> {
    const file = this.filePath(experimentId);
    await withFileLock(
      `${file}.lock`,
      async () => {
        await this.writeUnlocked(file, state);
      },
      lockOptions,
    );
  }

  async update(
    experimentId: string | undefined,
    updater: (current: RsiLoopState) => Promise<RsiLoopState> | RsiLoopState,
    lockOptions?: FileLockOptions,
  ): Promise<RsiLoopState> {
    const file = this.filePath(experimentId);
    return withFileLock(
      `${file}.lock`,
      async () => {
        const current = await this.readUnlocked(file, true);
        const next = await updater(current);
        await this.writeUnlocked(file, next);
        return next;
      },
      lockOptions,
    );
  }
}
