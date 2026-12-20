/**
 * 事实去重单测（v2.6.0 · 修复 R30 测试类型诊断）。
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
  };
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
    const r = findDuplicate(
      { subject: "评审规范", statement: "评审 bug 结论必须有完整调用链证据" },
      withTombstone,
    );
    expect(r.duplicate).toBe(true);
    expect(r.existing?.factId).toBe("f1");
  });

  it("respects a custom threshold", () => {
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
  const mk = (statement: string): EvolutionFact => ({
    factId: "f1",
    subject: "评审要求",
    statement,
    tags: [],
    schemaVersion: "evolution.fact.v1alpha1",
    contentHash: "sha256:" + "b".repeat(64),
    source: "test",
    createdAt: "2026-11-24T00:00:00.000Z",
    evidenceRefs: [{ path: "a.md", startLine: 1, endLine: 1, sha256: "x" }],
    supersedes: [],
    hardConstraints: [],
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
    const r2 = findDuplicate(
      { subject: "评审要求", statement: "必须有完整的调用链证据" },
      [mk("必须有完整调用链证据")],
    );
    expect(r2.duplicate).toBe(true);
    expect(r2.polarityConflict).toBe(false);
    void r;
  });
});
