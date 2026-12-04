import { describe, expect, it, beforeEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { EvolutionStore } from "../src/store.js";
import { Recall } from "../src/recall.js";
import { Reflector } from "../src/reflector.js";
import type { EvolutionFact } from "../src/types.js";

const ev = (path: string, startLine: number, endLine: number) => ({
  path,
  startLine,
  endLine,
  sha256: "a".repeat(64),
});

describe("Reflector", () => {
  let store: EvolutionStore;
  let recall: Recall;
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "refl-"));
    store = new EvolutionStore(root);
    recall = new Recall();
    await store.init();
  });

  it("shouldReflect fires at the configured interval", () => {
    const r = new Reflector({ store, recall }, { turnInterval: 5, toolFilterPrefix: "evolution_" });
    expect(r.shouldReflect(0)).toBe(false);
    expect(r.shouldReflect(4)).toBe(false);
    expect(r.shouldReflect(5)).toBe(true);
    expect(r.shouldReflect(11)).toBe(true);
  });

  it("validateCandidate rejects facts without evidence", () => {
    const r = new Reflector({ store, recall });
    const noEv = r.validateCandidate({
      subject: "x",
      statement: "y",
      evidenceRefs: [],
    });
    expect(noEv.ok).toBe(false);
    const ok = r.validateCandidate({
      subject: "x",
      statement: "y",
      evidenceRefs: [ev("a.md", 1, 2)],
    });
    expect(ok.ok).toBe(true);
  });

  it("reindexRecall rebuilds the BM25 index", async () => {
    await store.putFact({
      subject: "auth",
      statement: "use headers",
      source: "user:local",
      evidenceRefs: [ev("a.md", 1, 2)],
    });
    await store.putFact({
      subject: "logging",
      statement: "use pino",
      source: "user:local",
      evidenceRefs: [ev("b.md", 1, 2)],
    });
    const r = new Reflector({ store, recall });
    await r.reindexRecall();
    const out = r["deps"].recall.search({ query: "auth headers" });
    expect(out.facts.some((h) => h.record.subject === "auth")).toBe(true);
    await rm(root, { recursive: true, force: true });
  });

  it("runOnce invokes onReflect and persists facts", async () => {
    const r = new Reflector({
      store,
      recall,
      onReflect: async () => {
        const fact = await store.putFact({
          subject: "injected by reflector",
          statement: "from a synthetic reflection pass",
          source: "reflector:v1alpha1",
          evidenceRefs: [ev("a.md", 1, 2)],
        });
        return [fact];
      },
    });
    await r.reindexRecall();
    const persisted = await r.runOnce();
    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.subject).toBe("injected by reflector");
    const audit = await store.listAudit();
    expect(
      audit.some((a) => a.eventType === "evolution.fact.recorded"),
    ).toBe(true);
    await rm(root, { recursive: true, force: true });
  });
});