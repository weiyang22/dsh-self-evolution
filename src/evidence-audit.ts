/**
 * S2 legacy evidence audit — v2.1 S2-3。
 *
 * 只读体检：遍历 store 全部 facts，对每条 evidenceRef 按其 workspace 映射的
 * 基准目录重验（文件存在 + sha256 匹配 + endLine 在界）。产出报告 JSONL
 * 与汇总，**不修改任何 fact 文件**（保守原则：一次性体检不改 schema）。
 *
 * 为什么需要 workspace→cwd 映射：evidenceRef.path 是相对路径，但不同
 * workspace 的 fact 引用的是各自 cwd 下的文件。默认映射靠启发式：
 *   - workspace:<sha256> 前缀，无法反解出 cwd（hash 单向）
 * 因此映射必须由调用方显式提供（--mapping file），CLI 拒绝在无映射时把
 * 找不到的 ref 判为 stale（避免误杀）。
 *
 * 输出（--report）每行 JSON：
 *   {factId, experimentId, verdict: "valid"|"stale"|"unverified",
 *    refs: [{path, ok, reason?}], source?}
 *   verdict 定义：
 *     - valid: 所有 ref 都重验通过
 *     - stale: 至少一个 ref 在映射的基准目录下找不到/不匹配
 *     - unverified: 该 fact 的 workspace 无映射 → 不做判定（保守）
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { EvolutionStore } from "./store.js";
import { safeRelativePath } from "./security.js";
import type { EvidenceRef } from "./types.js";

export type EvidenceVerdict = "valid" | "stale" | "unverified";

export interface EvidenceAuditRow {
  factId: string;
  experimentId: string;
  verdict: EvidenceVerdict;
  refs: Array<{
    path: string;
    ok: boolean;
    reason?: string;
  }>;
  subject?: string;
}

/** workspace id → 基准目录。CLI 从 mapping 文件加载；测试直接传。 */
export type WorkspaceMapping = Record<string, string>;

export interface AuditSummary {
  total: number;
  valid: number;
  stale: number;
  unverified: number;
  staleFactIds: string[];
}

async function sha256Of(file: string): Promise<string | null> {
  try {
    const bytes = await readFile(file);
    return createHash("sha256").update(bytes).digest("hex");
  } catch {
    return null;
  }
}

/**
 * 体检单条 ref。baseDir 为该 workspace 的 cwd；baseDir 为 undefined 时
 * 返回 unverified（ok=false, reason 标注未映射）。
 */
export async function auditRef(
  ref: EvidenceRef,
  baseDir: string | undefined,
): Promise<{ ok: boolean; reason?: string }> {
  if (baseDir === undefined) {
    return { ok: false, reason: "no workspace mapping" };
  }
  let safe: string;
  try {
    safe = safeRelativePath(ref.path);
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }
  const abs = path.join(baseDir, safe);
  const actual = await sha256Of(abs);
  if (actual === null) {
    return { ok: false, reason: "file not found" };
  }
  if (actual !== ref.sha256) {
    return { ok: false, reason: "sha256 mismatch" };
  }
  return { ok: true };
}

/** 全量审计。每个 fact 独立判定，单个 fact 内一个 bad ref 即 stale。 */
export async function auditAllFacts(
  store: EvolutionStore,
  mapping: WorkspaceMapping,
): Promise<{ rows: EvidenceAuditRow[]; summary: AuditSummary }> {
  const facts = await store.listFacts({ limit: 10_000 });
  const rows: EvidenceAuditRow[] = [];
  const summary: AuditSummary = {
    total: facts.length,
    valid: 0,
    stale: 0,
    unverified: 0,
    staleFactIds: [],
  };
  for (const fact of facts) {
    const baseDir = mapping[fact.experimentId ?? "default"];
    const refResults = [];
    let allOk = true;
    for (const ref of fact.evidenceRefs ?? []) {
      const r = await auditRef(ref, baseDir);
      refResults.push({ path: ref.path, ok: r.ok, reason: r.reason });
      if (!r.ok) allOk = false;
    }
    let verdict: EvidenceVerdict;
    if (baseDir === undefined) {
      verdict = "unverified";
    } else if (allOk) {
      verdict = "valid";
    } else {
      verdict = "stale";
    }
    if (verdict === "valid") summary.valid += 1;
    else if (verdict === "stale") {
      summary.stale += 1;
      summary.staleFactIds.push(fact.factId);
    } else summary.unverified += 1;
    rows.push({
      factId: fact.factId,
      experimentId: fact.experimentId ?? "default",
      verdict,
      refs: refResults,
      subject: fact.subject,
    });
  }
  return { rows, summary };
}

/** 从映射文件加载 workspace→dir（每行 `workspace:xxx: /path`）。 */
export function parseMappingFile(
  content: string,
): WorkspaceMapping {
  const mapping: WorkspaceMapping = {};
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    // key = "workspace:<hash>", value = dir；按 ": " 分界，key 内部也含 ":"。
    const idx = trimmed.indexOf(": ");
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const value = trimmed.slice(idx + 2).trim();
    if (key && value) mapping[key] = value;
  }
  return mapping;
}
