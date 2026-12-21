/**
 * 增量 LLM 成本估算模型 + 每日成本硬熔断（v2.4.2）。
 */
export interface ReflectionCostModel {
  turnsPerDay: number;
  turnInterval: number;
  inputTokensPerReflection: number;
  outputTokensPerReflection: number;
  inputCostPerMTok: number;
  outputCostPerMTok: number;
  g2EvalCallsPerDay?: number;
  g2EvalTokensPerCall?: number;
}
export interface ReflectionCostEstimate {
  reflectionsPerDay: number;
  inputTokensPerDay: number;
  outputTokensPerDay: number;
  g2EvalCallsPerDay: number;
  dailyCost: number;
}
export const DEFAULT_PRICES = { inputCostPerMTok: 0.15, outputCostPerMTok: 0.6 } as const;

export function estimateDailyLlmCost(model: ReflectionCostModel): ReflectionCostEstimate {
  const reflectionsPerDay = Math.max(0, Math.ceil(model.turnsPerDay / model.turnInterval));
  const inputTokensPerDay = reflectionsPerDay * model.inputTokensPerReflection;
  const outputTokensPerDay = reflectionsPerDay * model.outputTokensPerReflection;
  const g2EvalCallsPerDay = model.g2EvalCallsPerDay ?? 0;
  const g2EvalTokens = model.g2EvalTokensPerCall ?? 0;
  const reflectionCost = (inputTokensPerDay / 1e6) * model.inputCostPerMTok + (outputTokensPerDay / 1e6) * model.outputCostPerMTok;
  const g2Cost = g2EvalCallsPerDay === 0 ? 0 : ((g2EvalCallsPerDay * g2EvalTokens) / 1e6) * (model.inputCostPerMTok + model.outputCostPerMTok);
  return {
    reflectionsPerDay,
    inputTokensPerDay,
    outputTokensPerDay,
    g2EvalCallsPerDay,
    dailyCost: Math.round((reflectionCost + g2Cost) * 1e6) / 1e6,
  };
}

export interface DailyBudgetConfig {
  dailyBudgetUsd: number;
  dailyMaxCalls: number;
  inputCostPerMTok?: number;
  outputCostPerMTok?: number;
  now?: () => number;
}
export interface DailyBudgetSnapshot {
  dayUtc: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  spentUsd: number;
  tripped: boolean;
  reason?: string;
}
export const DEFAULT_DAILY_BUDGET: DailyBudgetConfig = {
  dailyBudgetUsd: 0.5,
  dailyMaxCalls: 100,
  inputCostPerMTok: DEFAULT_PRICES.inputCostPerMTok,
  outputCostPerMTok: DEFAULT_PRICES.outputCostPerMTok,
};

export function utcDayKey(now: Date | number = new Date()): string {
  const date = typeof now === "number" ? new Date(now) : now;
  return date.toISOString().slice(0, 10);
}

export class DailyBudgetGuard {
  private readonly cfg: DailyBudgetConfig;
  private dayUtc: string;
  private calls = 0;
  private inputTokens = 0;
  private outputTokens = 0;
  private spentUsd = 0;

  constructor(config: Partial<DailyBudgetConfig> = {}) {
    this.cfg = { ...DEFAULT_DAILY_BUDGET, ...config };
    this.dayUtc = utcDayKey((this.cfg.now ?? Date.now)());
  }

  private rollDayIfNeeded(): void {
    const today = utcDayKey((this.cfg.now ?? Date.now)());
    if (today !== this.dayUtc) {
      this.dayUtc = today;
      this.calls = 0;
      this.inputTokens = 0;
      this.outputTokens = 0;
      this.spentUsd = 0;
    }
  }

  check(): { allowed: boolean; reason?: string } {
    this.rollDayIfNeeded();
    if (this.cfg.dailyMaxCalls > 0 && this.calls >= this.cfg.dailyMaxCalls) {
      return { allowed: false, reason: `daily call limit reached (${this.calls}/${this.cfg.dailyMaxCalls} on ${this.dayUtc})` };
    }
    if (this.cfg.dailyBudgetUsd > 0 && this.spentUsd >= this.cfg.dailyBudgetUsd) {
      return { allowed: false, reason: `daily USD budget exhausted ($${this.spentUsd.toFixed(4)}/$${this.cfg.dailyBudgetUsd.toFixed(2)} on ${this.dayUtc})` };
    }
    return { allowed: true };
  }

  record(inputTokens: number, outputTokens: number): DailyBudgetSnapshot {
    this.rollDayIfNeeded();
    const inTok = Math.max(0, inputTokens);
    const outTok = Math.max(0, outputTokens);
    this.calls += 1;
    this.inputTokens += inTok;
    this.outputTokens += outTok;
    this.spentUsd +=
      (inTok / 1e6) * (this.cfg.inputCostPerMTok ?? DEFAULT_PRICES.inputCostPerMTok) +
      (outTok / 1e6) * (this.cfg.outputCostPerMTok ?? DEFAULT_PRICES.outputCostPerMTok);
    return this.snapshot();
  }

  snapshot(): DailyBudgetSnapshot {
    const status = this.check();
    return {
      dayUtc: this.dayUtc,
      calls: this.calls,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      spentUsd: Math.round(this.spentUsd * 1e6) / 1e6,
      tripped: !status.allowed,
      reason: status.reason,
    };
  }
}
