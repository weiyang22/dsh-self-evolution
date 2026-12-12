import { describe, expect, it } from "vitest";

import {
  assignIsland,
  featureCellOf,
  isStagnated,
  lineageOf,
  noveltyOf,
  parentWeights,
  passesNoveltyGate,
  paretoFront,
  qualityBucket,
  sampleInspiration,
  sampleParent,
  tokenJaccardDistance,
  variantDominates,
} from "../src/rsi/archive.js";
import type { EvolutionVariant, VariantMetrics } from "../src/types.js";

let seq = 0;
function variant(
  metrics: Partial<VariantMetrics>,
  overrides: Partial<EvolutionVariant> = {},
): EvolutionVariant {
  seq += 1;
  return {
    variantId: `var_test${seq}`,
    generation: 1,
    kind: "skill",
    target: "skill-x",
    payload: `payload ${seq}`,
    changesDescription: "",
    metrics: {
      quality: 0.5,
      novelty: 0.5,
      cost: 0.5,
      ...metrics,
    },
    status: "accepted",
    islandId: 0,
    featureCell: "skill:2",
    evalReport: {
      level: 3,
      passed: true,
      results: [],
      metrics: {},
      reason: "test",
    },
    schemaVersion: "evolution.variant.v1alpha1",
    contentHash: "sha256:x",
    source: "test",
    createdAt: new Date(2026, 0, seq).toISOString(),
    evidenceRefs: [],
    hardConstraints: [],
    ...overrides,
  };
}

describe("paretoFront / variantDominates", () => {
  it("quality↑ novelty↑ cost↓ 支配", () => {
    const a = variant({ quality: 0.9, novelty: 0.9, cost: 0.1 });
    const b = variant({ quality: 0.5, novelty: 0.5, cost: 0.5 });
    expect(variantDominates(a, b)).toBe(true);
    expect(variantDominates(b, a)).toBe(false);
  });

  it("相等指标互不支配", () => {
    const a = variant({});
    const b = variant({});
    expect(variantDominates(a, b)).toBe(false);
  });

  it("前沿只含非支配成员", () => {
    const best = variant({ quality: 0.9, novelty: 0.9, cost: 0.1 });
    const mid = variant({ quality: 0.6, novelty: 0.6, cost: 0.4 });
    const worst = variant({ quality: 0.2, novelty: 0.2, cost: 0.8 });
    const front = paretoFront([best, mid, worst]);
    expect(front.map((v) => v.variantId)).toEqual([best.variantId]);
  });

  it("quality-novelty 权衡的两个变体都在前沿", () => {
    const a = variant({ quality: 0.9, novelty: 0.1 });
    const b = variant({ quality: 0.1, novelty: 0.9 });
    const front = paretoFront([a, b]);
    expect(front).toHaveLength(2);
  });
});

describe("MAP-Elites 分桶与岛分配", () => {
  it("qualityBucket 边界", () => {
    expect(qualityBucket(0)).toBe(0);
    expect(qualityBucket(0.25)).toBe(1);
    expect(qualityBucket(0.5)).toBe(2);
    expect(qualityBucket(0.99)).toBe(3);
    expect(qualityBucket(1.5)).toBe(3);
    expect(qualityBucket(-1)).toBe(0);
  });

  it("featureCellOf 是多维网格键（kind:target:quality:cost:novelty）", () => {
    expect(featureCellOf({ kind: "skill", metrics: { quality: 0.8 } as VariantMetrics })).toBe(
      "skill:any:q3:c0:n0",
    );
    expect(
      featureCellOf({
        kind: "skill",
        target: "src/rsi/loop.ts",
        metrics: { quality: 0.8, cost: 0.4, novelty: 0.5 } as VariantMetrics,
      }),
    ).toBe("skill:src/rsi:q3:c1:n2");
  });

  it("assignIsland 确定性且在范围内", () => {
    const v = { kind: "skill" as const, metrics: { quality: 0.7 } as VariantMetrics, target: "s" };
    const i1 = assignIsland(v, 3);
    const i2 = assignIsland(v, 3);
    expect(i1).toBe(i2);
    expect(i1).toBeGreaterThanOrEqual(0);
    expect(i1).toBeLessThan(3);
    expect(assignIsland(v, 1)).toBe(0);
  });
});

describe("novelty 门禁", () => {
  it("完全相同 → 距离 0", () => {
    expect(tokenJaccardDistance("hello world", "hello world")).toBe(0);
  });

  it("完全不同 → 距离 1", () => {
    expect(tokenJaccardDistance("alpha beta", "gamma delta")).toBe(1);
  });

  it("空档案 novelty = 1", () => {
    expect(noveltyOf("anything", [])).toBe(1);
  });

  it("novelty = 与档案最小距离", () => {
    const archive = [variant({}, { payload: "alpha beta gamma" })];
    const n1 = noveltyOf("alpha beta gamma", archive);
    const n2 = noveltyOf("delta epsilon zeta", archive);
    expect(n1).toBe(0);
    expect(n2).toBe(1);
  });

  it("门禁拦截几乎复制、放行改写", () => {
    const archive = [variant({}, { payload: "use the cache key prefix trick" })];
    expect(passesNoveltyGate("use the cache key prefix trick", archive, 0.05)).toBe(false);
    expect(
      passesNoveltyGate(
        "completely different content about database indexes and btree layout",
        archive,
        0.05,
      ),
    ).toBe(true);
  });
});

describe("父代选择", () => {
  it("前沿成员权重显著高于普通成员", () => {
    const front = variant({ quality: 0.9, novelty: 0.9, cost: 0.1 });
    const normal = variant({ quality: 0.3, novelty: 0.3, cost: 0.7 });
    const w = parentWeights([front, normal], new Map());
    expect(w[0]!).toBeGreaterThan(w[1]!);
  });

  it("子代越多权重越低（1/(1+children)）", () => {
    const a = variant({});
    const b = variant({});
    const w1 = parentWeights([a, b], new Map([[a.variantId, 5]]));
    expect(w1[1]!).toBeGreaterThan(w1[0]!);
  });

  it("sampleParent 尊重权重（rng=0 恒取第一个）", () => {
    const a = variant({});
    const b = variant({});
    const picked = sampleParent([a, b], [0.9, 0.1], () => 0.05);
    expect(picked?.variantId).toBe(a.variantId);
  });

  it("空档案返回 null", () => {
    expect(sampleParent([], [], () => 0.5)).toBeNull();
  });
});

describe("灵感采样", () => {
  it("最优 + 失败 + 补足，去重且不含 parent", () => {
    const parent = variant({ quality: 0.8 }, { status: "applied" });
    const best = variant({ quality: 0.95 });
    const rejected = variant({ quality: 0.1 }, { status: "rejected" });
    const other = variant({ quality: 0.4 });
    const picked = sampleInspiration([parent, best, rejected, other], parent, 3, () => 0);
    expect(picked).toHaveLength(3);
    expect(picked.some((v) => v.variantId === parent.variantId)).toBe(false);
    expect(picked.some((v) => v.variantId === best.variantId)).toBe(true);
    expect(picked.some((v) => v.variantId === rejected.variantId)).toBe(true);
  });
});

describe("停滞检测", () => {
  it("连续 5 tick 无 accepted → 停滞", () => {
    expect(isStagnated([{ accepted: 0 }, { accepted: 0 }, { accepted: 0 }, { accepted: 0 }, { accepted: 0 }], 5)).toBe(true);
  });

  it("有 accepted → 不停滞", () => {
    expect(isStagnated([{ accepted: 0 }, { accepted: 0 }, { accepted: 0 }, { accepted: 0 }, { accepted: 1 }], 5)).toBe(false);
  });

  it("不足窗口 → 不停滞", () => {
    expect(isStagnated([{ accepted: 0 }, { accepted: 0 }], 5)).toBe(false);
  });
});

describe("谱系", () => {
  it("沿 parentId 追溯到种子", () => {
    const seed = variant({}, { generation: 0 });
    const mid = variant({}, { parentId: seed.variantId, generation: 1 });
    const leaf = variant({}, { parentId: mid.variantId, generation: 2 });
    const chain = lineageOf(leaf, new Map([[seed.variantId, seed], [mid.variantId, mid]]));
    expect(chain.map((v) => v.variantId)).toEqual([leaf.variantId, mid.variantId, seed.variantId]);
  });

  it("环防护：不无限递归", () => {
    const a = variant({}, { parentId: "var_b" });
    const b = variant({}, { parentId: a.variantId });
    a.parentId = b.variantId;
    const chain = lineageOf(a, new Map([[a.variantId, a], [b.variantId, b]]));
    expect(chain.length).toBeLessThanOrEqual(64);
  });
});
