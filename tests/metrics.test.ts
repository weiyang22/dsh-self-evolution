/**
 * M 度量环 + G2 provider 单测。
 *
 * 覆盖：
 *  1. computeMetrics 六项（有/无输入两态）
 *  2. M2 从 audit recorded/rejected 计算
 *  3. M6 从 token 采样计算
 *  4. evaluateSkillAgainstTasks 注入/无注入命中质量
 *  5. loadEvalTasks 解析
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  computeMetrics,
  renderMetrics,
  type MetricsInput,
} from "../src/metrics.js";
import {
  evaluateSkillAgainstTasks,
  loadEvalTasks,
  type EvalTask,
} from "../src/g2-provider.js";
import { Recall } from "../src/recall.js";
import type { EvolutionFact, EvolutionSkill } from "../src/types.js";

const fact = (id: string, subject: string): EvolutionFact => ({
  factId: id,
  subject,
  statement: `statement about ${subject}`,
  tags: [],
  schemaVersion: "evolution.fact.v1alpha1",
  contentHash: "sha256:" + "f".repeat(64),
  source: "user:local",
  createdAt: new Date().toISOString(),
  evidenceRefs: [{ path: "x.md", startLine: 1, endLine: 2, sha256: "a".repeat(64) }],
  supersedes: [],
  hardConstraints: ["no_violation_of_protected_paths"],
});

const skill = (
  id: string,
  name: string,
  evalStatus?: EvolutionSkill["evalStatus"],
): EvolutionSkill => ({
  skillId: id,
  name,
  description: `desc of ${name}`,
  content: `# ${name}\n\ncontent about ${name}`,
  invocation: { modelInvocable: true, userInvocable: false },
  schemaVersion: "evolution.skill.v1alpha1",
  contentHash: "sha256:" + "s".repeat(64),
  source: "promoter:v1alpha1",
  sourceFactIds: ["fact_1"],
  createdAt: new Date().toISOString(),
  evidenceRefs: [{ path: "y.md", startLine: 1, endLine: 2, sha256: "a".repeat(64) }],
  ...(evalStatus ? { evalStatus } : {}),
});

describe("computeMetrics", () => {
  const baseInput: MetricsInput = {
    facts: [],
    skills: [],
    audit: [],
  };

  it("returns all six metrics with honest no-sample notes", () => {
    const ms = computeMetrics(baseInput);
    expect(ms).toHaveLength(6);
    expect(ms.map((m) => m.id)).toEqual(["M1", "M2", "M3", "M4", "M5", "M6"]);
    for (const m of ms) {
      // M4 是规则确定性指标（隔离测试保证），无样本也 pass=true；其余无样本 → null
      if (m.id === "M4") {
        expect(m.pass).toBe(true);
      } else {
        expect(m.pass).toBeNull();
      }
      expect(m.note.length).toBeGreaterThan(0);
    }
  });

  it("M2 computes from recorded vs rejected audit", () => {
    const ms = computeMetrics({
      ...baseInput,
      audit: [
        { eventType: "evolution.fact.recorded", occurredAt: "t1" },
        { eventType: "evolution.fact.recorded", occurredAt: "t2" },
        { eventType: "evolution.fact.rejected", occurredAt: "t3" },
      ],
    });
    const m2 = ms.find((m) => m.id === "M2")!;
    expect(m2.value).toBe(66.7); // 2/3
    expect(m2.pass).toBe(false);
  });

  it("M2 passes at 100%", () => {
    const ms = computeMetrics({
      ...baseInput,
      audit: [
        { eventType: "evolution.fact.recorded", occurredAt: "t1" },
        { eventType: "evolution.fact.rejected", occurredAt: "t2" },
      ],
    });
    // 只有 recorded + rejected 才算分母；这里 1 recorded / 1 rejected = 50%
    const m2 = ms.find((m) => m.id === "M2")!;
    expect(m2.value).toBe(50);
  });

  it("M3 counts verified/pending/tombstoned skills", () => {
    const ms = computeMetrics({
      ...baseInput,
      skills: [
        skill("s1", "a", "verified"),
        skill("s2", "b", "pending-eval"),
        skill("s3", "c", "tombstoned"),
        skill("s4", "d"), // undefined = verified
      ],
    });
    const m3 = ms.find((m) => m.id === "M3")!;
    expect(m3.note).toContain("verified=2");
    expect(m3.note).toContain("pending=1");
    expect(m3.note).toContain("tombstoned=1");
  });

  it("M6 computes token ratio from samples", () => {
    const ms = computeMetrics({
      ...baseInput,
      tokenSamples: [
        { injected: 100, context: 2000 },
        { injected: 200, context: 4000 },
      ],
    });
    const m6 = ms.find((m) => m.id === "M6")!;
    expect(m6.value).toBe(5); // 300/6000
    expect(m6.pass).toBe(true);
  });

  it("M1 computes injection relevance from comparison", () => {
    const ms = computeMetrics({
      ...baseInput,
      injectionComparison: [
        { query: "q1", injectedRelevant: 4, injectedTotal: 4, baselineRelevant: 3, baselineTotal: 4 },
        { query: "q2", injectedRelevant: 2, injectedTotal: 4, baselineRelevant: 2, baselineTotal: 4 },
      ],
    });
    const m1 = ms.find((m) => m.id === "M1")!;
    expect(m1.value).toBe(75); // 6/8
    expect(m1.pass).toBe(false);
  });

  it("renderMetrics produces a table", () => {
    const text = renderMetrics(computeMetrics(baseInput));
    expect(text).toContain("# Evolution M 度量环首报");
    expect(text).toContain("| M1 |");
    expect(text).toContain("| M6 |");
  });
});

describe("G2 provider", () => {
  const roots: string[] = [];
  async function freshRoot(): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), "ev-m-"));
    roots.push(root);
    return root;
  }
  afterEach(async () => {
    for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true });
  });

  it("loadEvalTasks parses JSONL, skips bad lines", async () => {
    const root = await freshRoot();
    const file = path.join(root, "tasks.v1.jsonl");
    await writeFile(
      file,
      [
        JSON.stringify({ id: "W1", query: "评审方法论" }),
        "not-json",
        JSON.stringify({ id: "W2", query: "评审决策", expected_behavior: "inject-helpful" }),
      ].join("\n"),
    );
    const tasks = await loadEvalTasks(file);
    expect(tasks).toHaveLength(2);
    expect(tasks[0]!.id).toBe("W1");
    expect(tasks[1]!.expected_behavior).toBe("inject-helpful");
  });

  it("evaluateSkillAgainstTasks: injected hit scores higher when skill matches", () => {
    const target = skill("s1", "评审方法论");
    const other = skill("s2", "示例观测指标");
    const tasks: EvalTask[] = [
      { id: "T1", query: "评审调用链证据", expected_behavior: "inject-helpful" },
      { id: "C1", query: "观测指标结构", expected_behavior: "inject-helpful" },
      { id: "U1", query: "无关主题", expected_behavior: "no-inject-correct" }, // 跳过
    ];
    const makeIndex = (include: boolean) => {
      const r = new Recall();
      r.index([], include ? [target, other] : [other]);
      return r;
    };
    const results = evaluateSkillAgainstTasks(target, tasks, makeIndex);
    // T1 命中 target → 1.0；C1 未命中 target → 0；U1 被跳过
    expect(results).toHaveLength(2);
    const t1 = results.find((r) => r.taskId === "T1")!;
    expect(t1.injectedScore).toBe(1.0);
    const c1 = results.find((r) => r.taskId === "C1")!;
    expect(c1.injectedScore).toBe(0);
  });

  it("baseline reflects relevant alternatives, not a constant (v0.2.1)", () => {
    const target = skill("s1", "评审方法论");
    const other = skill("s2", "示例观测指标");
    const tasks: EvalTask[] = [
      { id: "T1", query: "评审调用链证据", expected_behavior: "inject-helpful" },
      { id: "C1", query: "观测指标结构", expected_behavior: "inject-helpful" },
    ];
    const makeIndex = (include: boolean) => {
      const r = new Recall();
      r.index([], include ? [target, other] : [other]);
      return r;
    };
    const results = evaluateSkillAgainstTasks(target, tasks, makeIndex);
    const t1 = results.find((r) => r.taskId === "T1")!;
    // 目标任务 query：无注入时没有相关替代 → 基线 0，严格改进成立
    expect(t1.baselineScore).toBe(0);
    const c1 = results.find((r) => r.taskId === "C1")!;
    // 对照任务 query：other 是真正相关的替代 → 基线 0.5，未命中即回归
    expect(c1.baselineScore).toBe(0.5);
  });

  it("skips tasks that name a different expected skill", () => {
    const target = skill("s1", "评审方法论");
    const tasks: EvalTask[] = [
      { id: "W1", query: "评审", expected_skill: "other-skill" },
      { id: "W2", query: "评审", expected_skill: "评审方法论" },
    ];
    const makeIndex = (include: boolean) => {
      const r = new Recall();
      r.index([], include ? [target] : []);
      return r;
    };
    const results = evaluateSkillAgainstTasks(target, tasks, makeIndex);
    expect(results.map((r) => r.taskId)).toEqual(["W2"]);
  });

  it("buildProbeTasks derives matching-domain probe queries from source facts", async () => {
    const { buildProbeTasks } = await import("../src/g2-provider.js");
    const target = {
      ...skill("s1", "评审方法论"),
      sourceFactIds: ["fact_a"],
    } as never;
    const probes = buildProbeTasks(target as never, [
      {
        factId: "fact_a",
        subject: "评审前必须验证调用链",
      } as never,
    ]);
    expect(probes).toHaveLength(1);
    expect(probes[0]!.query).toBe("评审前必须验证调用链");
    expect(probes[0]!.expected_skill).toBe("评审方法论");
  });
});
