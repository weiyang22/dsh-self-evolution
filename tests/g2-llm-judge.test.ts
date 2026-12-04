/**
 * G2 LLM 判分单测 — v0.3 效度修复。
 *
 * 覆盖：
 *  1. parseScore：合法/非法 LLM 输出解析
 *  2. judgeSkillUsefulness：subagent 正常返回 / 失败 / 输出不可解析
 *  3. evaluateSkillWithJudge：LLM 分数替代检索排名；判分不可用 → 整体
 *     返回 null（调用方回退检索路径）
 */
import { describe, expect, it } from "vitest";

import { parseScore, judgeSkillUsefulness } from "../src/g2-llm-judge.js";
import { evaluateSkillWithJudge } from "../src/g2-provider.js";
import { Recall } from "../src/recall.js";
import type { EvolutionSkill } from "../src/types.js";

function skill(name: string, content: string): EvolutionSkill {
  return {
    skillId: `skill_${name}`,
    name,
    description: `desc of ${name}`,
    content,
    invocation: "manual",
    evalStatus: "pending-eval",
    schemaVersion: "evolution.skill.v1alpha1",
    contentHash: "sha256:" + "a".repeat(64),
    source: "test",
    sourceFactIds: [],
    hardConstraints: [],
    createdAt: "2026-11-24T00:00:00.000Z",
    supersedes: [],
  } as unknown as EvolutionSkill;
}

/** 构造一个返回固定文本的 mock subagent 接缝。 */
function mockSeam(responses: string[] | Error) {
  let call = 0;
  return {
    subagents: {
      async start(_provider: string, _opts: unknown) {
        if (responses instanceof Error) throw responses;
        const text = responses[call % responses.length] as string;
        call += 1;
        return {
          result: Promise.resolve({
            output: [{ type: "text", text }],
            stopReason: "end_turn",
          }),
          dispose: async () => {},
        };
      },
    },
    parent: { id: "parent-1" },
    signal: new AbortController().signal,
  };
}

describe("parseScore", () => {
  it("parses valid 0-1 scores", () => {
    expect(parseScore("0.7")).toBe(0.7);
    expect(parseScore("1")).toBe(1);
    expect(parseScore("0")).toBe(0);
    expect(parseScore("The score is 0.85.")).toBe(0.85);
  });

  it("returns null for unparseable or out-of-range output", () => {
    expect(parseScore("no number here")).toBeNull();
    expect(parseScore("")).toBeNull();
    expect(parseScore("1.5")).toBeNull();
    expect(parseScore("-0.3")).toBeNull();
  });
});

describe("judgeSkillUsefulness", () => {
  it("returns the parsed score on success", async () => {
    const seam = mockSeam(["0.8"]);
    const score = await judgeSkillUsefulness(seam, "task", "guidance");
    expect(score).toBe(0.8);
  });

  it("returns null when the subagent throws", async () => {
    const seam = mockSeam(new Error("subagent unavailable"));
    const score = await judgeSkillUsefulness(seam, "task", "guidance");
    expect(score).toBeNull();
  });

  it("returns null when the output is unparseable", async () => {
    const seam = mockSeam(["I cannot rate this."]);
    const score = await judgeSkillUsefulness(seam, "task", "guidance");
    expect(score).toBeNull();
  });
});

describe("evaluateSkillWithJudge", () => {
  const target = skill("target", "How to rotate auth tokens safely");
  const alternative = skill(
    "other",
    "How to refresh an expired token and manage sessions",
  );
  // 基线对照取「最相关的可见替代 skill」——与生产一致，alternative 需可见。
  alternative.evalStatus = "verified";
  const tasks = [
    { id: "T1", query: "auth token rotation", expected_behavior: "inject-helpful" },
    { id: "T2", query: "sourdough starter", expected_behavior: "inject-helpful" },
    { id: "S1", query: "skip me", expected_behavior: "no-inject-correct" },
  ];
  const makeIndex = (include: boolean) => {
    const r = new Recall();
    r.index([], include ? [target, alternative] : [alternative]);
    return r;
  };

  it("uses LLM usefulness scores instead of retrieval rank", async () => {
    // 目标 skill 判 0.9；替代 skill 判 0.1 → 严格改进。
    const judge = async (query: string, guidance: string) =>
      guidance.includes("auth token") ? 0.9 : 0.1;
    const results = await evaluateSkillWithJudge(target, tasks, makeIndex, judge);
    expect(results).not.toBeNull();
    const t1 = results!.find((r) => r.taskId === "T1")!;
    expect(t1.injectedScore).toBe(0.9);
    // 基线 = 最相关替代 skill（sourdough）的 LLM 分数。
    expect(t1.baselineScore).toBe(0.1);
  });

  it("returns null (caller falls back) when any judge call fails", async () => {
    let calls = 0;
    const judge = async () => {
      calls += 1;
      return calls === 2 ? null : 0.5; // 第二次判分失败
    };
    const results = await evaluateSkillWithJudge(target, tasks, makeIndex, judge);
    expect(results).toBeNull();
  });

  it("baseline uses an empty-guidance judge score when no alternative exists", async () => {
    const makeIndexSolo = () => {
      const r = new Recall();
      r.index([], [target]);
      return r;
    };
    // 无替代 skill → baseline = judge(task, "")（空 guidance = 无注入表现），
    // 不再是硬编码 0——否则「injected > 0」的改进判据近乎空洞。
    const judge = async (_q: string, guidance: string) =>
      guidance ? 0.9 : 0;
    const results = await evaluateSkillWithJudge(
      target,
      tasks,
      makeIndexSolo,
      judge,
    );
    const t1 = results!.find((r) => r.taskId === "T1")!;
    expect(t1.injectedScore).toBe(0.9);
    expect(t1.baselineScore).toBe(0);
  });

  it("caps the number of judged tasks", async () => {
    let judged = 0;
    const judge = async () => {
      judged += 1;
      return 0.5;
    };
    const manyTasks = Array.from({ length: 30 }, (_, i) => ({
      id: `T${i}`,
      query: `query ${i}`,
      expected_behavior: "inject-helpful",
    }));
    await evaluateSkillWithJudge(target, manyTasks, makeIndex, judge, 5);
    // maxTasks=5 截的是任务数；每任务 2 次判分（目标 + 替代基线）= 10。
    expect(judged).toBe(10);
  });
});
