/**
 * SKILL.md 落盘单测。
 *
 * 覆盖：
 *  1. 落盘路径 ~/.dsh/skills/<name>/SKILL.md（root 可注入测试）
 *  2. frontmatter name/description 标准格式
 *  3. name 消毒防路径逃逸
 *  4. 已存在同名覆盖
 *  5. renderSkillMarkdown（策略模板 → SKILL.md）
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  renderSkillMarkdown,
  runtimeSkillName,
} from "../src/promoter.js";
import {
  skillMarkdownPath,
  writeSkillMarkdown,
  type SkillMarkdownFile,
} from "../src/skill-files.js";
import type { SkillDraft } from "../src/promoter.js";

const ev = (p: string, s: number, e: number) => ({
  path: p,
  startLine: s,
  endLine: e,
  sha256: "a".repeat(64),
});

function draft(overrides?: Partial<SkillDraft>): SkillDraft {
  return {
    name: runtimeSkillName("auth token rotation", "fact_abc123"),
    description: "Distilled from 3 facts about auth token rotation.",
    content: "# auth token rotation\n\n1. rotate every 30 days",
    invocation: { modelInvocable: true, userInvocable: false },
    sourceFactIds: ["fact_1", "fact_2", "fact_3"],
    evidenceRefs: [ev("a.md", 1, 3)],
    ...overrides,
  };
}

describe("writeSkillMarkdown", () => {
  const roots: string[] = [];
  async function freshRoot(): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), "ev-skill-"));
    roots.push(root);
    return root;
  }
  afterEach(async () => {
    for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true });
  });

  it("writes SKILL.md at <root>/<name>/SKILL.md with frontmatter", async () => {
    const root = await freshRoot();
    const d = draft();
    const file = await writeSkillMarkdown(root, d.name, renderSkillMarkdown(d));
    expect(file.path).toBe(path.join(root, d.name, "SKILL.md"));
    const content = await readFile(file.path, "utf-8");
    expect(content).toContain(`name: ${d.name}`);
    expect(content).toContain("description:");
    expect(content).toContain("disable-model-invocation: false");
    expect(content).toContain("# auth token rotation");
  });

  it("sanitizes hostile skill names (no path escape)", async () => {
    const root = await freshRoot();
    const p = skillMarkdownPath(root, "../../evil");
    // 消毒后无 `..` 目录段（path.basename(dir) 是单段，不逃逸）
    expect(path.basename(path.dirname(p))).toBe("..-..-evil");
    // 实际写入目录不逃逸 root
    const file = await writeSkillMarkdown(root, "../../evil", "# x");
    expect(file.path.startsWith(root)).toBe(true);
    // 路径段中没有真正的 `..` 跳转
    const rel = path.relative(root, file.path);
    expect(rel.split(path.sep)).not.toContain("..");
  });

  it("rejects empty or dot skill names", () => {
    expect(() => skillMarkdownPath("/tmp", "")).toThrow();
    expect(() => skillMarkdownPath("/tmp", ".")).toThrow();
    expect(() => skillMarkdownPath("/tmp", "..")).toThrow();
  });

  it("overwrites an existing same-name SKILL.md", async () => {
    const root = await freshRoot();
    const d = draft();
    await writeSkillMarkdown(root, d.name, renderSkillMarkdown({ ...d, content: "v1" }));
    await writeSkillMarkdown(root, d.name, renderSkillMarkdown({ ...d, content: "v2" }));
    const content = await readFile(path.join(root, d.name, "SKILL.md"), "utf-8");
    expect(content).toContain("v2");
    expect(content).not.toContain("v1");
  });

  it("returns the absolute path for the caller", async () => {
    const root = await freshRoot();
    const d = draft();
    const file: SkillMarkdownFile = await writeSkillMarkdown(
      root,
      d.name,
      renderSkillMarkdown(d),
    );
    expect(file.path).toBe(path.join(root, d.name, "SKILL.md"));
    const st = await stat(file.path);
    expect(st.isFile()).toBe(true);
  });
});

describe("renderSkillMarkdown template", () => {
  it("renders frontmatter + strategy template sections", () => {
    const d = draft();
    const md = renderSkillMarkdown(d);
    expect(md.startsWith("---\n")).toBe(true);
    expect(md).toContain("name:");
    expect(md).toContain("description:");
    // frontmatter 结束符后是正文（# 标题）
    const body = md.split("---\n").slice(2).join("");
    expect(body).toMatch(/# /);
  });
});
