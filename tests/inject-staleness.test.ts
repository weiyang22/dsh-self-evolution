/**
 * P0-2 修复单测 — 注入层的过期事实策略（v0.2.2）。
 *
 * 覆盖 buildMemorySection 的 stalePolicy：
 *  - "annotate"（默认）：行尾追加 [STALE: …]，且不被 statement 截断吃掉
 *  - "exclude"：过期事实不注入，预算让给新鲜事实
 *  - "keep" / 未提供 stalenessOf：旧行为，不标注不过滤
 */
import { describe, expect, it } from "vitest";

import {
  DEFAULT_INJECT_CONFIG,
  buildMemorySection,
} from "../src/inject.js";
import type { Recall, RecallHit } from "../src/recall.js";
import type { StaleStatus } from "../src/staleness.js";
import type { EvolutionFact, EvolutionSkill } from "../src/types.js";

type FactHit = RecallHit<EvolutionFact>;

function factHit(factId: string, statement: string, score = 10): FactHit {
  return {
    score,
    matchedTerms: ["x"],
    record: {
      factId,
      subject: `subject ${factId}`,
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

function stubRecall(facts: FactHit[]): Recall {
  return { search: () => ({ facts, skills: [] }) } as unknown as Recall;
}

function statusMap(entries: Record<string, StaleStatus>) {
  return (factId: string) =>
    entries[factId] ? { factId, status: entries[factId]!, checkedAt: "t" } : undefined;
}

const FRESH = factHit("f_fresh", "新鲜事实：一切正常", 10);
const STALE_CHANGED = factHit("f_changed", "过期事实：文件已被编辑", 9);
const STALE_MISSING = factHit("f_missing", "过期事实：文件已被删除", 8);

const HITS = [FRESH, STALE_CHANGED, STALE_MISSING];
const STATUSES: Record<string, StaleStatus> = {
  f_fresh: "fresh",
  f_changed: "changed",
  f_missing: "missing",
};

describe("buildMemorySection staleness policy", () => {
  it("annotate (default) appends a visible marker after truncation", () => {
    const out = buildMemorySection(
      stubRecall(HITS),
      "查询",
      {
        ...DEFAULT_INJECT_CONFIG,
        maxFacts: 3,
        maxEntryChars: 8, // statement 被截断到 8 字符
        stalenessOf: statusMap(STATUSES),
      },
    );
    expect(out).toContain("[STALE: evidence changed]");
    expect(out).toContain("[STALE: evidence missing]");
    // 标记在截断之后追加：即使 statement 被截断也完整可见
    const changedLine = out.split("\n").find((l) => l.includes("subject f_changed"))!;
    expect(changedLine.endsWith("[STALE: evidence changed]")).toBe(true);
  });

  it("exclude drops stale facts and keeps the budget for fresh ones", () => {
    const out = buildMemorySection(
      stubRecall(HITS),
      "查询",
      {
        ...DEFAULT_INJECT_CONFIG,
        maxFacts: 3,
        stalePolicy: "exclude",
        stalenessOf: statusMap(STATUSES),
      },
    );
    expect(out).toContain("f_fresh".slice(7, 15));
    expect(out).not.toContain("subject f_changed");
    expect(out).not.toContain("subject f_missing");
    expect(out).not.toContain("STALE");
  });

  it("exclude fills the budget with eligible facts beyond maxFacts", () => {
    // 3 条过期在前、新鲜在后：exclude 后应取到后面的新鲜事实
    const hits = [
      factHit("s1", "过期一", 12),
      factHit("s2", "过期二", 11),
      factHit("ok1", "新鲜一", 10),
      factHit("ok2", "新鲜二", 9),
    ];
    const out = buildMemorySection(
      stubRecall(hits),
      "查询",
      {
        ...DEFAULT_INJECT_CONFIG,
        maxFacts: 2,
        stalePolicy: "exclude",
        stalenessOf: statusMap({ s1: "changed", s2: "missing", ok1: "fresh", ok2: "fresh" }),
      },
    );
    expect(out).toContain("新鲜一");
    expect(out).toContain("新鲜二");
    expect(out).not.toContain("过期一");
  });

  it("keep policy preserves legacy behavior (no markers)", () => {
    const keep = buildMemorySection(stubRecall(HITS), "查询", {
      ...DEFAULT_INJECT_CONFIG,
      maxFacts: 3,
      stalePolicy: "keep",
      stalenessOf: statusMap(STATUSES),
    });
    expect(keep).toContain("subject f_changed");
    expect(keep).not.toContain("STALE");
  });

  it("missing stalenessOf preserves legacy behavior (no markers)", () => {
    const off = buildMemorySection(stubRecall(HITS), "查询", {
      ...DEFAULT_INJECT_CONFIG,
      maxFacts: 3,
    });
    expect(off).toContain("subject f_changed");
    expect(off).not.toContain("STALE");
  });
});
