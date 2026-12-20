/**
 * SKILL.md 落盘与归属权管理（v2.6.0 · 修复 R17 误删用户文件 P0 缺陷）。
 *
 * 安全不变量：
 * 1. 插件写出的 SKILL.md 伴随 `.dsh-self-evolution-managed.json` 归属清单，
 *    记录 skillId、experimentId、contentSha256 与写入时间；
 * 2. 删除时仅移除归属匹配且内容未被用户手工修改的单个 SKILL.md 与归属文件，
 *    绝不对目录执行 `rm(..., { recursive: true })`（保护用户同目录 notes.txt 等文件）；
 * 3. 若磁盘已存在非插件创建或已被用户修改的同名 SKILL.md，写入与清理均保留现场。
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";

export interface SkillMarkdownFile {
  /** 绝对路径。 */
  path: string;
  /** SKILL.md 内容。 */
  content: string;
}

export interface ManagedSkillOwnership {
  managedBy: "dsh-self-evolution";
  skillId?: string;
  experimentId?: string;
  contentSha256: string;
  writtenAt: string;
}

export interface WriteSkillMarkdownMeta {
  skillId?: string;
  experimentId?: string;
  /** 为 true 时允许覆盖未托管旧文件（默认 false，保护用户手写技能）。 */
  overwriteUnmanaged?: boolean;
}

const MANAGED_META_FILENAME = ".dsh-self-evolution-managed.json";

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** 默认 user skills root：~/.dsh/skills。 */
export function defaultUserSkillsRoot(): string {
  return path.join(os.homedir(), ".dsh", "skills");
}

/** 计算 SKILL.md 目标路径，消毒 name（防路径逃逸）。 */
export function skillMarkdownPath(root: string, name: string): string {
  const safe = name.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 64);
  if (!safe || safe === "." || safe === "..") {
    throw new Error(`invalid skill name for filesystem: ${name}`);
  }
  return path.join(root, safe, "SKILL.md");
}

export function managedSkillMetaPath(root: string, name: string): string {
  return path.join(path.dirname(skillMarkdownPath(root, name)), MANAGED_META_FILENAME);
}

export async function readManagedSkillOwnership(
  root: string,
  name: string,
): Promise<ManagedSkillOwnership | null> {
  const metaPath = managedSkillMetaPath(root, name);
  try {
    const raw = await readFile(metaPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<ManagedSkillOwnership>;
    if (
      parsed &&
      parsed.managedBy === "dsh-self-evolution" &&
      typeof parsed.contentSha256 === "string" &&
      parsed.contentSha256.length > 0
    ) {
      return {
        managedBy: "dsh-self-evolution",
        ...(typeof parsed.skillId === "string" ? { skillId: parsed.skillId } : {}),
        ...(typeof parsed.experimentId === "string" ? { experimentId: parsed.experimentId } : {}),
        contentSha256: parsed.contentSha256,
        writtenAt: typeof parsed.writtenAt === "string" ? parsed.writtenAt : new Date(0).toISOString(),
      };
    }
    return null;
  } catch {
    return null;
  }
}

async function atomicWriteUtf8(filePath: string, content: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(tmp, content, { encoding: "utf8" });
    await rename(tmp, filePath);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

/**
 * 落盘受托管的 SKILL.md。
 * 若目标已存在且非本插件托管（或已被用户修改），默认拒绝覆盖以保护用户手写文件。
 */
export async function writeSkillMarkdown(
  root: string,
  name: string,
  content: string,
  meta?: WriteSkillMarkdownMeta,
): Promise<SkillMarkdownFile> {
  const target = skillMarkdownPath(root, name);
  const existing = await readFile(target, "utf8").catch(() => null);
  if (existing !== null && !meta?.overwriteUnmanaged) {
    const ownership = await readManagedSkillOwnership(root, name);
    const sameContent = sha256Text(existing) === ownership?.contentSha256;
    const ownerConflict =
      ownership !== null &&
      meta?.skillId !== undefined &&
      ownership.skillId !== undefined &&
      ownership.skillId !== meta.skillId;
    if (ownership === null || !sameContent || ownerConflict) {
      throw new Error(
        `refusing to overwrite unmanaged or externally owned SKILL.md at ${target}`,
      );
    }
  }

  await atomicWriteUtf8(target, content);
  const ownership: ManagedSkillOwnership = {
    managedBy: "dsh-self-evolution",
    ...(meta?.skillId ? { skillId: meta.skillId } : {}),
    ...(meta?.experimentId ? { experimentId: meta.experimentId } : {}),
    contentSha256: sha256Text(content),
    writtenAt: new Date().toISOString(),
  };
  await atomicWriteUtf8(managedSkillMetaPath(root, name), `${JSON.stringify(ownership, null, 2)}\n`);
  return { path: target, content };
}

/**
 * 安全清理插件托管的 SKILL.md（修复 R17）：
 * - 绝不执行目录递归删除；
 * - 仅当归属清单存在、归属 skillId/experimentId 匹配（若双方均有值）且文件内容
 *   哈希未遭用户改写时，才删除 SKILL.md 与归属文件；
 * - 若目录已空，再尝试安全 rmdir；存在 notes.txt 等用户文件则完整保留目录。
 */
export async function removeManagedSkillMarkdown(
  root: string,
  name: string,
  expected?: { skillId?: string; experimentId?: string },
): Promise<boolean> {
  const target = skillMarkdownPath(root, name);
  const metaPath = managedSkillMetaPath(root, name);
  const ownership = await readManagedSkillOwnership(root, name);
  if (!ownership) {
    return false;
  }
  if (
    expected?.skillId !== undefined &&
    ownership.skillId !== undefined &&
    ownership.skillId !== expected.skillId
  ) {
    return false;
  }
  if (
    expected?.experimentId !== undefined &&
    ownership.experimentId !== undefined &&
    ownership.experimentId !== expected.experimentId
  ) {
    return false;
  }

  let removed = false;
  const currentContent = await readFile(target, "utf8").catch(() => null);
  if (currentContent !== null) {
    if (sha256Text(currentContent) !== ownership.contentSha256) {
      // 用户手工修改过 SKILL.md：保留现场，不删除。
      return false;
    }
    await rm(target, { force: true });
    removed = true;
  }
  await rm(metaPath, { force: true }).catch(() => undefined);

  const dir = path.dirname(target);
  try {
    const remaining = await readdir(dir);
    if (remaining.length === 0) {
      await rmdir(dir).catch(() => undefined);
    }
  } catch {
    // directory may not exist
  }
  return removed;
}
