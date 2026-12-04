import { describe, expect, it } from "vitest";

import {
  DEFAULT_INJECT_CONFIG,
  buildMemorySection,
  estimateTokens,
} from "../src/inject.js";
import type { Recall, RecallHit } from "../src/recall.js";
import type { EvolutionFact, EvolutionSkill } from "../src/types.js";

type FactHit = RecallHit<EvolutionFact>;
type SkillHit = RecallHit<EvolutionSkill>;

function factHit(score: number, statement: string, subject = "subject"): FactHit {
  return {
    score,
    matchedTerms: ["x"],
    record: {
      factId: `fact_${score}`,
      subject,
      statement,
      tags: [],
      schemaVersion: "evolution.fact.v1alpha1",
      contentHash: "sha256:" + "a".repeat(64),
      source: "user:local",
      createdAt: "2026-11-24T00:00:00.000Z",
      evidenceRefs: [],
      supersedes: [],
      hardConstraints: [],
    } as unknown as EvolutionFact,
  };
}

function skillHit(score: number, name: string): SkillHit {
  return {
    score,
    matchedTerms: ["y"],
    record: {
      skillId: `skill_${score}`,
      name,
      description: "skill description",
      content: "body",
      invocation: "manual",
      evalStatus: "verified",
      schemaVersion: "evolution.skill.v1alpha1",
      contentHash: "sha256:" + "b".repeat(64),
      source: "system",
      createdAt: "2026-11-24T00:00:00.000Z",
    } as unknown as EvolutionSkill,
  };
}

/** Minimal duck-typed Recall: returns whatever the test queued. */
function stubRecall(facts: FactHit[], skills: SkillHit[] = []): Recall {
  return {
    search: () => ({ facts, skills }),
  } as unknown as Recall;
}

describe("estimateTokens", () => {
  it("counts CJK characters as roughly one token each", () => {
    expect(estimateTokens("中文记忆")).toBe(4);
  });

  it("counts Latin text at ~3.5 chars per token, rounded up", () => {
    expect(estimateTokens("abcdefg")).toBe(2); // ceil(7 / 3.5)
    expect(estimateTokens("abc")).toBe(1);
  });

  it("mixes both scripts additively", () => {
    // 2 CJK + ceil(7/3.5)=2
    expect(estimateTokens("中文 abcdefg")).toBeGreaterThanOrEqual(4);
  });
});

describe("buildMemorySection · budget", () => {
  it("never cuts a fact line in half", () => {
    const facts = Array.from({ length: 6 }, (_, i) =>
      factHit(10 - i, `这是一个很长的陈述段落，用于测试预算裁剪不会把句子切断。编号${i}`),
    );
    const out = buildMemorySection(stubRecall(facts), "查询", {
      maxContextTokens: 120,
      maxFacts: 6,
      maxSkills: 0,
      relativeFloor: 0,
    });
    const factLines = out.split("\n").filter((line) => line.startsWith("- fact"));
    expect(factLines.length).toBeGreaterThan(0);
    for (const line of factLines) {
      // Every rendered line must carry all four columns; a mid-line slice would
      // leave a dangling prefix without the final separator.
      expect(line.split(" | ").length).toBe(4);
      expect(line.endsWith("|") && !line.endsWith("…|")).toBe(false);
    }
    expect(estimateTokens(out)).toBeLessThanOrEqual(120);
  });

  it("reports how many items were dropped to fit the budget", () => {
    const facts = Array.from({ length: 8 }, (_, i) => factHit(10 - i, `长陈述 ${i}。`));
    const out = buildMemorySection(stubRecall(facts), "查询", {
      maxContextTokens: 90,
      maxFacts: 8,
      maxSkills: 0,
      relativeFloor: 0,
    });
    expect(out).toMatch(/more recallable items omitted/);
  });

  it("keeps the block under the token cap even for CJK-heavy input", () => {
    const facts = Array.from({ length: 10 }, (_, i) =>
      factHit(20 - i, "中文" + "很长".repeat(20) + i),
    );
    const out = buildMemorySection(stubRecall(facts), "查询", {
      maxContextTokens: 200,
      maxFacts: 10,
      maxSkills: 0,
      relativeFloor: 0,
    });
    expect(estimateTokens(out)).toBeLessThanOrEqual(200);
  });
});

describe("buildMemorySection · relative floor", () => {
  it("drops hits far below the best score", () => {
    const facts = [factHit(50, "强相关事实"), factHit(1, "噪声事实")];
    const out = buildMemorySection(stubRecall(facts), "查询", {
      ...DEFAULT_INJECT_CONFIG,
      relativeFloor: 0.35,
    });
    expect(out).toContain("强相关事实");
    expect(out).not.toContain("噪声事实");
  });

  it("keeps everything when the floor is disabled", () => {
    const facts = [factHit(50, "强相关事实"), factHit(1, "弱相关事实")];
    const out = buildMemorySection(stubRecall(facts), "查询", {
      ...DEFAULT_INJECT_CONFIG,
      relativeFloor: 0,
    });
    expect(out).toContain("弱相关事实");
  });

  it("returns an empty string when nothing is recalled", () => {
    expect(buildMemorySection(stubRecall([]), "查询")).toBe("");
    expect(buildMemorySection(stubRecall([]), "   ")).toBe("");
  });

  it("renders skills alongside facts", () => {
    const out = buildMemorySection(
      stubRecall([factHit(10, "一条事实")], [skillHit(10, "一个技能")]),
      "查询",
    );
    expect(out).toContain("- fact");
    expect(out).toContain("- skill");
  });

  it("renders skills before facts (v0.2.1 priority)", () => {
    const out = buildMemorySection(
      stubRecall([factHit(10, "一条事实")], [skillHit(10, "一个技能")]),
      "查询",
      { ...DEFAULT_INJECT_CONFIG, relativeFloor: 0 },
    );
    expect(out.indexOf("- skill")).toBeLessThan(out.indexOf("- fact"));
  });

  it("honours a custom per-entry character cap", () => {
    const statement = "长".repeat(500);
    const out = buildMemorySection(
      stubRecall([factHit(10, statement)]),
      "查询",
      { ...DEFAULT_INJECT_CONFIG, maxEntryChars: 50, relativeFloor: 0 },
    );
    const line = out.split("\n").find((l) => l.startsWith("- fact"))!;
    expect(line).toContain("…");
    expect(line!.length).toBeLessThan(statement.length);
  });
});
