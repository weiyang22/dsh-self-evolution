/**
 * 提案策略 Bandit（v2.7.0：Discounted UCB + Contextual Bandit）。
 *
 * 演进说明：
 *  - v2.4：标准 UCB1（无状态先验、可解释、对数遗憾）；
 *  - v2.7.0：
 *    1. 支持非平稳环境的 **Discounted UCB**（`discount ∈ (0, 1]`，默认 `1.0` 保持完全向后兼容，
 *       设为 `0.9` 时每次更新对所有臂的 pulls/reward 施加指数衰减，快速适应代码库/评测集漂移）；
 *    2. 新增 **Contextual Bandit** 路由原语（`selectContextualStrategy` / `updateContextualBandit`），
 *       按 `(targetKind, failureClass)` 细分上下文桶，冷启动桶自动回退全局策略臂。
 */

export interface BanditArmState {
  pulls: number;
  reward: number;
}

export type BanditState = Record<string, BanditArmState>;

export interface BanditContext {
  targetKind?: string;
  failureClass?: string;
}

/** 已知策略：两段式 / 直出 / 交叉（FIX 模式仍强制走 fix，不参与 bandit）。 */
export const PROPOSAL_STRATEGIES = ["diagnose", "direct", "crossover"] as const;
export type ProposalStrategy = (typeof PROPOSAL_STRATEGIES)[number];

/** 首次 UCB1 选择：所有臂拉数为 0 时按 rng 均摊（避免固定偏好）。 */
export function ucb1Select<T extends string>(
  state: BanditState,
  arms: readonly T[],
  rng: () => number = Math.random,
  exploration = 2,
): T {
  if (arms.length === 0) throw new Error("ucb1Select: no arms");
  const total = arms.reduce((acc, a) => acc + (state[a]?.pulls ?? 0), 0);
  // 未拉过的臂优先（保证冷启动覆盖）。
  const unvisited = arms.filter((a) => (state[a]?.pulls ?? 0) === 0);
  if (unvisited.length > 0) {
    const idx = Math.floor(rng() * unvisited.length);
    return unvisited[Math.min(unvisited.length - 1, Math.max(0, idx))]!;
  }
  let bestArm = arms[0]!;
  let bestScore = -Infinity;
  for (const arm of arms) {
    const s = state[arm] ?? { pulls: 0, reward: 0 };
    const mean = s.pulls > 0 ? s.reward / s.pulls : 0;
    const bonus = Math.sqrt((exploration * Math.log(Math.max(1, total))) / s.pulls);
    const score = mean + bonus;
    if (score > bestScore) {
      bestScore = score;
      bestArm = arm;
    }
  }
  return bestArm;
}

/**
 * 记录一次策略结果（奖励 0-1），支持非平稳折扣因子 `discount ∈ (0, 1]`（默认 1 = 标准 UCB1）。
 * 返回新状态（不改入参）。
 */
export function ucb1Update(
  state: BanditState,
  arm: string,
  reward: number,
  discount = 1,
): BanditState {
  const gamma = Number.isFinite(discount) ? Math.max(0.05, Math.min(1, discount)) : 1;
  const clamped = Math.max(0, Math.min(1, reward));
  const next: BanditState = {};
  for (const [k, v] of Object.entries(state)) {
    next[k] =
      gamma < 1
        ? {
            pulls: Number((v.pulls * gamma).toFixed(6)),
            reward: Number((v.reward * gamma).toFixed(6)),
          }
        : { pulls: v.pulls, reward: v.reward };
  }
  const prev = next[arm] ?? { pulls: 0, reward: 0 };
  next[arm] = {
    pulls: Number((prev.pulls + 1).toFixed(6)),
    reward: Number((prev.reward + clamped).toFixed(6)),
  };
  return next;
}

/** 构造上下文桶键：`ctx:<targetKind>:<failureClass>::<strategy>`。 */
export function contextualArmKey(strategy: string, ctx?: BanditContext): string {
  const kind = ctx?.targetKind?.trim() || "any";
  const fail = ctx?.failureClass?.trim() || "none";
  return `ctx:${kind}:${fail}::${strategy}`;
}

/**
 * v2.7.0 Contextual Bandit 策略选择：
 * 若当前 `(targetKind, failureClass)` 上下文桶已有足够有效样本（`minContextPulls`），
 * 优先在上下文桶内执行 UCB1 选择；否则回退至全局策略臂，避免上下文稀疏导致冷启动退化。
 */
export function selectContextualStrategy<T extends string>(
  state: BanditState,
  arms: readonly T[],
  ctx?: BanditContext,
  opts: { rng?: () => number; exploration?: number; minContextPulls?: number } = {},
): T {
  const rng = opts.rng ?? Math.random;
  const exploration = opts.exploration ?? 2;
  const minContextPulls = opts.minContextPulls ?? 3;
  if (!ctx || (!ctx.targetKind && !ctx.failureClass)) {
    return ucb1Select(state, arms, rng, exploration);
  }
  const ctxState: BanditState = {};
  let totalCtxPulls = 0;
  for (const arm of arms) {
    const key = contextualArmKey(arm, ctx);
    const entry = state[key];
    if (entry) {
      ctxState[arm] = entry;
      totalCtxPulls += entry.pulls;
    }
  }
  if (totalCtxPulls >= minContextPulls) {
    return ucb1Select(ctxState, arms, rng, exploration);
  }
  return ucb1Select(state, arms, rng, exploration);
}

/**
 * 同时更新全局策略臂与上下文桶臂（支持 Discounted UCB）。
 */
export function updateContextualBandit(
  state: BanditState,
  arm: string,
  reward: number,
  ctx?: BanditContext,
  discount = 0.92,
): BanditState {
  let next = ucb1Update(state, arm, reward, discount);
  if (ctx && (ctx.targetKind || ctx.failureClass)) {
    const key = contextualArmKey(arm, ctx);
    const prev = next[key] ?? { pulls: 0, reward: 0 };
    const clamped = Math.max(0, Math.min(1, reward));
    next = {
      ...next,
      [key]: {
        pulls: Number((prev.pulls + 1).toFixed(6)),
        reward: Number((prev.reward + clamped).toFixed(6)),
      },
    };
  }
  return next;
}

/** 供 /evolution rsi status 展示：各策略均值。 */
export function describeBandit(state: BanditState): string {
  const arms = Object.entries(state).filter(([k]) => !k.startsWith("ctx:"));
  if (arms.length === 0) return "no strategy data yet";
  return arms
    .sort((a, b) => b[1].pulls - a[1].pulls)
    .map(
      ([arm, s]) =>
        `${arm}: pulls=${Number.isInteger(s.pulls) ? s.pulls : s.pulls.toFixed(1)} mean=${
          s.pulls > 0 ? (s.reward / s.pulls).toFixed(2) : "n/a"
        }`,
    )
    .join(" | ");
}
