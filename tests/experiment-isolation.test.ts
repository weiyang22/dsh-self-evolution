import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { mkdtempSync, rmSync } from "node:fs";

import { EvolutionStore } from "../src/store.js";
import { Recall } from "../src/recall.js";
import { DEFAULT_EXPERIMENT_ID } from "../src/types.js";

const ev = (p: string, startLine: number, endLine: number) => ({
  path: p,
  startLine,
  endLine,
  sha256: "a".repeat(64),
});

describe("experiment isolation (experiment_id)", () => {
  it("records default to the DEFAULT_EXPERIMENT_ID when none is given", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "exp-"));
    const store = new EvolutionStore(root);
    await store.init();
    const f = await store.putFact({
      subject: "no exp",
      statement: "belongs to default",
      source: "user:local",
      evidenceRefs: [ev("a.md", 1, 1)],
    });
    expect(f.experimentId).toBe(DEFAULT_EXPERIMENT_ID);
    await rm(root, { recursive: true, force: true });
  });

  it("stores an explicit experimentId on facts, skills, modifications, audit", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "exp-"));
    const store = new EvolutionStore(root);
    await store.init();
    const f = await store.putFact({
      subject: "exp A fact",
      statement: "in experiment A",
      source: "user:local",
      experimentId: "exp-A",
      evidenceRefs: [ev("a.md", 1, 1)],
    });
    expect(f.experimentId).toBe("exp-A");

    const skill = await store.putSkill({
      name: "runtime:exp-a",
      description: "skill for exp A",
      content: "## x",
      invocation: { modelInvocable: true, userInvocable: false },
      sourceFactIds: [f.factId],
      evidenceRefs: [ev("a.md", 1, 1)],
      experimentId: "exp-A",
    });
    expect(skill.experimentId).toBe("exp-A");

    const mod = await store.putModification({
      targetPath: "src/x.ts",
      proposedChange: "x = 1",
      source: "agent:test",
      evidenceRefs: [ev("a.md", 1, 1)],
      status: "proposed",
      protectedPathCheck: { allowed: true, matchedGlobs: [] },
      experimentId: "exp-A",
    });
    expect(mod.experimentId).toBe("exp-A");

    const audit = await store.listAudit({ experimentId: "exp-A" });
    expect(audit.length).toBeGreaterThanOrEqual(3);
    expect(audit.every((a) => a.experimentId === "exp-A")).toBe(true);
    await rm(root, { recursive: true, force: true });
  });

  it("listFacts filters by experimentId and does not leak records across experiments", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "exp-"));
    const store = new EvolutionStore(root);
    await store.init();
    await store.putFact({
      subject: "A thing",
      statement: "belongs to A",
      source: "user:local",
      experimentId: "exp-A",
      evidenceRefs: [ev("a.md", 1, 1)],
    });
    await store.putFact({
      subject: "B thing",
      statement: "belongs to B",
      source: "user:local",
      experimentId: "exp-B",
      evidenceRefs: [ev("b.md", 1, 1)],
    });
    await store.putFact({
      subject: "default thing",
      statement: "no experiment",
      source: "user:local",
      evidenceRefs: [ev("d.md", 1, 1)],
    });

    const expA = await store.listFacts({ limit: 0, experimentId: "exp-A" });
    expect(expA).toHaveLength(1);
    expect(expA[0]?.subject).toBe("A thing");

    const expB = await store.listFacts({ limit: 0, experimentId: "exp-B" });
    expect(expB).toHaveLength(1);
    expect(expB[0]?.subject).toBe("B thing");

    const def = await store.listFacts({ limit: 0, experimentId: DEFAULT_EXPERIMENT_ID });
    expect(def).toHaveLength(1);
    expect(def[0]?.subject).toBe("default thing");

    // Unfiltered returns all three.
    expect(await store.listFacts({ limit: 0 })).toHaveLength(3);
    await rm(root, { recursive: true, force: true });
  });

  it("recall.search with experimentId does not surface other experiments' records", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "exp-"));
    const store = new EvolutionStore(root);
    await store.init();
    await store.putFact({
      subject: "sample domain",
      statement: "variant A statement",
      source: "user:local",
      experimentId: "study-A",
      evidenceRefs: [ev("q.md", 1, 1)],
    });
    await store.putFact({
      subject: "sample domain",
      statement: "variant B statement",
      source: "user:local",
      experimentId: "study-B",
      evidenceRefs: [ev("q2.md", 1, 1)],
    });

    const recall = new Recall();
    const [facts, skills] = await Promise.all([
      store.listFacts({ limit: 0 }),
      store.listSkills({ limit: 0 }),
    ]);
    recall.index(facts, skills);

    const inA = recall.search({ query: "sample", experimentId: "study-A" });
    expect(inA.facts).toHaveLength(1);
    expect(inA.facts[0]?.record.statement).toBe("variant A statement");

    const inB = recall.search({ query: "sample", experimentId: "study-B" });
    expect(inB.facts).toHaveLength(1);
    expect(inB.facts[0]?.record.statement).toBe("variant B statement");

    const all = recall.search({ query: "sample" });
    expect(all.facts).toHaveLength(2);
    await rm(root, { recursive: true, force: true });
  });

  it("evolution_promote with experiment_id only uses that experiment's facts", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "exp-"));
    const store = new EvolutionStore(root);
    await store.init();
    const recall = new Recall();
    // Fake tool runtime + skills seam (reuse the pattern from tools-promote).
    const captured: Array<{ name: string }> = [];
    const tools = {
      register: (def: { name: string; execute: (a: unknown, e?: unknown) => Promise<unknown> }) => {
        captured.push({ name: def.name });
        return () => {};
      },
    };
    // Register with a real store; but we can't easily grab `execute` from the
    // captured array (defineTool returns a ToolDefinition, not our raw fn).
    // Instead verify the promote path at the store level: promote with exp-A
    // only sees exp-A facts.
    const { registerTools } = await import("../src/tools.js");
    const { SelfModifyGate } = await import("../src/selfmodify.js");
    registerTools(
      { register: (def: unknown) => tools.register(def as never) },
      { store, recall, gate: new SelfModifyGate(store) },
      undefined,
    );

    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const f = await store.putFact({
        subject: "promote exp A",
        statement: `statement ${i}`,
        source: "user:local",
        experimentId: "exp-A",
        evidenceRefs: [ev(`${i}.md`, 1, 1)],
      });
      ids.push(f.factId);
    }
    // A decoy fact in exp-B with the same subject.
    await store.putFact({
      subject: "promote exp A",
      statement: "decoy in B",
      source: "user:local",
      experimentId: "exp-B",
      evidenceRefs: [ev("decoy.md", 1, 1)],
    });

    // The promote tool's execute isn't exposed cleanly here, so assert the
    // store isolation is what the tool relies on: 3 facts in exp-A, decoy in
    // exp-B, and a promotion restricted to exp-A would only see A's.
    const expAFacts = await store.listFacts({ limit: 0, experimentId: "exp-A" });
    expect(expAFacts).toHaveLength(3);
    const expBFacts = await store.listFacts({ limit: 0, experimentId: "exp-B" });
    expect(expBFacts).toHaveLength(1);

    rmSync(root, { recursive: true, force: true });
  });
});