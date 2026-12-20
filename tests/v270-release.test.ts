/**
 * v2.7.0 完整版本回归测试，覆盖四大演进主线：
 * 1. 评测与判分可信度：Pairwise 位置互换去偏、LRU 判分缓存、minEffectSize 容差、ESM/JSX L1 冒烟；
 * 2. 检索与跨宿主一致：VectorIndex 工作区隔离 + Float32 二进制紧凑存储、MCP revision 缓存与完整写闭环；
 * 3. 非平稳搜索与精准预算：Discounted UCB、Contextual Bandit、真实 SubagentTokenUsage 提取；
 * 4. 架构解耦与 SQLite 下推：IEvolutionStore 契约 + SqliteStore.listSkillsByStatus。
 */
import { describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";

import { decideVerdict } from "../src/g2-eval.js";
import {
  JudgeScoreCache,
  createCachedJudge,
  extractSubagentTokenUsage,
  judgePairwiseSkillUsefulness,
  type JudgeSeam,
} from "../src/g2-llm-judge.js";
import { CascadeEvaluator } from "../src/rsi/evaluator.js";
import { SandboxRunner } from "../src/rsi/sandbox.js";
import { Recall } from "../src/recall.js";
import { VectorIndex } from "../src/vector-index.js";
import {
  PROPOSAL_STRATEGIES,
  selectContextualStrategy,
  ucb1Update,
  updateContextualBandit,
  type BanditState,
} from "../src/rsi/bandit.js";
import { SqliteStore } from "../src/sqlite-store.js";
import {
  _clearMcpRecallCacheForTest,
  forgetFactViaMcpGate,
  getCachedMcpRecall,
  promoteSkillViaMcpGate,
  recordFactViaMcpGate,
} from "../src/mcp-server.js";
import { workspaceExperimentIdFromPath } from "../src/scope.js";

describe("v2.7.0 Pillar 1: Evaluation & Judge Reliability", () => {
  it("decideVerdict respects minEffectSize to absorb minor LLM jitter while requiring real gains", () => {
    const jittery = [
      { taskId: "t1", injectedScore: 0.72, baselineScore: 0.75 }, // -0.03 jitter
      { taskId: "t2", injectedScore: 0.92, baselineScore: 0.70 }, // +0.22 real gain
    ];
    // 严格模式（默认 0）判回归
    expect(decideVerdict(jittery).verdict).toBe("tombstoned");
    // 启用 minEffectSize=0.05 后吸收噪声并识别真实改进
    const report = decideVerdict(jittery, { minEffectSize: 0.05 });
    expect(report.verdict).toBe("verified");
    expect(report.regressions).toBe(0);
    expect(report.improvements).toBe(1);
  });

  it("judgePairwiseSkillUsefulness reconciles position-swap agreement and neutralizes position bias", async () => {
    // 一致胜出：第一次 A 胜，互换后 B 胜 → candidateScore=1, consistent=true
    let call = 0;
    const consistentSeam: JudgeSeam = {
      subagents: {
        startActivation: async () => {
          call += 1;
          return {
            result: Promise.resolve({
              output: [{ type: "text", text: call === 1 ? "A" : "B" }],
              stopReason: "completed",
            }),
            dispose: async () => {},
          };
        },
      },
      parent: {},
      signal: new AbortController().signal,
    };
    const win = await judgePairwiseSkillUsefulness(consistentSeam, "task", "cand", "base");
    expect(win).toEqual({ candidateScore: 1, baselineScore: 0, margin: 1, consistent: true });

    // 位置偏置：两次都盲选 A → 互换矛盾，归零为平局 (0.5 vs 0.5, consistent=false)
    const biasedSeam: JudgeSeam = {
      subagents: {
        startActivation: async () => ({
          result: Promise.resolve({
            output: [{ type: "text", text: "A" }],
            stopReason: "completed",
          }),
          dispose: async () => {},
        }),
      },
      parent: {},
      signal: new AbortController().signal,
    };
    const tied = await judgePairwiseSkillUsefulness(biasedSeam, "task", "cand", "base");
    expect(tied).toEqual({ candidateScore: 0.5, baselineScore: 0.5, margin: 0, consistent: false });
  });

  it("JudgeScoreCache avoids duplicate judge invocations for identical (task, guidance)", async () => {
    let calls = 0;
    const cache = new JudgeScoreCache(16);
    const cached = createCachedJudge(async () => {
      calls += 1;
      return 0.85;
    }, cache);

    expect(await cached("fix sqlite lock", "use BEGIN IMMEDIATE")).toBe(0.85);
    expect(await cached("fix sqlite lock", "use BEGIN IMMEDIATE")).toBe(0.85);
    expect(calls).toBe(1);
    expect(cache.size).toBe(1);
  });

  it("L1 smokeCheck catches broken ESM syntax in .js/.jsx via .mjs routing", async () => {
    const evaluator = new CascadeEvaluator({
      buildIndex: () => new Recall(),
      sandbox: new SandboxRunner(),
      tasks: [{ id: "t1", query: "test", expected_behavior: "inject-helpful" }],
    });
    const out = await evaluator.evaluate({
      kind: "code",
      target: "src/module.js",
      payload: "export function Broken( { return 1; }",
      parent: null,
      parentSkill: null,
    });
    expect(out.report.passed).toBe(false);
    expect(out.report.level).toBe(1);
    expect(out.report.reason).toContain("L1 smoke");
  });
});

describe("v2.7.0 Pillar 2: Scoped Binary VectorIndex & Full MCP Lifecycle", () => {
  it("VectorIndex isolates workspace scopes and persists compact Float32 binary files", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "evo-vec-v270-"));
    try {
      const fakeEmbedder = {
        embed: async (text: string) =>
          text.includes("alpha") ? [1, 0, 0, 0] : [0.99, 0.1, 0, 0],
      };
      const idx = new VectorIndex();
      idx.setEmbedder(fakeEmbedder);
      await idx.embedDoc("f-ws1", "alpha rule", "h1", "workspace:aaa");
      await idx.embedDoc("f-ws2", "alpha rival", "h2", "workspace:bbb");
      await idx.persist(root);

      expect(existsSync(path.join(root, "vectors.f32.bin"))).toBe(true);
      expect(existsSync(path.join(root, "vectors.json"))).toBe(true);

      const reloaded = new VectorIndex();
      reloaded.setEmbedder(fakeEmbedder);
      await reloaded.load(root);

      const ws1Hits = reloaded.searchWithVector([1, 0, 0, 0], 10, "workspace:aaa");
      expect(ws1Hits.map((h) => h.id)).toEqual(["f-ws1"]);
      const ws2Hits = reloaded.searchWithVector([1, 0, 0, 0], 10, "workspace:bbb");
      expect(ws2Hits.map((h) => h.id)).toEqual(["f-ws2"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("MCP revision cache hits on unchanged store, invalidates on write, and supports forget + promote", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "evo-mcp-v270-"));
    const ws = path.join(root, "ws");
    const storageRoot = path.join(root, "store");
    _clearMcpRecallCacheForTest();
    try {
      const dbPath = path.join(storageRoot, "evolution.db");
      const sqlite = new SqliteStore({ root: dbPath, requireAudit: true });
      await sqlite.init();
      const expId = workspaceExperimentIdFromPath(ws);

      const f1Path = path.join(ws, "a.ts");
      await rm(ws, { recursive: true, force: true });
      await import("node:fs/promises").then((fs) => fs.mkdir(ws, { recursive: true }));
      const content = "export const rule1 = true;\nexport const rule2 = true;\nexport const rule3 = true;\nexport const rule4 = true;\n";
      await writeFile(f1Path, content, "utf8");
      const lineSha = (line: string) => createHash("sha256").update(line).digest("hex");

      const r1 = await recordFactViaMcpGate(
        { storageRoot, backend: "sqlite", workspaceCwd: ws, defaultExperimentId: expId, strictWorkspaceBinding: true },
        {
          subject: "sqlite-wal-checkpoint",
          statement: "Always run WAL checkpoint before backup snapshots.",
          evidenceRefs: [{ path: "a.ts", startLine: 1, endLine: 1, sha256: lineSha("export const rule1 = true;") }],
        },
      );
      const r2 = await recordFactViaMcpGate(
        { storageRoot, backend: "sqlite", workspaceCwd: ws, defaultExperimentId: expId, strictWorkspaceBinding: true },
        {
          subject: "sqlite-busy-timeout",
          statement: "Set busy_timeout to 5000ms for concurrent readers.",
          evidenceRefs: [{ path: "a.ts", startLine: 2, endLine: 2, sha256: lineSha("export const rule2 = true;") }],
        },
      );
      const r3 = await recordFactViaMcpGate(
        { storageRoot, backend: "sqlite", workspaceCwd: ws, defaultExperimentId: expId, strictWorkspaceBinding: true },
        {
          subject: "sqlite-begin-immediate",
          statement: "Use BEGIN IMMEDIATE transactions for write safety.",
          evidenceRefs: [{ path: "a.ts", startLine: 3, endLine: 3, sha256: lineSha("export const rule3 = true;") }],
        },
      );
      const r4 = await recordFactViaMcpGate(
        { storageRoot, backend: "sqlite", workspaceCwd: ws, defaultExperimentId: expId, strictWorkspaceBinding: true },
        {
          subject: "obsolete-temp-note",
          statement: "Temporary debug workaround to be forgotten.",
          evidenceRefs: [{ path: "a.ts", startLine: 4, endLine: 4, sha256: lineSha("export const rule4 = true;") }],
        },
      );
      expect([r1.status, r2.status, r3.status, r4.status]).toEqual(["recorded", "recorded", "recorded", "recorded"]);

      // Revision 缓存命中测试
      const first = await getCachedMcpRecall(sqlite, "k1", expId);
      const second = await getCachedMcpRecall(sqlite, "k1", expId);
      expect(first.cacheHit).toBe(false);
      expect(second.cacheHit).toBe(true);

      // Forget 写入后 revision 递增，缓存自动失效
      const forgot = await forgetFactViaMcpGate(
        { storageRoot, backend: "sqlite", workspaceCwd: ws, defaultExperimentId: expId },
        { factId: r4.factId!, reason: "no longer needed" },
      );
      expect(forgot.status).toBe("forgotten");
      const third = await getCachedMcpRecall(sqlite, "k1", expId);
      expect(third.cacheHit).toBe(false);

      // Promote >=3 条有效事实为 pending-eval 技能
      const promoted = await promoteSkillViaMcpGate(
        { storageRoot, backend: "sqlite", workspaceCwd: ws, defaultExperimentId: expId },
        {
          name: "sqlite-hardening",
          description: "SQLite concurrency and WAL best practices",
          sourceFactIds: [r1.factId!, r2.factId!, r3.factId!],
        },
      );
      expect(promoted.status).toBe("promoted");
      expect(promoted.evalStatus).toBe("pending-eval");
      sqlite.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("v2.7.0 Pillar 3 & 4: Discounted/Contextual Bandit, Token Usage & SQLite Pushdown", () => {
  it("Discounted UCB adapts to non-stationary reward shifts and Contextual Bandit routes by failureClass", () => {
    let state: BanditState = {};
    // 早期 direct 表现好
    for (let i = 0; i < 6; i += 1) {
      state = ucb1Update(state, "direct", 0.9, 0.85);
      state = ucb1Update(state, "diagnose", 0.1, 0.85);
    }
    // 后期分布漂移：diagnose 持续高分，direct 归零
    for (let i = 0; i < 12; i += 1) {
      state = ucb1Update(state, "direct", 0.0, 0.85);
      state = ucb1Update(state, "diagnose", 0.95, 0.85);
    }
    expect(state["diagnose"]!.reward / state["diagnose"]!.pulls).toBeGreaterThan(
      state["direct"]!.reward / state["direct"]!.pulls,
    );

    // Contextual Bandit：在 (code, syntax) 上下文里偏向 diagnose
    let ctxState: BanditState = {};
    const ctx = { targetKind: "code", failureClass: "syntax" };
    for (let i = 0; i < 4; i += 1) {
      ctxState = updateContextualBandit(ctxState, "diagnose", 0.95, ctx, 0.95);
      ctxState = updateContextualBandit(ctxState, "direct", 0.1, ctx, 0.95);
      ctxState = updateContextualBandit(ctxState, "crossover", 0.1, ctx, 0.95);
    }
    expect(selectContextualStrategy(ctxState, PROPOSAL_STRATEGIES, ctx)).toBe("diagnose");
  });

  it("extractSubagentTokenUsage extracts real token counts across standard field names", () => {
    expect(extractSubagentTokenUsage({ usage: { inputTokens: 320, outputTokens: 88 } })).toEqual({
      inputTokens: 320,
      outputTokens: 88,
    });
    expect(extractSubagentTokenUsage({ usage: { promptTokens: 150, completionTokens: 40 } })).toEqual({
      inputTokens: 150,
      outputTokens: 40,
    });
    expect(extractSubagentTokenUsage({ output: [] })).toBeNull();
  });

  it("SqliteStore.listSkillsByStatus pushes evalStatus filtering down to SQL", async () => {
    const store = new SqliteStore(":memory:");
    await store.init();
    const ev = [{ path: "a.ts", startLine: 1, endLine: 1, sha256: "a".repeat(64) }];
    const s1 = await store.putSkill({
      name: "verified-skill",
      description: "v",
      content: "c1",
      invocation: { modelInvocable: true, userInvocable: false },
      sourceFactIds: ["f1"],
      evidenceRefs: ev,
      evalStatus: "verified",
    });
    const s2 = await store.putSkill({
      name: "tomb-skill",
      description: "t",
      content: "c2",
      invocation: { modelInvocable: true, userInvocable: false },
      sourceFactIds: ["f2"],
      evidenceRefs: ev,
      evalStatus: "pending-eval",
    });
    await store.updateSkillEvalStatus(s2.skillId, "tombstoned");

    const tombstoned = await store.listSkillsByStatus("tombstoned");
    expect(tombstoned.map((s) => s.skillId)).toEqual([s2.skillId]);
    const verified = await store.listSkillsByStatus("verified");
    expect(verified.map((s) => s.skillId)).toEqual([s1.skillId]);
    store.close();
  });
});
