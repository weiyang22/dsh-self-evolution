/**
 * v2.5.2 · 条件感知 + 净极性奇偶性冲突分析器。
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
  [/\ballow[s|ed]?\b|允许/i, /\b(?:deny|denied|forbid|forbidden|block[ed]?)\b|禁止|拒绝/i],
  [/\btrue\b/i, /\bfalse\b/i],
  [/\balways\b|始终|总是/i, /\bnever\b|从不|绝不/i],
];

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
  }

  if (Boolean(a.condition) !== Boolean(b.condition)) {
    return {
      polarityConflict: false,
      complementaryConditional: true,
      reason: "conditional refinement vs unconditional rule (preserve both)",
    };
  }

  const parityA = netNegativeParity(a.conclusion);
  const parityB = netNegativeParity(b.conclusion);
  if (parityA !== parityB) {
    return {
      polarityConflict: true,
      complementaryConditional: false,
      reason: "conclusion net polarity flipped",
    };
  }

  if (
    hasExclusiveAntonymFlip(a.conclusion, b.conclusion) &&
    countNegationTokens(a.conclusion) === 0 &&
    countNegationTokens(b.conclusion) === 0
  ) {
    return {
      polarityConflict: true,
      complementaryConditional: false,
      reason: "conclusion exclusive antonym flipped",
    };
  }

  return {
    polarityConflict: false,
    complementaryConditional: false,
    reason: "same net polarity",
  };
}
