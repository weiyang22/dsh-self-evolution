/**
 * v0.4 · 弱 skill / 偏离 skill 自动淘汰——三层通路的单元测试：
 *  1. 证据传导：skillStalenessStatus + 注入层 annotate/exclude
 *  2. 周期性重评：selectDueForReeval + store.reopenSkillEval + evaluatedAt
 *  3. 跟随率：store.recordSkillFollow 计数语义
 * 存储层断言对 file 与 sqlite 两个后端各跑一遍（duck-type 契约）。
 */
import { describe, expect, it } from "vitest";

import { selectDueForReeval } from "../src/g2-eval.js";
import {
  DEFAULT_INJECT_CONFIG,
  buildMemorySection,
} from "../src/inject.js";
import type { Recall, RecallHit } from "../src/recall.js";
import { skillStalenessStatus } from "../src/staleness.js";
import { EvolutionStore } from "../src/store.js";
import { SqliteStore } from "../src/sqlite-store.js";
import type { EvolutionSkill } from "../src/types.js";

const ev = (
  path: string,
  startLine: number,
  endLine: number,
  sha = "a".repeat(64),
) => ({ path, startLine, endLine, sha256: sha });

// ─── 1 · 证据传导 ────────────────────────────────────────────────────

describe("skillStalenessStatus", () => {
  const statusOf = (id: string) =>
    id === "f_missing"
      ? "missing"
      : id === "f_changed"
        ? "changed"
        : id === "f_fresh"
          ? "fresh"
          : "unknown";

  it("propagates the worst source-fact status (missing wins over changed)", () => {
    expect(
      skillStalenessStatus(["f_fresh", "f_changed", "f_missing"], statusOf),
    ).toBe("missing");
    expect(skillStalenessStatus(["f_fresh", "f_changed"], statusOf)).toBe(
      "changed",
    );
  });

  it("returns undefined when no source fact is stale (fresh/unknown → 不标注)", () => {
    expect(skillStalenessStatus(["f_fresh"], statusOf)).toBeUndefined();
    expect(skillStalenessStatus(["f_nope"], statusOf)).toBeUndefined();
    expect(skillStalenessStatus([], statusOf)).toBeUndefined();
  });
});

// ─── 注入层：skill 过期标注 / 排除 ──────────────────────────────────

type SkillHit = RecallHit<EvolutionSkill>;

function skillHit(
  score: number,
  name: string,
  sourceFactIds: string[],
): SkillHit {
  return {
    score,
    matchedTerms: ["y"],
    record: {
      skillId: `skill_${name}`,
      name,
      description: `${name} description`,
      content: "body",
      invocation: { modelInvocable: true, userInvocable: false },
      evalStatus: "verified",
      sourceFactIds,
      schemaVersion: "evolution.skill.v1alpha1",
      contentHash: "sha256:" + "b".repeat(64),
      source: "system",
      createdAt: "2026-11-24T00:00:00.000Z",
      evidenceRefs: [],
      hardConstraints: [],
    } as unknown as EvolutionSkill,
  };
}

const stubRecall = (skills: SkillHit[]) =>
  ({ search: () => ({ facts: [], skills }) }) as unknown as Recall;

const staleSkillOf = (skill: EvolutionSkill) =>
  skillStalenessStatus(
    skill.sourceFactIds,
    (id) => (id === "fact_old" ? "changed" : "fresh"),
  );

describe("buildMemorySection · stale skill policy (v0.4)", () => {
  const skills = [
    skillHit(10, "fresh-skill", ["fact_new"]),
    skillHit(9, "stale-skill", ["fact_old"]),
  ];

  it("annotate: 行尾标注过期 skill，新鲜 skill 不标", () => {
    const out = buildMemorySection(stubRecall(skills), "query", {
      ...DEFAULT_INJECT_CONFIG,
      staleSkillPolicy: "annotate",
      staleSkillOf,
    });
    expect(out).toContain("stale-skill");
    expect(out).toMatch(/stale-skill description \[STALE: evidence changed\]/);
    expect(out).not.toMatch(/fresh-skill description \[STALE/);
  });

  it("exclude: 过期 skill 不注入（预算让给新鲜 skill）", () => {
    const out = buildMemorySection(stubRecall(skills), "query", {
      ...DEFAULT_INJECT_CONFIG,
      staleSkillPolicy: "exclude",
      staleSkillOf,
    });
    expect(out).toContain("fresh-skill");
    expect(out).not.toContain("stale-skill");
    expect(out).not.toContain("[STALE");
  });

  it("keep / 缺省：不标注不过滤（v0.3 行为）", () => {
    const out = buildMemorySection(stubRecall(skills), "query", {
      ...DEFAULT_INJECT_CONFIG,
      staleSkillPolicy: "keep",
      staleSkillOf,
    });
    expect(out).toContain("stale-skill");
    expect(out).not.toContain("[STALE");
  });
});

// ─── 2 · 周期性重评 ──────────────────────────────────────────────────

describe("selectDueForReeval", () => {
  const mk = (
    skillId: string,
    evalStatus: EvolutionSkill["evalStatus"],
    evaluatedAt?: string,
    createdAt = "2026-01-01T00:00:00.000Z",
  ): EvolutionSkill =>
    ({
      skillId,
      name: skillId,
      description: "",
      content: "",
      invocation: { modelInvocable: true, userInvocable: false },
      schemaVersion: "evolution.skill.v1alpha1",
      contentHash: "sha256:" + "c".repeat(64),
      source: "system",
      sourceFactIds: ["fact_x"],
      createdAt,
      evidenceRefs: [],
      hardConstraints: [],
      evalStatus,
      evaluatedAt,
    }) as EvolutionSkill;

  const cutoff = "2026-06-01T00:00:00.000Z";

  it("只选 verified 且评测时间早于 cutoff 的 skill", () => {
    const due = selectDueForReeval(
      [
        mk("a", "verified", "2026-01-02T00:00:00.000Z"), // 到期
        mk("b", "verified", "2026-07-01T00:00:00.000Z"), // 未到期
        mk("c", "pending-eval", "2026-01-02T00:00:00.000Z"), // 非 verified
        mk("d", "tombstoned", "2026-01-02T00:00:00.000Z"), // 已淘汰
        mk("e", "verified", undefined, "2026-01-03T00:00:00.000Z"), // 旧数据兜底
      ],
      cutoff,
      10,
    );
    expect(due.map((s) => s.skillId)).toEqual(["a", "e"]);
  });

  it("最旧优先 + max 截断；max=0 返回空", () => {
    const skills = [
      mk("new", "verified", "2026-02-01T00:00:00.000Z"),
      mk("old", "verified", "2026-01-01T00:00:00.000Z"),
    ];
    expect(
      selectDueForReeval(skills, cutoff, 1).map((s) => s.skillId),
    ).toEqual(["old"]);
    expect(selectDueForReeval(skills, cutoff, 0)).toEqual([]);
  });
});

// ─── 3 · 存储层（file + sqlite 双后端）──────────────────────────────

async function putPendingSkill(
  s: EvolutionStore | SqliteStore,
  skillId: string,
): Promise<EvolutionSkill> {
  return s.putSkill({
    skillId,
    name: `skill-${skillId}`,
    description: "d",
    content: "c",
    invocation: { modelInvocable: true, userInvocable: false },
    sourceFactIds: ["fact_x"],
    evidenceRefs: [ev("s.md", 1, 1)],
    evalStatus: "pending-eval",
  });
}

async function withStores(
  fn: (s: EvolutionStore | SqliteStore, root: string) => Promise<void>,
): Promise<void> {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const root = await mkdtemp(path.join(tmpdir(), "evo-retire-"));
  const file = new EvolutionStore(root);
  await file.init();
  try {
    await fn(file, root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  const sqlite = new SqliteStore(":memory:");
  await fn(sqlite, root);
}

describe("store · skill retirement primitives (v0.4)", () => {
  it("updateSkillEvalStatus(verified) 写入 evaluatedAt；reopenSkillEval 翻回 pending-eval 并审计", async () => {
    await withStores(async (s) => {
      const skill = await putPendingSkill(s, "skill_reeval01");
      expect(skill.evaluatedAt).toBeUndefined();
      const verified = await s.updateSkillEvalStatus(skill.skillId, "verified");
      expect(verified.evalStatus).toBe("verified");
      expect(verified.evaluatedAt).toBeDefined();

      const reopened = await s.reopenSkillEval(
        skill.skillId,
        "periodic re-eval",
      );
      expect(reopened.evalStatus).toBe("pending-eval");

      // 非 verified 不能重开；不存在的 skill 抛错。
      await expect(
        s.reopenSkillEval(skill.skillId, "again"),
      ).rejects.toThrow(/only verified/);
      await expect(
        s.reopenSkillEval("skill_nope", "x"),
      ).rejects.toThrow(/not found/);

      const audits = (await s.listAudit()).filter(
        (a) => a.eventType === "evolution.skill.evaluated",
      );
      const reopenAudit = audits.find(
        (a) => (a.payload as Record<string, unknown>).reason === "periodic re-eval",
      );
      expect(reopenAudit).toBeDefined();
      expect(reopenAudit?.payload).toMatchObject({
        from: "verified",
        to: "pending-eval",
      });
    });
  });

  it("recordSkillFollow：未遵循 +1、遵循归零、值不变不翻转", async () => {
    await withStores(async (s) => {
      const skill = await putPendingSkill(s, "skill_follow01");
      await s.updateSkillEvalStatus(skill.skillId, "verified");

      // 遵循：0 → 0（值不变不写盘；undefined 与 0 同义）。
      expect(
        (await s.recordSkillFollow(skill.skillId, true)).followMisses ?? 0,
      ).toBe(0);
      // 未遵循：0 → 1 → 2。
      expect(
        (await s.recordSkillFollow(skill.skillId, false)).followMisses,
      ).toBe(1);
      expect(
        (await s.recordSkillFollow(skill.skillId, false)).followMisses,
      ).toBe(2);
      // 遵循：归零。
      expect(
        (await s.recordSkillFollow(skill.skillId, true)).followMisses,
      ).toBe(0);

      // 计数持久化（重读一致）。
      await s.recordSkillFollow(skill.skillId, false);
      await s.recordSkillFollow(skill.skillId, false);
      expect((await s.getSkill(skill.skillId))?.followMisses).toBe(2);

      // 不存在的 skill 抛错。
      await expect(
        s.recordSkillFollow("skill_nope", false),
      ).rejects.toThrow(/not found/);
    });
  });

  it("reopen 后 skill 对注入不可见，重评翻转后恢复", async () => {
    await withStores(async (s) => {
      const skill = await putPendingSkill(s, "skill_vis01");
      await s.updateSkillEvalStatus(skill.skillId, "verified");
      const { isSkillVisible } = await import("../src/g2-eval.js");
      const before = await s.getSkill(skill.skillId);
      expect(isSkillVisible(before?.evalStatus)).toBe(true);
      await s.reopenSkillEval(skill.skillId, "periodic re-eval");
      const during = await s.getSkill(skill.skillId);
      expect(isSkillVisible(during?.evalStatus)).toBe(false);
      await s.updateSkillEvalStatus(skill.skillId, "verified");
      const after = await s.getSkill(skill.skillId);
      expect(isSkillVisible(after?.evalStatus)).toBe(true);
      expect(after?.evaluatedAt).toBeDefined();
    });
  });
});
