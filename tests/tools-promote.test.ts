import { describe, expect, it, beforeEach } from "vitest";
import { tmpdir } from "node:os";
import path from "node:path";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";

import { EvolutionStore } from "../src/store.js";
import { Recall } from "../src/recall.js";
import { SelfModifyGate } from "../src/selfmodify.js";
import {
  registerTools,
  type SkillsSeam,
  type ToolDeps,
  type ToolRuntimeShape,
} from "../src/tools.js";

interface CapturedTool {
  name: string;
  execute: (args: unknown, exec?: unknown) => Promise<unknown>;
}

function fakeToolRuntime(): { runtime: ToolRuntimeShape; tools: CapturedTool[] } {
  const tools: CapturedTool[] = [];
  const runtime: ToolRuntimeShape = {
    register: (def) => {
      tools.push(def as unknown as CapturedTool);
      return () => {};
    },
  };
  return { runtime, tools };
}

async function setup(extraDeps: Partial<ToolDeps> = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "promote-"));
  const store = new EvolutionStore(root);
  await store.init();
  const recall = new Recall();
  const gate = new SelfModifyGate(store);
  const { runtime, tools } = fakeToolRuntime();
  const skillsCalls: Array<{
    name: string;
    description: string;
    content: string;
    invocation?: { modelInvocable: boolean; userInvocable: boolean };
  }> = [];
  const skills: SkillsSeam = {
    register(reg) {
      skillsCalls.push(reg);
      return () => {};
    },
  };
  registerTools(runtime, { store, recall, gate, ...extraDeps }, skills);
  return { root, store, recall, tools, skillsCalls };
}

const ev = (path: string, startLine: number, endLine: number) => ({
  path,
  startLine,
  endLine,
  sha256: "a".repeat(64),
});

describe("evolution_promote registers skills via ctx.skills.register", () => {
  beforeEach(async () => {
    // Each test initializes its own isolated store via setup().
  });

  it("persists the skill and reports registered_with_ctx=true when the seam is wired", async () => {
    const { root, store, tools, skillsCalls } = await setup();
    const f1 = await store.putFact({
      subject: "auth token rotation",
      statement: "rotate auth tokens every 30 days",
      source: "user:local",
      evidenceRefs: [ev("a.md", 1, 1)],
    });
    const f2 = await store.putFact({
      subject: "auth token refresh",
      statement: "refresh tokens before expiry",
      source: "user:local",
      evidenceRefs: [ev("b.md", 1, 1)],
    });
    const f3 = await store.putFact({
      subject: "auth token expiry",
      statement: "expire tokens after 1h",
      source: "user:local",
      evidenceRefs: [ev("c.md", 1, 1)],
    });
    const promote = tools.find((t) => t.name === "evolution_promote");
    expect(promote).toBeDefined();

    const result = (await promote!.execute({ fact_ids: [f1.factId, f2.factId, f3.factId] })) as {
      skill_id: string;
      content_hash: string;
      schema_version: string;
      registered_with_ctx: boolean;
    };
    expect(result.skill_id).toMatch(/^skill_/);
    expect(result.schema_version).toBe("evolution.skill.v1alpha1");
    expect(result.registered_with_ctx).toBe(true);

    expect(skillsCalls).toHaveLength(1);
    const registered = skillsCalls[0]!;
    expect(registered.name).toMatch(/^evolution-[a-z0-9-]+$/);
    expect(registered.description).toContain("Distilled from 3 facts");
    expect(registered.content).toContain("auth token");
    expect(registered.invocation?.modelInvocable).toBe(true);
    expect(registered.invocation?.userInvocable).toBe(false);

    rmSync(root, { recursive: true, force: true });
  });

  it("rejects promotion when fewer than 3 facts are cited", async () => {
    const { root, store, tools } = await setup();
    const f1 = await store.putFact({
      subject: "lonely fact",
      statement: "all alone",
      source: "user:local",
      evidenceRefs: [ev("l.md", 1, 1)],
    });
    const promote = tools.find((t) => t.name === "evolution_promote");
    await expect(promote!.execute({ fact_ids: [f1.factId] })).rejects.toThrow(/at least 3 facts/i);
    rmSync(root, { recursive: true, force: true });
  });

  it("records an audit entry for each promotion", async () => {
    const { root, store, tools } = await setup();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const f = await store.putFact({
        subject: `auth subject ${i}`,
        statement: `statement ${i}`,
        source: "user:local",
        evidenceRefs: [ev(`${i}.md`, 1, 1)],
      });
      ids.push(f.factId);
    }
    const promote = tools.find((t) => t.name === "evolution_promote");
    await promote!.execute({ fact_ids: ids });
    const audit = await store.listAudit();
    expect(audit.some((a) => a.eventType === "evolution.skill.promoted")).toBe(true);
    rmSync(root, { recursive: true, force: true });
  });

  it("promotes to pending-eval, enqueues G2 eval, and is invisible to recall", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "promote3-"));
    const store = new EvolutionStore(root);
    await store.init();
    const recall = new Recall();
    const gate = new SelfModifyGate(store);
    const { runtime, tools } = fakeToolRuntime();
    const enqueued: string[] = [];
    const skills: SkillsSeam = { register: () => () => {} };
    registerTools(
      runtime,
      {
        store,
        recall,
        gate,
        enqueueG2Eval: (id) => enqueued.push(id),
        promoterDraft: undefined,
      },
      skills,
    );
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const f = await store.putFact({
        subject: `refresh strategy ${i}`,
        statement: `statement ${i} about refresh strategy`,
        source: "user:local",
        evidenceRefs: [ev(`${i}.md`, 1, 1)],
      });
      ids.push(f.factId);
    }
    const promote = tools.find((t) => t.name === "evolution_promote");
    const result = (await promote!.execute({ fact_ids: ids })) as {
      skill_id: string;
      eval_status?: string;
    };
    expect(result.eval_status).toBe("pending-eval");
    expect(enqueued).toContain(result.skill_id);

    const skill = await store.getSkill(result.skill_id);
    expect(skill?.evalStatus).toBe("pending-eval");

    const [facts, skillsAll] = await Promise.all([
      store.listFacts({ limit: 0 }),
      store.listSkills({ limit: 0 }),
    ]);
    recall.index(facts, skillsAll);
    const hits = recall.search({ query: "refresh strategy", scope: "skills" });
    expect(hits.skills).toHaveLength(0);
    rmSync(root, { recursive: true, force: true });
  });

  it("does NOT write SKILL.md while pending-eval (v0.4.1: disk channel requires verified)", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "promote-md-"));
    const store = new EvolutionStore(root);
    await store.init();
    const recall = new Recall();
    const gate = new SelfModifyGate(store);
    const skillsRoot = mkdtempSync(path.join(tmpdir(), "skills-root-"));
    const { runtime, tools } = fakeToolRuntime();
    const skills: SkillsSeam = { register: () => () => {} };
    registerTools(runtime, { store, recall, gate, skillFilesRoot: skillsRoot }, skills);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const f = await store.putFact({
        subject: `token rotation ${i}`,
        statement: `statement ${i} about token rotation`,
        source: "user:local",
        evidenceRefs: [ev(`${i}.md`, 1, 1)],
      });
      ids.push(f.factId);
    }
    const promote = tools.find((t) => t.name === "evolution_promote");
    const result = (await promote!.execute({ fact_ids: ids })) as {
      skill_id: string;
      skill_file?: string;
    };
    expect(result.skill_file).toBeUndefined();
    expect(readdirSync(skillsRoot)).toEqual([]);
    rmSync(root, { recursive: true, force: true });
    rmSync(skillsRoot, { recursive: true, force: true });
  });

  it("is idempotent: re-promoting the same cluster returns the existing skill", async () => {
    const { root, store, tools } = await setup();
    const ids: string[] = [];
    for (const subject of ["auth token rotation", "auth token refresh", "auth token expiry"]) {
      const f = await store.putFact({
        subject,
        statement: `statement about ${subject}`,
        source: "user:local",
        evidenceRefs: [ev("a.md", 1, 1)],
      });
      ids.push(f.factId);
    }
    const promote = tools.find((t) => t.name === "evolution_promote")!;
    const first = (await promote.execute({ fact_ids: ids })) as { skill_id: string };
    const second = (await promote.execute({ fact_ids: ids })) as {
      skill_id: string;
      already_promoted?: boolean;
    };
    expect(second.already_promoted).toBe(true);
    expect(second.skill_id).toBe(first.skill_id);
    const all = await store.listSkills({ limit: 0 });
    expect(all).toHaveLength(1);
    rmSync(root, { recursive: true, force: true });
  });

  it("rejects an incoherent cluster (subjects unrelated)", async () => {
    const { root, store, tools } = await setup();
    const ids: string[] = [];
    for (const subject of ["auth token rotation", "database migration plan", "quantum chromodynamics"]) {
      const f = await store.putFact({
        subject,
        statement: `statement about ${subject}`,
        source: "user:local",
        evidenceRefs: [ev("a.md", 1, 1)],
      });
      ids.push(f.factId);
    }
    const promote = tools.find((t) => t.name === "evolution_promote")!;
    await expect(promote.execute({ fact_ids: ids })).rejects.toThrow(/coherent cluster/);
    rmSync(root, { recursive: true, force: true });
  });

  it("reports missing and other-experiment fact ids in the error", async () => {
    const { root, store, tools } = await setup();
    const f = await store.putFact({
      subject: "auth token rotation",
      statement: "rotate tokens",
      source: "user:local",
      evidenceRefs: [ev("a.md", 1, 1)],
    });
    const promote = tools.find((t) => t.name === "evolution_promote")!;
    await expect(
      promote.execute({ fact_ids: [f.factId, "fact_missing_1", "fact_missing_2"] }),
    ).rejects.toThrow(/fact_missing_1/);
    rmSync(root, { recursive: true, force: true });
  });
});
