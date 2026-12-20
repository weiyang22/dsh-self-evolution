/**
 * G2 eval gate — v2.1 S3 异步三态评测核心。
 *
 * 决策 3（用户已确认）：G2 异步化。promote 即写入 skill（状态
 * `pending-eval`），后台 subagent 评测（10 任务对 × 注入/无注入）完成后
 * 翻 `verified` 或 `tombstoned` + 通知。召回/注入层只读 `verified`。
 *
 * 本模块只含**纯判定逻辑**（可单测、不依赖 subagent/LLM）：
 *   - `decideVerdict`：根据注入版 vs 无注入版的评测结果判定 verified/tombstoned
 *   - `isSkillVisible`：召回/注入过滤器的单一实现（E4 承诺的「single
 *     implementation, referenced twice」——recall 与 inject 共用此函数）
 *
 * 评测 runner（实际调 subagent 的部分）在 index.ts 中作为异步后台任务
 * 入队，本模块不涉及调度，保证判定可复现、可测试。
 *
 * 判定规格（v2.1 §3.3 + v0.2.1 修正）：
 *   无回归 且 至少一对严格改进 → verified
 *   有回归 / 全部持平 / 无结果 → tombstoned（fail-closed）
 */
import type { EvolutionSkill, SkillEvalStatus } from "./types.js";

export interface EvalResult {
  /** 任务对 id（对应评测集 tasks.v1.jsonl 的 id，如 W1）。 */
  taskId: string;
  /** 注入版回答质量分（0-1，越高越好）。 */
  injectedScore: number;
  /** 无注入版（基线）回答质量分（0-1）。 */
  baselineScore: number;
}

export type SkillVerdict = "verified" | "tombstoned";

export interface VerdictReport {
  verdict: SkillVerdict;
  /** 逐任务对明细。 */
  results: EvalResult[];
  /** 有回归（注入版 < 基线）的任务对数。 */
  regressions: number;
  /** 注入版 >= 基线的任务对数。 */
  improvementsOrParity: number;
  /** 注入版严格优于基线（injected > baseline + ε）的任务对数。 */
  improvements: number;
  /** 判定依据一句话。 */
  reason: string;
}

export interface VerdictOptions {
  /**
   * true：任何一对回归即 tombstoned；false：回归占比 >50% 才 tombstoned。
   * 默认 true。
   */
  requireAllNonRegressive?: boolean;
  /**
   * true：至少一对严格改进（injected > baseline）才 verified，全部持平
   * 视为「注入无增量价值」→ tombstoned。默认 true（v0.2.1：修掉
   * 「0 分对 0 分基线也算无回归」的漏洞——旧规则下从不命中的 skill
   * 也能因全对持平而通过）。
   */
  requireImprovement?: boolean;
  /**
   * v2.7.0：最小效应量容差（默认 0，向后兼容）。
   * 在非确定性 LLM Judge 场景下（如设为 0.05），`[-minEffectSize, +minEffectSize]`
   * 区间内的微小采样抖动视为持平，既避免单题 -0.05 误杀有效技能，也要求严格改进
   * 超过噪声阈值。
   */
  minEffectSize?: number;
}

const EPSILON = 1e-9;

/**
 * 判定技能评测结果。规格：无回归（injected >= baseline - minEffectSize - ε）
 * 且至少一对严格改进（injected > baseline + minEffectSize + ε）→ verified；
 * 否则 tombstoned；空结果 fail-closed。
 *
 * 第二参数向后兼容：传 boolean 等价于 { requireAllNonRegressive: bool }。
 */
export function decideVerdict(
  results: EvalResult[],
  options: VerdictOptions | boolean = {},
): VerdictReport {
  const opts: VerdictOptions =
    typeof options === "boolean"
      ? { requireAllNonRegressive: options }
      : options;
  const requireAllNonRegressive = opts.requireAllNonRegressive ?? true;
  const requireImprovement = opts.requireImprovement ?? true;
  const effectMargin = Math.max(0, opts.minEffectSize ?? 0);
  const regressions = results.filter(
    (r) => r.injectedScore < r.baselineScore - effectMargin - EPSILON,
  );
  const improvementsOrParity = results.filter(
    (r) => r.injectedScore >= r.baselineScore - effectMargin - EPSILON,
  );
  const improvements = results.filter(
    (r) => r.injectedScore > r.baselineScore + effectMargin + EPSILON,
  );
  const regressive = requireAllNonRegressive
    ? regressions.length > 0
    : regressions.length / Math.max(1, results.length) > 0.5;
  const noImprovement = requireImprovement && improvements.length === 0;
  const verdict: SkillVerdict =
    regressive || noImprovement || results.length === 0
      ? "tombstoned"
      : "verified";
  return {
    verdict,
    results,
    regressions: regressions.length,
    improvementsOrParity: improvementsOrParity.length,
    improvements: improvements.length,
    reason:
      results.length === 0
        ? "no eval results — cannot verify, tombstoned (fail-closed)"
        : verdict === "verified"
          ? `no regression, ${improvements.length}/${results.length} task pairs strictly improved`
          : regressive
            ? `${regressions.length}/${results.length} task pairs regressed — tombstoned`
            : `no strict improvement across ${results.length} task pairs (all parity) — tombstoned`,
  };
}

/**
 * 召回/注入可见性过滤器（E4 单一实现，双处引用）。
 *
 *  - undefined（旧数据）→ 可见（向后兼容：视为已 verified）
 *  - "verified" → 可见
 *  - "pending-eval" / "tombstoned" → 不可见
 */
export function isSkillVisible(status: SkillEvalStatus | undefined): boolean {
  return status === undefined || status === "verified";
}

/**
 * v0.4 · 周期性重评筛选：从 verified skill 中选出「评测时间」早于 cutoff
 * 的最多 max 个，按评测时间最旧优先（evaluatedAt 缺省用 createdAt 兜底——
 * 升级后的旧 skill 从未 LLM 重评过，最该先评）。
 * 纯函数，便于单测；调用方（index.ts 的 turn/end sweep）负责节流与入队。
 */
export function selectDueForReeval(
  skills: EvolutionSkill[],
  cutoffIso: string,
  max: number,
): EvolutionSkill[] {
  if (max <= 0) return [];
  return skills
    .filter((s) => (s.evalStatus ?? "verified") === "verified")
    .filter((s) => (s.evaluatedAt ?? s.createdAt) < cutoffIso)
    .sort((a, b) =>
      (a.evaluatedAt ?? a.createdAt).localeCompare(b.evaluatedAt ?? b.createdAt),
    )
    .slice(0, max);
}
