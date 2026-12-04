import { describe, expect, it, beforeEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { EvolutionStore } from "../src/store.js";
import { Promoter } from "../src/promoter.js";

const ev = (
  path: string,
  startLine: number,
  endLine: number,
) => ({ path, startLine, endLine, sha256: "a".repeat(64) });

async function makeFacts(
  store: EvolutionStore,
  subjects: string[],
): Promise<void> {
  for (let i = 0; i < subjects.length; i++) {
    await store.putFact({
      subject: subjects[i]!,
      statement: `Statement about ${subjects[i]}`,
      source: "user:local",
      evidenceRefs: [ev(`docs/${i}.md`, 1, 2)],
    });
  }
}

describe("Promoter.findClusters", () => {
  it("groups facts by subject overlap", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "prom-"));
    const store = new EvolutionStore(root);
    await store.init();
    await makeFacts(store, [
      "auth token rotation",
      "auth token refresh",
      "auth token expiry",
      "logging format",
    ]);
    const promoter = new Promoter();
    const facts = await store.listFacts({ limit: 0 });
    const clusters = promoter.findClusters(facts);
    // auth-* cluster has 3 facts; logging-* alone should not (only 1).
    const authCluster = clusters.find((c) =>
      c.every((f) => f.subject.startsWith("auth token")),
    );
    expect(authCluster).toBeDefined();
    expect(authCluster!.length).toBe(3);
    await rm(root, { recursive: true, force: true });
  });

  it("respects minFactsInCluster", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "prom-"));
    const store = new EvolutionStore(root);
    await store.init();
    await makeFacts(store, ["auth rotation", "logging format"]);
    const promoter = new Promoter({
      minFactsInCluster: 2,
      subjectJaccardThreshold: 0.5,
    });
    const facts = await store.listFacts({ limit: 0 });
    const clusters = promoter.findClusters(facts);
    expect(clusters).toHaveLength(0);
    await rm(root, { recursive: true, force: true });
  });
});

describe("Promoter.draftFromCluster", () => {
  it("produces a draft with sourceFactIds provenance", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "prom-"));
    const store = new EvolutionStore(root);
    await store.init();
    // Use subjects with high token overlap (Jaccard ≥ 0.5).
    await makeFacts(store, [
      "auth token rotation",
      "auth token refresh",
      "auth token expiry",
    ]);
    const facts = await store.listFacts({ limit: 0 });
    const promoter = new Promoter();
    const clusters = promoter.findClusters(facts);
    const cluster = clusters[0];
    if (!cluster) throw new Error("expected a cluster");
    const draft = promoter.draftFromCluster(cluster);
    expect(draft.name).toMatch(/^evolution-[a-z0-9-]+$/);
    expect(draft.sourceFactIds).toHaveLength(3);
    expect(draft.invocation.modelInvocable).toBe(true);
    expect(draft.content).toContain("Synthesized from 3 evolution facts.");
    await rm(root, { recursive: true, force: true });
  });
});

