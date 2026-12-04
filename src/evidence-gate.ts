/**
 * G1 evidence gate — v2.1 S2 硬规则。
 *
 * 在 fact 入库前重验每条 evidenceRef：
 *  1. 路径安全：复用 safeRelativePath（拒绝绝对路径 / `..`；`./` 前缀与
 *     空段会被归一化，见 security.ts v0.4.1）。
 *  2. sha256 重验：读 `rootDir/<path>` 实际字节，与声明的 sha256 比对。
 *     v0.4.1 起支持两种口径（见 evidence-hash.ts）：整文件哈希（旧记录
 *     兼容）与行区间哈希（新记录，把证据锚定到被引用的行，而不是整份
 *     文件）。不匹配即拒绝（防 LLM 幻觉证据引用）。
 *  3. v0.4.1：一次收集全部失败 ref 再抛错——旧实现遇首个失败即抛，agent
 *     要多轮往返才能把所有 ref 修好；且行区间校验先于哈希，坏区间不会被
 *     哈希不匹配掩盖。
 *
 * 设计：纯函数、无 ctx 依赖，单测可直接构造临时文件验证。拒绝时抛
 * EvidenceGateError（携带首个失败的 ref 与全部失败原因）；调用方
 * （tools.ts evolution_record.execute）捕获后写 `evolution.fact.rejected`
 * 审计并向上抛给 agent，不落任何 fact。
 *
 * 软规则（LLM 语义快评）按 S2 决策推迟到 P2——硬规则已覆盖
 * 「证据幻觉」这一 v2.1 §R7 风险；软规则待出现真实过杀/漏挡案例再补。
 */
import {
  isTruncatedPrefixOf,
  matchDeclaredHash,
  rangeSha256,
  readEvidenceFile,
  type EvidenceFile,
} from "./evidence-hash.js";
import type { EvidenceRef } from "./types.js";

export class EvidenceGateError extends Error {
  constructor(
    message: string,
    public readonly ref: EvidenceRef | undefined,
  ) {
    super(message);
    this.name = "EvidenceGateError";
  }
}

export interface EvidenceVerification {
  /** 声明路径（相对）。 */
  path: string;
  /** 声明的 sha256。 */
  declaredSha256: string;
  /** 文件实际 sha256（验证通过时）。 */
  actualSha256?: string;
  /** 文件实际行数（验证通过时，用于 endLine 超界检查）。 */
  actualLines?: number;
  /** 本 ref 是否被 repair 模式修正（sha 刷新或 endLine clamp）。 */
  repaired?: boolean;
  /** 命中的口径：file = 整文件（旧记录），range = 行区间（v0.4.1）。 */
  mode?: "file" | "range";
  ok: boolean;
  reason?: string;
}

export interface VerifyEvidenceOptions {
  /**
   * Repair 模式（v0.2.1）：两类正常摩擦以磁盘实况修正而不是拒绝——
   * ① 声明 sha256 是实际值的非空截断前缀（≥8 hex，模型复制截断）时
   *   刷新为完整哈希；② endLine 越界时 clamp 到文件行数。
   * 全长 64-hex 哈希不匹配无法与伪造区分，仍硬拒绝（防伪造安全性质）。
   * 路径安全、文件不可读、行区间逻辑非法（含 clamp 后 startLine 仍
   * 越界）也硬拒绝。调用方从返回值的 `repaired` 标记获知修正。
   * 默认 false（严格，拒一切不符）。
   */
  repair?: boolean;
}

/**
 * 重验全部 evidenceRefs。全部通过返回数组；任一失败抛 EvidenceGateError
 * （消息包含全部失败原因，ref 为首个失败项），不写任何状态。
 */
export async function verifyEvidenceRefs(
  rootDir: string,
  refs: EvidenceRef[],
  options: VerifyEvidenceOptions = {},
): Promise<EvidenceVerification[]> {
  const repair = options.repair ?? false;
  const results: EvidenceVerification[] = [];
  const failures: string[] = [];
  let firstFailureRef: EvidenceRef | undefined;

  const fail = (ref: EvidenceRef, reason: string): void => {
    results.push({
      path: ref.path,
      declaredSha256: ref.sha256,
      ok: false,
      reason,
    });
    failures.push(reason);
    firstFailureRef ??= ref;
  };

  for (const ref of refs) {
    let file: EvidenceFile;
    try {
      file = await readEvidenceFile(rootDir, ref.path);
    } catch (err) {
      const message = (err as Error).message;
      const reason = /escapes workspace root|absolute|traversal|empty/.test(message)
        ? message
        : `cannot read ${ref.path}: ${message}`;
      fail(ref, reason);
      continue;
    }

    // 行区间逻辑先于哈希：坏区间不该被哈希不匹配掩盖（两轮往返 → 一轮）。
    if (
      !Number.isInteger(ref.startLine) ||
      !Number.isInteger(ref.endLine) ||
      ref.startLine < 1 ||
      ref.startLine > ref.endLine
    ) {
      fail(ref, `invalid line range for ${file.relPath}`);
      continue;
    }
    let repaired = false;
    if (ref.endLine > file.lineCount) {
      if (repair) {
        ref.endLine = file.lineCount;
        repaired = true;
      } else {
        fail(
          ref,
          `endLine ${ref.endLine} exceeds file lines ${file.lineCount} for ${file.relPath}`,
        );
        continue;
      }
    }
    if (ref.startLine > file.lineCount) {
      fail(
        ref,
        `startLine ${ref.startLine} exceeds file lines ${file.lineCount} for ${file.relPath}`,
      );
      continue;
    }

    // 哈希比对：整文件（旧口径）或行区间（v0.4.1）任一命中即通过。
    const mode = matchDeclaredHash(
      ref.sha256 ?? "",
      file,
      ref.startLine,
      ref.endLine,
    );
    if (!mode) {
      const declared = ref.sha256 ?? "";
      const rangeHash = rangeSha256(file.text, ref.startLine, ref.endLine);
      if (repair && isTruncatedPrefixOf(declared, rangeHash)) {
        ref.sha256 = rangeHash;
        repaired = true;
      } else if (repair && isTruncatedPrefixOf(declared, file.fileSha256)) {
        ref.sha256 = file.fileSha256;
        repaired = true;
      } else {
        fail(
          ref,
          `sha256 mismatch for ${file.relPath}: declared ${declared}, ` +
            `actual file ${file.fileSha256}, range ${rangeHash}`,
        );
        continue;
      }
    }
    results.push({
      path: file.relPath,
      declaredSha256: ref.sha256,
      actualSha256: file.fileSha256,
      actualLines: file.lineCount,
      repaired: repaired || undefined,
      mode: mode ?? "range",
      ok: true,
    });
  }

  if (failures.length > 0) {
    throw new EvidenceGateError(failures.join("; "), firstFailureRef);
  }
  return results;
}
