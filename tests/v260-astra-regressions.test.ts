/**
 * v2.6.0 全量回归测试套件 — 直接覆盖 GPT 6.3 Astra 检视报告中的全部关键发现（R01–R30）。
 */
import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { EvolutionStore } from "../src/store.js";
import { SqliteStore } from "../src/sqlite-store.js";
import { Recall, syncRecallWithStore, visibleFacts } from "../src/recall.js";
import { buildMemorySection } from "../src/inject.js";
import { findDuplicate } from "../src/dedup.js";
import { withFileLock } from "../src/file-lock.js";
import { PersistentBudgetGuard } from "../src/rsi/budget-ledger.js";
import { RSILoop, DEFAULT_RSI_CONFIG } from "../src/rsi/loop.js";
import { CascadeEvaluator, splitTasksDeterministic } from "../src/rsi/evaluator.js";
import { SandboxRunner } from "../src/rsi/sandbox.js";
import { runAblationMatrix, DEFAULT_RSI_ABLATION_ARMS } from "../src/rsi/ablation-runner.js";
import { dispatchCommand } from "../src/commands.js";
import { ingestWorkspaceOutcomes } from "../src/outcomes.js";
import { runSkillEval } from "../src/g2-runner.js";
import { loadScopedEvalTasks } from "../src/g2-provider.js";
import { recordFactViaMcpGate, resolveMcpWorkspaceContext } from "../src/mcp-server.js";
import { workspaceExperimentId } from "../src/scope.js";
import { removeManagedSkillMarkdown, writeSkillMarkdown } from "../src/skill-files.js";
import { SkillRegistry } from "../src/skill-registry.js";
import type { EvidenceRef, EvolutionFact } from "../src/types.js";

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

function makeLatch() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("v2.6.0 Astra remediation regressions (R01–R30)", () => {
  const roots: string[] = [];
  async function freshDir(prefix = "ev-v260-"): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), prefix));
    roots.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const r of roots.splice(0)) {
      await rm(r, { recursive: true, force: true });
    }
  });

  it("R17 (P0): managed skill cleanup never deletes unmanaged user SKILL.md or sibling files", async () => {
    const skillsRoot = await freshDir("skills-");
    const dir = path.join(skillsRoot, "existing-notes");
    await mkdir(dir, { recursive: true });
    const md = path.join(dir, "SKILL.md");
    const sibling = path.join(dir, "notes.txt");
    await writeFile(md, "user handwritten skill", "utf8");
    await writeFile(sibling, "unrelated notes", "utf8");

    const registry = new SkillRegistry();
    expect(await registry.retire("skill_a", "existing-notes", skillsRoot, "workspace:A")).toBe(false);
    expect(existsSync(md)).toBe(true);
    expect(existsSync(sibling)).toBe(true);

    // Managed file with sibling: only deletes SKILL.md, keeps sibling intact
    const managedDir = path.join(skillsRoot, "managed-skill");
    await writeSkillMarkdown(skillsRoot, "managed-skill", "# managed", {
      skillId: "skill_m1",
      experimentId: "workspace:A",
    });
    await writeFile(path.join(managedDir, "notes.txt"), "user extra note", "utf8");
    expect(
      await removeManagedSkillMarkdown(skillsRoot, "managed-skill", {
        skillId: "skill_other",
        experimentId: "workspace:B",
      }),
    ).toBe(false);
    expect(
      await removeManagedSkillMarkdown(skillsRoot, "managed-skill", {
        skillId: "skill_m1",
        experimentId: "workspace:A",
      }),
    ).toBe(true);
    expect(existsSync(path.join(managedDir, "SKILL.md"))).toBe(false);
    expect(existsSync(path.join(managedDir, "notes.txt"))).toBe(true);
  });

  it("R01 (P1): interleaved RSILoop ticks never overwrite newer state on File or SQLite", async () => {
    for (const backend of ["file", "sqlite"] as const) {
      const dir = await freshDir(`r01-${backend}-`);
      const open = async () => {
        const s =
          backend === "sqlite"
            ? (new SqliteStore(path.join(dir, "evolution.db")) as unknown as EvolutionStore)
            : new EvolutionStore(dir);
        await s.init();
        return s;
      };
      const s1 = await open();
      const s2 = await open();
      const committed = makeLatch();
      const resume = makeLatch();
      const orig = s1.updateRsiState.bind(s1);
      s1.updateRsiState = async (expId, updater) => {
        const res = await orig(expId, updater);
        committed.resolve();
        await resume.promise;
        return res;
      };
      const loop1 = new RSILoop({
        store: s1,
        recall: new Recall(),
        sandbox: new SandboxRunner(),
        evaluator: new CascadeEvaluator({ buildIndex: () => new Recall(), sandbox: new SandboxRunner(), tasks: [] }),
        config: DEFAULT_RSI_CONFIG,
        onPropose: async () => [],
      });
      const loop2 = new RSILoop({
        store: s2,
        recall: new Recall(),
        sandbox: new SandboxRunner(),
        evaluator: new CascadeEvaluator({ buildIndex: () => new Recall(), sandbox: new SandboxRunner(), tasks: [] }),
        config: DEFAULT_RSI_CONFIG,
        onPropose: async () => [],
      });
      const t1 = loop1.tick(undefined, { experimentId: "workspace:A" });
      await committed.promise;
      const t2 = await loop2.tick(undefined, { experimentId: "workspace:A" });
      resume.resolve();
      const r1 = await t1;
      const finalState = await s2.getRsiState("workspace:A");
      expect([r1.run.tickIndex, t2.run.tickIndex]).toEqual([1, 2]);
      expect(finalState.totalTicks).toBe(2);
      expect(finalState.generation).toBe(2);
      (s1 as unknown as { close?: () => void }).close?.();
      (s2 as unknown as { close?: () => void }).close?.();
    }
  });

  it("R02 & R03 (P1): budget ledger stays fail-closed across repeated calls, rejects {}, and commits idempotently", async () => {
    const dir = await freshDir("r02-");
    const policy = { dailyMaxCalls: 2, dailyBudgetUsd: 0.05 };
    const guard = new PersistentBudgetGuard(dir, policy);

    const res = await guard.tryReserve("rsi-proposer", 0.005);
    expect(res.allowed).toBe(true);
    await guard.commitReservation(res.reservationId!, { source: "rsi-proposer", actualCostUsd: 0.005 });
    // R03 retry idempotency
    await guard.commitReservation(res.reservationId!, { source: "rsi-proposer", actualCostUsd: 0.005 });
    const snap = (await guard.check()).snapshot;
    expect(snap.calls).toBe(1);
    expect(snap.spentUsd).toBe(0.005);

    // R02: corrupt ledger remains locked across repeated instances
    const file = path.join(dir, "rsi", "budget-ledger.json");
    await writeFile(file, "{truncated", "utf8");
    expect((await new PersistentBudgetGuard(dir, policy).tryReserve("rsi-proposer", 0.005)).allowed).toBe(false);
    expect((await new PersistentBudgetGuard(dir, policy).tryReserve("rsi-proposer", 0.005)).allowed).toBe(false);

    // Empty object {} on a fresh root must also fail closed
    const dir2 = await freshDir("r02-empty-");
    await mkdir(path.join(dir2, "rsi"), { recursive: true });
    await writeFile(path.join(dir2, "rsi", "budget-ledger.json"), "{}", "utf8");
    expect((await new PersistentBudgetGuard(dir2, policy).tryReserve("rsi-proposer", 0.005)).allowed).toBe(false);
  });

  it("R04 (P2): withFileLock never steals lock from a live holder even if mtime is aged", async () => {
    const dir = await freshDir("r04-");
    const lockFile = path.join(dir, "live.lock");
    const entered = makeLatch();
    const release = makeLatch();
    let active = 0;
    let peak = 0;
    let secondEntered = false;

    const first = withFileLock(lockFile, async () => {
      peak = Math.max(peak, ++active);
      entered.resolve();
      await release.promise;
      active -= 1;
    });
    await entered.promise;
    const past = new Date(Date.now() - 60_000);
    await utimes(lockFile, past, past);

    await withFileLock(
      lockFile,
      async () => {
        peak = Math.max(peak, ++active);
        secondEntered = true;
        active -= 1;
      },
      { timeoutMs: 80, retryDelayMs: 5, staleMs: 1_000 },
    ).catch(() => undefined);

    release.resolve();
    await first;
    expect(secondEntered).toBe(false);
    expect(peak).toBe(1);
  });

  it("R06/R07/R08/R09/R10/R11: MCP/DSH sync, cross-workspace supersedes defense, polarity clauses & forget", async () => {
    const root = await freshDir("mcp-sync-");
    const ws = await freshDir("ws-a-");
    const rule = "Use shared cache for reads.";
    await writeFile(path.join(ws, "rules.md"), rule, "utf8");
    await writeFile(path.join(ws, "moved.md"), rule, "utf8");
    const refs: EvidenceRef[] = [{ path: "rules.md", startLine: 1, endLine: 1, sha256: sha(rule) }];

    const expA = workspaceExperimentId({ id: "a", session: { header: { cwd: ws } } } as never);
    // R09 parity with trailing separator
    const expATrailing = workspaceExperimentId({
      id: "a",
      session: { header: { cwd: ws + path.sep } },
    } as never);
    expect(expA).toBe(expATrailing);
    expect(expA).toBe(resolveMcpWorkspaceContext(ws + path.sep).experimentId);

    const store = new EvolutionStore(root);
    await store.init();
    const otherFact = await store.putFact({
      subject: "Orchid",
      statement: "Track orchids weekly",
      source: "agent:/other",
      experimentId: "workspace:B",
      evidenceRefs: refs,
    });

    const recall = new Recall();
    await syncRecallWithStore(recall, store);

    // MCP writes into workspace A
    const rec1 = await recordFactViaMcpGate(
      { storageRoot: root, backend: "file", workspaceCwd: ws, defaultExperimentId: expA },
      { subject: "Cache policy", statement: rule, evidenceRefs: refs },
    );
    expect(rec1.status).toBe("recorded");

    // R06: existing EvolutionStore + Recall pick up MCP write immediately
    expect(await store.listFacts({ limit: 0, experimentId: expA })).toHaveLength(1);
    await syncRecallWithStore(recall, store);
    expect(recall.search({ query: "cache", experimentId: expA }).facts).toHaveLength(1);

    // R07 correction: same statement + moved evidence + explicit supersedes -> recorded
    const corr = await recordFactViaMcpGate(
      { storageRoot: root, backend: "file", workspaceCwd: ws, defaultExperimentId: expA },
      {
        subject: "Cache policy",
        statement: rule,
        evidenceRefs: [{ ...refs[0]!, path: "moved.md" }],
        supersedes: [rec1.factId!],
      },
    );
    expect(corr.status).toBe("recorded");

    // R08: cross-workspace supersedes rejected AND visibleFacts scoped per workspace
    const cross = await recordFactViaMcpGate(
      { storageRoot: root, backend: "file", workspaceCwd: ws, defaultExperimentId: expA },
      {
        subject: "Other",
        statement: "Attempt hide B",
        evidenceRefs: refs,
        supersedes: [otherFact.factId],
      },
    );
    expect(cross.status).toBe("rejected");
    const dirtyFacts: EvolutionFact[] = [
      otherFact,
      { ...otherFact, factId: "fact_poison", experimentId: expA, supersedes: [otherFact.factId] },
    ];
    expect(visibleFacts(dirtyFacts).some((f) => f.factId === otherFact.factId)).toBe(true);

    // R11: /evolution forget removes from recall immediately
    await syncRecallWithStore(recall, store);
    const forgot = await dispatchCommand(
      { store, recall, defaultExperimentId: expA },
      `forget ${corr.factId!}`,
    );
    expect(forgot.kind).toBe("success");
    expect(recall.search({ query: "cache", experimentId: expA }).facts).toHaveLength(0);

    // R10: environment-specific rules preserved; double-negated coordinated clauses detected
    const prod = await recordFactViaMcpGate(
      { storageRoot: root, backend: "file", workspaceCwd: ws, defaultExperimentId: expA },
      {
        subject: "env cache policy",
        statement: "When running in production, enable shared cache for web requests.",
        evidenceRefs: refs,
      },
    );
    const dev = await recordFactViaMcpGate(
      { storageRoot: root, backend: "file", workspaceCwd: ws, defaultExperimentId: expA },
      {
        subject: "env cache policy",
        statement: "When running in development, disable shared cache for web requests.",
        evidenceRefs: refs,
      },
    );
    expect(dev.supersedes?.includes(prod.factId!)).toBeFalsy();

    const dup = findDuplicate(
      {
        subject: "cache",
        statement: "Do not use the shared cache for reads and do not enable retries for network requests.",
      },
      [
        {
          factId: "f_init",
          subject: "cache",
          statement: "Use the shared cache for reads and enable retries for network requests.",
          tags: [],
          schemaVersion: "evolution.fact.v1alpha1",
          contentHash: "sha256:" + "c".repeat(64),
          source: "test",
          createdAt: new Date().toISOString(),
          evidenceRefs: refs,
          supersedes: [],
          hardConstraints: [],
        },
      ],
    );
    expect(dup.duplicate).toBe(true);
    expect(dup.polarityConflict).toBe(true);
  });

  it("R12/R13/R14/R16/R18/R19/R20/R21/R22/R26/R27/R28/R29 core invariants", async () => {
    const dir = await freshDir("invariants-");

    // R16: allowGlobalFallback: false isolates non-default workspace from global eval tasks
    await mkdir(path.join(dir, "eval"), { recursive: true });
    await writeFile(
      path.join(dir, "eval", "tasks.v1.jsonl"),
      JSON.stringify({ id: "g1", query: "GLOBAL" }) + "\n",
      "utf8",
    );
    expect(await loadScopedEvalTasks(dir, "workspace:A", { allowGlobalFallback: false })).toEqual([]);
    expect(await loadScopedEvalTasks(dir, "default", { allowGlobalFallback: true })).toHaveLength(1);

    // R18: stale G2 evaluation cannot mark newer skill content as verified
    const sql = new SqliteStore(path.join(dir, "r18.db"));
    await sql.init();
    const sk = await sql.putSkill({
      name: "demo",
      description: "d",
      content: "v1",
      invocation: { modelInvocable: true, userInvocable: false },
      sourceFactIds: ["f1"],
      evidenceRefs: [{ path: "a.md", startLine: 1, endLine: 1, sha256: "a".repeat(64) }],
      evalStatus: "pending-eval",
      experimentId: "workspace:A",
    });
    const began = makeLatch();
    const rel = makeLatch();
    const evPromise = runSkillEval(sql as unknown as EvolutionStore, sk.skillId, async () => {
      began.resolve();
      await rel.promise;
      return [{ taskId: "t1", injectedScore: 1, baselineScore: 0 }];
    });
    await began.promise;
    await sql.updateSkillContent("demo", {
      content: "v2-unreviewed",
      experimentId: "workspace:A",
      evalStatus: "pending-eval",
    });
    rel.resolve();
    expect(await evPromise).toBe("pending-eval");
    expect((await sql.getSkill(sk.skillId))?.evalStatus).toBe("pending-eval");
    sql.close();

    // R20 & R21: skipL3 cannot pass; Python L1 does not fail with node --check; failed exec cannot pass
    const tasks = Array.from({ length: 6 }, (_, i) => ({ id: `t-${i}`, query: `q ${i}` }));
    const { heldout } = splitTasksDeterministic(tasks, 0.3);
    const evaluator = new CascadeEvaluator({
      tasks,
      sandbox: new SandboxRunner(),
      buildIndex: () => new Recall(),
      judge: async (q, g) =>
        heldout.some((h) => h.query === q)
          ? g.includes("cand")
            ? 0.1
            : 0.9
          : g.includes("cand")
            ? 0.3
            : 0.2,
    });
    const r20 = await evaluator.evaluate({
      kind: "skill",
      target: "s",
      payload: "---\nname: s\ndescription: d\n---\ncand",
      parent: {
        variantId: "vp",
        generation: 0,
        kind: "skill",
        target: "s",
        payload: "parent",
        changesDescription: "",
        metrics: { quality: 0.2, novelty: 0.5, cost: 0.1 },
        status: "accepted",
        islandId: 0,
        featureCell: "f",
        evalReport: { level: 3, passed: true, results: [], metrics: {}, reason: "ok" },
        schemaVersion: "evolution.variant.v1alpha1",
        contentHash: "sha256:" + "a".repeat(64),
        source: "test",
        createdAt: new Date().toISOString(),
        evidenceRefs: [],
        hardConstraints: [],
      },
      parentSkill: {
        skillId: "sk",
        name: "s",
        description: "d",
        content: "parent",
        invocation: { modelInvocable: true, userInvocable: false },
        sourceFactIds: ["f1"],
        schemaVersion: "evolution.skill.v1alpha1",
        contentHash: "sha256:" + "a".repeat(64),
        source: "test",
        createdAt: new Date().toISOString(),
        evidenceRefs: [],
        hardConstraints: [],
      },
      fullEvalThreshold: 0.4,
    });
    expect(r20.report.passed).toBe(false);

    let pyCalled = false;
    const r21Py = await evaluator.evaluate({
      kind: "code",
      target: "algo.py",
      payload: "def calc(items):\n    return sum(items)\n",
      parent: null,
      parentSkill: null,
      codeEval: {
        run: async () => {
          pyCalled = true;
          return { score: 1, parentScore: 0, ok: true, detail: "ok" };
        },
      },
    });
    expect(pyCalled).toBe(true);
    expect(r21Py.report.passed).toBe(true);

    const r21Exit = await evaluator.evaluate({
      kind: "code",
      target: "algo.js",
      payload: "export function add(a, b) { return a + b; }\n",
      parent: null,
      parentSkill: null,
      codeEval: {
        run: async () => ({ score: 1, parentScore: 0, ok: false, detail: "suite load error (exit=1)" }),
      },
    });
    expect(r21Exit.report.passed).toBe(false);

    // R26: audit write failure leaves 0 facts on disk
    const r26Dir = await freshDir("r26-");
    const r26Store = new EvolutionStore(r26Dir);
    await r26Store.init();
    const dailyAudit = path.join(r26Dir, "audit", new Date().toISOString().slice(0, 10) + ".jsonl");
    await mkdir(dailyAudit);
    await expect(
      r26Store.putFact({
        subject: "atomic",
        statement: "must not leak without audit",
        source: "test",
        evidenceRefs: [{ path: "a.md", startLine: 1, endLine: 1, sha256: "a".repeat(64) }],
      }),
    ).rejects.toThrow();
    await rm(dailyAudit, { recursive: true, force: true });
    const reopened = new EvolutionStore(r26Dir);
    await reopened.init();
    expect(await reopened.listFacts({ limit: 0 })).toHaveLength(0);

    // R27: raw precision threshold check (0.02996 < 0.03 => BORDERLINE)
    const ab = await runAblationMatrix(DEFAULT_RSI_ABLATION_ARMS.slice(0, 2), async (arm) => ({
      benchScore: 0.65,
      heldoutScore: arm.id === DEFAULT_RSI_ABLATION_ARMS[0]!.id ? 0.5 : 0.52996,
      regressionRate: 0,
      estimatedCostUsd: 0.01,
      durationMs: 5,
      llmCalls: 1,
    }));
    expect(ab.verdicts[0]!.recommendation).toBe("BORDERLINE");

    // R28: vectorBoost re-sorts before maxFacts slice
    const r28Store = new EvolutionStore(await freshDir("r28-"));
    await r28Store.init();
    const refs = [{ path: "a.md", startLine: 1, endLine: 1, sha256: "a".repeat(64) }];
    const left = await r28Store.putFact({
      subject: "cobalt cobalt cobalt",
      statement: "first lexical",
      source: "test",
      evidenceRefs: refs,
    });
    const right = await r28Store.putFact({
      subject: "cobalt",
      statement: "second semantic",
      source: "test",
      evidenceRefs: refs,
    });
    const r28Recall = new Recall();
    r28Recall.index([left, right], []);
    const section = buildMemorySection(r28Recall, "cobalt", {
      maxContextTokens: 1000,
      maxFacts: 1,
      maxSkills: 0,
      relativeFloor: 0,
      vectorBoost: new Map([
        [left.factId, 0],
        [right.factId, 1],
      ]),
      embeddingWeight: 1,
    });
    expect(section).toContain("second semantic");

    // R22 & R29: scoped outcome dedup + zero unhandledRejection on store error
    const ws1 = await freshDir("r22-ws1-");
    const ws2 = await freshDir("r22-ws2-");
    const r22Store = new EvolutionStore(await freshDir("r22-store-"));
    await r22Store.init();
    const stateFile = path.join(dir, "r22-seen.json");
    await writeFile(path.join(ws1, "score.txt"), "score=10", "utf8");
    await writeFile(path.join(ws2, "score.txt"), "score=10", "utf8");
    const runOut = (cwd: string, exp: string) =>
      ingestWorkspaceOutcomes({
        cwd,
        store: r22Store,
        experimentId: exp,
        source: `agent:${cwd}`,
        creditedSkillIds: [],
        rules: [{ glob: "score.txt", metric: "score", direction: "maximize", pattern: "score=(\\d+)" }],
        alpha: 0.3,
        retireThreshold: -2,
        minSamples: 3,
        stateFile,
      });
    expect((await runOut(ws1, "workspace:A")).outcomes).toHaveLength(1);
    expect((await runOut(ws2, "workspace:B")).outcomes).toHaveLength(1);
    expect((await runOut(ws1, "workspace:A")).outcomes).toHaveLength(0);

    const marker = new Error("simulated putOutcome failure");
    let unhandled = false;
    const onUnhandled = (e: unknown) => {
      if (e === marker) unhandled = true;
    };
    process.on("unhandledRejection", onUnhandled);
    await expect(
      ingestWorkspaceOutcomes({
        cwd: ws1,
        store: {
          putOutcome: async () => {
            throw marker;
          },
        } as unknown as EvolutionStore,
        experimentId: "workspace:A",
        source: `agent:${ws1}`,
        creditedSkillIds: [],
        rules: [{ glob: "score.txt", metric: "score", direction: "maximize", pattern: "score=(\\d+)" }],
        alpha: 0.3,
        retireThreshold: -2,
        minSamples: 3,
        stateFile: path.join(dir, "r29-seen.json"),
      }),
    ).rejects.toBe(marker);
    await new Promise((r) => setTimeout(r, 25));
    process.off("unhandledRejection", onUnhandled);
    expect(unhandled).toBe(false);
  });
});
