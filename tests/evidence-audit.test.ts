/**
 * legacy evidence audit 单测。
 *
 * 覆盖：
 *  1. auditRef：sha256 匹配通过 / 不匹配 stale / 文件缺失 stale
 *  2. auditAllFacts：valid/stale/unverified 三态 + 汇总
 *  3. 无映射 → unverified（保守，不误杀）
 *  4. 混合 ref：一个坏即 stale
 *  5. parseMappingFile 解析
 */
import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { EvolutionStore } from "../src/store.js";
import {
  auditAllFacts,
  auditRef,
  parseMappingFile,
  type WorkspaceMapping,
} from "../src/evidence-audit.js";
import type { EvidenceRef } from "../src/types.js";

function shaOf(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

describe("auditRef", () => {
  const roots: string[] = [];
  async function freshRoot(): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), "ev-aud-"));
    roots.push(root);
    return root;
  }
  afterEach(async () => {
    for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true });
  });

  it("passes when sha256 matches", async () => {
    const root = await freshRoot();
    const content = "hello world\n";
    await writeFile(path.join(root, "a.md"), content);
    const ref: EvidenceRef = { path: "a.md", startLine: 1, endLine: 1, sha256: shaOf(content) };
    expect(await auditRef(ref, root)).toEqual({ ok: true });
  });

  it("stale on sha256 mismatch", async () => {
    const root = await freshRoot();
    const content = "v1\n";
    await writeFile(path.join(root, "a.md"), content);
    const ref: EvidenceRef = { path: "a.md", startLine: 1, endLine: 1, sha256: shaOf("v2\n") };
    const res = await auditRef(ref, root);
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/sha256 mismatch/);
  });

  it("stale on missing file", async () => {
    const root = await freshRoot();
    const ref: EvidenceRef = { path: "gone.md", startLine: 1, endLine: 1, sha256: "aa" };
    const res = await auditRef(ref, root);
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/file not found/);
  });

  it("unverified when no mapping", async () => {
    const ref: EvidenceRef = { path: "x.md", startLine: 1, endLine: 1, sha256: "aa" };
    const res = await auditRef(ref, undefined);
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/no workspace mapping/);
  });
});

describe("auditAllFacts", () => {
  const roots: string[] = [];
  async function setup() {
    const root = await mkdtemp(path.join(tmpdir(), "ev-aud-"));
    roots.push(root);
    const store = new EvolutionStore({ root, requireAudit: false });
    await store.init();
    return { store, root };
  }
  afterEach(async () => {
    for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true });
  });

  it("classifies valid / stale / unverified with correct summary", async () => {
    const { store, root } = await setup();
    // workspace A: valid (file exists, sha matches)
    const goodContent = "good evidence\n";
    await writeFile(path.join(root, "good.md"), goodContent);
    // workspace B: stale (file missing)
    await store.putFact({
      subject: "good fact",
      statement: "in workspace A",
      source: "user:test",
      experimentId: "workspace:A",
      evidenceRefs: [{ path: "good.md", startLine: 1, endLine: 1, sha256: shaOf(goodContent) }],
    });
    await store.putFact({
      subject: "stale fact",
      statement: "in workspace B",
      source: "user:test",
      experimentId: "workspace:B",
      evidenceRefs: [{ path: "missing.md", startLine: 1, endLine: 1, sha256: "aa" }],
    });
    await store.putFact({
      subject: "unverified fact",
      statement: "no mapping",
      source: "user:test",
      experimentId: "workspace:C",
      evidenceRefs: [{ path: "whatever.md", startLine: 1, endLine: 1, sha256: "aa" }],
    });
    const mapping: WorkspaceMapping = {
      "workspace:A": root,
      "workspace:B": root,
    };
    const { rows, summary } = await auditAllFacts(store, mapping);
    expect(summary.total).toBe(3);
    expect(summary.valid).toBe(1);
    expect(summary.stale).toBe(1);
    expect(summary.unverified).toBe(1);
    const byId = new Map(rows.map((r) => [r.factId, r]));
    const valid = [...byId.values()].find((r) => r.verdict === "valid");
    const stale = [...byId.values()].find((r) => r.verdict === "stale");
    expect(valid?.experimentId).toBe("workspace:A");
    expect(stale?.experimentId).toBe("workspace:B");
    expect(summary.staleFactIds).toContain(stale?.factId);
  });

  it("mixed refs: one bad ref marks the fact stale", async () => {
    const { store, root } = await setup();
    const goodContent = "good\n";
    await writeFile(path.join(root, "good.md"), goodContent);
    await store.putFact({
      subject: "mixed",
      statement: "one bad ref",
      source: "user:test",
      experimentId: "workspace:X",
      evidenceRefs: [
        { path: "good.md", startLine: 1, endLine: 1, sha256: shaOf(goodContent) },
        { path: "bad.md", startLine: 1, endLine: 1, sha256: "deadbeef" },
      ],
    });
    const mapping: WorkspaceMapping = { "workspace:X": root };
    const { summary } = await auditAllFacts(store, mapping);
    expect(summary.stale).toBe(1);
    expect(summary.valid).toBe(0);
  });
});

describe("parseMappingFile", () => {
  it("parses workspace:dir lines, skips comments/blank", () => {
    const m = parseMappingFile(
      [
        "# comment",
        "",
        "workspace:abc123: /some/dir",
        "  workspace:def456:  /other dir with spaces  ",
      ].join("\n"),
    );
    expect(m).toEqual({
      "workspace:abc123": "/some/dir",
      "workspace:def456": "/other dir with spaces",
    });
  });
});
