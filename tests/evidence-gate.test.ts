/**
 * G1 evidence gate 单测。
 *
 * 覆盖 verifyEvidenceRefs：
 *  1. 合法 sha256 通过（含 endLine 在文件行数内）
 *  2. sha256 不匹配 → 拒绝
 *  3. 路径安全：绝对路径 / `..` 逃逸 → 拒绝（复用 safeRelativePath）
 *  4. endLine 超文件行数 → 拒绝
 *  5. 文件不存在 → 拒绝
 *  6. 混合引用：一个坏引用 → 整体拒绝（fail-closed），且不写任何状态
 */
import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  EvidenceGateError,
  verifyEvidenceRefs,
} from "../src/evidence-gate.js";
import type { EvidenceRef } from "../src/types.js";

function shaOf(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

describe("verifyEvidenceRefs (G1)", () => {
  const roots: string[] = [];

  async function freshRoot(): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), "ev-g1-"));
    roots.push(root);
    return root;
  }

  afterEach(async () => {
    for (const root of roots.splice(0)) {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("passes a valid ref with matching sha256 and in-bounds endLine", async () => {
    const root = await freshRoot();
    const content = "line1\nline2\nline3\n";
    await writeFile(path.join(root, "notes.md"), content);
    const refs: EvidenceRef[] = [
      { path: "notes.md", startLine: 1, endLine: 3, sha256: shaOf(content) },
    ];
    const results = await verifyEvidenceRefs(root, refs);
    expect(results[0]!.ok).toBe(true);
    expect(results[0]!.actualLines).toBe(3); // 真实行数（v0.4.1 修正 off-by-one）
    expect(results[0]!.actualSha256).toBe(shaOf(content));
  });

  it("rejects a sha256 mismatch (hallucinated evidence)", async () => {
    const root = await freshRoot();
    const content = "real content\n";
    await writeFile(path.join(root, "notes.md"), content);
    const refs: EvidenceRef[] = [
      { path: "notes.md", startLine: 1, endLine: 1, sha256: shaOf("fake content") },
    ];
    await expect(verifyEvidenceRefs(root, refs)).rejects.toThrow(
      /sha256 mismatch/,
    );
  });

  it("rejects absolute path", async () => {
    const root = await freshRoot();
    const refs: EvidenceRef[] = [
      { path: "/etc/passwd", startLine: 1, endLine: 1, sha256: "abc" },
    ];
    await expect(verifyEvidenceRefs(root, refs)).rejects.toBeInstanceOf(
      EvidenceGateError,
    );
    await expect(verifyEvidenceRefs(root, refs)).rejects.toThrow(
      /absolute path not allowed/,
    );
  });

  it("rejects path traversal", async () => {
    const root = await freshRoot();
    const refs: EvidenceRef[] = [
      { path: "../secret", startLine: 1, endLine: 1, sha256: "abc" },
    ];
    await expect(verifyEvidenceRefs(root, refs)).rejects.toThrow(
      /path traversal not allowed/,
    );
  });

  it("rejects endLine beyond file line count", async () => {
    const root = await freshRoot();
    const content = "only one line\n";
    await writeFile(path.join(root, "short.md"), content);
    const refs: EvidenceRef[] = [
      { path: "short.md", startLine: 1, endLine: 999, sha256: shaOf(content) },
    ];
    await expect(verifyEvidenceRefs(root, refs)).rejects.toThrow(
      /exceeds file lines/,
    );
  });

  it("rejects missing file", async () => {
    const root = await freshRoot();
    const refs: EvidenceRef[] = [
      { path: "nope.md", startLine: 1, endLine: 1, sha256: "abc" },
    ];
    await expect(verifyEvidenceRefs(root, refs)).rejects.toThrow(
      /cannot read/,
    );
  });

  it("fail-closed on a mixed list: one bad ref rejects the whole write", async () => {
    const root = await freshRoot();
    const content = "good\n";
    await writeFile(path.join(root, "good.md"), content);
    const refs: EvidenceRef[] = [
      { path: "good.md", startLine: 1, endLine: 1, sha256: shaOf(content) },
      { path: "bad.md", startLine: 1, endLine: 1, sha256: "deadbeef" },
    ];
    await expect(verifyEvidenceRefs(root, refs)).rejects.toThrow(
      /cannot read bad.md/,
    );
  });

  it("repair mode: refreshes a truncated sha256 prefix from disk", async () => {
    const root = await freshRoot();
    await writeFile(path.join(root, "a.md"), "hello\n");
    const full = shaOf("hello\n");
    const refs: EvidenceRef[] = [
      { path: "a.md", startLine: 1, endLine: 1, sha256: full.slice(0, 16) },
    ];
    const results = await verifyEvidenceRefs(root, refs, { repair: true });
    expect(results[0]!.repaired).toBe(true);
    expect(refs[0]!.sha256).toBe(full);
  });

  it("repair mode: still rejects a full-length wrong sha256 (forgery guard)", async () => {
    const root = await freshRoot();
    await writeFile(path.join(root, "a.md"), "hello\n");
    const refs: EvidenceRef[] = [
      { path: "a.md", startLine: 1, endLine: 1, sha256: "0".repeat(64) },
    ];
    await expect(
      verifyEvidenceRefs(root, refs, { repair: true }),
    ).rejects.toThrow(/sha256 mismatch/);
  });

  it("repair mode: clamps an out-of-bounds endLine to the file line count", async () => {
    const root = await freshRoot();
    await writeFile(path.join(root, "a.md"), "l1\nl2\n");
    const refs: EvidenceRef[] = [
      { path: "a.md", startLine: 1, endLine: 99, sha256: shaOf("l1\nl2\n") },
    ];
    const results = await verifyEvidenceRefs(root, refs, { repair: true });
    expect(results[0]!.repaired).toBe(true);
    // "l1\nl2\n" 真实行数是 2（v0.4.1 修正 off-by-one 后的口径）
    expect(refs[0]!.endLine).toBe(2);
  });

  it("repair mode: still rejects when startLine itself is beyond the file", async () => {
    const root = await freshRoot();
    await writeFile(path.join(root, "a.md"), "l1\n");
    const refs: EvidenceRef[] = [
      { path: "a.md", startLine: 10, endLine: 99, sha256: shaOf("l1\n") },
    ];
    await expect(
      verifyEvidenceRefs(root, refs, { repair: true }),
    ).rejects.toThrow(/startLine/);
  });

  it("throws EvidenceGateError carrying the failing ref", async () => {
    const root = await freshRoot();
    const refs: EvidenceRef[] = [
      { path: "missing.md", startLine: 1, endLine: 1, sha256: "abc" },
    ];
    try {
      await verifyEvidenceRefs(root, refs);
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(EvidenceGateError);
      expect((err as EvidenceGateError).ref?.path).toBe("missing.md");
    }
  });
});
