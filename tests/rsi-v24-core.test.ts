import { describe, expect, it } from "vitest";

import {
  detectContamination,
  describeContamination,
  normalizeForShingles,
  shingles,
} from "../src/rsi/contamination.js";
import {
  classifyFailure,
  renderFailureSummary,
  summarizeFailures,
  toFailureInsight,
  type FailureCategory,
} from "../src/rsi/taxonomy.js";
import { describeBandit, ucb1Select, ucb1Update } from "../src/rsi/bandit.js";
import {
  costBucket,
  featureCellOf,
  noveltyBucket,
  qualityBucket,
  selectTopK,
  targetKey,
} from "../src/rsi/archive.js";
import type { EvalReport, EvolutionVariant } from "../src/types.js";

const HELDOUT = [
  {
    id: "h1",
    query:
      "How do I close a stuck websocket when the handshake fails after three retries in the gateway layer?",
  },
  {
    id: "h2",
    query: "Which PRNG seed must the benchmark harness use for the deterministic run?",
  },
];

describe("contamination guard", () => {
  it("normalizes punctuation and case before shingling", () => {
    expect(normalizeForShingles("Hello, WORLD!! 42")).toBe("hello world 42");
    expect(shingles("a b c", 2).length).toBe(2);
  });

  it("detects a verbatim held-out prompt embedded in the candidate", () => {
    const candidate = `## Notes\n${HELDOUT[0]!.query}\n## Implementation\nreturn retry();`;
    const findings = detectContamination(candidate, HELDOUT);
    expect(findings.length).toBeGreaterThan(0);
    expect(findings[0]!.taskId).toBe("h1");
  });

  it("does not flag a candidate that merely shares domain vocabulary", () => {
    const candidate =
      "Use an exponential backoff schedule capped at 30 seconds, then surface the failure to the caller.";
    expect(detectContamination(candidate, HELDOUT)).toEqual([]);
  });

  it("summarizes findings in one line", () => {
    expect(describeContamination([])).toContain("no held-out leakage");
    const findings = detectContamination(HELDOUT[1]!.query, HELDOUT);
    expect(describeContamination(findings)).toContain("h2");
  });
});

describe("failure taxonomy", () => {
  const cases: Array<[string, number, Record<string, number>, FailureCategory]> = [
    ["payload is empty", 0, {}, "empty"],
    ["protected path: .env", 1, {}, "protected-path"],
    ["held-out leakage detected: h1(100%)", 2, {}, "leakage"],
    ["L1 smoke: syntax check failed: unexpected token", 1, {}, "syntax"],
    ["code payload has no change markers", 1, {}, "structure"],
    ["regression: candidate is worse than parent", 2, {}, "regression"],
    ["L3 held-out regression rate 0.4", 3, {}, "heldout-regression"],
    ["no improvement over parent", 2, {}, "no-improvement"],
    ["novelty too low: duplicates archived variant", 2, {}, "novelty"],
  ];

  it.each(cases)("classifies %s", (reason, level, metrics, expected) => {
    expect(classifyFailure({ reason, level, metrics })).toBe(expected);
  });

  it("falls back by level for unclassified reasons", () => {
    expect(classifyFailure({ reason: "something odd", level: 3 })).toBe("heldout-regression");
    expect(classifyFailure({ reason: "something odd", level: 2 })).toBe("no-improvement");
    expect(classifyFailure({ reason: "something odd", level: 1 })).toBe("unknown");
  });

  it("summarizes by count and renders hints", () => {
    const summary = summarizeFailures([
      { reason: "payload is empty", level: 0 },
      { reason: "payload is empty", level: 0 },
      { reason: "L1 smoke: syntax check failed", level: 1 },
    ]);
    expect(summary[0]).toMatchObject({ category: "empty", count: 2 });
    expect(renderFailureSummary(summary)).toContain("Recent failures (taxonomy)");
    expect(renderFailureSummary([])).toBe("");
  });

  it("toFailureInsight carries a hint and truncates the reason", () => {
    const insight = toFailureInsight({ reason: "x".repeat(500), level: 1 });
    expect(insight.hint.length).toBeGreaterThan(0);
    expect(insight.reason.length).toBe(200);
  });
});

describe("proposal strategy bandit", () => {
  it("visits unvisited arms before exploiting", () => {
    const state = { diagnose: { pulls: 3, reward: 3 } };
    const picked = ucb1Select(state, ["diagnose", "direct"], () => 0);
    expect(picked).toBe("direct");
  });

  it("exploits the better mean once every arm is visited", () => {
    const state = {
      diagnose: { pulls: 10, reward: 9 },
      direct: { pulls: 10, reward: 1 },
      crossover: { pulls: 10, reward: 1 },
    };
    expect(ucb1Select(state, ["diagnose", "direct", "crossover"], () => 0.5)).toBe("diagnose");
  });

  it("updates arms immutably and clamps rewards", () => {
    const before = { diagnose: { pulls: 1, reward: 0.5 } };
    const after = ucb1Update(before, "diagnose", 5);
    expect(before.diagnose).toEqual({ pulls: 1, reward: 0.5 });
    expect(after.diagnose).toEqual({ pulls: 2, reward: 1.5 });
  });

  it("describes arms for status output", () => {
    expect(describeBandit({})).toContain("no strategy data");
    expect(describeBandit({ diagnose: { pulls: 2, reward: 1 } })).toContain("mean=0.50");
  });
});

function variant(
  over: Partial<Omit<EvolutionVariant, "evalReport">> & { evalReport?: Partial<EvalReport> },
): EvolutionVariant {
  return {
    variantId: over.variantId ?? "v1",
    kind: over.kind ?? "skill",
    target: over.target ?? "deploy/release",
    payload: over.payload ?? "payload",
    changesDescription: "",
    metrics: {
      quality: over.metrics?.quality ?? 0.5,
      novelty: over.metrics?.novelty ?? 0.1,
      cost: over.metrics?.cost ?? 0.3,
    },
    status: over.status ?? "accepted",
    islandId: 0,
    featureCell: "",
    evalReport: {
      level: over.evalReport?.level ?? 2,
      passed: over.evalReport?.passed ?? true,
      reason: over.evalReport?.reason ?? "",
      results: over.evalReport?.results ?? [],
      metrics: over.evalReport?.metrics ?? {},
    },
    parentId: over.parentId,
    generation: 1,
    schemaVersion: "evolution.variant.v1alpha1",
    contentHash: "sha256:" + "a".repeat(64),
    source: "test",
    createdAt: over.createdAt ?? new Date(0).toISOString(),
    evidenceRefs: [],
    hardConstraints: [],
  };
}

describe("multi-dimensional feature cells", () => {
  it("buckets quality, cost and novelty", () => {
    expect(qualityBucket(0.99)).toBe(3);
    expect(qualityBucket(0.1)).toBe(0);
    expect(costBucket(0.1)).toBe(0);
    expect(costBucket(0.5)).toBe(1);
    expect(costBucket(0.9)).toBe(2);
    expect(noveltyBucket(0.05)).toBe(0);
    expect(noveltyBucket(0.3)).toBe(1);
    expect(noveltyBucket(0.8)).toBe(2);
  });

  it("coarsens targets into a bounded group key", () => {
    expect(targetKey("src/rsi/loop.ts")).toBe("src/rsi");
    expect(targetKey("docs\\hosts.md")).toBe("docs/hosts");
    expect(targetKey("")).toBe("root");
  });

  it("separates variants that only differ on cost or novelty", () => {
    const cheap = featureCellOf({
      kind: "skill",
      target: "src/rsi/loop.ts",
      metrics: { quality: 0.8, cost: 0.1, novelty: 0.05 },
    });
    const pricey = featureCellOf({
      kind: "skill",
      target: "src/rsi/loop.ts",
      metrics: { quality: 0.8, cost: 0.9, novelty: 0.05 },
    });
    const novel = featureCellOf({
      kind: "skill",
      target: "src/rsi/loop.ts",
      metrics: { quality: 0.8, cost: 0.1, novelty: 0.9 },
    });
    expect(cheap).not.toBe(pricey);
    expect(cheap).not.toBe(novel);
    expect(cheap).toContain("q3");
  });

  it("selectTopK prefers passed, then quality, then cheaper", () => {
    const a = variant({
      variantId: "a",
      metrics: { quality: 0.9, cost: 0.2, novelty: 0.1 },
      evalReport: { passed: true },
    });
    const b = variant({
      variantId: "b",
      metrics: { quality: 0.9, cost: 0.7, novelty: 0.1 },
      evalReport: { passed: true },
    });
    const c = variant({
      variantId: "c",
      metrics: { quality: 0.99, cost: 0.1, novelty: 0.1 },
      evalReport: { passed: false },
    });
    const top = selectTopK([b, a, c], 2);
    expect(top.map((v) => v.variantId)).toEqual(["a", "b"]);
    expect(selectTopK([b, a, c], 5, { requirePassed: true }).map((v) => v.variantId)).toEqual([
      "a",
      "b",
    ]);
    expect(selectTopK([a], 0)).toEqual([]);
  });
});
