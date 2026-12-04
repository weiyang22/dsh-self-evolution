/**
 * P0-2 修复单测 — staleness（v0.2.2）。
 *
 * 证据门禁只在写入时验证 sha256；此后文件变更，旧事实仍以"可信记忆"
 * 身份被注入。覆盖 computeFactStaleness 与 StalenessIndex：
 *  1. fresh：磁盘内容与 evidence sha256 一致
 *  2. changed：文件被编辑（哈希不匹配）
 *  3. missing：文件被删除 / 路径非法
 *  4. unknown：source 不是 `agent:<cwd>` 形式（不判定，不误伤）
 *  5. StalenessIndex.refreshFromStore / refreshWorkspace 的全量与增量语义
 */
import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  StalenessIndex,
  computeFactStaleness,
  workspaceRootOfFact,
} from "../src/staleness.js";
import type { EvolutionFact } from "../src/types.js";

function shaOf(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function fact(input: {
  factId: string;
  source: string;
  path?: string;
  sha256?: string;
}): EvolutionFact {
  return {
    factId: input.factId,
    subject: "s",
    statement: "st",
    tags: [],
    schemaVersion: "evolution.fact.v1alpha1",
    contentHash: "sha256:" + "a".repeat(64),
    source: input.source,
    createdAt: "2026-11-24T00:00:00.000Z",
    evidenceRefs: [
      {
        path: input.path ?? "notes.md",
        startLine: 1,
        endLine: 1,
        sha256: input.sha256 ?? shaOf("original\n"),
      },
    ],
    supersedes: [],
    hardConstraints: [],
  };
}

describe("workspaceRootOfFact", () => {
  it("parses agent:<cwd> sources", () => {
    expect(workspaceRootOfFact(fact({ factId: "f1", source: "agent:/tmp/ws" })))
      .toBe("/tmp/ws");
  });

  it("returns undefined for custom sources", () => {
    expect(workspaceRootOfFact(fact({ factId: "f1", source: "user:manual" })))
      .toBeUndefined();
  });
});

describe("computeFactStaleness", () => {
  const roots: string[] = [];

  async function freshRoot(): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), "ev-stale-"));
    roots.push(root);
    return root;
  }

  afterEach(async () => {
    for (const root of roots.splice(0)) {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reports fresh when disk content matches every evidence ref", async () => {
    const root = await freshRoot();
    const content = "original\n";
    await writeFile(path.join(root, "notes.md"), content);
    const entry = await computeFactStaleness(
      fact({ factId: "f1", source: `agent:${root}`, sha256: shaOf(content) }),
    );
    expect(entry.status).toBe("fresh");
    expect(entry.brokenRef).toBeUndefined();
  });

  it("reports changed when the file was edited after recording", async () => {
    const root = await freshRoot();
    await writeFile(path.join(root, "notes.md"), "original\n");
    await writeFile(path.join(root, "notes.md"), "edited after the fact\n");
    const entry = await computeFactStaleness(
      fact({ factId: "f1", source: `agent:${root}` }),
    );
    expect(entry.status).toBe("changed");
    expect(entry.brokenRef?.path).toBe("notes.md");
    expect(entry.brokenRef?.reason).toContain("mismatch");
  });

  it("reports missing when the file was deleted", async () => {
    const root = await freshRoot(); // 不写文件
    const entry = await computeFactStaleness(
      fact({ factId: "f1", source: `agent:${root}` }),
    );
    expect(entry.status).toBe("missing");
  });

  it("reports missing for path escapes instead of reading outside the root", async () => {
    const root = await freshRoot();
    const entry = await computeFactStaleness(
      fact({ factId: "f1", source: `agent:${root}`, path: "../outside.md" }),
    );
    expect(entry.status).toBe("missing");
  });

  it("reports unknown (not stale) for facts without an agent: source", async () => {
    const entry = await computeFactStaleness(
      fact({ factId: "f1", source: "user:manual" }),
    );
    expect(entry.status).toBe("unknown");
  });
});

describe("StalenessIndex", () => {
  const roots: string[] = [];

  async function freshRoot(): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), "ev-stale-idx-"));
    roots.push(root);
    return root;
  }

  afterEach(async () => {
    for (const root of roots.splice(0)) {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refreshFromStore replaces the whole map; statusOf defaults to unknown", async () => {
    const root = await freshRoot();
    const content = "original\n";
    await writeFile(path.join(root, "notes.md"), content);
    const changed = fact({ factId: "f_changed", source: `agent:${root}` });
    await writeFile(path.join(root, "notes.md"), "edited\n");
    const custom = fact({ factId: "f_custom", source: "user:manual" });
    const store = {
      listFacts: async () => [changed, custom],
    };
    const index = new StalenessIndex();
    expect(index.statusOf("f_changed")).toBe("unknown");
    await index.refreshFromStore(store);
    expect(index.statusOf("f_changed")).toBe("changed");
    expect(index.statusOf("f_custom")).toBe("unknown");
    expect(index.statusOf("f_missing")).toBe("unknown");
  });

  it("refreshWorkspace only recomputes facts rooted at the given dir", async () => {
    const wsA = await freshRoot();
    const wsB = await freshRoot();
    await writeFile(path.join(wsA, "a.md"), "A\n");
    await writeFile(path.join(wsB, "b.md"), "B\n");
    const store = {
      listFacts: async () => [
        fact({ factId: "a1", source: `agent:${wsA}`, path: "a.md", sha256: shaOf("A\n") }),
        fact({ factId: "b1", source: `agent:${wsB}`, path: "b.md", sha256: shaOf("B\n") }),
      ],
    };
    const index = new StalenessIndex();
    await index.refreshFromStore(store);
    expect(index.statusOf("a1")).toBe("fresh");
    expect(index.statusOf("b1")).toBe("fresh");

    // wsA 的文件变了：只刷新 wsA，b1 的状态保持不变
    await writeFile(path.join(wsA, "a.md"), "A changed\n");
    const refreshed = await index.refreshWorkspace(store, wsA);
    expect(refreshed).toBe(1);
    expect(index.statusOf("a1")).toBe("changed");
    expect(index.statusOf("b1")).toBe("fresh");
  });
});
