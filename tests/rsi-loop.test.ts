import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { EvolutionStore } from "../src/store.js";
import { DailyBudgetGuard } from "../src/cost.js";
import { RSILoop, type RsiConfig, type RsiLoopDeps } from "../src/rsi/loop.js";
import type { CascadeEvaluator } from "../src/rsi/evaluator.js";
import type { RsiProposal } from "../src/rsi/proposer.js";

const SKILL_V1 = [
  "---",
  "name: test-skill",
  "description: original skill content",
  "---",
  "",
  "# Test skill",
  "",
  "Use the cache key prefix trick.",
].join("\n");

const SKILL_V2 = [
  "---",
  "name: test-skill",
  "description: improved skill content",
  "---",
  "",
  "# Test skill",
  "",
  "Use the cache key prefix trick, and also add a bloom filter",
  "for negative lookups before touching the store.",
].join("\n");

function proposal(change: string, target = "test-skill"): RsiProposal {
  return {
    kind: "skill",
    target,
    change,
    rationale: "improve retrieval quality",
    expectedEffect: "higher benchmark scores",
  };
}

function fakeEvaluator(passed: boolean, quality = 0.9): CascadeEvaluator {
  return {
    evaluate: async () => ({
      report: {
        level: passed ? 3 : 1,
        passed,
        results: [],
        metrics: {},
        reason: passed ? "test pass" : "test fail",
      },
      quality,
      cost: passed ? 1 : 0.33,
    }),
  } as unknown as CascadeEvaluator;
}

async function makeLoop(
  options: {
    config?: Partial<RsiConfig>;
    evaluator?: CascadeEvaluator;
    onPropose?: RsiLoopDeps["onPropose"];
    onApplySkill?: RsiLoopDeps["onApplySkill"];
    budgetGuard?: RsiLoopDeps["budgetGuard"];
  } = {},
): Promise<{ loop: RSILoop; store: EvolutionStore; root: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "evo-rsi-"));
  const store = new EvolutionStore(root);
  await store.init();
  const loop = new RSILoop({
    store,
    recall: null as never,
    sandbox: null as never,
    evaluator: options.evaluator ?? fakeEvaluator(true),
    config: {
      mode: "observe",
      maxVariants: 200,
      islands: 3,
      proposalsPerTick: 2,
      requireImprovement: true,
      noveltyThreshold: 0.05,
      provider: "spawn",
      ...options.config,
    },
    ...(options.onPropose ? { onPropose: options.onPropose } : {}),
    ...(options.onApplySkill ? { onApplySkill: options.onApplySkill } : {}),
    ...(options.budgetGuard ? { budgetGuard: options.budgetGuard } : {}),
  });
  return { loop, store, root };
}

async function seedSkill(store: EvolutionStore): Promise<void> {
  await store.putSkill({
    name: "test-skill",
    description: "original",
    content: SKILL_V1,
    invocation: { modelInvocable: true, userInvocable: false },
    sourceFactIds: ["fact_seed"],
    evidenceRefs: [
      { path: "docs/x.md", startLine: 1, endLine: 2, sha256: "a".repeat(64) },
    ],
    source: "test",
  });
}

describe("RSILoop", () => {
  it("首个 tick：提案通过 → accepted 入档 + run 记录 + 状态推进", async () => {
    const { loop, store, root } = await makeLoop({
      onPropose: async () => [proposal(SKILL_V2)],
    });
    const result = await loop.tick();
    expect(result.variants).toHaveLength(1);
    expect(result.variants[0]?.status).toBe("accepted");
    expect(result.run.accepted).toBe(1);
    expect(result.run.tickIndex).toBe(1);
    expect(result.run.errors).toEqual([]);

    const state = await store.getRsiState();
    expect(state.totalTicks).toBe(1);
    expect(state.generation).toBe(1);

    const runs = await store.listRsiRuns({ limit: 10 });
    expect(runs).toHaveLength(1);
    expect(runs[0]?.schemaVersion).toBe("evolution.rsi-run.v1alpha1");
    expect(runs[0]?.startedAt).toBeTruthy();
    await rm(root, { recursive: true, force: true });
  });

  it("评估失败 → rejected 入档（失败即数据）", async () => {
    const { loop, store, root } = await makeLoop({
      evaluator: fakeEvaluator(false, 0.2),
      onPropose: async () => [proposal(SKILL_V2)],
    });
    const result = await loop.tick();
    expect(result.variants[0]?.status).toBe("rejected");
    expect(result.run.rejected).toBe(1);
    const archived = await store.listVariants({ limit: 0 });
    expect(archived).toHaveLength(1);
    expect(archived[0]?.evalReport.passed).toBe(false);
    await rm(root, { recursive: true, force: true });
  });

  it("novelty 门禁：与档案几乎相同的变异被拒（errors，不入档）", async () => {
    const { loop, store, root } = await makeLoop({
      onPropose: async () => [proposal(SKILL_V2)],
    });
    await loop.tick();
    // 几乎相同内容（Jaccard 距离 < 0.05）→ 第二 tick 被门禁拦截。
    const result2 = await loop.tick();
    expect(result2.run.errors.join(" ")).toMatch(/novelty gate/);
    expect(result2.variants).toHaveLength(0);
    expect(await store.listVariants({ limit: 0 })).toHaveLength(1);
    await rm(root, { recursive: true, force: true });
  });

  it("skill-only 模式：accepted 的 skill 变体写回在线 skill 并标 applied", async () => {
    const { loop, store, root } = await makeLoop({
      config: { mode: "skill-only" },
      onPropose: async () => [proposal(SKILL_V2)],
      onApplySkill: async (name) => {
        expect(name).toBe("test-skill");
        return true;
      },
    });
    await seedSkill(store);
    const result = await loop.tick();
    expect(result.variants[0]?.status).toBe("applied");
    expect(result.run.applied).toHaveLength(1);
    const skills = await store.listSkills({ limit: 0 });
    const updated = skills.find((s) => s.name === "test-skill");
    expect(updated?.content).toContain("bloom filter");
    expect(updated?.source).toBe("rsi-loop:applied");
    await rm(root, { recursive: true, force: true });
  });

  it("observe 模式：不写回 skill", async () => {
    const { loop, store, root } = await makeLoop({
      config: { mode: "observe" },
      onPropose: async () => [proposal(SKILL_V2)],
    });
    await seedSkill(store);
    const result = await loop.tick();
    expect(result.variants[0]?.status).toBe("accepted");
    const skills = await store.listSkills({ limit: 0 });
    expect(skills.find((s) => s.name === "test-skill")?.content).toBe(SKILL_V1);
    await rm(root, { recursive: true, force: true });
  });

  it("无提案器 → errors 记录 no proposer available", async () => {
    const { loop, root } = await makeLoop();
    const result = await loop.tick();
    expect(result.run.errors.join(" ")).toMatch(/no proposer available/);
    expect(result.run.proposals).toBe(0);
    await rm(root, { recursive: true, force: true });
  });

  it("提案数被 proposalsPerTick 截断", async () => {
    const { loop, root } = await makeLoop({
      config: { proposalsPerTick: 1 },
      onPropose: async () => [
        proposal(SKILL_V2),
        proposal(SKILL_V2.replace("bloom", "binary")),
      ],
    });
    const result = await loop.tick();
    expect(result.run.proposals).toBe(1);
    await rm(root, { recursive: true, force: true });
  });

  it("档案容量修剪：超 maxVariants 删最弱（applied 豁免）", async () => {
    const { loop, store, root } = await makeLoop({
      config: { maxVariants: 3 },
      onPropose: async () => [
        proposal(SKILL_V2.replace("test-skill", "brand-new-target")),
      ],
    });
    const applied = await store.putVariant({
      kind: "skill",
      target: "s",
      payload: "applied payload with unique words alpha",
      changesDescription: "",
      metrics: { quality: 0.1, novelty: 0.5, cost: 0.5 },
      status: "applied",
      islandId: 0,
      featureCell: "skill:0",
      evalReport: { level: 3, passed: true, results: [], metrics: {}, reason: "t" },
      generation: 1,
      source: "test",
      evidenceRefs: [],
    });
    const strong = await store.putVariant({
      kind: "skill",
      target: "s",
      payload: "strong payload with unique words beta",
      changesDescription: "",
      metrics: { quality: 0.9, novelty: 0.5, cost: 0.5 },
      status: "accepted",
      islandId: 0,
      featureCell: "skill:3",
      evalReport: { level: 3, passed: true, results: [], metrics: {}, reason: "t" },
      generation: 1,
      source: "test",
      evidenceRefs: [],
    });
    const weak = await store.putVariant({
      kind: "skill",
      target: "s",
      payload: "weak payload with unique words gamma",
      changesDescription: "",
      metrics: { quality: 0.2, novelty: 0.5, cost: 0.5 },
      status: "rejected",
      islandId: 0,
      featureCell: "skill:0",
      evalReport: { level: 1, passed: false, results: [], metrics: {}, reason: "t" },
      generation: 1,
      source: "test",
      evidenceRefs: [],
    });
    // 新 tick 再入 1 个 → 总数 4 > 3 → 修剪 1 个（最弱且非 applied）。
    await loop.tick();
    const after = await store.listVariants({ limit: 0 });
    expect(after.length).toBeLessThanOrEqual(3);
    const ids = new Set(after.map((v) => v.variantId));
    expect(ids.has(applied.variantId)).toBe(true);
    expect(ids.has(strong.variantId)).toBe(true);
    expect(ids.has(weak.variantId)).toBe(false);
    await rm(root, { recursive: true, force: true });
  });

  it("pareto()/lineage() 查询可用", async () => {
    const { loop, store, root } = await makeLoop();
    const v1 = await store.putVariant({
      kind: "skill",
      target: "s",
      payload: "one unique payload",
      changesDescription: "",
      metrics: { quality: 0.9, novelty: 0.9, cost: 0.1 },
      status: "accepted",
      islandId: 0,
      featureCell: "skill:3",
      evalReport: { level: 3, passed: true, results: [], metrics: {}, reason: "t" },
      generation: 0,
      source: "test",
      evidenceRefs: [],
    });
    const v2 = await store.putVariant({
      kind: "skill",
      target: "s",
      payload: "two unique payload words here",
      changesDescription: "",
      metrics: { quality: 0.5, novelty: 0.5, cost: 0.5 },
      status: "accepted",
      islandId: 0,
      featureCell: "skill:2",
      evalReport: { level: 3, passed: true, results: [], metrics: {}, reason: "t" },
      generation: 1,
      parentId: v1.variantId,
      source: "test",
      evidenceRefs: [],
    });
    const front = await loop.pareto();
    expect(front.map((v) => v.variantId)).toContain(v1.variantId);
    const chain = await loop.lineage(v2.variantId);
    expect(chain.map((v) => v.variantId)).toEqual([v2.variantId, v1.variantId]);
    await rm(root, { recursive: true, force: true });
  });

  it("停滞检测：连续 tick 全 rejected → stagnated", async () => {
    const { store, root } = await makeLoop();
    // evaluate=false + 每 tick 换内容（同内容会被 novelty 门禁拦成 errors）。
    const proposals = [
      SKILL_V2 + " alpha variation",
      SKILL_V2 + " beta variation with more words",
      SKILL_V2 + " gamma variation with even more words here",
      SKILL_V2 + " delta variation with a lot more words here now",
      SKILL_V2 + " epsilon variation with a whole lot more words here now",
      SKILL_V2 + " zeta variation with a really whole lot more words here now",
    ].map((c) => proposal(c));
    let i = 0;
    const loop2 = new RSILoop({
      store,
      recall: null as never,
      sandbox: null as never,
      evaluator: fakeEvaluator(false, 0.1),
      config: {
        mode: "observe",
        maxVariants: 200,
        islands: 3,
        proposalsPerTick: 2,
        requireImprovement: true,
        noveltyThreshold: 0.05,
        provider: "spawn",
      },
      onPropose: async () => [proposals[Math.min(i++, proposals.length - 1)]!],
    });
    for (let k = 0; k < 5; k++) await loop2.tick();
    const runs = await store.listRsiRuns({ limit: 5 });
    expect(runs.every((r) => r.accepted === 0)).toBe(true);
    const final = await loop2.tick();
    expect(final.stagnated).toBe(true);
    await rm(root, { recursive: true, force: true });
  });

  it("F-18 每日预算熔断：tick 前 check，完成后记账，超限后硬拒绝", async () => {
    const guard = new DailyBudgetGuard({ dailyBudgetUsd: 0, dailyMaxCalls: 1 });
    const { loop, store, root } = await makeLoop({
      budgetGuard: guard,
      onPropose: async () => [proposal(SKILL_V2)],
    });
    try {
      const first = await loop.tick();
      expect(first.run.tickIndex).toBe(1);
      await expect(loop.tick()).rejects.toThrow(/budget guard/);
      // 被熔断的 tick 不产生 run 记录
      expect(await store.listRsiRuns({ limit: 10 })).toHaveLength(1);
      expect(guard.check().allowed).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
