import { describe, expect, it, beforeEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { EvolutionStore } from "../src/store.js";
import { SelfModifyGate } from "../src/selfmodify.js";

const ev = (path: string, startLine: number, endLine: number) => ({
  path,
  startLine,
  endLine,
  sha256: "a".repeat(64),
});

describe("SelfModifyGate.policy", () => {
  let store: EvolutionStore;
  let gate: SelfModifyGate;
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "sm-"));
    store = new EvolutionStore(root);
    await store.init();
    gate = new SelfModifyGate(store, {
      protectedGlobs: ["docs/**", "package.json"],
      dynamicCordisAvailable: true,
    });
  });

  it("allows safe path with evidence", () => {
    const r = gate.policy({
      targetPath: "src/foo.ts",
      proposedChange: "x = 1\n",
      source: "agent:test",
      evidenceRefs: [ev("src/foo.ts", 1, 2)],
    });
    expect(r.decision).toBe("allow");
  });

  it("denies path under docs/**", () => {
    const r = gate.policy({
      targetPath: "docs/README.md",
      proposedChange: "tweak",
      source: "agent:test",
      evidenceRefs: [ev("docs/README.md", 1, 2)],
    });
    expect(r.decision).toBe("deny");
    expect(r.matchedGlobs).toContain("docs/**");
  });

  it("denies package.json", () => {
    const r = gate.policy({
      targetPath: "package.json",
      proposedChange: "tweak",
      source: "agent:test",
      evidenceRefs: [ev("package.json", 1, 2)],
    });
    expect(r.decision).toBe("deny");
  });

  it("denies path traversal", () => {
    const r = gate.policy({
      targetPath: "../etc/passwd",
      proposedChange: "x",
      source: "agent:test",
      evidenceRefs: [ev("../etc/passwd", 1, 2)],
    });
    expect(r.decision).toBe("deny");
    expect(r.reason).toMatch(/path/);
  });

  it("denies zero evidence", () => {
    const r = gate.policy({
      targetPath: "src/foo.ts",
      proposedChange: "x = 1\n",
      source: "agent:test",
      evidenceRefs: [],
    });
    expect(r.decision).toBe("deny");
    expect(r.reason).toMatch(/evidence/i);
  });

  it("denies empty proposed_change", () => {
    const r = gate.policy({
      targetPath: "src/foo.ts",
      proposedChange: "",
      source: "agent:test",
      evidenceRefs: [ev("src/foo.ts", 1, 2)],
    });
    expect(r.decision).toBe("deny");
    expect(r.reason).toMatch(/empty/);
  });
});

describe("SelfModifyGate.guard", () => {
  it("refuses when dynamic cordis is not available", async () => {
    const localRoot = await mkdtemp(path.join(tmpdir(), "sm2-"));
    const localStore = new EvolutionStore(localRoot);
    await localStore.init();
    const localGate = new SelfModifyGate(localStore, {
      protectedGlobs: ["docs/**"],
      dynamicCordisAvailable: false,
    });
    const r = await localGate.guard({
      targetPath: "src/foo.ts",
      proposedChange: "x",
      source: "agent:test",
      evidenceRefs: [ev("src/foo.ts", 1, 2)],
    });
    expect(r.decision).toBe("deny");
    expect(r.reason).toMatch(/disabled/);
    await rm(localRoot, { recursive: true });
  });

  it("persists a 'rejected' modification when policy denies", async () => {
    const localRoot = await mkdtemp(path.join(tmpdir(), "sm3-"));
    const localStore = new EvolutionStore(localRoot);
    await localStore.init();
    const localGate = new SelfModifyGate(localStore, {
      protectedGlobs: ["docs/**"],
      dynamicCordisAvailable: true,
    });
    const r = await localGate.guard({
      targetPath: "docs/README.md",
      proposedChange: "x",
      source: "agent:test",
      evidenceRefs: [ev("docs/README.md", 1, 2)],
    });
    expect(r.decision).toBe("deny");
    expect(r.modification?.status).toBe("rejected");
    expect(r.modification?.protectedPathCheck.allowed).toBe(false);
    const audit = await localStore.listAudit();
    expect(
      audit.some((a) => a.eventType === "evolution.modification.rejected"),
    ).toBe(true);
    await rm(localRoot, { recursive: true });
  });

  it("persists a 'proposed' modification when policy allows", async () => {
    const localRoot = await mkdtemp(path.join(tmpdir(), "sm4-"));
    const localStore = new EvolutionStore(localRoot);
    await localStore.init();
    const localGate = new SelfModifyGate(localStore, {
      protectedGlobs: ["docs/**"],
      dynamicCordisAvailable: true,
    });
    const r = await localGate.guard({
      targetPath: "src/foo.ts",
      proposedChange: "x = 1\n",
      source: "agent:test",
      evidenceRefs: [ev("src/foo.ts", 1, 2)],
    });
    expect(r.decision).toBe("allow");
    expect(r.modification?.status).toBe("proposed");
    expect(r.modification?.protectedPathCheck.allowed).toBe(true);
    await rm(localRoot, { recursive: true });
  });
});