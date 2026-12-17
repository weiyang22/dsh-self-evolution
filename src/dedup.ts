/**
 * 事实去重（v0.3 + v2.4.2 条件从句感知的极性冲突防护）。
 *
 * v2.4.2 修复：旧实现用全局 NEGATION_RE 判定整句极性，导致含否定条件的互补规则
 * （如「如果缓存未就绪，则回退 DB」vs「如果缓存已就绪，则读缓存」）被误判为极性冲突
 * 并自动 supersedes。现在剥离前置条件从句后再检查主句否定极性。
 */
import type { EvolutionFact } from "./types.js";
import { tokenize } from "./recall.js";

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

const NEGATION_RE =
  /(不需要|不应|不必|无需|(?<!要)不要|不能|禁止|不可|不得|\b(?:never|not|don't|do not|must not|should not|cannot|can't|avoid|forbid)\b)/i;

/** 剥离前置条件从句（如 `if ... ,` / `when ... ,` / `如果...，` / `当...，`），只对主结论做极性判断。 */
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

function hasNegation(statement: string): boolean {
  return NEGATION_RE.test(stripConditionalClause(statement));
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

  if (best === undefined) return { duplicate: false };

  const polarityConflict =
    hasNegation(candidate.statement) !== hasNegation(best.fact.statement);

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

  return { duplicate: false };
}
