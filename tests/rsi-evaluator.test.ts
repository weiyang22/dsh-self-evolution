import { describe, expect, it } from "vitest";

import { Recall } from "../src/recall.js";
import type { EvalTask } from "../src/g2-provider.js";
import type { EvolutionSkill } from "../src/types.js";
import {
  CascadeEvaluator,
  splitTasksDeterministic,
  type EvaluateInput,
} from "../src/rsi/evaluator.js";
import { SandboxRunner } from "../src/rsi/sandbox.js";

function makeSkill(name: string, content: string): EvolutionSkill {
  return {
    skillId: `skill_${name}`,
    name,
    description: "",
    content,
    invocation: { modelInvocable: true, userInvocable: false },
    sourceFactIds: ["f1"],
    schemaVersion: "evolution.skill.v1alpha1",
    contentHash: "sha256:x",
    source: "test",
    createdAt: new Date(0).toISOString(),
    evidenceRefs: [],
    hardConstraints: [],
    evalStatus: "verified",
    utility: { ewma: 0, samples: 0, lastUpdatedAt: new Date(0).toISOString() },
    followMisses: 0,
  };
}

const TASKS: EvalTask[] = Array.from({ length: 10 }, (_, i) => ({
  id: `t${i}`,
  query: `cache topic ${i}`,
}));

function buildPoolIndex(pool: EvolutionSkill[]) {
  return (overrides: Array<{ name: string; content: string }>): Recall => {
    const map = new Map(overrides.map((o) => [o.name, o.content]));
    const merged = pool.map((s) =>
      map.has(s.name) ? { ...s, content: map.get(s.name)! } : s,
    );
    for (const o of overrides) {
      if (!pool.some((s) => s.name === o.name)) merged.push(makeSkill(o.name, o.content));
    }
    const r = new Recall();
    r.index([], merged);
    return r;
  };
}

const PARENT = makeSkill(
  "s",
  "---\nname: s\ndescription: parent\n---\nparent body",
);

function input(overrides: Partial<EvaluateInput> = {}): EvaluateInput {
  return {
    kind: "skill",
    target: "s",
    payload: "---\nname: s\ndescription: cand\n---\ncandidate body",
    parent: null,
    parentSkill: PARENT,
    ...overrides,
  };
}

describe("splitTasksDeterministic", () => {
  it("0/1 任务不伪造 heldout；≥2 任务切出不相交且确定的子集", () => {
    expect(splitTasksDeterministic([])).toEqual({ bench: [], heldout: [] });
    expect(splitTasksDeterministic([TASKS[0]!]).heldout).toEqual([]);
    const a = splitTasksDeterministic(TASKS, 0.3);
    const b = splitTasksDeterministic(TASKS, 0.3);
    expect(a.heldout).toHaveLength(3);
    expect(a.bench).toHaveLength(7);
    expect(a.heldout.map((t) => t.id)).toEqual(b.heldout.map((t) => t.id));
    const overlap = a.heldout.filter((h) => a.bench.some((x) => x.id === h.id));
    expect(overlap).toEqual([]);
  });
});

describe("CascadeEvaluator", () => {
  it("LLM 判分：候选优于父代 → 通过，记录 scoringMode 与真实 cost", async () => {
    const ev = new CascadeEvaluator({
      buildIndex: buildPoolIndex([PARENT]),
      sandbox: new SandboxRunner(),
      tasks: TASKS,
      judge: async (_q, guidance) => (guidance.includes("candidate") ? 0.9 : 0.5),
    });
    const out = await ev.evaluate(input());
    expect(out.report.passed).toBe(true);
    expect(out.report.scoringMode).toBe("llm-judge");
    expect(out.quality).toBeCloseTo(0.9);
    expect(out.report.metrics["llmCalls"]).toBeGreaterThan(10);
    expect(out.cost).toBeGreaterThan(0);
  });

  it("独立 held-out 回归失败 → fail-closed 拒绝", async () => {
    // 前 7 题候选胜，后 3 题（heldout）候选劣于父代。
    const ev = new CascadeEvaluator({
      buildIndex: buildPoolIndex([PARENT]),
      sandbox: new SandboxRunner(),
      tasks: TASKS,
      judge: async (q, guidance) => {
        const idx = Number(q.split(" ").pop());
        if (idx >= 7) return guidance.includes("candidate") ? 0.2 : 0.8;
        return guidance.includes("candidate") ? 0.9 : 0.5;
      },
    });
    // 强制把 t7..t9 放进 heldout：显式 heldoutTasks。
    const evExplicit = new CascadeEvaluator({
      buildIndex: buildPoolIndex([PARENT]),
      sandbox: new SandboxRunner(),
      tasks: TASKS.slice(0, 7),
      heldoutTasks: TASKS.slice(7),
      judge: async (q, guidance) => {
        const idx = Number(q.split(" ").pop());
        if (idx >= 7) return guidance.includes("candidate") ? 0.2 : 0.8;
        return guidance.includes("candidate") ? 0.9 : 0.5;
      },
    });
    void ev;
    const out = await evExplicit.evaluate(input());
    expect(out.report.passed).toBe(false);
    expect(out.report.reason).toMatch(/held-out regression/);
  });

  it("judge 返回 null → 整体回退检索评分，且全量池基线不再恒 0", async () => {
    const rival = makeSkill("rival", "---\nname: rival\ndescription: cache\n---\ncache topic");
    const ev = new CascadeEvaluator({
      buildIndex: buildPoolIndex([PARENT, rival]),
      sandbox: new SandboxRunner(),
      tasks: TASKS,
      judge: async () => null,
    });
    const out = await ev.evaluate(
      input({
        parentSkill: null,
        payload: "---\nname: s\ndescription: cache\n---\ncache topic",
      }),
    );
    expect(out.report.scoringMode).toBe("retrieval");
    // 全量池中存在相关替代 rival → 种子变体未严格超过基线（1.0 > 1.0 不成立）。
    expect(out.report.metrics["parentQuality"]).toBe(1.0);
    expect(out.report.passed).toBe(false);
  });

  it("DGM 动态全量门槛：低于阈值跳过昂贵 L3 判分", async () => {
    let calls = 0;
    const ev = new CascadeEvaluator({
      buildIndex: buildPoolIndex([PARENT]),
      sandbox: new SandboxRunner(),
      tasks: TASKS,
      judge: async (_q, guidance) => {
        calls += 1;
        return guidance.includes("candidate") ? 0.5 : 0.1;
      },
    });
    const out = await ev.evaluate(
      input({
        fullEvalThreshold: 0.8,
        parent: {
          variantId: "var_parent",
          generation: 1,
          kind: "skill",
          target: "s",
          payload: PARENT.content,
          changesDescription: "",
          metrics: { quality: 0.5, novelty: 0.5, cost: 0.2 },
          status: "accepted",
          islandId: 0,
          featureCell: "skill:2",
          evalReport: { level: 3, passed: true, results: [], metrics: {}, reason: "ok" },
          schemaVersion: "evolution.variant.v1alpha1",
          contentHash: "sha256:p",
          source: "test",
          createdAt: new Date(0).toISOString(),
          evidenceRefs: [],
          hardConstraints: [],
        },
      }),
    );
    expect(out.quality).toBeCloseTo(0.5);
    expect(out.report.metrics["l3Skipped"]).toBe(1);
    expect(calls).toBeLessThanOrEqual(14); // 只跑 L2（7 题 × 2），未跑 L3
  });

  it("code 变体：TypeScript 类型注解经类型擦除后通过 L1，坏语法拒绝", async () => {
    const ev = new CascadeEvaluator(
      {
        buildIndex: buildPoolIndex([]),
        sandbox: new SandboxRunner(),
        tasks: [{ id: "c1", query: "ts" }],
      },
      { requireImprovement: false, regressionTolerance: 0, smokeCheck: true },
    );
    const good = await ev.evaluate({
      kind: "code",
      target: "src/foo.ts",
      payload: "interface Foo { x: number }\nexport const a: Foo = { x: 1 };\n// padding padding padding",
      parent: null,
      parentSkill: null,
    });
    expect(good.report.level).toBe(3);
    expect(good.report.metrics["l1"]).toBe(1);

    const bad = await ev.evaluate({
      kind: "code",
      target: "src/foo.ts",
      payload: "export const broken: = ; // padding padding padding",
      parent: null,
      parentSkill: null,
    });
    expect(bad.report.level).toBe(1);
    expect(bad.report.passed).toBe(false);
  });
});
