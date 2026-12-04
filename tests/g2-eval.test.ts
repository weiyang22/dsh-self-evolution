/**
 * G2 eval gate 单测。
 *
 * 覆盖：
 *  1. decideVerdict：无回归 → verified；有回归 → tombstoned；空结果 fail-closed
 *  2. isSkillVisible：undefined/verified 可见；pending-eval/tombstoned 不可见
 *  3. runner：无 provider 保持 pending-eval；有 provider 翻转 + audit
 *  4. store 三态转移：pending-eval → verified/tombstoned；非法转移抛错；幂等
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { EvolutionStore } from "../src/store.js";
import {
  decideVerdict,
  isSkillVisible,
  type EvalResult,
} from "../src/g2-eval.js";
import { runSkillEval } from "../src/g2-runner.js";

const ev = (p: string, s: number, e: number) => ({
  path: p,
  startLine: s,
  endLine: e,
  sha256: "a".repeat(64),
});

const skillInput = {
  name: "test-skill",
  description: "desc",
  content: "content",
  invocation: { modelInvocable: true, userInvocable: false },
  sourceFactIds: ["fact_1"],
  evidenceRefs: [ev("a.md", 1, 1)],
};

describe("decideVerdict", () => {
  it("verified when no regression across task pairs", () => {
    const results: EvalResult[] = [
      { taskId: "W1", injectedScore: 0.8, baselineScore: 0.7 },
      { taskId: "W2", injectedScore: 0.6, baselineScore: 0.6 },
    ];
    const report = decideVerdict(results);
    expect(report.verdict).toBe("verified");
    expect(report.regressions).toBe(0);
    expect(report.improvementsOrParity).toBe(2);
  });

  it("tombstoned when any task pair regresses", () => {
    const results: EvalResult[] = [
      { taskId: "W1", injectedScore: 0.9, baselineScore: 0.9 },
      { taskId: "W2", injectedScore: 0.3, baselineScore: 0.8 }, // regression
    ];
    const report = decideVerdict(results);
    expect(report.verdict).toBe("tombstoned");
    expect(report.regressions).toBe(1);
  });

  it("fail-closed on empty results (tombstoned)", () => {
    const report = decideVerdict([]);
    expect(report.verdict).toBe("tombstoned");
    expect(report.reason).toMatch(/no eval results/);
  });

  it("tombstoned when all pairs are parity (no strict improvement, v0.2.1)", () => {
    // 0 对 0 基线也算「无回归」，但注入没有增量价值 → tombstoned。
    // 这是 v0.2.1 修掉的漏洞：从不命中的 skill 不能再靠全对持平通过。
    const results: EvalResult[] = [
      { taskId: "W1", injectedScore: 0, baselineScore: 0 },
      { taskId: "W2", injectedScore: 0, baselineScore: 0 },
    ];
    const report = decideVerdict(results);
    expect(report.verdict).toBe("tombstoned");
    expect(report.improvements).toBe(0);
    expect(report.reason).toMatch(/no strict improvement/);
  });

  it("improvement requirement can be disabled explicitly", () => {
    const results: EvalResult[] = [
      { taskId: "W1", injectedScore: 0.5, baselineScore: 0.5 },
    ];
    const report = decideVerdict(results, { requireImprovement: false });
    expect(report.verdict).toBe("verified");
  });

  it("majority mode: tombstoned only when >50% regress", () => {
    const results: EvalResult[] = [
      { taskId: "A", injectedScore: 0.5, baselineScore: 0.4 }, // improvement
      { taskId: "B", injectedScore: 0.3, baselineScore: 0.8 }, // regression
      { taskId: "C", injectedScore: 0.6, baselineScore: 0.5 }, // improvement
    ];
    // requireAllNonRegressive=false → 只有 >50% 回归才 tombstone
    const report = decideVerdict(results, false);
    expect(report.verdict).toBe("verified");
    // 默认（requireAllNonRegressive=true）→ 任何回归即 tombstone
    const strict = decideVerdict(results, true);
    expect(strict.verdict).toBe("tombstoned");
  });
});

describe("isSkillVisible", () => {
  it("undefined and verified are visible (backward compat)", () => {
    expect(isSkillVisible(undefined)).toBe(true);
    expect(isSkillVisible("verified")).toBe(true);
  });
  it("pending-eval and tombstoned are hidden", () => {
    expect(isSkillVisible("pending-eval")).toBe(false);
    expect(isSkillVisible("tombstoned")).toBe(false);
  });
});

describe("store skill eval transitions", () => {
  const roots: string[] = [];
  async function freshStore(): Promise<EvolutionStore> {
    const root = await mkdtemp(path.join(tmpdir(), "ev-g2-"));
    roots.push(root);
    const store = new EvolutionStore({ root, requireAudit: true });
    await store.init();
    return store;
  }
  afterEach(async () => {
    for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true });
  });

  it("promotes with pending-eval status by default when requested", async () => {
    const store = await freshStore();
    const skill = await store.putSkill({ ...skillInput, evalStatus: "pending-eval" });
    expect(skill.evalStatus).toBe("pending-eval");
  });

  it("promote without evalStatus leaves it undefined (backward compat)", async () => {
    const store = await freshStore();
    const skill = await store.putSkill(skillInput);
    expect(skill.evalStatus).toBeUndefined();
  });

  it("transitions pending-eval → verified and writes audit", async () => {
    const store = await freshStore();
    const skill = await store.putSkill({ ...skillInput, evalStatus: "pending-eval" });
    const updated = await store.updateSkillEvalStatus(skill.skillId, "verified");
    expect(updated.evalStatus).toBe("verified");
    const audit = await store.listAudit();
    const ev = audit.find((e) => e.eventType === "evolution.skill.evaluated");
    expect(ev?.payload).toMatchObject({ from: "pending-eval", to: "verified" });
  });

  it("rejects transition from verified (only pending-eval can transition)", async () => {
    const store = await freshStore();
    const skill = await store.putSkill(skillInput); // undefined = verified
    await expect(
      store.updateSkillEvalStatus(skill.skillId, "tombstoned"),
    ).rejects.toThrow(/only pending-eval/);
  });

  it("is idempotent for the same target status", async () => {
    const store = await freshStore();
    const skill = await store.putSkill({ ...skillInput, evalStatus: "pending-eval" });
    const first = await store.updateSkillEvalStatus(skill.skillId, "tombstoned");
    const again = await store.updateSkillEvalStatus(skill.skillId, "tombstoned");
    expect(first.evalStatus).toBe("tombstoned");
    expect(again.evalStatus).toBe("tombstoned");
  });
});

describe("runSkillEval (G2 runner)", () => {
  const roots: string[] = [];
  async function freshStore(): Promise<EvolutionStore> {
    const root = await mkdtemp(path.join(tmpdir(), "ev-g2r-"));
    roots.push(root);
    const store = new EvolutionStore({ root, requireAudit: true });
    await store.init();
    return store;
  }
  afterEach(async () => {
    for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true });
  });

  it("keeps pending-eval when no eval results provider is wired", async () => {
    const store = await freshStore();
    const skill = await store.putSkill({ ...skillInput, evalStatus: "pending-eval" });
    const status = await runSkillEval(store, skill.skillId, undefined);
    expect(status).toBe("pending-eval");
    expect((await store.getSkill(skill.skillId))?.evalStatus).toBe("pending-eval");
  });

  it("flips to verified when provider returns non-regressive results", async () => {
    const store = await freshStore();
    const skill = await store.putSkill({ ...skillInput, evalStatus: "pending-eval" });
    const status = await runSkillEval(store, skill.skillId, async () => [
      { taskId: "W1", injectedScore: 0.9, baselineScore: 0.5 },
      { taskId: "W2", injectedScore: 0.7, baselineScore: 0.6 },
    ]);
    expect(status).toBe("verified");
    expect((await store.getSkill(skill.skillId))?.evalStatus).toBe("verified");
  });

  it("tombstones on regression or empty provider result", async () => {
    const store = await freshStore();
    const skill = await store.putSkill({ ...skillInput, evalStatus: "pending-eval" });
    const status = await runSkillEval(store, skill.skillId, async () => [
      { taskId: "W1", injectedScore: 0.2, baselineScore: 0.9 },
    ]);
    expect(status).toBe("tombstoned");

    const skill2 = await store.putSkill({
      ...skillInput,
      name: "skill2",
      evalStatus: "pending-eval",
    });
    const status2 = await runSkillEval(store, skill2.skillId, async () => []);
    expect(status2).toBe("tombstoned");
  });
});
