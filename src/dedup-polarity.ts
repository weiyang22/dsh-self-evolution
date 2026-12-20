/**
 * v2.6.0 · 场景一致校验 + 分句级极性冲突分析器（修复 R10）。
 *
 * 修复两项实测缺陷：
 * 1. 不同条件场景（如 production vs development）即便都不含否定词，也属于互补规则，
 *    不能互相覆盖；只有条件等价（或均无条件）时才比较结论极性；
 * 2. 并列多分句（如 "Use cache and enable retries" vs "Do not use cache and do not enable retries"）
 *    逐分句计算净极性，杜绝两个分句的否定词在整句奇偶性上相互抵消。
 */
export interface PolarityAnalysis {
  polarityConflict: boolean;
  complementaryConditional: boolean;
  reason: string;
}

const LEADING_COND_EN = /^(?:if|when|whenever|unless|in case)\s+([^,.;:]+)[,.;:]\s*(.+)$/i;
const TRAILING_COND_EN = /^(.+?)\s+(if|when|whenever|unless|in case)\s+(.+)$/i;
const LEADING_COND_ZH = /^(?:如果|若|当|倘若|除非|一旦)([^，。；：,;]+)[，。；：,;]\s*(.+)$/;
const TRAILING_COND_ZH = /^(.+?)(?:，|,)\s*(?:如果|若|当|除非)([^，。；：,;]+)$/;

const NEGATION_TOKEN_RE =
  /(?:\b(?:not|never|no longer|don't|do not|doesn't|didn't|cannot|can't|won't|shouldn't|should not|mustn't|must not|avoid)\b|不需要|不应|不必|无需|(?<!要)不要|不能|不可|不得|切勿|严禁|不再|没有|尚未|未曾|未能|未就绪|未开启|未启用|未配置|未设置|未安装|未通过)/gi;

const ANTONYM_PAIRS: ReadonlyArray<readonly [RegExp, RegExp]> = [
  [/\benable[ds]?\b|开启|启用/i, /\bdisable[ds]?\b|关闭|禁用/i],
  [/\ballow(?:s|ed)?\b|允许/i, /\b(?:deny|denied|forbid|forbidden|block(?:ed)?)\b|禁止|拒绝/i],
  [/\btrue\b/i, /\bfalse\b/i],
  [/\balways\b|始终|总是/i, /\bnever\b|从不|绝不/i],
];

const COND_FILLER_TOKENS = new Set([
  "in", "on", "at", "the", "a", "an", "is", "are", "was", "were", "be", "being",
  "running", "using", "mode", "env", "environment", "for", "of", "to", "with",
  "在", "处于", "运行", "环境", "模式下", "模式", "的", "时", "中",
]);

const CLAUSE_SPLIT_RE = /\s*(?:,\s*)?(?:\band\b|\bbut\b|\bwhile\b|;|；|并且|而且|且|同时|以及)\s*/i;

interface ClauseParts {
  condition?: string;
  conclusion: string;
  invertedPrefix: boolean;
}

function normalizeStatement(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, " ");
}

function splitClauses(statement: string): ClauseParts {
  const s = statement.trim();
  const leadEn = LEADING_COND_EN.exec(s);
  if (leadEn && leadEn[1] && leadEn[2]) {
    return {
      condition: leadEn[1].trim(),
      conclusion: leadEn[2].trim(),
      invertedPrefix: /^unless\b/i.test(s),
    };
  }
  const leadZh = LEADING_COND_ZH.exec(s);
  if (leadZh && leadZh[1] && leadZh[2]) {
    return {
      condition: leadZh[1].trim(),
      conclusion: leadZh[2].trim(),
      invertedPrefix: /^除非/.test(s),
    };
  }
  const trailEn = TRAILING_COND_EN.exec(s);
  if (trailEn && trailEn[1] && trailEn[2] && trailEn[3]) {
    return {
      condition: trailEn[3].trim(),
      conclusion: trailEn[1].trim(),
      invertedPrefix: /^unless$/i.test(trailEn[2]),
    };
  }
  const trailZh = TRAILING_COND_ZH.exec(s);
  if (trailZh && trailZh[1] && trailZh[2]) {
    return {
      condition: trailZh[2].trim(),
      conclusion: trailZh[1].trim(),
      invertedPrefix: s.includes("除非"),
    };
  }
  return { conclusion: s, invertedPrefix: false };
}

function countNegationTokens(text: string): number {
  const matches = text.match(NEGATION_TOKEN_RE);
  return matches ? matches.length : 0;
}

function hasExclusiveAntonymFlip(a: string, b: string): boolean {
  for (const [pos, neg] of ANTONYM_PAIRS) {
    const aPos = pos.test(a);
    const aNeg = neg.test(a);
    const bPos = pos.test(b);
    const bNeg = neg.test(b);
    if ((aPos && aNeg) || (bPos && bNeg)) continue;
    if ((aPos && bNeg) || (aNeg && bPos)) return true;
  }
  return false;
}

function netNegativeParity(text: string): boolean {
  let flips = countNegationTokens(text);
  for (const [pos, neg] of ANTONYM_PAIRS.slice(0, 3)) {
    const hasPos = pos.test(text);
    const hasNeg = neg.test(text);
    if (hasNeg && !hasPos) {
      flips += 1;
    }
  }
  return flips % 2 === 1;
}

function conditionContentTokens(cond: string): Set<string> {
  const raw = cond.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  const out = new Set<string>();
  for (const tok of raw) {
    if (!COND_FILLER_TOKENS.has(tok)) out.add(tok);
  }
  return out;
}

function areConditionsEquivalent(condA: string, condB: string): boolean {
  if (normalizeStatement(condA) === normalizeStatement(condB)) return true;
  const tokA = conditionContentTokens(condA);
  const tokB = conditionContentTokens(condB);
  if (tokA.size === 0 && tokB.size === 0) return true;
  if (tokA.size === 0 || tokB.size === 0) return false;
  let inter = 0;
  for (const t of tokA) if (tokB.has(t)) inter += 1;
  const union = tokA.size + tokB.size - inter;
  // 两个条件的实质关键词高度一致才视为同一场景（production vs development 为 0）
  return union > 0 && inter / union >= 0.8;
}

function splitCoordinatedSubclauses(text: string): string[] {
  const parts = text
    .split(CLAUSE_SPLIT_RE)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  return parts.length > 0 ? parts : [text.trim()];
}

function singleClauseFlipped(a: string, b: string): boolean {
  const parityA = netNegativeParity(a);
  const parityB = netNegativeParity(b);
  if (parityA !== parityB) return true;
  if (
    hasExclusiveAntonymFlip(a, b) &&
    countNegationTokens(a) === 0 &&
    countNegationTokens(b) === 0
  ) {
    return true;
  }
  return false;
}

function subclauseOverlap(a: string, b: string): number {
  const ta = new Set(a.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []);
  const tb = new Set(b.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []);
  if (ta.size === 0 || tb.size === 0) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter += 1;
  return inter / Math.min(ta.size, tb.size);
}

export function analyzePolarityConflict(
  existingStatement: string,
  incomingStatement: string,
): PolarityAnalysis {
  if (normalizeStatement(existingStatement) === normalizeStatement(incomingStatement)) {
    return {
      polarityConflict: false,
      complementaryConditional: false,
      reason: "identical normalized statements",
    };
  }

  const a = splitClauses(existingStatement);
  const b = splitClauses(incomingStatement);

  if (a.condition && b.condition) {
    const condNegA = netNegativeParity(a.condition) !== a.invertedPrefix;
    const condNegB = netNegativeParity(b.condition) !== b.invertedPrefix;
    const condAntonym = hasExclusiveAntonymFlip(a.condition, b.condition);
    if (condNegA !== condNegB || condAntonym) {
      return {
        polarityConflict: false,
        complementaryConditional: true,
        reason: "complementary conditional branches (opposite guard conditions)",
      };
    }
    if (!areConditionsEquivalent(a.condition, b.condition)) {
      return {
        polarityConflict: false,
        complementaryConditional: true,
        reason: "distinct guard conditions (different environments or scenarios)",
      };
    }
  }

  if (Boolean(a.condition) !== Boolean(b.condition)) {
    return {
      polarityConflict: false,
      complementaryConditional: true,
      reason: "conditional refinement vs unconditional rule (preserve both)",
    };
  }

  // 分句级比较：解决多并列分句双重否定互相抵消的问题（R10）
  const clausesA = splitCoordinatedSubclauses(a.conclusion);
  const clausesB = splitCoordinatedSubclauses(b.conclusion);
  if (clausesA.length > 1 || clausesB.length > 1) {
    let alignedPairs = 0;
    let flippedPairs = 0;
    for (const ca of clausesA) {
      let bestMatch: { cb: string; score: number } | undefined;
      for (const cb of clausesB) {
        const score = subclauseOverlap(ca, cb);
        if (!bestMatch || score > bestMatch.score) {
          bestMatch = { cb, score };
        }
      }
      if (bestMatch && bestMatch.score >= 0.45) {
        alignedPairs += 1;
        if (singleClauseFlipped(ca, bestMatch.cb)) {
          flippedPairs += 1;
        }
      }
    }
    if (alignedPairs > 0 && flippedPairs > 0) {
      return {
        polarityConflict: true,
        complementaryConditional: false,
        reason: `coordinated subclause polarity flipped (${flippedPairs}/${alignedPairs} clauses)`,
      };
    }
    if (alignedPairs > 0 && flippedPairs === 0) {
      return {
        polarityConflict: false,
        complementaryConditional: false,
        reason: "same polarity across coordinated subclauses",
      };
    }
  }

  if (singleClauseFlipped(a.conclusion, b.conclusion)) {
    return {
      polarityConflict: true,
      complementaryConditional: false,
      reason: "conclusion net polarity or exclusive antonym flipped",
    };
  }

  return {
    polarityConflict: false,
    complementaryConditional: false,
    reason: "same net polarity",
  };
}
