import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { EvolutionStore } from "../src/store.js";
import { RSILoop, type RsiConfig, type RsiLoopDeps } from "../src/rsi/loop.js";
import type { CascadeEvaluator } from "../src/rsi/evaluator.js";
import type { RsiProposal } from "../src/rsi/proposer.js";
import { dispatchCommand } from "../src/commands.js";
import { Promoter } from "../src/promoter.js";
import { judgeSkillUsefulness, type JudgeSeam } from "../src/g2-llm-judge.js";
import type { Agent } from "@deepseek-ai/dsh-agent";

const SKILL_V1 = [
  "---",
  "name: test-skill",
  "description: original description",
  "---",
  "",
  "Use the cache key prefix trick.",
].join("\n");

const SKILL_V2 = [
  "---",
  "name: test-skill",
  "description: improved bloom filter description",
  "---",
  "",
  "Use the cache key prefix trick, and also add a bloom filter",
  "for negative lookups before touching the store.",
].join("\n");

function proposal(change: string): RsiProposal {
  return {
    kind: "skill",
    target: "test-skill",
    change,
    rationale: "improve",
    expectedEffect: "better",
  };
}

function fakeEvaluator(passed = true, quality = 0.9): CascadeEvaluator {
  return {
    evaluate: async () => ({
      report: {
        level: passed ? 3 : 1,
        passed,
        results: [],
        metrics: {},
        reason: passed ? "pass" : "fail",
      },
      quality,
      cost: 0.3,
    }),
  } as unknown as CascadeEvaluator;
}

async function setup(
  options: {
    config?: Partial<RsiConfig>;
    evaluator?: CascadeEvaluator;
    onPropose?: RsiLoopDeps["onPropose"];
    onApplySkill?: RsiLoopDeps["onApplySkill"];
    onAfterApply?: RsiLoopDeps["onAfterApply"];
    subagents?: RsiLoopDeps["subagents"];
    parent?: RsiLoopDeps["parent"];
    rng?: RsiLoopDeps["rng"];
  } = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), "evo-rsi-life-"));
  const store = new EvolutionStore(root);
  await store.init();
  await store.putSkill({
    name: "test-skill",
    description: "original description",
    content: SKILL_V1,
    invocation: { modelInvocable: true, userInvocable: false },
    sourceFactIds: ["fact_seed"],
    evidenceRefs: [{ path: "docs/x.md", startLine: 1, endLine: 1, sha256: "a".repeat(64) }],
    source: "test",
  });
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
      migrationInterval: 10,
      ...options.config,
    },
    ...(options.onPropose ? { onPropose: options.onPropose } : {}),
    ...(options.onApplySkill ? { onApplySkill: options.onApplySkill } : {}),
    ...(options.onAfterApply ? { onAfterApply: options.onAfterApply } : {}),
    ...(options.subagents ? { subagents: options.subagents } : {}),
    ...(options.parent ? { parent: options.parent } : {}),
    ...(options.rng ? { rng: options.rng } : {}),
  });
  return { root, store, loop };
}

describe("RSI 写回安全：supervised / approve / rollback / 账本", () => {
  it("supervised 不自动写回 → approve 写回（快照+账本+G2 重置）→ rollback 还原", async () => {
    const afterApply: string[] = [];
    const appliedPayloads: string[] = [];
    const { root, store, loop } = await setup({
      config: { mode: "supervised" },
      onPropose: async () => [proposal(SKILL_V2)],
      onApplySkill: async (_name, content) => {
        appliedPayloads.push(content);
        return true;
      },
      onAfterApply: async (name) => {
        afterApply.push(name);
      },
    });

    const tick = await loop.tick();
    expect(tick.variants[0]?.status).toBe("accepted");
    expect(appliedPayloads).toHaveLength(0);
    const vid = tick.variants[0]!.variantId;

    const approved = await loop.approve(vid);
    expect(approved.status).toBe("applied");
    expect(approved.snapshotBefore).toBe(SKILL_V1);
    expect(appliedPayloads).toEqual([SKILL_V2]);
    expect(afterApply).toEqual(["test-skill"]);

    const skillAfter = (await store.listSkills({ limit: 0 }))[0]!;
    expect(skillAfter.content).toBe(SKILL_V2);
    expect(skillAfter.description).toBe("improved bloom filter description");
    expect(skillAfter.evalStatus).toBe("pending-eval"); // 触发 G2 复评
    expect((await store.getRsiLedger(`apply_${vid}`))?.status).toBe("done");

    const rolledBack = await loop.rollback(vid);
    expect(rolledBack.status).toBe("accepted");
    const skillRestored = (await store.listSkills({ limit: 0 }))[0]!;
    expect(skillRestored.content).toBe(SKILL_V1);
    expect(skillRestored.description).toBe("original description");
    expect(skillRestored.evalStatus).toBe("verified");
    expect(skillRestored.source).toBe("rsi-loop:rollback");
    expect((await store.getRsiLedger(`rollback_${vid}`))?.status).toBe("rolled-back");
    await rm(root, { recursive: true, force: true });
  });

  it("onApplySkill 返回 false → 不标 applied，账本落 aborted", async () => {
    const { root, store, loop } = await setup({
      config: { mode: "skill-only" },
      onPropose: async () => [proposal(SKILL_V2)],
      onApplySkill: async () => false,
    });
    const tick = await loop.tick();
    expect(tick.variants[0]?.status).toBe("accepted");
    expect(tick.run.applied).toHaveLength(0);
    expect(tick.run.errors.join(" ")).toMatch(/apply failed/);
    const vid = tick.variants[0]!.variantId;
    expect((await store.getRsiLedger(`apply_${vid}`))?.status).toBe("aborted");
    await rm(root, { recursive: true, force: true });
  });

  it("frontmatter name 与 target 不一致时拒绝写回（防 skill 名劫持）", async () => {
    const evil = SKILL_V2.replace("name: test-skill", "name: other-skill");
    const { root, loop } = await setup({
      config: { mode: "skill-only" },
      onPropose: async () => [proposal(evil)],
      onApplySkill: async () => true,
    });
    const tick = await loop.tick();
    expect(tick.variants[0]?.status).toBe("accepted");
    expect(tick.run.applied).toHaveLength(0);
    await rm(root, { recursive: true, force: true });
  });
});

describe("RSI 循环健壮性：并发锁 / 岛迁移 / 重采样 / FIX", () => {
  it("并发 3 个 tick 串行执行：totalTicks=3 且 runId 唯一", async () => {
    let seq = 0;
    const { root, store, loop } = await setup({
      onPropose: async () => [
        proposal(`${SKILL_V2}\nvariation ${++seq} with distinct tokens ${seq * 7919}`),
      ],
    });
    const results = await Promise.all([loop.tick(), loop.tick(), loop.tick()]);
    const state = await store.getRsiState();
    expect(state.totalTicks).toBe(3);
    expect(new Set(results.map((r) => r.run.runId)).size).toBe(3);
    expect(results.map((r) => r.run.tickIndex).sort()).toEqual([1, 2, 3]);
    await rm(root, { recursive: true, force: true });
  });

  it("第 10 代触发岛间迁移（复制精英到相邻岛）", async () => {
    let seq = 0;
    const { root, store, loop } = await setup({
      config: { islands: 2, migrationInterval: 10 },
      onPropose: async () => [
        proposal(`${SKILL_V2}\ngeneration token ${++seq} unique words ${"x".repeat(seq)}`),
      ],
    });
    for (let i = 0; i < 10; i++) await loop.tick();
    const all = await store.listVariants({ limit: 0 });
    const migrants = all.filter((v) => v.migrant === true);
    expect(migrants.length).toBeGreaterThan(0);
    const state = await store.getRsiState();
    expect(state.bestVariantId).toBeTruthy();
    expect(Object.keys(state.elites ?? {}).length).toBeGreaterThan(0);
    await rm(root, { recursive: true, force: true });
  });

  it("子代理两段式 + novelty 排斥重采样：重复提案后换父代再生成", async () => {
    let seq = 0;
    const calls: string[] = [];
    const fakeSubagents = {
      startActivation: async (spec: { label: string }) => {
        calls.push(spec.label);
        const text = spec.label === "evolution-rsi-diagnose"
          ? '<DIAGNOSIS>{"problemStatement":"add bloom filter","suggestedStrategy":"full"}</DIAGNOSIS>'
          : `<PROPOSAL>{"kind":"skill","target":"test-skill","change":${JSON.stringify(`${SKILL_V2}\nresample ${++seq} distinct tokens ${seq * 104729}`)},"rationale":"r","expectedEffect":"e"}</PROPOSAL>`;
        return {
          result: Promise.resolve({ output: [{ type: "text", text }], stopReason: "completed" }),
          dispose: async () => undefined,
        };
      },
    } as unknown as RsiLoopDeps["subagents"];

    const { root, loop } = await setup({
      subagents: fakeSubagents,
      parent: {} as Agent,
      // rng=0 → UCB1 选首个未拉过的手臂（diagnose），使两段式路径确定。
      rng: () => 0,
    });
    // 预置两个父代 + 一个与首个生成内容高度重复的档案变体。
    const store = (loop as unknown as { deps: RsiLoopDeps }).deps.store;
    await store.putVariant({
      kind: "skill",
      target: "test-skill",
      payload: "---\nname: test-skill\ndescription: improved bloom filter description\n---\n\nUse the cache key prefix trick, and also add a bloom filter\nfor negative lookups before touching the store.\nresample 1 distinct tokens 104729",
      changesDescription: "seed dup",
      metrics: { quality: 0.9, novelty: 0.9, cost: 0.1 },
      status: "accepted",
      islandId: 0,
      featureCell: "skill:3",
      evalReport: { level: 3, passed: true, results: [], metrics: {}, reason: "ok" },
      generation: 1,
      source: "test",
      evidenceRefs: [],
    });
    const tick = await loop.tick();
    expect(calls.filter((c) => c === "evolution-rsi-diagnose").length).toBeGreaterThanOrEqual(2);
    expect(tick.run.accepted + tick.run.errors.length).toBeGreaterThanOrEqual(1);
    await rm(root, { recursive: true, force: true });
  });

  it("档案全 rejected 时进入 FIX 模式（提示词含 FIX MODE）", async () => {
    let seenPrompt = "";
    const { root, loop } = await setup({
      evaluator: fakeEvaluator(false, 0.1),
      onPropose: async (p) => {
        seenPrompt = p;
        return [proposal(`${SKILL_V2}\nfail ${Math.random()}`)];
      },
    });
    await loop.tick();
    await loop.tick();
    expect(seenPrompt).toContain("FIX MODE");
    await rm(root, { recursive: true, force: true });
  });
});

describe("/evolution rsi 命令", () => {
  it("tick [n] / approve / rollback 分发可用", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "evo-rsi-cmd-"));
    const store = new EvolutionStore(root);
    await store.init();
    await store.putSkill({
      name: "test-skill",
      description: "original description",
      content: SKILL_V1,
      invocation: { modelInvocable: true, userInvocable: false },
      sourceFactIds: ["fact_seed"],
      evidenceRefs: [{ path: "docs/x.md", startLine: 1, endLine: 1, sha256: "a".repeat(64) }],
      source: "test",
    });
    let seq = 0;
    const loop = new RSILoop({
      store,
      recall: null as never,
      sandbox: null as never,
      evaluator: fakeEvaluator(true),
      config: {
        mode: "supervised",
        maxVariants: 200,
        islands: 3,
        proposalsPerTick: 1,
        requireImprovement: true,
        noveltyThreshold: 0.05,
        provider: "spawn",
      },
      onPropose: async () => [
        proposal(`${SKILL_V2}\ncmd variation ${++seq} unique words ${seq * 31}`),
      ],
      onApplySkill: async () => true,
    });
    const deps = { store, promoter: new Promoter(), rsiLoop: loop };

    const tickRes = await dispatchCommand(deps, "rsi tick 2");
    expect(tickRes.kind).toBe("success");
    const variants = await store.listVariants({ limit: 0 });
    expect(variants.length).toBeGreaterThanOrEqual(1);
    const vid = variants[0]!.variantId;

    const approveRes = await dispatchCommand(deps, `rsi approve ${vid}`);
    expect(approveRes.kind).toBe("success");
    expect(JSON.parse(approveRes.text).status).toBe("applied");

    const rollbackRes = await dispatchCommand(deps, `rsi rollback ${vid}`);
    expect(rollbackRes.kind).toBe("success");
    expect(JSON.parse(rollbackRes.text).status).toBe("accepted");
    await rm(root, { recursive: true, force: true });
  });
});

describe("G2 LLM 判分回归：真实 SubagentRuntime 仅有 startActivation", () => {
  it("startActivation-only 接缝不再静默回退", async () => {
    let used = "";
    const seam: JudgeSeam = {
      subagents: {
        startActivation: async (opts) => {
          used = opts.label;
          return {
            result: Promise.resolve({ output: [{ type: "text", text: "0.8" }], stopReason: "completed" }),
            dispose: async () => undefined,
          };
        },
      },
      parent: {},
      signal: new AbortController().signal,
    };
    const score = await judgeSkillUsefulness(seam, "how to cache?", "use redis");
    expect(score).toBe(0.8);
    expect(used).toBe("evolution-g2-judge");
  });
});
