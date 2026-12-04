/**
 * Unit tests for the LLM cost estimation model.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PRICES,
  estimateDailyLlmCost,
  type ReflectionCostModel,
} from "../src/cost.js";

const base: ReflectionCostModel = {
  turnsPerDay: 50,
  turnInterval: 10,
  inputTokensPerReflection: 1500,
  outputTokensPerReflection: 400,
  inputCostPerMTok: DEFAULT_PRICES.inputCostPerMTok,
  outputCostPerMTok: DEFAULT_PRICES.outputCostPerMTok,
};

describe("estimateDailyLlmCost", () => {
  it("reflector-only: 50 turns/day @ interval 10 → 5 reflections, far below $0.5", () => {
    const est = estimateDailyLlmCost(base);
    expect(est.reflectionsPerDay).toBe(5);
    expect(est.inputTokensPerDay).toBe(7500);
    expect(est.outputTokensPerDay).toBe(2000);
    // 7500/1e6*0.15 + 2000/1e6*0.6 = 0.001125 + 0.0012 = 0.002325
    expect(est.dailyCost).toBeCloseTo(0.002325, 5);
    expect(est.g2EvalCallsPerDay).toBe(0);
    expect(est.dailyCost).toBeLessThan(0.5); // well under the $0.5/day budget
  });

  it("ceil on partial interval (3 turns @ 10 → 1 reflection)", () => {
    const est = estimateDailyLlmCost({ ...base, turnsPerDay: 3 });
    expect(est.reflectionsPerDay).toBe(1);
  });

  it("zero turns → zero cost", () => {
    const est = estimateDailyLlmCost({ ...base, turnsPerDay: 0 });
    expect(est.reflectionsPerDay).toBe(0);
    expect(est.dailyCost).toBe(0);
  });

  it("G2 LLM eval (if enabled) adds cost; default stays 0", () => {
    const withG2 = estimateDailyLlmCost({
      ...base,
      g2EvalCallsPerDay: 20,
      g2EvalTokensPerCall: 2000,
    });
    // reflection 0.002325 + g2 20*2000/1e6*0.75 = 0.03 → 0.032325
    expect(withG2.g2EvalCallsPerDay).toBe(20);
    expect(withG2.dailyCost).toBeCloseTo(0.032325, 5);
  });

  it("expensive-model stress: 10x price still under $0.5 for 200 turns/day", () => {
    const est = estimateDailyLlmCost({
      ...base,
      turnsPerDay: 200,
      inputCostPerMTok: 1.5,
      outputCostPerMTok: 6,
    });
    // 20 reflections: 20*1500/1e6*1.5 + 20*400/1e6*6 = 0.045 + 0.048 = 0.093
    expect(est.dailyCost).toBeCloseTo(0.093, 5);
    expect(est.dailyCost).toBeLessThan(0.5);
  });
});
