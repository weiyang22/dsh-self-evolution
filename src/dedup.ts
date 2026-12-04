/**
 * 事实去重（v0.3）— 写入前与现有 facts 做词面相似度比对。
 *
 * 解决的缺陷：同一结论换措辞反复入库，导致——
 *  1. BM25 的 IDF 被稀释（重复词在语料中普遍化，区分度下降）；
 *  2. 注入预算被重复事实浪费（同一结论占多个 token 名额）；
 *  3. G2 探针任务重复（同一 subject 生成多个等价探针）。
 *
 * 相似度用 Jaccard（subject + statement + tags 的 token 集合）：
 * 简单、可复现、对「同结论换措辞」足够敏感。阈值默认 0.85——
 * 精确重复 = 1.0 必然拦截；轻度改写（≈0.5-0.7）不误伤。
 */
import type { EvolutionFact } from "./types.js";
import { tokenize } from "./recall.js";

export interface DedupCandidate {
  subject: string;
  statement: string;
}

export interface DedupResult {
  duplicate: boolean;
  /** 最相似的已有事实（duplicate = true 时存在）。 */
  existing?: EvolutionFact;
  /** 与该事实的 Jaccard 相似度（0-1）。 */
  similarity?: number;
  /**
   * v0.4.3 · 极性冲突：与已有事实词面高度相似但否定标记相反（如「必须
   * 附证据」vs「不需要附证据」）。此时**不应拒绝**——这是结论修正，调用方
   * 应带 `supersedes: [existing.factId]` 入库，让新结论取代旧结论。
   */
  polarityConflict?: boolean;
}

/**
 * 否定标记（极性启发式）：只收「否定义务/存在」的多字标记 + 英文单词，
 * 避免单字「别/无/未」在「区别/级别/无缝」里的误报。
 * 已知局限：工具名级矛盾（pnpm vs npm）检测不到——那需要语义理解，
 * 属软规则范畴。
 */
// 「要不要」是疑问（"whether"）不是否定——用负向后行断言排除。
// 「不能」保留（cannot 在英文侧也是  边界问题，中文无此歧义）。
const NEGATION_RE =
  /(不需要|不应|不必|无需|(?<!要)不要|不能|禁止|拒绝|不得|切勿|并非|不是|\bnot\b|\bnever\b|don't|doesn't|must not|no need|without)/i;

function hasNegation(text: string): boolean {
  return NEGATION_RE.test(text);
}

function factTokens(text: string): Set<string> {
  return new Set(tokenize(text));
}

/**
 * v0.4.2 · token 集合记忆化（按 contentHash）：evolution_record 每次写入
 * 都对整个语料重新分词（3200 条 ≈ 21ms/次）。facts 一旦写入不可变
 * （contentHash 覆盖 subject+statement），按 contentHash 缓存即安全；
 * 超出上限整体清空（防御异常膨胀）。
 */
const TOKEN_CACHE_CAP = 20_000;

/**
 * 极性冲突的相似度下限：低于判重阈值（0.85）但高于无关对。
 * 冲突分支的动作是 supersedes（可恢复），不是拒绝。
 */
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

/**
 * 相似度 = max(Jaccard, containment)。
 * - Jaccard（并集）：长文本主导，防误杀；
 * - containment（交集 / 较短边）：短文本主导，防漏杀——Jaccard 对
 *   「5-token 换 1 token」只有 0.667（拦不住），containment 是 0.75+。
 */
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

/**
 * 在 existing 中找与 candidate 最相似的事实。
 * 相似度 ≥ threshold → duplicate = true（调用方拒绝入库并指向已有事实）。
 *
 * 相似度只算 **subject + statement**——tags 是 agent 自由填写的无验证
 * 字段，参与相似度等于给了一个「加几个 tag 就把精确重复洗成非重复」
 * 的免费绕过杠杆。
 */
export function findDuplicate(
  candidate: DedupCandidate,
  existing: EvolutionFact[],
  threshold = 0.85,
): DedupResult {
  const candTokens = factTokens(`${candidate.subject} ${candidate.statement}`);
  let best: { fact: EvolutionFact; sim: number } | undefined;
  for (const fact of existing) {
    // 跳过墓碑副本（forget 写入的 [tombstoned] 标记）——它们不该再拦截
    // 新记录（agent 修正已遗忘结论的合法路径）。
    if (fact.statement.startsWith("[tombstoned]")) continue;
    const tokens = factTokensCached(fact);
    const sim = similarity(candTokens, tokens);
    if (!best || sim > best.sim) best = { fact, sim };
  }
  if (best === undefined) return { duplicate: false };
  const polarityConflict =
    hasNegation(candidate.statement) !== hasNegation(best.fact.statement);
  if (best.sim >= threshold) {
    // 相似度达标：同极性 = 重复（拒绝）；反极性 = 结论修正（取代）。
    return {
      duplicate: true,
      existing: best.fact,
      similarity: best.sim,
      polarityConflict,
    };
  }
  // v0.4.3 · 极性冲突的独立门槛（0.7 < sim < threshold）：矛盾对（如
  // 「必须有完整调用链证据」vs「不需要有…」= 0.815）落在判重阈值之下，
  // 旧实现直接放行 → 矛盾共存且都注入。冲突时动作是"取代"而非"拒绝"，
  // 误判代价低（旧事实仍在 store，只是退出召回），故门槛可以更低。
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
