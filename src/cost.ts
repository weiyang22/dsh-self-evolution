/**
 * 增量 LLM 成本估算模型。
 *
 * 当前自进化系统的增量 LLM 成本唯一来源是 **reflector 反射子 agent**
 * （每 turnInterval 轮 spawn 一次，摘要转录 → 1-3 facts）。G2 评测当前为
 * 规则代理（零 LLM），P+ 模板为本地函数（零 LLM）——这两项若后续接真实
 * LLM，通过 g2Eval 参数计入。
 *
 * 纯函数、可单测。方法=estimate（抽样日志核算待 S1-5 traces 落盘后复测，
 * 本模型给出配置驱动的保守估算）。
 */
export interface ReflectionCostModel {
  /** 每日工作轮数（turns/day）。 */
  turnsPerDay: number;
  /** 反射间隔轮数（reflector turnInterval）。 */
  turnInterval: number;
  /** 每次反射子 agent 输入 token（transcript + prompt）。 */
  inputTokensPerReflection: number;
  /** 每次反射子 agent 输出 token（1-3 facts 摘要）。 */
  outputTokensPerReflection: number;
  /** 输入单价 $/M tokens（保守取贵档）。 */
  inputCostPerMTok: number;
  /** 输出单价 $/M tokens（保守取贵档）。 */
  outputCostPerMTok: number;
  /** 可选：G2 LLM 评测每日调用（当前 0）。 */
  g2EvalCallsPerDay?: number;
  /** 可选：每次 G2 评测 token 用量。 */
  g2EvalTokensPerCall?: number;
}

export interface ReflectionCostEstimate {
  /** 每日反射次数。 */
  reflectionsPerDay: number;
  /** 反射输入 token/天。 */
  inputTokensPerDay: number;
  /** 反射输出 token/天。 */
  outputTokensPerDay: number;
  /** G2 评测调用/天（当前 0）。 */
  g2EvalCallsPerDay: number;
  /** 每日增量 LLM 成本（$）。 */
  dailyCost: number;
}

/** 中等价位模型单价（$0.15/M in, $0.6/M out，如 gpt-4o-mini/deepseek 档）。 */
export const DEFAULT_PRICES = {
  inputCostPerMTok: 0.15,
  outputCostPerMTok: 0.6,
} as const;

export function estimateDailyLlmCost(
  model: ReflectionCostModel,
): ReflectionCostEstimate {
  const reflectionsPerDay = Math.max(
    0,
    Math.ceil(model.turnsPerDay / model.turnInterval),
  );
  const inputTokensPerDay =
    reflectionsPerDay * model.inputTokensPerReflection;
  const outputTokensPerDay =
    reflectionsPerDay * model.outputTokensPerReflection;
  const g2EvalCallsPerDay = model.g2EvalCallsPerDay ?? 0;
  const g2EvalTokens = model.g2EvalTokensPerCall ?? 0;

  const reflectionCost =
    (inputTokensPerDay / 1e6) * model.inputCostPerMTok +
    (outputTokensPerDay / 1e6) * model.outputCostPerMTok;
  const g2Cost =
    g2EvalCallsPerDay === 0
      ? 0
      : ((g2EvalCallsPerDay * g2EvalTokens) / 1e6) *
        (model.inputCostPerMTok + model.outputCostPerMTok);

  return {
    reflectionsPerDay,
    inputTokensPerDay,
    outputTokensPerDay,
    g2EvalCallsPerDay,
    dailyCost: Math.round((reflectionCost + g2Cost) * 1e6) / 1e6,
  };
}
