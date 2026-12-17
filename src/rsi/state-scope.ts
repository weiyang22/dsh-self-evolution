/**
 * v2.4.2 · 修复 Bugs #1, #2, #3, #7 的可复用核心原语：
 * - `assertRsiStoreSupported(store)`：启动期校验 store 是否实现 RSI 接口
 * - `rsiStateFilename(experimentId)`：按工作区生成跨平台安全的独立 RSI state 文件名
 * - `ScopedRsiStateStore`：结合 `withFileLock` 实现跨进程安全、按工作区隔离的 `rsi/state-<scope>.json` 读写
 * - `updateBanditSafe(state, strategy, reward)`：FIX 模式绝不污染 UCB1 bandit
 */
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { PROPOSAL_STRATEGIES, ucb1Update, type BanditState, type ProposalStrategy } from "./bandit.js";
import { sanitizeScopeDirName } from "../g2-provider.js";
import { withFileLock } from "../file-lock.js";
import { stableStringify } from "../security.js";
import type { RsiLoopState } from "../types.js";

const VALID_STRATEGIES = new Set<string>(PROPOSAL_STRATEGIES);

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
  if (!experimentId || experimentId === "default") return "state.json";
  return `state-${sanitizeScopeDirName(experimentId)}.json`;
}

export function updateBanditSafe(
  state: BanditState,
  strategy: ProposalStrategy | "fix" | string,
  reward: number,
): BanditState {
  if (!VALID_STRATEGIES.has(strategy)) {
    return state;
  }
  return ucb1Update(state, strategy, reward);
}

/**
 * 跨进程安全、按工作区隔离的 RSI 状态文件读写器（替代全局单文件 `rsi/state.json`）。
 */
export class ScopedRsiStateStore {
  constructor(private readonly rsiDir: string) {}

  filePath(experimentId?: string): string {
    return path.join(this.rsiDir, rsiStateFilename(experimentId));
  }

  async get(experimentId?: string): Promise<RsiLoopState> {
    const file = this.filePath(experimentId);
    try {
      const raw = await readFile(file, "utf8");
      return JSON.parse(raw) as RsiLoopState;
    } catch {
      return { generation: 0, totalTicks: 0 };
    }
  }

  async put(state: RsiLoopState, experimentId?: string): Promise<void> {
    const file = this.filePath(experimentId);
    await mkdir(this.rsiDir, { recursive: true });
    await withFileLock(`${file}.lock`, async () => {
      const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
      try {
        await writeFile(tmp, stableStringify(state), "utf8");
        await rename(tmp, file);
      } catch (err) {
        await rm(tmp, { force: true }).catch(() => undefined);
        throw err;
      }
    });
  }
}
