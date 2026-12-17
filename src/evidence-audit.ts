/**
 * S2 legacy evidence audit — v2.1 S2-3 (v2.4.2 unified with evidence-hash.ts & symbols.ts).
 */
import { matchDeclaredHash, readEvidenceFile } from "./evidence-hash.js";
import { EvolutionStore } from "./store.js";
import { describeSymbolRelocation } from "./symbols.js";
import type { EvidenceRef } from "./types.js";

export type EvidenceVerdict = "valid" | "stale" | "unverified";

export interface EvidenceAuditRow {
  factId: string;
  experimentId: string;
  verdict: EvidenceVerdict;
  refs: Array<{ path: string; ok: boolean; reason?: string }>;
  subject?: string;
}

export type WorkspaceMapping = Record<string, string>;

export interface AuditSummary {
  total: number;
  valid: number;
  stale: number;
  unverified: number;
  staleFactIds: string[];
}

export async function auditRef(
  ref: EvidenceRef,
  baseDir: string | undefined,
): Promise<{ ok: boolean; reason?: string }> {
  if (baseDir === undefined) {
    return { ok: false, reason: "no workspace mapping" };
  }
  let file;
  try {
    file = await readEvidenceFile(baseDir, ref.path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { ok: false, reason: "file not found" };
    return { ok: false, reason: (err as Error).message };
  }
  if (
    !Number.isInteger(ref.startLine) ||
    !Number.isInteger(ref.endLine) ||
    ref.startLine < 1 ||
    ref.startLine > ref.endLine ||
    ref.endLine > file.lineCount
  ) {
    return { ok: false, reason: "line range out of bounds" };
  }
  if (!matchDeclaredHash(ref.sha256 ?? "", file, ref.startLine, ref.endLine)) {
    let reason = "sha256 mismatch";
    if (ref.symbol) {
      const moved = await describeSymbolRelocation(
        file.text,
        ref.symbol,
        file.relPath,
        { startLine: ref.startLine, endLine: ref.endLine },
      );
      if (moved) reason = `sha256 mismatch; ${moved}`;
    }
    return { ok: false, reason };
  }
  return { ok: true };
}

export async function auditAllFacts(
  store: EvolutionStore,
  mapping: WorkspaceMapping,
): Promise<{ rows: EvidenceAuditRow[]; summary: AuditSummary }> {
  const facts = await store.listFacts({ limit: 0 });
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
    const refResults: Array<{ path: string; ok: boolean; reason?: string }> = [];
    let allOk = true;
    for (const ref of fact.evidenceRefs ?? []) {
      const r = await auditRef(ref, baseDir);
      refResults.push({ path: ref.path, ok: r.ok, reason: r.reason });
      if (!r.ok) allOk = false;
    }
    let verdict: EvidenceVerdict;
    if (baseDir === undefined) verdict = "unverified";
    else if (allOk) verdict = "valid";
    else verdict = "stale";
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

export function parseMappingFile(content: string): WorkspaceMapping {
  const mapping: WorkspaceMapping = {};
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf(": ");
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const value = trimmed.slice(idx + 2).trim();
    if (key && value) mapping[key] = value;
  }
  return mapping;
}
