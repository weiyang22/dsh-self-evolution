/**
 * v0.4.1 修复回归测试（v2.6.0 · 修复 R30 测试类型诊断）。
 */
import { describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

import { Recall, visibleFacts } from "../src/recall.js";
import { verifyEvidenceRefs } from "../src/evidence-gate.js";
import { computeFactStaleness, StalenessIndex } from "../src/staleness.js";
import { EvolutionStore } from "../src/store.js";
import { SelfModifyGate } from "../src/selfmodify.js";
import { registerTools, type ToolDeps, type ToolRuntimeShape } from "../src/tools.js";
import type { EvolutionFact, EvidenceRef } from "../src/types.js";

const shaOf = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

function fact(partial: Partial<EvolutionFact> & { factId: string }): EvolutionFact {
  return {
    experimentId: "default",
    subject: "subject",
    statement: "statement",
    tags: [],
    schemaVersion: "evolution.fact.v1alpha1",
    contentHash: "sha256:" + "0".repeat(64),
    source: "agent:/tmp/ws",
    createdAt: new Date(2026, 0, 1).toISOString(),
    evidenceRefs: [],
    supersedes: [],
    hardConstraints: [],
    ...partial,
  };
}

interface CapturedTool {
  name: string;
  execute: (a: unknown, e?: unknown) => Promise<unknown>;
}

function captureTools(deps: ToolDeps): CapturedTool[] {
  const captured: CapturedTool[] = [];
  const runtime: ToolRuntimeShape = {
    register: (def) => {
      captured.push(def as unknown as CapturedTool);
      return () => {};
    },
  };
  registerTools(runtime, deps);
  return captured;
}

describe("recall: tombstoned / superseded facts leave the index", () => {
  it("index() and search() hide superseded originals and tombstone copies", () => {
    const original = fact({ factId: "f_old", statement: "use npm build" });
    const corrected = fact({
      factId: "f_new",
      statement: "use pnpm build",
      supersedes: ["f_old"],
      createdAt: new Date(2026, 0, 2).toISOString(),
    });
    const tombstone = fact({
      factId: "f_ghost",
      statement: "[tombstoned] use grunt build",
      createdAt: new Date(2026, 0, 3).toISOString(),
    });
    const keeper = fact({
      factId: "f_keep",
      statement: "use vitest for tests",
      createdAt: new Date(2026, 0, 4).toISOString(),
    });
    const r = new Recall();
    r.index([original, corrected, tombstone, keeper], []);
    expect(visibleFacts([original, corrected, tombstone, keeper]).map((f) => f.factId)).toEqual([
      "f_new",
      "f_keep",
    ]);
    expect(r.search({ query: "npm" }).facts).toHaveLength(0);
    expect(r.search({ query: "grunt" }).facts).toHaveLength(0);
    expect(r.search({ query: "pnpm" }).facts.map((h) => h.record.factId)).toEqual(["f_new"]);
    expect(r.search({ query: "vitest" }).facts.map((h) => h.record.factId)).toEqual(["f_keep"]);
  });

  it("addFact supersedes: upserting a correction hides the old fact", () => {
    const r = new Recall();
    const old = fact({ factId: "f_old", statement: "use npm build" });
    r.index([old], []);
    expect(r.search({ query: "npm" }).facts).toHaveLength(1);
    r.addFact(
      fact({
        factId: "f_new",
        statement: "use pnpm build",
        supersedes: ["f_old"],
      }),
    );
    expect(r.search({ query: "npm" }).facts).toHaveLength(0);
    expect(r.search({ query: "pnpm" }).facts.map((h) => h.record.factId)).toEqual(["f_new"]);
  });
});

describe("evidence: range hash with legacy whole-file compatibility", () => {
  it("accepts a hash over the cited line range", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "range-"));
    try {
      const content = ["l1", "l2", "l3", "l4"].join("\n") + "\n";
      await writeFile(path.join(root, "a.md"), content);
      const rangeHash = shaOf("l1\nl2\nl3");
      const refs: EvidenceRef[] = [{ path: "a.md", startLine: 1, endLine: 3, sha256: rangeHash }];
      const results = await verifyEvidenceRefs(root, refs);
      expect(results[0]!.ok).toBe(true);
      expect(results[0]!.mode).toBe("range");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("still accepts the legacy whole-file hash", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "rangefile-"));
    try {
      const content = "l1\nl2\n";
      await writeFile(path.join(root, "a.md"), content);
      const refs: EvidenceRef[] = [
        { path: "a.md", startLine: 1, endLine: 1, sha256: shaOf(content) },
      ];
      const results = await verifyEvidenceRefs(root, refs);
      expect(results[0]!.ok).toBe(true);
      expect(results[0]!.mode).toBe("file");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("collects ALL failing refs in one error", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "agg-"));
    try {
      await writeFile(path.join(root, "a.md"), "x\n");
      await writeFile(path.join(root, "b.md"), "y\n");
      const refs: EvidenceRef[] = [
        { path: "a.md", startLine: 1, endLine: 1, sha256: "1".repeat(64) },
        { path: "b.md", startLine: 1, endLine: 1, sha256: "2".repeat(64) },
      ];
      await expect(verifyEvidenceRefs(root, refs)).rejects.toThrow(/a\.md.*b\.md/s);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("staleness: range-aware, memoized", () => {
  it("editing an uncited line keeps the fact fresh; editing a cited line marks changed", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "stale-range-"));
    try {
      const file = path.join(root, "code.ts");
      await writeFile(file, ["a", "b", "c", "d"].join("\n") + "\n");
      const rangeHash = shaOf("a\nb");
      const f = fact({
        factId: "f1",
        source: `agent:${root}`,
        evidenceRefs: [{ path: "code.ts", startLine: 1, endLine: 2, sha256: rangeHash }],
      });
      await writeFile(file, ["a", "b", "c", "EDITED"].join("\n") + "\n");
      let entry = await computeFactStaleness(f);
      expect(entry.status).toBe("fresh");
      await writeFile(file, ["a", "CHANGED", "c", "EDITED"].join("\n") + "\n");
      entry = await computeFactStaleness(f);
      expect(entry.status).toBe("changed");
      expect(entry.brokenRef?.reason).toBe("sha256 mismatch");
      await writeFile(file, "legacy\n");
      const legacy = fact({
        factId: "f2",
        source: `agent:${root}`,
        evidenceRefs: [{ path: "code.ts", startLine: 1, endLine: 1, sha256: shaOf("legacy\n") }],
      });
      expect((await computeFactStaleness(legacy)).status).toBe("fresh");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refreshFromStore is memoized: unchanged files are not re-read", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "stale-memo-"));
    try {
      const store = new EvolutionStore(root);
      await store.init();
      await writeFile(path.join(root, "a.md"), "hello\n");
      const bytes = await readFile(path.join(root, "a.md"));
      await store.putFact({
        subject: "s",
        statement: "st",
        source: `agent:${root}`,
        evidenceRefs: [{ path: "a.md", startLine: 1, endLine: 1, sha256: shaOf(bytes) }],
      });
      const idx = new StalenessIndex();
      await idx.refreshFromStore(store);
      const factId = (await store.listFacts({ limit: 1 }))[0]!.factId;
      expect(idx.get(factId)?.status).toBe("fresh");
      await idx.refreshFromStore(store);
      expect(idx.get(factId)?.status).toBe("fresh");
      await writeFile(path.join(root, "a.md"), "changed\n");
      await idx.refreshFromStore(store);
      expect(idx.get(factId)?.status).toBe("changed");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("record tool: supersedes_fact_id correction path", () => {
  it("records a correction and hides the old fact from recall", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "supersede-"));
    const ws = mkdtempSync(path.join(tmpdir(), "supersede-ws-"));
    try {
      const store = new EvolutionStore(root);
      await store.init();
      const recall = new Recall();
      const gate = new SelfModifyGate(store);
      const captured = captureTools({ store, recall, gate });
      const record = captured.find((t) => t.name === "evolution_record")!;
      await writeFile(path.join(ws, "notes.md"), "old claim\nnew claim\n");
      const bytes = await readFile(path.join(ws, "notes.md"));

      const oldFact = (await record.execute(
        {
          subject: "build command",
          statement: "old claim",
          evidence_refs: [{ path: "notes.md", start_line: 1, end_line: 1, sha256: shaOf(bytes) }],
        },
        { agent: fakeAgent(ws) },
      )) as { fact_id: string };

      const newFact = (await record.execute(
        {
          subject: "build command",
          statement: "new claim",
          supersedes_fact_id: oldFact.fact_id,
          evidence_refs: [{ path: "notes.md", start_line: 2, end_line: 2, sha256: shaOf(bytes) }],
        },
        { agent: fakeAgent(ws) },
      )) as { fact_id: string };

      expect(newFact.fact_id).not.toBe(oldFact.fact_id);
      const stored = await store.getFact(newFact.fact_id);
      expect(stored?.supersedes).toEqual([oldFact.fact_id]);

      const [facts, skills] = await Promise.all([
        store.listFacts({ limit: 0 }),
        store.listSkills({ limit: 0 }),
      ]);
      recall.index(facts, skills);
      expect(recall.search({ query: "old" }).facts).toHaveLength(0);
      expect(recall.search({ query: "new" }).facts.map((h) => h.record.factId)).toEqual([
        newFact.fact_id,
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe("promote: evidence re-verification + pending-eval disk gating", () => {
  it("rejects promotion when cited evidence changed after recording", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "promote-gate-"));
    const ws = mkdtempSync(path.join(tmpdir(), "promote-ws-"));
    try {
      const store = new EvolutionStore(root);
      await store.init();
      const recall = new Recall();
      const gate = new SelfModifyGate(store);
      const captured = captureTools({ store, recall, gate });
      const record = captured.find((t) => t.name === "evolution_record")!;
      const promote = captured.find((t) => t.name === "evolution_promote")!;
      for (const [i, stmt] of ["one", "two", "three"].entries()) {
        const file = `${i + 1}.md`;
        await writeFile(path.join(ws, file), stmt + "\n");
        const bytes = await readFile(path.join(ws, file));
        await record.execute(
          {
            subject: `auth token ${stmt}`,
            statement: stmt,
            evidence_refs: [{ path: file, start_line: 1, end_line: 1, sha256: shaOf(bytes) }],
          },
          { agent: fakeAgent(ws) },
        );
      }
      await writeFile(path.join(ws, "2.md"), "tampered\n");
      const ids = (await store.listFacts({ limit: 0 })).map((f) => f.factId);
      await expect(promote.execute({ fact_ids: ids }, { agent: fakeAgent(ws) })).rejects.toThrow(
        /evidence gate/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("promotes cleanly when all cited evidence verifies (range hashes accepted)", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "promote-ok-"));
    const ws = mkdtempSync(path.join(tmpdir(), "promote-ok-ws-"));
    const skillsRoot = mkdtempSync(path.join(tmpdir(), "promote-skills-"));
    try {
      const store = new EvolutionStore(root);
      await store.init();
      const recall = new Recall();
      const gate = new SelfModifyGate(store);
      const captured = captureTools({ store, recall, gate, skillFilesRoot: skillsRoot });
      const record = captured.find((t) => t.name === "evolution_record")!;
      const promote = captured.find((t) => t.name === "evolution_promote")!;
      for (const [i, stmt] of ["one", "two", "three"].entries()) {
        const file = `${i + 1}.md`;
        await writeFile(path.join(ws, file), stmt + "\n");
        const bytes = await readFile(path.join(ws, file));
        await record.execute(
          {
            subject: `auth token ${stmt}`,
            statement: stmt,
            evidence_refs: [{ path: file, start_line: 1, end_line: 1, sha256: shaOf(bytes) }],
          },
          { agent: fakeAgent(ws) },
        );
      }
      const ids = (await store.listFacts({ limit: 0 })).map((f) => f.factId);
      const result = (await promote.execute(
        { fact_ids: ids },
        { agent: fakeAgent(ws) },
      )) as { skill_id: string; skill_file?: string };
      expect(result.skill_id).toMatch(/^skill_/);
      expect(result.skill_file).toBeUndefined();
      expect(readdirSync(skillsRoot)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
      rmSync(skillsRoot, { recursive: true, force: true });
    }
  });
});

function fakeAgent(cwd: string): unknown {
  return {
    id: "agent-test",
    session: { header: { cwd } },
    ctx: { get: () => undefined },
  };
}
