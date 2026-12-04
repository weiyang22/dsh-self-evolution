/**
 * Evidence hashing primitives shared by the G1 gate and the staleness index.
 *
 * v0.4.1 · 区间哈希（range hash）：此前 sha256 只覆盖整份文件，
 * startLine/endLine 从不参与哈希——"已验证证据"实际只证明"写入时该文件
 * 存在且为这些字节"，既会把无关编辑误判为过期（假阳性），也允许模型引用
 * 任意行区间断言文件内容（假阴性）。
 *
 * 现在同时计算两个哈希，声明值命中任一即通过：
 *  - `fileSha256`：整文件字节（旧记录的口径，向后兼容）；
 *  - `rangeSha256`：`lines[startLine-1 .. endLine]` 以 "\n" 连接（不含尾
 *    换行）——行区间级别的证据锚点。staleness 复验时优先按区间判定：
 *    区间字节没变就不标 STALE，无关编辑不再误伤。
 */
import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";

import { safeRelativePath } from "./security.js";

export function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** 真实行数："l1\nl2\n" = 2（旧实现的 split("\n").length 会多算 1）。 */
export function countLines(text: string): number {
  if (text.length === 0) return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

/**
 * 行区间原文：第 startLine..endLine 行（1-based，闭区间）以 "\n" 连接。
 * 越界由调用方先行校验；这里只是确定性切片。
 */
export function rangeBytes(
  text: string,
  startLine: number,
  endLine: number,
): string {
  return text.split("\n").slice(startLine - 1, endLine).join("\n");
}

/** 区间哈希（与 rangeBytes 同一口径）。 */
export function rangeSha256(
  text: string,
  startLine: number,
  endLine: number,
): string {
  return sha256Hex(rangeBytes(text, startLine, endLine));
}

export interface EvidenceFile {
  /** realpath 解析后的绝对路径（只读使用）。 */
  absPath: string;
  /** 归一化后的工作区相对路径（错误消息与审计输出使用）。 */
  relPath: string;
  text: string;
  fileSha256: string;
  lineCount: number;
}

/**
 * 安全读取一条证据引用指向的工作区文件：拒绝绝对路径 / `..` / 符号链接
 * 逃逸。文件不存在、不可读、路径非法时抛错（由调用方决定拒绝还是标
 * missing）。
 */
export async function readEvidenceFile(
  rootDir: string,
  refPath: string,
): Promise<EvidenceFile> {
  const safe = safeRelativePath(refPath);
  const root = await realpath(rootDir);
  const resolved = await realpath(path.join(rootDir, safe));
  if (!resolved.startsWith(root + path.sep)) {
    throw new Error("evidence path escapes workspace root");
  }
  const bytes = await readFile(resolved);
  const text = bytes.toString("utf8");
  return {
    absPath: resolved,
    relPath: path.relative(root, resolved).split(path.sep).join("/"),
    text,
    fileSha256: sha256Hex(bytes),
    lineCount: countLines(text),
  };
}

/**
 * 声明哈希与实际内容比对。返回命中的口径；都不匹配返回 undefined。
 * 旧记录（整文件哈希）继续有效；新记录优先写区间哈希。
 */
export function matchDeclaredHash(
  declared: string,
  file: Pick<EvidenceFile, "text" | "fileSha256" | "lineCount">,
  startLine: number,
  endLine: number,
): "file" | "range" | undefined {
  if (declared === file.fileSha256) return "file";
  if (declared === rangeSha256(file.text, startLine, endLine)) return "range";
  return undefined;
}

/** ≥8-hex 的非空前缀（模型复制截断的正常摩擦，repair 模式可修正）。 */
export function isTruncatedPrefixOf(declared: string, actual: string): boolean {
  return declared.length >= 8 && declared.length < 64 && actual.startsWith(declared);
}
