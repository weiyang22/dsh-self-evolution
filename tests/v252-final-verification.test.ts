/**
 * v2.5.2 最终全量验证套件：
 * Part A — 并发压测、安全熔断、极性 Fuzz、ANSI 解析、状态单调性（v2.5.1 核心加固）
 * Part B — 跨宿主自然语言 MCP 桥接（DSH / Codex / Antigravity 四大断层修复验证）
 */
import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { withFileLock } from "../src/file-lock.js";
import {
  ScopedRsiStateStore,
  assertRsiStoreSupported,
  rsiStateFilename,
  updateBanditSafe,
} from "../src/rsi/state-scope.js";
import { PersistentBudgetGuard, estimateTextTokens } from "../src/rsi/budget-ledger.js";
import { findDuplicate, stripConditionalClause } from "../src/dedup.js";
import { analyzePolarityConflict } from "../src/dedup-polarity.js";
import { parseTestScoreV242, parseTestScoreV251 } from "../src/rsi/score-parser.js";
import {
  buildScopedRsiStatusPayload,
  computeNextRsiState,
  guardAutonomousLlmCall,
} from "../src/v250-wiring.js";
import {
  buildMcpNaturalLanguageInstructions,
  detectMcpStorageBackend,
  recordFactViaMcpGate,
  resolveMcpWorkspaceContext,
  withFreshMcpStore,
} from "../src/mcp-server.js";
import { parseMcpCliArgs } from "../src/mcp-server-cli.js";
import { SqliteStore } from "../src/sqlite-store.js";
import type { EvolutionFact, EvolutionVariant } from "../src/types.js";

function shaHex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function makeFact(statement: string, id = "fact_1"): EvolutionFact {
  return {
    factId: id,
    experimentId: "workspace:alpha",
    subject: "cache policy",
    statement,
    tags: ["cache"],
    schemaVersion: "evolution.fact.v1alpha1",
    contentHash: "sha256:" + id.padEnd(64, "0").slice(0, 64),
    source: "agent:/tmp",
    createdAt: "2026-12-19T00:00:00.000Z",
    evidenceRefs: [],
    supersedes: [],
    hardConstraints: ["no_violation_of_protected_paths", "no_silent_write"],
  };
}

function makeVariant(overrides: Partial<EvolutionVariant>): EvolutionVariant {
  return {
    variantId: "var_1",
    experimentId: "workspace:alpha",
    generation: 1,
    kind: "skill",
    target: "coding-guide",
    payload: "content",
    changesDescription: "init",
    metrics: { quality: 0.85, novelty: 0.5, cost: 0.1 },
    status: "accepted",
    islandId: 0,
    featureCell: "skill:coding-guide:q3:c0:n2",
    evalReport: { level: 2, passed: true, results: [], metrics: {}, reason: "ok" },
    schemaVersion: "evolution.variant.v1alpha1",
    contentHash: "sha256:" + "a".repeat(64),
    source: "rsi",
    createdAt: "2026-12-19T00:00:00.000Z",
    evidenceRefs: [],
    hardConstraints: ["no_violation_of_protected_paths", "no_silent_write"],
    ...overrides,
  };
}

describe("v2.5.2 final consolidated suite", () => {
  const roots: string[] = [];

  async function freshRoot(): Promise<string> {
    const r = await mkdtemp(path.join(tmpdir(), "ev-v252-final-"));
    roots.push(r);
    return r;
  }

  afterEach(async () => {
    for (const r of roots.splice(0)) {
      await rm(r, { recursive: true, force: true });
    }
  });

  // ── Part A: Core Hardening ─────────────────────────────────────────────

  it("A1 [STRESS]: ScopedRsiStateStore reaps stale lock & preserves 20/20 concurrent ticks", async () => {
    const root = await freshRoot();
    const store = new ScopedRsiStateStore(path.join(root, "rsi"));
    const lockPath = `${store.filePath("workspace:alpha")}.lock`;
    await mkdir(path.dirname(lockPath), { recursive: true });
    await writeFile(lockPath, "stale", "utf8");
    const past = new Date(Date.now() - 60_000);
    await utimes(lockPath, past, past);

    await Promise.all(
      Array.from({ length: 20 }, () =>
        store.update(
          "workspace:alpha",
          (cur) => ({ ...cur, generation: cur.generation + 1, totalTicks: cur.totalTicks + 1 }),
          { staleMs: 1_000, retryMs: 5 },
        ),
      ),
    );

    expect((await store.get("workspace:alpha")).totalTicks).toBe(20);
    expect((await store.get("workspace:beta")).totalTicks).toBe(0);
    expect(rsiStateFilename("workspace:abc")).toBe("state-workspace_abc.json");
    expect(updateBanditSafe({}, "fix", 1)["fix"]).toBeUndefined();
    expect(() => assertRsiStoreSupported({})).toThrow();
    expect(withFileLock).toBeTypeOf("function");
  });

  it("A2 [SECURITY]: PersistentBudgetGuard blocks 10-way TOCTOU burst, NaN/negative, and fails CLOSED on corruption", async () => {
    const root = await freshRoot();
    const now = new Date("2026-12-19T12:00:00.000Z");
    const guard = new PersistentBudgetGuard(root, { dailyBudgetUsd: 0.5, dailyMaxCalls: 50 });
    await guard.recordUsage({ source: "seed", actualCostUsd: 0.45 }, now);

    const gates = await Promise.all(
      Array.from({ length: 10 }, () => guard.tryReserve("rsi-proposer", 0.04, now)),
    );
    const allowed = gates.filter((g) => g.allowed);
    expect(allowed).toHaveLength(1);
    await guard.commitReservation(
      allowed[0]!.reservationId!,
      { source: "rsi-proposer", actualCostUsd: 0.04 },
      now,
    );

    expect((await guard.tryReserve("rsi", Number.NaN, now)).allowed).toBe(false);
    expect((await guard.tryReserve("rsi", -1, now)).allowed).toBe(false);

    await writeFile(path.join(root, "rsi", "budget-ledger.json"), "{corrupt", "utf8");
    const res = await guard.tryReserve("rsi", 0.01, now);
    expect(res.allowed).toBe(false);
    expect(res.degradeTo).toBe("observe");
    expect(estimateTextTokens("中文预算测试abc")).toBeGreaterThan(0);

    // release() returns reserved quota
    const root2 = await freshRoot();
    const g2 = new PersistentBudgetGuard(root2, { dailyBudgetUsd: 0.02, dailyMaxCalls: 1 });
    const gate = await guardAutonomousLlmCall(g2, "reflector", 0.015);
    expect(gate.check.allowed).toBe(true);
    await gate.release();
    expect((await g2.check(0.015)).allowed).toBe(true);
  });

  it("A3 [FUZZ]: dedup + polarity + ANSI score-parser + monotonic bestQuality", () => {
    expect(stripConditionalClause("If cache is ready, read cache")).toBe("read cache");

    // Complementary conditional branches preserved
    const comp = findDuplicate(
      { subject: "cache policy", statement: "If cache is not ready, do not read from cache." },
      [makeFact("If cache is ready, read from cache.", "f1")],
    );
    expect(comp.duplicate).toBe(false);

    // Real polarity conflict detected
    const real = findDuplicate(
      { subject: "cache policy", statement: "Never enable strict mode in tsconfig." },
      [makeFact("Always enable strict mode in tsconfig.", "f2")],
    );
    expect(real.duplicate).toBe(true);
    expect(real.polarityConflict).toBe(true);

    // Chinese non-negation compound words safe
    expect(
      analyzePolarityConflict("当前版本使用 Node 22 运行测试", "未来版本使用 Node 22 运行测试")
        .polarityConflict,
    ).toBe(false);

    // ANSI Vitest output
    const ansiReversed =
      "\x1b[2m      Tests \x1b[22m \x1b[1m\x1b[31m2 failed\x1b[39m\x1b[22m | \x1b[1m\x1b[32m40 passed\x1b[39m\x1b[22m (42)\n" +
      "\x1b[2m Test Files \x1b[22m \x1b[1m\x1b[31m1 failed\x1b[39m\x1b[22m | \x1b[1m\x1b[32m4 passed\x1b[39m\x1b[22m (5)";
    expect(parseTestScoreV251(ansiReversed, "", 1).score).toBeCloseTo(40 / 42, 5);
    expect(parseTestScoreV242(ansiReversed, "", 1).score).toBeCloseTo(40 / 42, 5);

    // Monotonic bestQuality
    const vHigh = makeVariant({ variantId: "v_high", metrics: { quality: 0.92, novelty: 0.4, cost: 0.1 } });
    const vLow = makeVariant({ variantId: "v_low", metrics: { quality: 0.65, novelty: 0.5, cost: 0.1 } });
    const next = computeNextRsiState({
      prevState: { generation: 2, totalTicks: 2, bestVariantId: "v_high", bestQuality: 0.92, bandit: {} },
      strategy: "fix",
      archivedThisTick: [vLow],
      allScopedVariants: [vHigh, vLow],
      elites: { "skill:coding-guide:q3:c0:n2": "v_high" },
      bestPassed: vLow,
    });
    expect(next.bestVariantId).toBe("v_high");
    expect(next.bestQuality).toBe(0.92);
    expect(
      buildScopedRsiStatusPayload({ experimentId: "workspace:alpha", state: next, recentRuns: [], variantCount: 2 })
        .eliteCellCount,
    ).toBe(1);
  });

  // ── Part B: Cross-Host Natural-Language MCP Bridge (DSH / Codex / Antigravity) ──

  it("B1 [MCP-ENV & HASH PARITY]: reads EVOLUTION_STORAGE_ROOT and aligns '.' / cwd to identical workspace:<hash>", () => {
    const repoAbs = path.resolve("/tmp/my-dsh-repo");

    // Codex style: sets cwd, passes no --workspace, sets EVOLUTION_STORAGE_ROOT & EVOLUTION_MCP_WRITABLE
    const codexOpts = parseMcpCliArgs(
      [],
      {
        EVOLUTION_STORAGE_ROOT: "/tmp/shared-evo",
        EVOLUTION_STORAGE_BACKEND: "sqlite",
        EVOLUTION_MCP_WRITABLE: "true",
      },
      repoAbs,
    );
    // Antigravity style: passes --workspace "." from repoAbs
    const antiOpts = parseMcpCliArgs(
      ["--workspace", "."],
      { EVOLUTION_STORAGE_ROOT: "/tmp/shared-evo" },
      repoAbs,
    );

    expect(codexOpts.storageRoot).toBe(path.resolve("/tmp/shared-evo"));
    expect(codexOpts.backend).toBe("sqlite");
    expect(codexOpts.writable).toBe(true);
    expect(codexOpts.cwd).toBe(repoAbs);
    expect(antiOpts.cwd).toBe(repoAbs);

    // Both hosts MUST derive the exact same workspace:<24hex> id as DSH
    const codexScope = resolveMcpWorkspaceContext(codexOpts.cwd);
    const antiScope = resolveMcpWorkspaceContext(antiOpts.cwd);
    const dshScope = resolveMcpWorkspaceContext(repoAbs);
    expect(codexScope.experimentId).toBe(dshScope.experimentId);
    expect(antiScope.experimentId).toBe(dshScope.experimentId);

    // --all-workspaces disables scoping
    const globalOpts = parseMcpCliArgs(["--all-workspaces"], {}, repoAbs);
    expect(globalOpts.cwd).toBeUndefined();
  });

  it("B2 [MCP-SQLITE AUTO]: auto-detects evolution.db and reads DSH-written facts seamlessly", async () => {
    const root = await freshRoot();
    const storageRoot = path.join(root, "evo-data");
    const repoDir = path.join(root, "repo");
    await mkdir(repoDir, { recursive: true });

    // Before evolution.db exists -> auto resolves to "file"
    expect(detectMcpStorageBackend(storageRoot, "auto")).toBe("file");

    // DSH writes a fact into SqliteStore
    const sqlite = new SqliteStore({
      root: path.join(storageRoot, "evolution.db"),
      requireAudit: true,
    });
    await sqlite.init();
    const { experimentId } = resolveMcpWorkspaceContext(repoDir);
    await sqlite.putFact({
      experimentId,
      subject: "sqlite-wal",
      statement: "Always enable WAL mode for multi-host access.",
      source: `agent:${repoDir}`,
      evidenceRefs: [{ path: "README.md", startLine: 1, endLine: 1, sha256: "a".repeat(64) }],
    });
    sqlite.close();

    // After evolution.db exists -> auto resolves to "sqlite" and MCP reads the exact fact
    expect(detectMcpStorageBackend(storageRoot, "auto")).toBe("sqlite");
    const facts = await withFreshMcpStore(
      { storageRoot, backend: "auto", requireAudit: false },
      (store, active) => {
        expect(active).toBe("sqlite");
        return store.listFacts({ limit: 0, experimentId });
      },
    );
    expect(facts).toHaveLength(1);
    expect(facts[0]?.subject).toBe("sqlite-wal");
  });

  it("B3 [MCP-G1 WRITABLE]: evolution_record enforces G1 evidence gate, rejects hallucinations, and shares valid facts with DSH", async () => {
    const root = await freshRoot();
    const storageRoot = path.join(root, "evo-data");
    const repoDir = path.join(root, "repo");
    await mkdir(repoDir, { recursive: true });
    const fileContent = "line1: enable WAL mode\nline2: set busy_timeout=5000\n";
    await writeFile(path.join(repoDir, "guide.md"), fileContent, "utf8");
    const { resolvedCwd, experimentId } = resolveMcpWorkspaceContext(repoDir);

    // 1. Hallucinated hash MUST be rejected by G1 gate and audited
    const rejected = await recordFactViaMcpGate(
      {
        storageRoot,
        backend: "auto",
        workspaceCwd: resolvedCwd!,
        defaultExperimentId: experimentId!,
      },
      {
        subject: "wal mode",
        statement: "Enable WAL mode.",
        evidenceRefs: [{ path: "guide.md", startLine: 1, endLine: 1, sha256: "b".repeat(64) }],
      },
    );
    expect(rejected.status).toBe("rejected");

    // 2. Valid rangeSha256 passes G1 gate and persists with audit trail
    const recorded = await recordFactViaMcpGate(
      {
        storageRoot,
        backend: "auto",
        workspaceCwd: resolvedCwd!,
        defaultExperimentId: experimentId!,
      },
      {
        subject: "wal mode",
        statement: "Always enable WAL mode for SQLite.",
        evidenceRefs: [
          { path: "guide.md", startLine: 1, endLine: 1, sha256: shaHex("line1: enable WAL mode") },
        ],
      },
    );
    expect(recorded.status).toBe("recorded");
    expect(recorded.factId).toBeTruthy();

    // 3. Polarity conflict auto-supersedes previous fact
    const superseded = await recordFactViaMcpGate(
      {
        storageRoot,
        backend: "auto",
        workspaceCwd: resolvedCwd!,
        defaultExperimentId: experimentId!,
      },
      {
        subject: "wal mode",
        statement: "Never enable WAL mode for SQLite.",
        evidenceRefs: [
          { path: "guide.md", startLine: 1, endLine: 1, sha256: shaHex("line1: enable WAL mode") },
        ],
      },
    );
    expect(superseded.status).toBe("recorded");
    expect(superseded.supersedes).toContain(recorded.factId);

    // 4. Natural-language instructions reflect writable mode cleanly
    expect(buildMcpNaturalLanguageInstructions(true)).toContain("evolution_record");
    expect(buildMcpNaturalLanguageInstructions(false)).toContain("read-only mode");
  });
});
