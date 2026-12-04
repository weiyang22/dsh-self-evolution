import { describe, expect, it, beforeEach } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { EvolutionStore } from "../src/store.js";

const ev = (
  path: string,
  startLine: number,
  endLine: number,
  sha = "a".repeat(64),
) => ({ path, startLine, endLine, sha256: sha });

async function tmpRoot(): Promise<string> {
  return await mkdtemp(path.join(tmpdir(), "evo-"));
}

describe("EvolutionStore", () => {
  let root: string;

  beforeEach(async () => {
    root = await tmpRoot();
  });

  it("init creates the expected directories", async () => {
    const s = new EvolutionStore(root);
    await s.init();
    for (const sub of ["facts", "skills", "modifications", "audit"]) {
      const stat = await import("node:fs/promises").then((m) => m.stat(path.join(root, sub)));
      expect(stat.isDirectory()).toBe(true);
    }
    await rm(root, { recursive: true, force: true });
  });

  it("putFact requires at least one evidence_ref", async () => {
    const s = new EvolutionStore(root);
    await s.init();
    await expect(
      s.putFact({
        subject: "x",
        statement: "y",
        source: "user:test",
        evidenceRefs: [],
      }),
    ).rejects.toThrow(/evidence/i);
    await rm(root, { recursive: true, force: true });
  });

  it("putFact persists + audit emits", async () => {
    const s = new EvolutionStore(root);
    await s.init();
    const fact = await s.putFact({
      subject: "auth header required",
      statement: "every API call must include x-api-key",
      source: "user:local",
      sourceUri: "docs/api.md",
      tags: ["rule"],
      evidenceRefs: [ev("docs/api.md", 12, 14)],
    });
    expect(fact.factId).toMatch(/^fact_/);
    expect(fact.contentHash).toMatch(/^sha256:/);
    expect(fact.schemaVersion).toBe("evolution.fact.v1alpha1");
    expect(fact.hardConstraints).toContain("no_violation_of_protected_paths");

    const audit = await s.listAudit();
    expect(audit).toHaveLength(1);
    expect(audit[0]?.eventType).toBe("evolution.fact.recorded");
    expect(audit[0]?.aggregateId).toBe(fact.factId);

    const reread = await s.getFact(fact.factId);
    expect(reread?.statement).toBe(fact.statement);
    await rm(root, { recursive: true, force: true });
  });

  it("putSkill requires sourceFactIds for provenance", async () => {
    const s = new EvolutionStore(root);
    await s.init();
    await expect(
      s.putSkill({
        name: "x",
        description: "y",
        content: "z",
        invocation: { modelInvocable: true, userInvocable: false },
        sourceFactIds: [],
        evidenceRefs: [],
      }),
    ).rejects.toThrow(/sourceFactIds/i);
    await rm(root, { recursive: true, force: true });
  });

  it("putSkill writes + audit emits", async () => {
    const s = new EvolutionStore(root);
    await s.init();
    const skill = await s.putSkill({
      name: "runtime:auth",
      description: "How to authenticate API calls",
      content: "## Steps\n\n1. Get the key.\n2. Send x-api-key.",
      invocation: { modelInvocable: true, userInvocable: false },
      sourceFactIds: ["fact_x", "fact_y"],
      evidenceRefs: [ev("docs/api.md", 1, 10)],
    });
    expect(skill.skillId).toMatch(/^skill_/);
    expect(skill.schemaVersion).toBe("evolution.skill.v1alpha1");

    const audit = await s.listAudit();
    expect(audit.some((a) => a.eventType === "evolution.skill.promoted")).toBe(true);
    await rm(root, { recursive: true, force: true });
  });

  it("putModification records protected_path_check", async () => {
    const s = new EvolutionStore(root);
    await s.init();
    const mod = await s.putModification({
      targetPath: "src/foo.ts",
      proposedChange: "x = 1\n",
      source: "agent:test",
      evidenceRefs: [ev("src/foo.ts", 1, 5)],
      status: "proposed",
      protectedPathCheck: { allowed: true, matchedGlobs: [] },
    });
    expect(mod.status).toBe("proposed");
    expect(mod.protectedPathCheck.allowed).toBe(true);

    const audit = await s.listAudit();
    expect(
      audit.some((a) => a.eventType === "evolution.modification.proposed"),
    ).toBe(true);
    await rm(root, { recursive: true, force: true });
  });

  it("listFacts / listSkills return newest first", async () => {
    const s = new EvolutionStore(root);
    await s.init();
    const f1 = await s.putFact({
      subject: "first",
      statement: "one",
      source: "user:local",
      evidenceRefs: [ev("a.md", 1, 1)],
    });
    // small delay so createdAt differs
    await new Promise((r) => setTimeout(r, 5));
    const f2 = await s.putFact({
      subject: "second",
      statement: "two",
      source: "user:local",
      evidenceRefs: [ev("b.md", 1, 1)],
    });
    const list = await s.listFacts({ limit: 0 });
    expect(list[0]?.factId).toBe(f2.factId);
    expect(list[1]?.factId).toBe(f1.factId);
    await rm(root, { recursive: true, force: true });
  });

  it("mirrors audit events into the storageDomain KV seam when provided", async () => {
    const kv = new Map<string, unknown>();
    const s = new EvolutionStore({
      root,
      requireAudit: true,
      storageDomain: { set: (k, v) => void kv.set(k, v) },
    });
    await s.init();
    const fact = await s.putFact({
      subject: "kv mirror",
      statement: "audit must reach the domain KV",
      source: "user:local",
      evidenceRefs: [ev("kv.md", 1, 1)],
    });
    // Find the audit key — the store writes `audit/<eventId>` keyed entries.
    const mirroredKey = [...kv.keys()].find((k) => k.startsWith("audit/"));
    expect(mirroredKey).toBeDefined();
    const mirrored = kv.get(mirroredKey!) as { eventType: string };
    expect(mirrored.eventType).toBe("evolution.fact.recorded");
    expect(mirrored).toHaveProperty("aggregateId", fact.factId);
    await rm(root, { recursive: true, force: true });
  });

  it("does not break when the storageDomain seam is absent", async () => {
    const s = new EvolutionStore({ root, requireAudit: true });
    await s.init();
    // Just verify writes still succeed without a seam.
    const fact = await s.putFact({
      subject: "no-kv",
      statement: "ok without domain",
      source: "user:local",
      evidenceRefs: [ev("n.md", 1, 1)],
    });
    expect(fact.factId).toMatch(/^fact_/);
    await rm(root, { recursive: true, force: true });
  });

  it("recordRejectedFact writes an evolution.fact.rejected audit (G1)", async () => {
    const s = new EvolutionStore({ root, requireAudit: true });
    await s.init();
    const refs = [ev("bad.md", 1, 1, "deadbeef")];
    await s.recordRejectedFact({
      reason: "sha256 mismatch for bad.md",
      source: "agent:/tmp/x",
      evidenceRefs: refs,
      experimentId: "workspace:abc",
      subject: "my fake fact",
    });
    const audit = await s.listAudit();
    const rejected = audit.filter(
      (e) => e.eventType === "evolution.fact.rejected",
    );
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.payload).toMatchObject({
      reason: "sha256 mismatch for bad.md",
      subject: "my fake fact",
    });
    expect(rejected[0]!.experimentId).toBe("workspace:abc");
    // rejection must not create any fact state
    expect(await s.listFacts({ limit: 0 })).toHaveLength(0);
    await rm(root, { recursive: true, force: true });
  });

  it("recordRejectedFact is a no-op when auditing is disabled", async () => {
    const s = new EvolutionStore({ root, requireAudit: false });
    await s.init();
    await s.recordRejectedFact({
      reason: "whatever",
      source: "agent:/tmp/x",
      evidenceRefs: [ev("bad.md", 1, 1, "deadbeef")],
    });
    expect(await s.listAudit()).toHaveLength(0);
    await rm(root, { recursive: true, force: true });
  });
});