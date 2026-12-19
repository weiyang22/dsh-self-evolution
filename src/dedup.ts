/**
 * 事实去重（v2.5.2：委托条件感知 + 净极性奇偶性冲突分析器，保留 stripConditionalClause 兼容导出）。
 */
import type { EvolutionFact } from "./types.js";
import { tokenize } from "./recall.js";
import { analyzePolarityConflict } from "./dedup-polarity.js";

export interface DedupCandidate {
  subject: string;
  statement: string;
}

export interface DedupResult {
  duplicate: boolean;
  existing?: EvolutionFact;
  similarity?: number;
  polarityConflict?: boolean;
}

export function stripConditionalClause(statement: string): string {
  const trimmed = statement.trim();
  const zhCond = /^(?:如果|若|当|倘若|一旦)[^，,;；。！？!?]{1,60}[，,;；]\s*/;
  if (zhCond.test(trimmed)) {
    return trimmed.replace(zhCond, "");
  }
  const enCond = /^(?:if|when|whenever|unless)\s+[^,;.!?]{1,80},\s*/i;
  if (enCond.test(trimmed)) {
    return trimmed.replace(enCond, "");
  }
  return trimmed;
}

function factTokens(text: string): Set<string> {
  return new Set(tokenize(text));
}

const TOKEN_CACHE_CAP = 20_000;
const POLARITY_SIMILARITY_FLOOR = 0.7;
const tokenCache = new Map<string, Set<string>>();

function factTokensCached(fact: EvolutionFact): Set<string> {
  const key = fact.contentHash;
  const cached = tokenCache.get(key);
  if (cached !== undefined) return cached;
  const tokens = factTokens(`${fact.subject} ${fact.statement}`);
  if (tokenCache.size > TOKEN_CACHE_CAP) tokenCache.clear();
  tokenCache.set(key, tokens);
  return tokens;
}

function similarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter += 1;
  const union = a.size + b.size - inter;
  const jaccard = inter / union;
  const containment = inter / Math.min(a.size, b.size);
  return Math.max(jaccard, containment);
}

export function findDuplicate(
  candidate: DedupCandidate,
  existing: EvolutionFact[],
  threshold = 0.85,
): DedupResult {
  const candTokens = factTokens(`${candidate.subject} ${candidate.statement}`);
  let best: { fact: EvolutionFact; sim: number } | undefined;

  for (const fact of existing) {
    if (fact.statement.startsWith("[tombstoned]")) continue;
    const tokens = factTokensCached(fact);
    const sim = similarity(candTokens, tokens);
    if (!best || sim > best.sim) best = { fact, sim };
  }

  if (best === undefined) return { duplicate: false, polarityConflict: false };

  const analysis = analyzePolarityConflict(best.fact.statement, candidate.statement);
  if (analysis.complementaryConditional) {
    return { duplicate: false, polarityConflict: analysis.polarityConflict };
  }

  const polarityConflict = analysis.polarityConflict;

  if (best.sim >= threshold) {
    return {
      duplicate: true,
      existing: best.fact,
      similarity: best.sim,
      polarityConflict,
    };
  }

  if (polarityConflict && best.sim >= POLARITY_SIMILARITY_FLOOR) {
    return {
      duplicate: true,
      existing: best.fact,
      similarity: best.sim,
      polarityConflict: true,
    };
  }

  return { duplicate: false, polarityConflict };
}
