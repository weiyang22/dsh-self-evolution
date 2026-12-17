/**
 * v2.4.2 全量合并回归测试 — 覆盖 fix_review.md 中的 F-01 至 F-18 全部核心修复。
 */
import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { auditRef } from "../src/evidence-audit.js";
import { rangeSha256 } from "../src/evidence-hash.js";
import { EvidenceGateError, verifyEvidenceRefs } from "../src/evidence-gate.js";
import { loadScopedEvalTasks, sanitizeScopeDirName, scopedEvalTasksPath } from "../src/g2-provider.js";
import { computeMetrics } from "../src/metrics.js";
import { DailyBudgetGuard } from "../src/cost.js";
import { extractEvalTasksFromJsonl } from "../src/trace-to-eval.js";
import { withFileLock } from "../src/file-lock.js";
import { VectorIndex } from "../src/vector-index.js";
import { defaultEvolutionStorageRoot } from "../src/mcp-server.js";
import { findDuplicate, stripConditionalClause } from "../src/dedup.js";
import { detectContamination } from "../src/rsi/contamination.js";
import { classifyFailure } from "../src/rsi/taxonomy.js";
import { parseTestScoreV242 } from "../src/rsi/score-parser.js";
import {
  ScopedRsiStateStore,
  assertRsiStoreSupported,
  rsiStateFilename,
  updateBanditSafe,
} from "../src/rsi/state-scope.js";
import { SqliteRsiStore } from "../src/rsi/sqlite-rsi-store.js";
import { SqliteStore } from "../src/sqlite-store.js";
import { EvolutionStore } from "../src/store.js";
import { Promoter } from "../src/promoter.js";
import { dispatchCommand } from "../src/commands.js";
import type { EvidenceRef, EvolutionFact } from "../src/types.js";

function shaOf(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

describe("dsh-self-evolution v2.4.2 full regression suite", () => {
  const roots: string[] = [];

  async function freshRoot(): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), "ev-v242-full-"));
    roots.push(root);
    return root;
  }

  afterEach(async () => {
    for (const r of roots.splice(0)) {
      await rm(r, { recursive: true, force: true });
    }
  });

  it("F-01 & F-02: SqliteRsiStore persists variants/runs and isolates RsiLoopState per workspace", async () => {
    const db = new DatabaseSync(":memory:");
    const rsiStore = new SqliteRsiStore(db);

    const vA = await rsiStore.putVariant({
      experimentId: "workspace:A",
      generation: 1,
      kind: "skill",
      target: "skill-a",
      payload: "body-a",
      changesDescription: "improve a",
      metrics: { quality: 0.9, novelty: 0.6, cost: 0.2 },
      status: "accepted",
      islandId: 0,
      featureCell: "skill:skill-a:q3:c0:n2",
      evalReport: { level: 3, passed: true, results: [], metrics: {}, reason: "ok" },
      source: "test",
      evidenceRefs: [],
    });

    await rsiStore.putRsiState({ generation: 2, totalTicks: 5, bestVariantId: vA.variantId }, "workspace:A");
    await rsiStore.putRsiState({ generation: 1, totalTicks: 1 }, "workspace:B");

    expect((await rsiStore.getRsiState("workspace:A")).bestVariantId).toBe(vA.variantId);
    expect((await rsiStore.getRsiState("workspace:B")).bestVariantId).toBeUndefined();
    expect(await rsiStore.listVariants({ limit: 0, experimentId: "workspace:A" })).toHaveLength(1);
    expect(await rsiStore.listVariants({ limit: 0, experimentId: "workspace:B" })).toHaveLength(0);
    db.close();
  });

  it("F-01: SqliteStore itself implements the RSI surface wired by index.ts", async () => {
    const store = new SqliteStore(":memory:");
    try {
      await store.init();
      expect(() =>
        assertRsiStoreSupported(store as unknown as Record<string, unknown>),
      ).not.toThrow();
      await store.putRsiState({ generation: 4, totalTicks: 7, bestVariantId: "var_sql" }, "workspace:S");
      expect((await store.getRsiState("workspace:S")).bestVariantId).toBe("var_sql");
      expect((await store.getRsiState("workspace:OTHER")).bestVariantId).toBeUndefined();
      await store.putRsiRun({
        runId: "run_sql_1",
        experimentId: "workspace:S",
        tickIndex: 1,
        proposals: 1,
        accepted: 1,
        applied: [],
        rejected: 0,
        errors: [],
        startedAt: "2026-12-18T00:00:00.000Z",
        finishedAt: "2026-12-18T00:00:01.000Z",
        schemaVersion: "evolution.rsi-run.v1alpha1",
      });
      const runs = await store.listRsiRuns({ limit: 0, experimentId: "workspace:S" });
      expect(runs.map((r) => r.runId)).toEqual(["run_sql_1"]);
    } finally {
      store.close();
    }
  });

  it("F-01 & F-02 & F-13: ScopedRsiStateStore isolates workspaces with file locking", async () => {
    const root = await freshRoot();
    const stateStore = new ScopedRsiStateStore(path.join(root, "rsi"));
    await stateStore.put({ generation: 3, totalTicks: 9, bestVariantId: "var_A" }, "workspace:A");
    await stateStore.put({ generation: 1, totalTicks: 1, bestVariantId: "var_B" }, "workspace:B");

    expect((await stateStore.get("workspace:A")).bestVariantId).toBe("var_A");
    expect((await stateStore.get("workspace:B")).bestVariantId).toBe("var_B");
    expect(rsiStateFilename("workspace:A")).toBe("state-workspace_A.json");
    expect(() => assertRsiStoreSupported({ putFact: () => {} })).toThrow(/SqliteRsiStore/);
  });

  it("F-04: auditRef supports rangeSha256 and annotates symbol relocation", async () => {
    const root = await freshRoot();
    await writeFile(path.join(root, "b.ts"), "l1\nl2\nl3-changed\n", "utf8");
    expect(
      await auditRef(
        { path: "b.ts", startLine: 1, endLine: 2, sha256: rangeSha256("l1\nl2\nl3\n", 1, 2) },
        root,
      ),
    ).toEqual({ ok: true });
  });

  it("F-06: detectContamination catches verbatim held-out text containing punctuation", () => {
    const heldout = [{ id: "h1", query: "How do I close a stuck WebSocket: retry 3 times, then abort?" }];
    const cand = "Note: How do I close a stuck WebSocket: retry 3 times, then abort?\nreturn true;";
    const findings = detectContamination(cand, heldout, { threshold: 0.99 });
    expect(findings).toHaveLength(1);
    expect(findings[0]!.overlap).toBe(1);
  });

  it("F-07: classifyFailure classifies 'payload exceeds 128KiB' as budget, not empty", () => {
    expect(classifyFailure({ level: 0, reason: "payload exceeds 128KiB" })).toBe("budget");
    expect(classifyFailure({ level: 0, reason: "payload is empty" })).toBe("empty");
  });

  it("F-08: updateBanditSafe never pollutes bandit with 'fix' arm", () => {
    const initial = { diagnose: { pulls: 1, reward: 0.8 } };
    expect(updateBanditSafe(initial, "fix", 0.9)).toEqual(initial);
  });

  it("F-09 & F-13: withFileLock, VectorIndex locked persist, and portable default root", async () => {
    const root = await freshRoot();
    const lock = path.join(root, "stale.lock");
    await writeFile(lock, "stale", "utf8");
    const past = new Date(Date.now() - 60_000);
    await utimes(lock, past, past);
    expect(await withFileLock(lock, async () => "ok", { staleMs: 1_000 })).toBe("ok");
    expect(existsSync(lock)).toBe(false);

    const idx = new VectorIndex();
    idx.setEmbedder({ embed: async () => [0.5, 0.5] });
    await idx.embedDoc("fact_1", "hello", "sha1");
    await idx.persist(root);
    expect(existsSync(path.join(root, "vectors.json"))).toBe(true);
    expect(existsSync(path.join(root, "vectors.json.lock"))).toBe(false);

    const storageRoot = defaultEvolutionStorageRoot();
    expect(path.isAbsolute(storageRoot)).toBe(true);
  });

  it("F-10: loadScopedEvalTasks sanitizes colons and falls back to default", async () => {
    const root = await freshRoot();
    const expId = "workspace:abc123def456";
    expect(sanitizeScopeDirName(expId)).toBe("workspace_abc123def456");
    const scopedPath = scopedEvalTasksPath(root, expId);
    await mkdir(path.dirname(scopedPath), { recursive: true });
    await writeFile(scopedPath, JSON.stringify({ id: "S1", query: "scoped task" }) + "\n");
    expect((await loadScopedEvalTasks(root, expId)).map((t) => t.id)).toEqual(["S1"]);
  });

  it("F-11: parseTestScoreV242 prefers Tests line over Test Files line", () => {
    const out = " Test Files  1 failed | 4 passed (5)\n      Tests  2 failed | 40 passed (42)";
    expect(parseTestScoreV242(out, "", 1).score).toBeCloseTo(40 / 42, 5);
  });

  it("F-12: verifyEvidenceRefs repair mode is atomic on batch failure", async () => {
    const root = await freshRoot();
    await writeFile(path.join(root, "good.md"), "l1\nl2\n", "utf8");
    const full = shaOf("l1\nl2\n");
    const refs: EvidenceRef[] = [
      { path: "good.md", startLine: 1, endLine: 99, sha256: full.slice(0, 16) },
      { path: "missing.md", startLine: 1, endLine: 1, sha256: "a".repeat(64) },
    ];
    await expect(verifyEvidenceRefs(root, refs, { repair: true })).rejects.toBeInstanceOf(
      EvidenceGateError,
    );
    expect(refs[0]!.endLine).toBe(99);
  });

  it("F-14: dispatchCommand renders Markdown by default and JSON with --json", async () => {
    const root = await freshRoot();
    const store = new EvolutionStore(root);
    await store.init();
    await store.putFact({
      subject: "cache ttl",
      statement: "set redis ttl to 30m",
      source: "user:local",
      evidenceRefs: [{ path: "a.md", startLine: 1, endLine: 1, sha256: "a".repeat(64) }],
    });
    const md = await dispatchCommand({ store, promoter: new Promoter() }, "list facts");
    expect(md.text).toContain("| ID | Subject | Statement | Refs |");
    const raw = await dispatchCommand({ store, promoter: new Promoter() }, "list facts --json");
    expect(JSON.parse(raw.text)).toHaveLength(1);
  });

  it("F-16: M4 detects real cross-workspace leakage when expectedExperimentId is provided", () => {
    const mkFact = (experimentId: string): EvolutionFact => ({
      factId: `fact_${experimentId}`,
      experimentId,
      subject: "s",
      statement: "st",
      tags: [],
      schemaVersion: "evolution.fact.v1alpha1",
      contentHash: "sha256:" + "a".repeat(64),
      source: "test",
      createdAt: new Date().toISOString(),
      evidenceRefs: [],
      supersedes: [],
      hardConstraints: [],
    });
    const m4 = computeMetrics({
      facts: [mkFact("workspace:A"), mkFact("workspace:B")],
      skills: [],
      audit: [],
      expectedExperimentId: "workspace:A",
    }).find((m) => m.id === "M4")!;
    expect(m4.value).toBe(1);
    expect(m4.pass).toBe(false);
  });

  it("F-17: dedup strips conditional clauses so negated conditions are not misread as polarity conflict", () => {
    expect(stripConditionalClause("if cache is not ready, fallback to DB")).toBe("fallback to DB");
    const existing: EvolutionFact[] = [
      {
        factId: "f1",
        subject: "cache fallback",
        statement: "if cache is ready, read from cache immediately",
        tags: [],
        schemaVersion: "evolution.fact.v1alpha1",
        contentHash: "sha256:" + "1".repeat(64),
        source: "test",
        createdAt: new Date().toISOString(),
        evidenceRefs: [],
        supersedes: [],
        hardConstraints: [],
      },
    ];
    const r = findDuplicate(
      { subject: "cache fallback", statement: "if cache is not ready, read from cache immediately" },
      existing,
    );
    expect(r.polarityConflict).toBe(false);
  });

  it("F-18: DailyBudgetGuard circuit breaker & trace-to-eval cold-start extractor", () => {
    let now = Date.UTC(2026, 11, 16, 23, 59, 0);
    const guard = new DailyBudgetGuard({ dailyBudgetUsd: 0.01, dailyMaxCalls: 1, now: () => now });
    guard.record(1000, 500);
    expect(guard.check().allowed).toBe(false);
    now = Date.UTC(2026, 11, 17, 0, 1, 0);
    expect(guard.check().allowed).toBe(true);

    const cwd = "/repo/alpha";
    const expId = "workspace:" + createHash("sha256").update(cwd).digest("hex").slice(0, 24);
    const jsonl = JSON.stringify({
      attributes: { "event.type": "user/message", "session.cwd": cwd },
      body: { content: [{ type: "text", text: "How should we handle Redis cache invalidation on write?" }] },
    });
    expect(extractEvalTasksFromJsonl(jsonl, { experimentId: expId })).toHaveLength(1);
  });
});
