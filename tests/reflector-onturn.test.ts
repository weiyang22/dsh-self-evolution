import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { EvolutionStore } from "../src/store.js";
import { Recall } from "../src/recall.js";
import {
  Reflector,
} from "../src/reflector.js";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { SubagentRuntime } from "@deepseek-ai/dsh-subagent";

const parent = { id: "parent-session" } as unknown as Agent;
const turn = (subagents?: SubagentRuntime) => ({
  subagents,
  parent,
  signal: new AbortController().signal,
  experimentId: "parent-session",
  transcript: "user[seq=1]: remember the project convention",
});

function runtime(
  startActivation: (request: any) => Promise<any>,
): SubagentRuntime {
  // v0.4.2 · DSH 0.2.2-rc.5：`start(provider, spec)` → `startActivation(spec)`。
  return { startActivation } as unknown as SubagentRuntime;
}

function completed(text = "ok") {
  return {
    result: Promise.resolve({
      output: [{ type: "text", text }],
      stopReason: "completed",
    }),
    dispose: async () => {},
  };
}

const ev = (path: string, startLine: number, endLine: number) => ({
  path,
  startLine,
  endLine,
  sha256: "a".repeat(64),
});

async function setup(): Promise<{
  root: string;
  store: EvolutionStore;
  recall: Recall;
}> {
  const root = await mkdtemp(path.join(tmpdir(), "refl-"));
  const store = new EvolutionStore(root);
  await store.init();
  return { root, store, recall: new Recall() };
}

describe("Reflector.onTurn (subagent seam)", () => {
  it("does not fire before the configured turn interval", async () => {
    const { root, store, recall } = await setup();
    const reflector = new Reflector(
      { store, recall },
      { turnInterval: 3, provider: "spawn", toolNames: ["evolution_record", "evolution_search"] },
    );
    let calls = 0;
    const subagent = runtime(async () => {
        calls++;
        return completed();
      });
    expect(await reflector.onTurn(turn(subagent))).toBe(false); // 1
    expect(await reflector.onTurn(turn(subagent))).toBe(false); // 2
    expect(calls).toBe(0);
    await rm(root, { recursive: true, force: true });
  });

  it("fires on the Nth turn via the startActivation seam with depthLimit=1", async () => {
    const { root, store, recall } = await setup();
    const reflector = new Reflector(
      { store, recall },
      { turnInterval: 3, provider: "spawn", toolNames: ["evolution_record", "evolution_search"] },
    );
    const seen: Array<{
      maxDepth?: number;
      provider?: string;
      promptContains: string;
    }> = [];
    const subagent = runtime(async (req) => {
        seen.push({
          maxDepth: req.maxDepth,
          provider: req.provider,
          promptContains: req.prompt[0].text,
        });
        return completed();
      });
    expect(await reflector.onTurn(turn(subagent))).toBe(false); // 1
    expect(await reflector.onTurn(turn(subagent))).toBe(false); // 2
    expect(await reflector.onTurn(turn(subagent))).toBe(true); // 3 → fires
    expect(seen).toHaveLength(1);
    const call = seen[0]!;
    expect(call.maxDepth).toBe(1);
    expect(call.provider).toBe("spawn");
    // 0.2.2-rc.5 移除了 per-call toolFilter（限制下沉到 provider descriptor）。
    expect(call.promptContains).toContain("last 3 turns");
    await rm(root, { recursive: true, force: true });
  });

  it("falls back to onReflect when no subagent seam is provided", async () => {
    const { root, store, recall } = await setup();
    const reflector = new Reflector(
      {
        store,
        recall,
        onReflect: async () => {
          // No facts are persisted here (we just exercise the path).
          return [];
        },
      },
      { turnInterval: 2, provider: "spawn", toolNames: ["evolution_record", "evolution_search"] },
    );
    expect(await reflector.onTurn()).toBe(false); // 1
    expect(await reflector.onTurn()).toBe(false); // 2 (no facts → returns false)
    await rm(root, { recursive: true, force: true });
  });

  it("survives subagent errors without crashing the host", async () => {
    const { root, store, recall } = await setup();
    const reflector = new Reflector(
      { store, recall },
      { turnInterval: 1, provider: "spawn", toolNames: ["evolution_record", "evolution_search"] },
    );
    const logs: string[] = [];
    reflector["deps"].log = (m) => logs.push(m);
    const subagent = runtime(async () => {
        throw new Error("boom");
      });
    // Should NOT throw even though the subagent failed.
    expect(await reflector.onTurn(turn(subagent))).toBe(true);
    expect(logs.some((l) => l.includes("subagent reflection failed"))).toBe(true);
    await rm(root, { recursive: true, force: true });
  });

  it("re-indexes recall after a successful reflection pass", async () => {
    const { root, store, recall } = await setup();
    // Seed one fact so reindex has something to load.
    await store.putFact({
      subject: "seed",
      statement: "ensures the recall index is non-empty",
      source: "user:local",
      evidenceRefs: [ev("s.md", 1, 1)],
    });
    const reflector = new Reflector(
      { store, recall },
      { turnInterval: 1, provider: "spawn", toolNames: ["evolution_record", "evolution_search"] },
    );
    const subagent = runtime(async () => completed("reflected"));
    await reflector.onTurn(turn(subagent));
    // After reindex the recall index should have the seeded fact.
    const out = recall.search({ query: "seed" });
    expect(out.facts.some((h) => h.record.subject === "seed")).toBe(true);
    await rm(root, { recursive: true, force: true });
  });
});
