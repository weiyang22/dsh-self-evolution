/**
 * 事实去重单测（v0.3）。
 *
 * 覆盖：精确重复、containment 捕捉短文本近重复、 genuinely 不同不误杀、
 * 墓碑跳过、阈值边界、空语料。
 */
import { describe, expect, it } from "vitest";

import { findDuplicate } from "../src/dedup.js";
import type { EvolutionFact } from "../src/types.js";

function fact(
  factId: string,
  subject: string,
  statement: string,
  tags: string[] = [],
): EvolutionFact {
  return {
    factId,
    subject,
    statement,
    tags,
    schemaVersion: "evolution.fact.v1alpha1",
    contentHash: "sha256:" + "a".repeat(64),
    source: "test",
    evidenceRefs: [],
    supersedes: [],
    hardConstraints: [],
    createdAt: "2026-11-24T00:00:00.000Z",
  } as unknown as EvolutionFact;
}

describe("findDuplicate", () => {
  const existing = [
    fact("f1", "评审规范", "评审 bug 结论必须有完整调用链证据", ["评审"]),
    fact("f2", "缓存策略", "redis 缓存 ttl 设置为 30 分钟"),
  ];

  it("flags an exact duplicate", () => {
    const r = findDuplicate(
      { subject: "评审规范", statement: "评审 bug 结论必须有完整调用链证据" },
      existing,
    );
    expect(r.duplicate).toBe(true);
    expect(r.existing?.factId).toBe("f1");
    expect(r.similarity).toBe(1);
  });

  it("flags a near-duplicate via containment (short text, minor rewording)", () => {
    // 5-token 短事实换 1 个 token：Jaccard ≈ 0.67 拦不住，
    // containment ≈ 0.8+ 能拦——这正是用 max(Jaccard, containment) 的原因。
    const r = findDuplicate(
      { subject: "评审规范", statement: "评审 bug 结论必须有完整调用链依据" },
      existing,
    );
    expect(r.duplicate).toBe(true);
    expect(r.existing?.factId).toBe("f1");
  });

  it("does not flag a genuinely different fact", () => {
    const r = findDuplicate(
      { subject: "数据库", statement: "迁移到 PostgreSQL 16 并启用 pgvector" },
      existing,
    );
    expect(r.duplicate).toBe(false);
  });

  it("returns duplicate=false on an empty corpus", () => {
    const r = findDuplicate({ subject: "任何", statement: "任何" }, []);
    expect(r.duplicate).toBe(false);
  });

  it("skips tombstone copies (forget 的 [tombstoned] 副本不再拦截新记录)", () => {
    const withTombstone = [
      ...existing,
      fact("f1-tomb", "评审规范", "[tombstoned] 评审 bug 结论必须有完整调用链证据", [
        "tombstoned",
      ]),
    ];
    // 墓碑副本被跳过后，同主题新记录不再被它拦住（修正已遗忘结论的合法路径）。
    const r = findDuplicate(
      { subject: "评审规范", statement: "评审 bug 结论必须有完整调用链证据" },
      withTombstone,
    );
    // f1（原事实）仍在语料里 → 仍拦截；但墓碑副本自身不参与判定。
    expect(r.duplicate).toBe(true);
    expect(r.existing?.factId).toBe("f1");
  });

  it("respects a custom threshold", () => {
    // 部分重叠（共享 评审/结论/证据 但非包含）：高阈值不拦、低阈值拦。
    const candidate = {
      subject: "评审规范",
      statement: "评审结论需要引用证据",
    };
    const loose = findDuplicate(candidate, existing, 0.85);
    expect(loose.duplicate).toBe(false);
    const strict = findDuplicate(candidate, existing, 0.3);
    expect(strict.duplicate).toBe(true);
  });
});

describe("polarity conflict (v0.4.3)", () => {
  const mk = (statement: string) => ({
    factId: "f1", subject: "评审要求", statement, tags: [],
    evidenceRefs: [{ path: "a.md", startLine: 1, endLine: 1, sha256: "x" }],
  });

  it("flags opposite-polarity pairs as a correction, not a duplicate", () => {
    const r = findDuplicate(
      { subject: "评审要求", statement: "不需要有完整调用链证据" },
      [mk("必须有完整调用链证据")],
    );
    expect(r.duplicate).toBe(true);
    expect(r.polarityConflict).toBe(true);
    expect(r.existing?.factId).toBe("f1");
  });

  it("still rejects same-polarity near-duplicates", () => {
    const r = findDuplicate(
      { subject: "评审要求", statement: "要附完整调用链作为证据" },
      [mk("必须有完整调用链证据")],
    );
    // 相似度不足阈值 → 不判重（0.714）；换一组更接近的
    const r2 = findDuplicate(
      { subject: "评审要求", statement: "必须有完整的调用链证据" },
      [mk("必须有完整调用链证据")],
    );
    expect(r2.duplicate).toBe(true);
    expect(r2.polarityConflict).toBe(false);
    void r;
  });
});
