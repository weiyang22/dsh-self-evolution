/**
 * v2.5.2 · 函数式按工作区隔离 RSI 状态辅助层（委托给统一 `ScopedRsiStateStore`）。
 */
import path from "node:path";
import type { FileLockOptions } from "../file-lock.js";
import type { RsiLoopState } from "../types.js";
import { ScopedRsiStateStore, rsiStateFilename } from "./state-scope.js";

export function createEmptyRsiState(): RsiLoopState {
  return { generation: 0, totalTicks: 0, elites: {}, bandit: {} };
}

export function resolveScopedRsiStatePath(
  storageRoot: string,
  experimentId?: string,
): string {
  return path.join(storageRoot, "rsi", rsiStateFilename(experimentId));
}

export async function readScopedRsiState(
  storageRoot: string,
  experimentId?: string,
): Promise<RsiLoopState> {
  return new ScopedRsiStateStore(path.join(storageRoot, "rsi")).get(experimentId);
}

export async function writeScopedRsiState(
  storageRoot: string,
  state: RsiLoopState,
  experimentId?: string,
  lockOptions?: FileLockOptions,
): Promise<RsiLoopState> {
  await new ScopedRsiStateStore(path.join(storageRoot, "rsi")).put(
    state,
    experimentId,
    lockOptions,
  );
  return state;
}

export async function updateScopedRsiState(
  storageRoot: string,
  experimentId: string | undefined,
  updater: (current: RsiLoopState) => Promise<RsiLoopState> | RsiLoopState,
  lockOptions?: FileLockOptions,
): Promise<RsiLoopState> {
  return new ScopedRsiStateStore(path.join(storageRoot, "rsi")).update(
    experimentId,
    updater,
    lockOptions,
  );
}
