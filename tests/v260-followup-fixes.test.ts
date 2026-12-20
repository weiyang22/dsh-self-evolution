/**
 * v2.6.0 复核残留 4 处细节隐患回归测试：
 *
 * 1. evaluator.ts：L1 冒烟正则修复 `.tsx` / `.jsx` 前导点号遗漏，非法语法必须在 L1 被拦截；
 * 2. index.ts：G2 复评通过翻 `verified` 后，同步重新注册回运行时 `ctx.skills`；
 * 3. trace-to-eval.ts：`experimentIdFromCwd` 复用 `scope.ts` 路径归一化（末尾斜杠 / 相对段一致）；
 * 4. file-lock.ts + reflector.ts + index.ts：
 *    - 释放锁严格校验 `cur?.token === myToken`，绝不误删另一进程刚创建的空锁文件；
 *    - 非反思轮次（第 1..N-1 轮）不触发 `beforeSpawn` / `budget-ledger.json` 锁与磁盘 I/O。
 */
import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { SubagentRuntime } from "@deepseek-ai/dsh-subagent";

import { CascadeEvaluator } from "../src/rsi/evaluator.js";
import { SandboxRunner } from "../src/rsi/sandbox.js";
import { Recall } from "../src/recall.js";
import { extractEvalTasksFromJsonl } from "../src/trace-to-eval.js";
import { workspaceExperimentIdFromPath } from "../src/scope.js";
import { withFileLock } from "../src/file-lock.js";
import { Reflector } from "../src/reflector.js";
import { EvolutionStore } from "../src/store.js";
import { apply } from "../src/index.js";

describe("v2.6.0 follow-up fixes", () => {
  it("1. L1 smokeCheck catches invalid .tsx and .jsx syntax instead of deferring", async () => {
    const evaluator = new CascadeEvaluator({
      buildIndex: () => new Recall(),
      sandbox: new SandboxRunner(),
      tasks: [{ id: "t1", query: "test", expected_behavior: "inject-helpful" }],
    });

    const tsxOutcome = await evaluator.evaluate({
      kind: "code",
      target: "src/App.tsx",
      payload: "export const broken: number = (",
      parent: null,
      parentSkill: null,
    });
    expect(tsxOutcome.report.passed).toBe(false);
    expect(tsxOutcome.report.level).toBe(1);
    expect(tsxOutcome.report.reason).toContain("L1 smoke");
    expect(tsxOutcome.report.reason).not.toContain("non-JS/TS target");

    const jsxOutcome = await evaluator.evaluate({
      kind: "code",
      target: "src/Widget.jsx",
      payload: "function Broken( { return 1; }",
      parent: null,
      parentSkill: null,
    });
    expect(jsxOutcome.report.passed).toBe(false);
    expect(jsxOutcome.report.level).toBe(1);
    expect(jsxOutcome.report.reason).toContain("L1 smoke");
    expect(jsxOutcome.report.reason).not.toContain("non-JS/TS target");
  });

  it("3. trace-to-eval normalizes session.cwd via workspaceExperimentIdFromPath", () => {
    const canonical = "/tmp/dsh-workspace-r09-test";
    const expId = workspaceExperimentIdFromPath(canonical);
    const jsonl = [
      JSON.stringify({
        attributes: { "event.type": "user/message", "session.cwd": `${canonical}/` },
        body: { content: [{ type: "text", text: "How should we handle sqlite wal checkpoints safely?" }] },
      }),
      JSON.stringify({
        attributes: { "event.type": "user/message", "session.cwd": `${canonical}/sub/..` },
        body: { content: [{ type: "text", text: "Always verify managed skill manifest before deletion." }] },
      }),
      JSON.stringify({
        attributes: { "event.type": "user/message", "session.cwd": "/tmp/other-workspace" },
        body: { content: [{ type: "text", text: "This belongs to another workspace and must not match." }] },
      }),
    ].join("\n");

    const tasks = extractEvalTasksFromJsonl(jsonl, { experimentId: expId });
    expect(tasks).toHaveLength(2);
    expect(tasks[0]?.query).toContain("sqlite wal");
    expect(tasks[1]?.query).toContain("managed skill manifest");
  });

  it("4a. file-lock finally does not unlink an empty/unreadable lock created by another holder", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "evo-lock-release-"));
    const lockPath = path.join(root, "race.lock");
    try {
      await withFileLock(lockPath, async () => {
        // 模拟极端竞态：锁文件被替换成另一进程刚 open("wx") 尚未写完 JSON 的空文件
        await writeFile(lockPath, "", "utf8");
      });
      // 收紧为 cur?.token === myToken 后，不应误删该空锁文件
      const st = await stat(lockPath).catch(() => null);
      expect(st).not.toBeNull();
      expect(await readFile(lockPath, "utf8")).toBe("");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("4b. Reflector.onTurn only invokes beforeSpawn on reflection turns and skips spawn when denied", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "evo-refl-lazy-"));
    try {
      const store = new EvolutionStore(root);
      await store.init();
      const reflector = new Reflector(
        { store, recall: new Recall() },
        { turnInterval: 3, provider: "spawn", toolNames: ["evolution_record"] },
      );

      let beforeSpawnCalls = 0;
      let startCalls = 0;
      const subagents = {
        startActivation: async () => {
          startCalls += 1;
          return {
            result: Promise.resolve({ output: [{ type: "text", text: "ok" }], stopReason: "completed" }),
            dispose: async () => {},
          };
        },
      } as unknown as SubagentRuntime;
      const parent = { id: "sess-1" } as unknown as Agent;

      // 第 1、2 轮不应触发 beforeSpawn 或 startActivation
      expect(
        await reflector.onTurn({
          subagents,
          parent,
          signal: new AbortController().signal,
          beforeSpawn: async () => {
            beforeSpawnCalls += 1;
            return true;
          },
        }),
      ).toBe(false);
      expect(
        await reflector.onTurn({
          subagents,
          parent,
          signal: new AbortController().signal,
          beforeSpawn: async () => {
            beforeSpawnCalls += 1;
            return true;
          },
        }),
      ).toBe(false);
      expect(beforeSpawnCalls).toBe(0);
      expect(startCalls).toBe(0);

      // 第 3 轮：beforeSpawn 返回 false 时应跳过 startActivation
      expect(
        await reflector.onTurn({
          subagents,
          parent,
          signal: new AbortController().signal,
          beforeSpawn: async () => {
            beforeSpawnCalls += 1;
            return false;
          },
        }),
      ).toBe(false);
      expect(beforeSpawnCalls).toBe(1);
      expect(startCalls).toBe(0);

      // 再过 3 轮：beforeSpawn 返回 true 时才真正拉起子代理
      await reflector.onTurn({ subagents, parent, signal: new AbortController().signal });
      await reflector.onTurn({ subagents, parent, signal: new AbortController().signal });
      expect(
        await reflector.onTurn({
          subagents,
          parent,
          signal: new AbortController().signal,
          beforeSpawn: async () => {
            beforeSpawnCalls += 1;
            return true;
          },
        }),
      ).toBe(true);
      expect(beforeSpawnCalls).toBe(2);
      expect(startCalls).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("4b-host. onSessionEvent does not touch budget-ledger.json on non-reflection turns", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "evo-budget-lazy-"));
    const storageRoot = path.join(root, "evo");
    const ctx = new Context();
    const handlers: Array<(session: unknown, event: unknown) => void> = [];
    const agent = {
      id: "sess-lazy",
      session: {
        id: "sess-lazy",
        header: { cwd: root },
        snapshotEvents: () => [],
      },
    };
    (ctx as any).provide("tools", { register: () => () => {} });
    (ctx as any).provide("commands", { register: () => () => {} });
    (ctx as any).provide("systemPrompt", { context: () => () => {}, section: () => () => {} });
    (ctx as any).provide("skills", { register: () => () => {} });
    (ctx as any).provide("agents", { get: (id: string) => (id === "sess-lazy" ? agent : undefined) });
    (ctx as any).provide("sessions", {});
    (ctx as any).provide("subagents", {
      startActivation: async () => ({
        result: Promise.resolve({ output: [{ type: "text", text: "ok" }], stopReason: "completed" }),
        dispose: async () => {},
      }),
    });
    const origOn = ctx.on.bind(ctx);
    (ctx as any).on = (ev: string, fn: (session: unknown, event: unknown) => void) => {
      if (ev === "session/event") handlers.push(fn);
      return origOn(ev as never, fn as never);
    };

    try {
      apply(ctx as unknown as Context, {
        storageRoot,
        reflectEvery: 5,
      });

      // 触发 2 轮非反思 turn/end（< reflectEvery=5）
      for (let i = 0; i < 2; i += 1) {
        for (const h of handlers) {
          h(agent.session, { type: "turn/end" });
        }
        await new Promise((r) => setTimeout(r, 20));
      }

      const ledgerPath = path.join(storageRoot, "budget-ledger.json");
      expect(existsSync(ledgerPath)).toBe(false);
    } finally {
      await new Promise((r) => setTimeout(r, 30));
      await rm(root, { recursive: true, force: true });
    }
  });
});
