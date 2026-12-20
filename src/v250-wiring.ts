/**
 * v2.6.0 · 统一接线适配层（幂等预算门禁 + 单调状态合并 + 作用域状态载荷）。
 */
import type { EvolutionVariant, RsiLoopState, RsiRunRecord } from "./types.js";
import type { ProposalStrategy } from "./rsi/bandit.js";
import { updateBanditSafe } from "./rsi/state-scope.js";
import { PersistentBudgetGuard, type BudgetCheckResult } from "./rsi/budget-ledger.js";

export interface AutonomousCallGate {
  check: BudgetCheckResult;
  commitUsage: (usage: {
    inputTokens?: number;
    outputTokens?: number;
    inputText?: string;
    outputText?: string;
    actualCostUsd?: number;
  }) => Promise<void>;
  release: () => Promise<void>;
}

export async function guardAutonomousLlmCall(
  guard: PersistentBudgetGuard,
  source: "reflector" | "g2-judge" | "rsi-proposer" | "rsi-evaluator",
  estimatedNextUsd = 0.005,
): Promise<AutonomousCallGate> {
  const check = await guard.tryReserve(source, estimatedNextUsd);
  const resId = check.reservationId;
  let settled = false;
  return {
    check,
    commitUsage: async (usage) => {
      if (settled) return;
      settled = true;
      if (resId) {
        await guard.commitReservation(resId, { source, ...usage });
      } else {
        await guard.recordUsage({ source, ...usage });
      }
    },
    release: async () => {
      if (settled) return;
      settled = true;
      if (resId) {
        await guard.releaseReservation(resId);
      }
    },
  };
}

export function computeNextRsiState(input: {
  prevState: RsiLoopState;
  strategy: ProposalStrategy | "fix" | string;
  archivedThisTick: readonly EvolutionVariant[];
  allScopedVariants: readonly EvolutionVariant[];
  elites: Record<string, string>;
  bestPassed?: EvolutionVariant;
  nowIso?: string;
}): RsiLoopState {
  const tickReward = Math.max(
    0,
    ...input.archivedThisTick.map((v) => (v.evalReport.passed ? v.metrics.quality : 0)),
  );
  const banditNext = updateBanditSafe(input.prevState.bandit ?? {}, input.strategy, tickReward);

  const scopedMap = new Map(input.allScopedVariants.map((v) => [v.variantId, v]));
  const prevBestStillInScope =
    input.prevState.bestVariantId !== undefined && scopedMap.has(input.prevState.bestVariantId);

  const prevBestQuality =
    prevBestStillInScope && typeof input.prevState.bestQuality === "number"
      ? input.prevState.bestQuality
      : prevBestStillInScope
        ? scopedMap.get(input.prevState.bestVariantId!)?.metrics.quality
        : undefined;

  let nextBestId: string | undefined;
  let nextBestQuality: number | undefined;

  if (input.bestPassed && scopedMap.has(input.bestPassed.variantId)) {
    if (prevBestQuality === undefined || input.bestPassed.metrics.quality >= prevBestQuality) {
      nextBestId = input.bestPassed.variantId;
      nextBestQuality = input.bestPassed.metrics.quality;
    } else {
      nextBestId = input.prevState.bestVariantId;
      nextBestQuality = prevBestQuality;
    }
  } else if (prevBestStillInScope) {
    nextBestId = input.prevState.bestVariantId;
    nextBestQuality = prevBestQuality;
  }

  return {
    generation: input.prevState.generation + 1,
    totalTicks: input.prevState.totalTicks + 1,
    lastTickAt: input.nowIso ?? new Date().toISOString(),
    elites: input.elites,
    bandit: banditNext,
    ...(nextBestId !== undefined ? { bestVariantId: nextBestId } : {}),
    ...(nextBestQuality !== undefined ? { bestQuality: nextBestQuality } : {}),
  };
}

export function buildScopedRsiStatusPayload(input: {
  experimentId?: string;
  state: RsiLoopState;
  recentRuns: readonly RsiRunRecord[];
  variantCount: number;
}): {
  experimentId: string;
  generation: number;
  totalTicks: number;
  lastTickAt?: string;
  bestVariantId?: string;
  bestQuality?: number;
  eliteCellCount: number;
  variantCount: number;
  bandit: RsiLoopState["bandit"];
  recentRuns: readonly RsiRunRecord[];
} {
  return {
    experimentId: input.experimentId?.trim() || "default",
    generation: input.state.generation,
    totalTicks: input.state.totalTicks,
    ...(input.state.lastTickAt ? { lastTickAt: input.state.lastTickAt } : {}),
    ...(input.state.bestVariantId ? { bestVariantId: input.state.bestVariantId } : {}),
    ...(typeof input.state.bestQuality === "number" ? { bestQuality: input.state.bestQuality } : {}),
    eliteCellCount: Object.keys(input.state.elites ?? {}).length,
    variantCount: input.variantCount,
    bandit: input.state.bandit ?? {},
    recentRuns: input.recentRuns,
  };
}
