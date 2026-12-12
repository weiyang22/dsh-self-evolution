/**
 * 提案策略 Bandit（v2.4，UCB1）。
 *
 * 动机：v2.3 的提案路径是固定的（DGM 两段式 diagnose→implement，FIX 模式走
 * 定向修复）。但不同任务/工作区的最优提案方式不同：有时「先诊断再实现」
 * 有效，有时直接单段提案更省 token，有时两个优秀父代的 crossover 才是突破点。
 * 用多臂老虎机在策略之间做探索-利用权衡，比静态配置更稳。
 *
 * 设计取舍：
 *  - UCB1（Auer et al. 2002）：无状态先验、可解释、对数遗憾；对低频策略
 *    保留固有探索项，避免早期偶然失败被永久放弃；
 *  - 奖励 = 该次提案是否被接受 × quality（未接受 = 0），与档案指标同源；
 *  - 状态可序列化（写进 RsiLoopState.bandit），跨 tick 学习；
 *  - 有 rng 注入，便于测试确定性。
 */

export interface BanditArmState {
  pulls: number;
  reward: number;
}

export type BanditState = Record<string, BanditArmState>;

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

/** 记录一次策略结果（奖励 0-1）。返回新状态（不改入参）。 */
export function ucb1Update(state: BanditState, arm: string, reward: number): BanditState {
  const prev = state[arm] ?? { pulls: 0, reward: 0 };
  return {
    ...state,
    [arm]: {
      pulls: prev.pulls + 1,
      reward: prev.reward + Math.max(0, Math.min(1, reward)),
    },
  };
}

/** 供 /evolution rsi status 展示：各策略均值。 */
export function describeBandit(state: BanditState): string {
  const arms = Object.entries(state);
  if (arms.length === 0) return "no strategy data yet";
  return arms
    .sort((a, b) => b[1].pulls - a[1].pulls)
    .map(([arm, s]) => `${arm}: pulls=${s.pulls} mean=${s.pulls > 0 ? (s.reward / s.pulls).toFixed(2) : "n/a"}`)
    .join(" | ");
}
