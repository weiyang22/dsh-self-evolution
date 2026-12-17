/**
 * G1 evidence gate — v2.1 S2 硬规则（v2.4.2：repair 模式原子化）。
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
  constructor(message: string, public readonly ref: EvidenceRef | undefined) {
    super(message);
    this.name = "EvidenceGateError";
  }
}

export interface EvidenceVerification {
  path: string;
  declaredSha256: string;
  actualSha256?: string;
  actualLines?: number;
  repaired?: boolean;
  mode?: "file" | "range";
  ok: boolean;
  reason?: string;
}

export interface VerifyEvidenceOptions {
  repair?: boolean;
}

export async function verifyEvidenceRefs(
  rootDir: string,
  refs: EvidenceRef[],
  options: VerifyEvidenceOptions = {},
): Promise<EvidenceVerification[]> {
  const repair = options.repair ?? false;
  const results: EvidenceVerification[] = [];
  const failures: string[] = [];
  const stagedRepairs: Array<{ ref: EvidenceRef; endLine: number; sha256: string }> = [];
  let firstFailureRef: EvidenceRef | undefined;

  const fail = (ref: EvidenceRef, reason: string): void => {
    results.push({ path: ref.path, declaredSha256: ref.sha256, ok: false, reason });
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
    if (
      !Number.isInteger(ref.startLine) ||
      !Number.isInteger(ref.endLine) ||
      ref.startLine < 1 ||
      ref.startLine > ref.endLine
    ) {
      fail(ref, `invalid line range for ${file.relPath}`);
      continue;
    }
    let effectiveEndLine = ref.endLine;
    let repaired = false;
    if (effectiveEndLine > file.lineCount) {
      if (repair) {
        effectiveEndLine = file.lineCount;
        repaired = true;
      } else {
        fail(ref, `endLine ${ref.endLine} exceeds file lines ${file.lineCount} for ${file.relPath}`);
        continue;
      }
    }
    if (ref.startLine > file.lineCount) {
      fail(ref, `startLine ${ref.startLine} exceeds file lines ${file.lineCount} for ${file.relPath}`);
      continue;
    }
    let effectiveSha = ref.sha256 ?? "";
    const mode = matchDeclaredHash(effectiveSha, file, ref.startLine, effectiveEndLine);
    if (!mode) {
      const rangeHash = rangeSha256(file.text, ref.startLine, effectiveEndLine);
      if (repair && isTruncatedPrefixOf(effectiveSha, rangeHash)) {
        effectiveSha = rangeHash;
        repaired = true;
      } else if (repair && isTruncatedPrefixOf(effectiveSha, file.fileSha256)) {
        effectiveSha = file.fileSha256;
        repaired = true;
      } else {
        fail(
          ref,
          `sha256 mismatch for ${file.relPath}: declared ${effectiveSha}, actual file ${file.fileSha256}, range ${rangeHash}`,
        );
        continue;
      }
    }
    if (repaired) stagedRepairs.push({ ref, endLine: effectiveEndLine, sha256: effectiveSha });
    results.push({
      path: file.relPath,
      declaredSha256: effectiveSha,
      actualSha256: file.fileSha256,
      actualLines: file.lineCount,
      repaired: repaired || undefined,
      mode: mode ?? "range",
      ok: true,
    });
  }
  if (failures.length > 0) throw new EvidenceGateError(failures.join("; "), firstFailureRef);
  for (const item of stagedRepairs) {
    item.ref.endLine = item.endLine;
    item.ref.sha256 = item.sha256;
  }
  return results;
}
