/**
 * v0.4.3 audit 维护回归测试：按天 jsonl、旧布局合并、保留期清理、eventId 去重。
 */
import { describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { EvolutionStore } from "../src/store.js";
import { stableStringify } from "../src/security.js";
import type { EvolutionAuditEvent } from "../src/types.js";

function ev(eventId: string, occurredAt: string): EvolutionAuditEvent {
  return {
    eventId,
    experimentId: "default",
    eventType: "evolution.fact.recorded",
    aggregateId: "fact_x",
    schemaVersion: "evolution.audit.v1alpha1",
    contentHash: "sha256:" + "0".repeat(64),
    occurredAt,
    source: "test",
    evidenceRefs: [],
    hardConstraints: [],
    payload: {},
  };
}

describe("audit: daily jsonl + compaction + retention", () => {
  it("appends new events to a daily jsonl file and lists them", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "audit-daily-"));
    try {
      const store = new EvolutionStore(root);
      await store.init();
      const f = await store.putFact({
        subject: "s",
        statement: "st",
        source: "test",
        evidenceRefs: [{ path: "a.md", startLine: 1, endLine: 1, sha256: "x" }],
      });
      const files = await readdir(path.join(root, "audit"));
      // 新写入只产生一个按天文件（不再一事件一文件）
      expect(files.filter((n) => /^ev_/.test(n))).toEqual([]);
      expect(files.some((n) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n))).toBe(true);
      const audit = await store.listAudit();
      expect(audit.some((a) => a.aggregateId === f.factId)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("compacts legacy per-event files into monthly archives without losing events", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "audit-compact-"));
    try {
      const store = new EvolutionStore(root);
      await store.init();
      const dir = path.join(root, "audit");
      // 旧布局：一事件一文件（跨两个月）
      await writeFile(
        path.join(dir, "ev_aaa.jsonl"),
        stableStringify(ev("ev_aaa", "2026-09-15T10:00:00.000Z")) + "\n",
      );
      await writeFile(
        path.join(dir, "ev_bbb.jsonl"),
        stableStringify(ev("ev_bbb", "2026-10-02T10:00:00.000Z")) + "\n",
      );
      const merged = await store.compactAudit();
      expect(merged).toBe(2);
      const files = await readdir(dir);
      expect(files.some((n) => n === "archive-2026-09.jsonl")).toBe(true);
      expect(files.some((n) => n === "archive-2026-10.jsonl")).toBe(true);
      expect(files.filter((n) => /^ev_/.test(n))).toEqual([]);
      // 事件不丢、可列出
      const audit = await store.listAudit({ limit: 0 });
      expect(audit.map((a) => a.eventId).sort()).toEqual(["ev_aaa", "ev_bbb"]);
      // 幂等：再合并一次不重复
      expect(await store.compactAudit()).toBe(0);
      expect((await store.listAudit({ limit: 0 })).length).toBe(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("dedupes events that appear in both legacy and archived form (crash window)", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "audit-dup-"));
    try {
      const store = new EvolutionStore(root);
      await store.init();
      const dir = path.join(root, "audit");
      const event = ev("ev_dup", "2026-10-02T10:00:00.000Z");
      // 崩溃窗口：同一事件同时存在于归档与旧文件
      await writeFile(
        path.join(dir, "archive-2026-10.jsonl"),
        stableStringify(event) + "\n",
      );
      await writeFile(
        path.join(dir, "ev_dup.jsonl"),
        stableStringify(event) + "\n",
      );
      const audit = await store.listAudit({ limit: 0 });
      expect(audit).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("pruneAudit removes only files older than the retention window", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "audit-prune-"));
    try {
      const store = new EvolutionStore(root);
      await store.init();
      const dir = path.join(root, "audit");
      // 远古归档 + 昨天（相对 2026-11-27 的固定参照不可用，用相对日期构造）
      const old = new Date(Date.now() - 400 * 86_400_000).toISOString().slice(0, 7);
      const recent = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
      await writeFile(path.join(dir, `archive-${old}.jsonl`), "");
      await writeFile(path.join(dir, `${recent}.jsonl`), "");
      await writeFile(
        path.join(dir, "ev_old.jsonl"),
        stableStringify(ev("ev_old", new Date(Date.now() - 400 * 86_400_000).toISOString())) + "\n",
      );
      const removed = await store.pruneAudit(365);
      expect(removed).toBeGreaterThanOrEqual(2); // 远古归档 + 旧布局事件
      const files = await readdir(dir);
      expect(files.some((n) => n === `${recent}.jsonl`)).toBe(true);
      expect(files.some((n) => n.startsWith(`archive-${old}`))).toBe(false);
      // 保留期 0 = 不清理
      expect(await store.pruneAudit(0)).toBe(0);
      void readFile;
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("store: contentHash re-verified on load (anti-tamper)", () => {
  it("skips records whose contentHash no longer matches the payload", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { rmSync, writeFileSync, readFileSync } = await import("node:fs");
    const root = mkdtempSync(path.join(tmpdir(), "tamper-"));
    try {
      const store = new EvolutionStore(root);
      await store.init();
      const f = await store.putFact({
        subject: "original",
        statement: "original statement",
        source: "test",
        evidenceRefs: [{ path: "a.md", startLine: 1, endLine: 1, sha256: "x" }],
      });
      // 手改磁盘上的 statement（不重算 contentHash）
      const file = path.join(root, "facts", `${f.factId}.json`);
      const rec = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      rec["statement"] = "tampered statement";
      writeFileSync(file, JSON.stringify(rec));
      // 重新加载：被篡改记录被跳过
      const fresh = new EvolutionStore(root);
      await fresh.init();
      expect(await fresh.listFacts({ limit: 0 })).toEqual([]);
      expect(await fresh.getFact(f.factId)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("skill mutations survive hash verification across restart (v0.4.3 fix)", () => {
  it("evalStatus/utility/followMisses changes are not mistaken for tampering", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "skill-hash-"));
    try {
      const store = new EvolutionStore(root);
      await store.init();
      const f = await store.putFact({
        subject: "s", statement: "st", source: "test",
        evidenceRefs: [{ path: "a.md", startLine: 1, endLine: 1, sha256: "x" }],
      });
      const sk = await store.putSkill({
        name: "test-skill", description: "d", content: "c",
        invocation: { modelInvocable: true, userInvocable: false },
        sourceFactIds: [f.factId],
        evidenceRefs: [{ path: "a.md", startLine: 1, endLine: 1, sha256: "x" }],
        evalStatus: "pending-eval",
      });
      await store.updateSkillEvalStatus(sk.skillId, "verified");
      await store.updateSkillUtility(sk.skillId, { ewma: 0.5, samples: 3, lastUpdatedAt: new Date().toISOString() });
      await store.recordSkillFollow(sk.skillId, false);
      await store.recordSkillFollow(sk.skillId, false);

      // 模拟重启：全新实例从磁盘加载
      const fresh = new EvolutionStore(root);
      await fresh.init();
      const skills = await fresh.listSkills({ limit: 0 });
      expect(skills).toHaveLength(1);
      expect(skills[0]!.evalStatus).toBe("verified");
      expect(skills[0]!.utility?.samples).toBe(3);
      expect(skills[0]!.followMisses).toBe(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("legacy skill hash migration (v0.4.3 fix)", () => {
  it("accepts and rewrites skills whose hash predates mutable-field mutations", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "skill-migrate-"));
    try {
      const store = new EvolutionStore(root);
      await store.init();
      const f = await store.putFact({
        subject: "s", statement: "st", source: "test",
        evidenceRefs: [{ path: "a.md", startLine: 1, endLine: 1, sha256: "x" }],
      });
      const sk = await store.putSkill({
        name: "legacy-skill", description: "d", content: "c",
        invocation: { modelInvocable: true, userInvocable: false },
        sourceFactIds: [f.factId],
        evidenceRefs: [{ path: "a.md", startLine: 1, endLine: 1, sha256: "x" }],
        evalStatus: "pending-eval",
      });
      // 模拟旧代码：直接改文件制造"哈希停留在 putSkill 时代"的存量记录
      // （evalStatus 翻成 verified + 加 utility，但 contentHash 不动）。
      const { readFileSync, writeFileSync } = await import("node:fs");
      const file = path.join(root, "skills", `${sk.skillId}.json`);
      const rec = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      rec["evalStatus"] = "verified";
      rec["evaluatedAt"] = new Date().toISOString();
      rec["utility"] = { ewma: 0.5, samples: 3, lastUpdatedAt: new Date().toISOString() };
      writeFileSync(file, JSON.stringify(rec));

      const fresh = new EvolutionStore(root);
      await fresh.init();
      const skills = await fresh.listSkills({ limit: 0 });
      expect(skills).toHaveLength(1);
      expect(skills[0]!.evalStatus).toBe("verified");
      expect(skills[0]!.utility?.samples).toBe(3);
      // 迁移后哈希已重写：再次加载零告警、记录仍在
      const again = new EvolutionStore(root);
      await again.init();
      expect(await again.listSkills({ limit: 0 })).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("compactAudit keeps unparseable legacy files instead of deleting them", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "audit-corrupt-"));
    try {
      const store = new EvolutionStore(root);
      await store.init();
      const dir = path.join(root, "audit");
      await writeFile(path.join(dir, "ev_good.jsonl"),
        stableStringify(ev("ev_good", "2026-10-02T10:00:00.000Z")) + "\n");
      await writeFile(path.join(dir, "ev_bad.jsonl"), "{not json\n");
      const merged = await store.compactAudit();
      expect(merged).toBe(1);
      const files = await readdir(dir);
      expect(files).toContain("ev_bad.jsonl"); // 不可读 ≠ 可丢弃
      expect(files).not.toContain("ev_good.jsonl");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
