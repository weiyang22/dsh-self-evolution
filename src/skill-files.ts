/**
 * SKILL.md 落盘（v2.1 S3 · E2）。
 *
 * 路径：`<userSkillsRoot>/<name>/SKILL.md`，其中 userSkillsRoot 默认
 * `~/.dsh/skills`（skill-filesystem 的 user-dsh root 直下布局，DSH
 * 用户 skill 即此格式：frontmatter name/description）。
 *
 * 进程重启后由 skill-filesystem 自动恢复为 user skill，无需重新 promote。
 * 注意：这是**持久化增强通道**，与 ctx.skills.register（runtime 通道）并存；
 * v0.4.1 起只对 **verified** skill 落盘——写点在 G2 评测翻转 verified 之后
 * （index.ts enqueueG2Eval），promote（pending-eval）不再写文件，否则 DSH
 * 重启会把从未通过评测的 skill 当 user skill 复活，G2 准入被磁盘通道绕过。
 * 启动时 reconcile 会清理 tombstoned / pending-eval 的残留目录。
 */
import { mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface SkillMarkdownFile {
  /** 绝对路径。 */
  path: string;
  /** SKILL.md 内容。 */
  content: string;
}

/** 默认 user skills root：~/.dsh/skills。 */
export function defaultUserSkillsRoot(): string {
  return path.join(os.homedir(), ".dsh", "skills");
}

/** 计算 SKILL.md 目标路径，消毒 name（防路径逃逸）。 */
export function skillMarkdownPath(
  root: string,
  name: string,
): string {
  const safe = name.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 64);
  if (!safe || safe === "." || safe === "..") {
    throw new Error(`invalid skill name for filesystem: ${name}`);
  }
  return path.join(root, safe, "SKILL.md");
}

/**
 * 落盘 SKILL.md。失败抛错（由调用方决定是否降级为仅 runtime 通道）。
 * 已存在同名时先删除旧文件（覆盖旧版本，保证 frontmatter 与内容一致）。
 */
export async function writeSkillMarkdown(
  root: string,
  name: string,
  content: string,
): Promise<SkillMarkdownFile> {
  const target = skillMarkdownPath(root, name);
  await mkdir(path.dirname(target), { recursive: true });
  await rm(target, { force: true }); // 清理旧版本，避免残留
  await writeFile(target, content, { encoding: "utf8" });
  return { path: target, content };
}
