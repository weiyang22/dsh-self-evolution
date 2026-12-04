/**
 * BM25 recall — keyword-based memory search.
 *
 * Why BM25 and not embeddings: this plugin has no embedder dependency (zero
 * network at boot). BM25 over `subject + statement + tags + content` is
 * sufficient for the dev 0.1 horizon, and dsh-mneme already demonstrates the
 * same fallback path. Tokenization is Unicode-aware (CJK chars split by
 * bigram fallback). When the project upgrades to an embedder, swap this
 * implementation behind the same `Recall` interface.
 */
import { DEFAULT_EXPERIMENT_ID } from "./types.js";
import type { EvolutionFact, EvolutionSkill } from "./types.js";

/** Tokenization: lower-case, split on non-word, keep CJK unigrams. */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  // Latin / digit tokens
  const latin = text.toLowerCase().match(/[\p{L}\p{N}_]+/gu);
  if (latin) out.push(...latin);
  // CJK bigrams for Chinese / Japanese / Korean characters
  const cjk = text.match(/[\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]+/g);
  if (cjk) {
    for (const seq of cjk) {
      const chars = Array.from(seq);
      // unigrams
      for (const ch of chars) out.push(ch);
      // bigrams (skip singletons)
      if (chars.length > 1) {
        for (let i = 0; i < chars.length - 1; i++) {
          const a = chars[i];
          const b = chars[i + 1];
          if (a !== undefined && b !== undefined) {
            out.push(a + b);
          }
        }
      }
    }
  }
  return out;
}

import { isSkillVisible } from "./g2-eval.js";

export interface RecallQuery {
  /** Free-text query; tokens are extracted via {@link tokenize}. */
  query: string;
  /** Max results to return. Default 8. */
  limit?: number;
  /** Restrict to a subset. Default both facts and skills. */
  scope?: "facts" | "skills" | "all";
  /**
   * Restrict recall to a single experiment. When set, only records whose
   * `experimentId` (or the `default` fallback) matches are considered.
   * Default: no filter (global recall).
   */
  experimentId?: string;
  /**
   * Minimum BM25 score for a hit to be returned. Hits with score <= 0 are
   * always filtered regardless. Default 0 (no extra floor).
   *
   * Calibration: correlated hits score far above uncorrelated noise probes.
   * A floor around 10 filters the noise class while keeping real hits —
   * tune per-workspace, not globally.
   */
  minScore?: number;
  /**
   * Skip the isSkillVisible eval-status filter (v0.2.1)。G2 评测器必须能
   * 召回 pending-eval/tombstoned 的目标 skill 本身——否则「注入版 vs
   * 无注入版」对比中注入版永远为空，评测结构性全杀（v0.2.1 前待评测
   * 目标本身不可召回导致的误杀根因之一）。生产注入路径（buildMemorySection /
   * evolution_search）不传此选项，保持只读 verified。
   */
  includeHiddenSkills?: boolean;
}

export interface RecallHit<T> {
  record: T;
  score: number;
  /** Why this hit was returned (top contributing terms). */
  matchedTerms: string[];
}

/** BM25 parameters. Defaults are the canonical Robertson/Sparck-Jones ones. */
const K1 = 1.5;
const B = 0.75;

export class Recall {
  private facts: EvolutionFact[] = [];
  private skills: EvolutionSkill[] = [];
  private factTokenFreq: Map<string, Map<string, number>> = new Map();
  private skillTokenFreq: Map<string, Map<string, number>> = new Map();
  /** BM25 doc length = total token count (not unique-term count), per doc id. */
  private factDocLen: Map<string, number> = new Map();
  private skillDocLen: Map<string, number> = new Map();
  private factAvgLen = 0;
  private skillAvgLen = 0;
  /**
   * v0.4.2 · 倒排 postings：term → 含该词的文档 id 集合。search 只对
   * 「至少命中一个查询词」的候选文档打分（其余文档得分恒为 0，本就被
   * `score > 0` 过滤），复杂度从 O(N·Q) 打分降到 O(命中数·Q)。
   */
  private factPostings = new Map<string, Set<string>>();
  private skillPostings = new Map<string, Set<string>>();
  /** 运行中的文档长度总和：add/remove 时增量维护 avgLen，不再 O(N) 重算。 */
  private factLenSum = 0;
  private skillLenSum = 0;

  constructor(_logger?: { warn: (msg: string) => void }) {
    void _logger;
  }

  index(facts: EvolutionFact[], skills: EvolutionSkill[]): void {
    // v0.4.1：墓碑/被取代事实不进索引——/evolution forget 与
    // supersedes_fact_id 的意义是"这条结论不再成立"，但旧实现照常索引、
    // 照常注入，等于把错误结论复制一份继续用。审计链仍保留原文。
    this.facts = visibleFacts(facts);
    this.skills = skills;
    this.factTokenFreq = new Map();
    this.skillTokenFreq = new Map();
    this.factDocLen = new Map();
    this.skillDocLen = new Map();
    this.factPostings = new Map();
    this.skillPostings = new Map();
    this.factLenSum = 0;
    this.skillLenSum = 0;
    // 只为可见文档建索引（旧实现对被过滤事实也建了 tokenFreq，白占内存）。
    for (const f of this.facts) this.indexFactTokens(f.factId, this.factText(f), true);
    for (const sk of this.skills) this.indexSkillTokens(sk.skillId, this.skillText(sk));
  }

  /** 为单个 fact 建/换 token 倒排与文档长度（upsert 语义）。 */
  private indexFactTokens(factId: string, text: string, visible: boolean): void {
    void visible;
    const tokens = tokenize(text);
    const tf = this.tf(tokens);
    this.removeFromPostings(this.factPostings, factId, this.factTokenFreq.get(factId));
    for (const term of tf.keys()) {
      let set = this.factPostings.get(term);
      if (set === undefined) {
        set = new Set<string>();
        this.factPostings.set(term, set);
      }
      set.add(factId);
    }
    const prevLen = this.factDocLen.get(factId);
    if (prevLen !== undefined) this.factLenSum -= prevLen;
    this.factTokenFreq.set(factId, tf);
    const len = Math.max(1, tokens.length);
    this.factDocLen.set(factId, len);
    this.factLenSum += len;
    this.factAvgLen = this.factDocLen.size > 0 ? this.factLenSum / this.factDocLen.size : 1;
  }

  private indexSkillTokens(skillId: string, text: string): void {
    const tokens = tokenize(text);
    const tf = this.tf(tokens);
    this.removeFromPostings(this.skillPostings, skillId, this.skillTokenFreq.get(skillId));
    for (const term of tf.keys()) {
      let set = this.skillPostings.get(term);
      if (set === undefined) {
        set = new Set<string>();
        this.skillPostings.set(term, set);
      }
      set.add(skillId);
    }
    const prevLen = this.skillDocLen.get(skillId);
    if (prevLen !== undefined) this.skillLenSum -= prevLen;
    this.skillTokenFreq.set(skillId, tf);
    const len = Math.max(1, tokens.length);
    this.skillDocLen.set(skillId, len);
    this.skillLenSum += len;
    this.skillAvgLen = this.skillDocLen.size > 0 ? this.skillLenSum / this.skillDocLen.size : 1;
  }

  private removeFromPostings(
    postings: Map<string, Set<string>>,
    id: string,
    tf: Map<string, number> | undefined,
  ): void {
    if (tf === undefined) return;
    for (const term of tf.keys()) {
      const set = postings.get(term);
      if (set === undefined) continue;
      set.delete(id);
      if (set.size === 0) postings.delete(term);
    }
  }

  /**
   * 增量加入或更新单个 fact（v0.3）：O(单文档长度)，替代写入后的全量
   * reindex（O(全语料)）。BM25 的 df 在 search 时按当前语料现算，所以
   * 增量维护 tokenFreq/docLen/avgLen 即可保持打分一致。
   */
  addFact(fact: EvolutionFact): void {
    const idx = this.facts.findIndex((f) => f.factId === fact.factId);
    if (idx >= 0) this.facts[idx] = fact;
    else this.facts.push(fact);
    // upsert 后重新过滤：新事实可能取代了已有事实（supersedes），或本身
    // 是墓碑副本——两种都不应留在召回索引里。
    this.facts = visibleFacts(this.facts);
    // v0.4.3 fix：被取代/被过滤的事实的统计（postings/tokenFreq/docLen）
    // 也要清掉——否则它们的文档长度继续计入 avgLen，BM25 长度归一化
    // 随 supersede 次数漂移，且倒排里留幽灵条目。
    const visibleIds = new Set(this.facts.map((f) => f.factId));
    for (const id of [...this.factDocLen.keys()]) {
      if (!visibleIds.has(id)) {
        this.removeFromPostings(this.factPostings, id, this.factTokenFreq.get(id));
        const prevLen = this.factDocLen.get(id);
        if (prevLen !== undefined) this.factLenSum -= prevLen;
        this.factTokenFreq.delete(id);
        this.factDocLen.delete(id);
      }
    }
    this.factAvgLen = this.factDocLen.size > 0 ? this.factLenSum / this.factDocLen.size : 1;
    if (this.facts.some((f) => f.factId === fact.factId)) {
      this.indexFactTokens(fact.factId, this.factText(fact), true);
    } else {
      // 该事实被过滤（墓碑/被取代）——清理它的倒排与统计。
      this.removeFromPostings(this.factPostings, fact.factId, this.factTokenFreq.get(fact.factId));
      const prevLen = this.factDocLen.get(fact.factId);
      if (prevLen !== undefined) this.factLenSum -= prevLen;
      this.factTokenFreq.delete(fact.factId);
      this.factDocLen.delete(fact.factId);
      this.factAvgLen = this.factDocLen.size > 0 ? this.factLenSum / this.factDocLen.size : 1;
    }
  }

  /** 从索引移除单个 fact（id 不存在时静默）。 */
  removeFact(factId: string): void {
    this.facts = this.facts.filter((f) => f.factId !== factId);
    this.removeFromPostings(this.factPostings, factId, this.factTokenFreq.get(factId));
    const prevLen = this.factDocLen.get(factId);
    if (prevLen !== undefined) this.factLenSum -= prevLen;
    this.factTokenFreq.delete(factId);
    this.factDocLen.delete(factId);
    this.factAvgLen = this.factDocLen.size > 0 ? this.factLenSum / this.factDocLen.size : 1;
  }

  /** 增量加入或更新单个 skill（upsert：同 id 覆盖，G2 翻转状态用）。 */
  addSkill(skill: EvolutionSkill): void {
    const idx = this.skills.findIndex((s) => s.skillId === skill.skillId);
    if (idx >= 0) this.skills[idx] = skill;
    else this.skills.push(skill);
    this.indexSkillTokens(skill.skillId, this.skillText(skill));
  }

  /** 从索引移除单个 skill（id 不存在时静默）。 */
  removeSkill(skillId: string): void {
    this.skills = this.skills.filter((s) => s.skillId !== skillId);
    this.removeFromPostings(this.skillPostings, skillId, this.skillTokenFreq.get(skillId));
    const prevLen = this.skillDocLen.get(skillId);
    if (prevLen !== undefined) this.skillLenSum -= prevLen;
    this.skillTokenFreq.delete(skillId);
    this.skillDocLen.delete(skillId);
    this.skillAvgLen = this.skillDocLen.size > 0 ? this.skillLenSum / this.skillDocLen.size : 1;
  }

  search(q: RecallQuery): {
    facts: RecallHit<EvolutionFact>[];
    skills: RecallHit<EvolutionSkill>[];
  } {
    const terms = tokenize(q.query);
    if (!terms.length) return { facts: [], skills: [] };
    const limit = q.limit ?? 8;
    const scope = q.scope ?? "all";
    const experimentId = q.experimentId;

    // Experiment isolation: when an experimentId is requested, only records
    // belonging to that experiment (or the `default` fallback) are scored.
    const matchExp = (exp: string | undefined) =>
      experimentId === undefined ||
      (exp ?? DEFAULT_EXPERIMENT_ID) === experimentId;

    const scopedFacts = experimentId === undefined
      ? this.facts
      : this.facts.filter((f) => matchExp(f.experimentId));
    const scopedSkills = (experimentId === undefined
      ? this.skills
      : this.skills.filter((s) => matchExp(s.experimentId))).filter((s) =>
      q.includeHiddenSkills || isSkillVisible(s.evalStatus),
    );

    const docCount = scopedFacts.length + scopedSkills.length;
    if (docCount === 0) return { facts: [], skills: [] };

    // v0.4.2 · 倒排候选集：只对「至少命中一个查询词」的文档打分。
    // 未命中文档的 BM25 得分恒为 0，本就被 `score > max(0, minScore)` 过滤，
    // 候选集打分与全量打分结果完全一致；df 由 postings ∩ scope 集合算出
    // （与逐 tf 扫描同值）。复杂度 O(查询词数 × 命中数)。
    const uniqueTerms = [...new Set(terms)];
    const scopedFactIds = new Set(scopedFacts.map((f) => f.factId));
    const scopedSkillIds = new Set(scopedSkills.map((s) => s.skillId));
    const dfMap = new Map<string, number>();
    for (const term of uniqueTerms) {
      let n = 0;
      if (scope !== "skills") {
        const postings = this.factPostings.get(term);
        if (postings !== undefined) {
          for (const id of postings) if (scopedFactIds.has(id)) n++;
        }
      }
      if (scope !== "facts") {
        const postings = this.skillPostings.get(term);
        if (postings !== undefined) {
          for (const id of postings) if (scopedSkillIds.has(id)) n++;
        }
      }
      dfMap.set(term, n);
    }
    const df = (term: string): number => dfMap.get(term) ?? 0;

    const factCandidates = scope === "skills"
      ? []
      : candidateIds(uniqueTerms, this.factPostings, scopedFactIds);
    const skillCandidates = scope === "facts"
      ? []
      : candidateIds(uniqueTerms, this.skillPostings, scopedSkillIds);

    // idf 每词一次（旧实现每文档×词一次 Math.log）。
    const N = Math.max(1, docCount);
    const idfMap = new Map<string, number>();
    for (const term of uniqueTerms) {
      const dfv = df(term);
      idfMap.set(
        term,
        Math.log(1 + (N - dfv + 0.5) / (dfv + 0.5)),
      );
    }
    const idfOf = (term: string): number => idfMap.get(term) ?? 0;
    const factById = new Map(this.facts.map((f) => [f.factId, f]));
    const skillById = new Map(this.skills.map((s) => [s.skillId, s]));
    const normDenom = (docLen: number, avgLen: number): number =>
      K1 * (1 - B + B * (docLen / Math.max(1, avgLen)));

    // v0.4.2：打分与 matchedTerms 用唯一词——旧实现迭代原始 terms 数组，
    // 长 CJK 种子（重复句式）里重复词占 95%+，是纯浪费；重复计权（qtf）
    // 本就是查询构造的伪影而非特性。
    const factScores: RecallHit<EvolutionFact>[] = factCandidates.map((id) => {
      const tf = this.factTokenFreq.get(id) ?? new Map<string, number>();
      return {
        record: factById.get(id)!,
        score: this.bm25(
          tf,
          uniqueTerms,
          normDenom(this.factDocLen.get(id) ?? 1, this.factAvgLen),
          idfOf,
        ),
        matchedTerms: this.matchingTerms(tf, uniqueTerms),
      };
    });

    const skillScores: RecallHit<EvolutionSkill>[] = skillCandidates.map((id) => {
      const tf = this.skillTokenFreq.get(id) ?? new Map<string, number>();
      return {
        record: skillById.get(id)!,
        score: this.bm25(
          tf,
          uniqueTerms,
          normDenom(this.skillDocLen.get(id) ?? 1, this.skillAvgLen),
          idfOf,
        ),
        matchedTerms: this.matchingTerms(tf, uniqueTerms),
      };
    });

    return {
      facts: factScores
        .filter((h) => h.score > Math.max(0, q.minScore ?? 0))
        .sort((a, b) => b.score - a.score)
        .slice(0, limit),
      skills: skillScores
        .filter((h) => h.score > Math.max(0, q.minScore ?? 0))
        .sort((a, b) => b.score - a.score)
        .slice(0, limit),
    };
  }

  /**
   * Render search results into a compact, model-facing text block. Returned
   * shape matches the DSH Evidence Ledger aesthetic: each line is
   * `kind | hash8 | subject` plus a one-line statement.
   */
  render(hits: {
    facts: RecallHit<EvolutionFact>[];
    skills: RecallHit<EvolutionSkill>[];
  }): string {
    const lines: string[] = [];
    for (const h of hits.facts) {
      lines.push(
        `fact    | ${h.record.contentHash.slice(7, 15)} | ${truncate(h.record.subject, 60)} | ${truncate(h.record.statement, 80)}`,
      );
    }
    for (const h of hits.skills) {
      lines.push(
        `skill   | ${h.record.contentHash.slice(7, 15)} | ${truncate(h.record.name, 60)} | ${truncate(h.record.description, 80)}`,
      );
    }
    return lines.join("\n");
  }

  // ─── internals ──────────────────────────────────────────────────────

  private factText(f: EvolutionFact): string {
    return [f.subject, f.statement, (f.tags ?? []).join(" "), f.source].join(" ");
  }
  private skillText(s: EvolutionSkill): string {
    return [s.name, s.description, s.content].join(" ");
  }

  private tf(tokens: readonly string[]): Map<string, number> {
    const m = new Map<string, number>();
    for (const t of tokens) m.set(t, (m.get(t) ?? 0) + 1);
    return m;
  }

  /**
   * v0.4.2：idf 与文档长度归一化分母对（文档×词）对是不变量，提到循环外
   * 由调用方传入——旧实现每对重算 Math.log 与除法（524 文档 × 73 词 ≈
   * 38k 次 Math.log/轮）。计算顺序不变，分数位等价。
   */
  private bm25(
    docTf: Map<string, number>,
    queryTerms: string[],
    docNormDenom: number,
    idfOf: (t: string) => number,
  ): number {
    let s = 0;
    for (const term of queryTerms) {
      const tfv = docTf.get(term) ?? 0;
      if (tfv === 0) continue;
      const norm = (tfv * (K1 + 1)) / (tfv + docNormDenom);
      s += idfOf(term) * norm;
    }
    return s;
  }

  private matchingTerms(
    docTf: Map<string, number>,
    queryTerms: string[],
  ): string[] {
    const out: string[] = [];
    for (const t of queryTerms) if (docTf.has(t)) out.push(t);
    return out;
  }
}

/**
 * 倒排候选集：查询词 postings 的并集 ∩ scope。去重且保持确定性顺序
 * （按首次命中词的 postings 迭代序）。
 */
function candidateIds(
  uniqueTerms: readonly string[],
  postings: Map<string, Set<string>>,
  scopeIds: Set<string>,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const term of uniqueTerms) {
    const set = postings.get(term);
    if (set === undefined) continue;
    for (const id of set) {
      if (scopeIds.has(id) && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
  }
  return out;
}

/**
 * v0.4.1 · 召回可见性过滤：被取代（某事实的 supersedes 指向它）与墓碑
 * 副本（forget 写入的 `[tombstoned] …`）不进 BM25 索引，因此不会被注入
 * 或 search 返回。dedup 也用同一集合跳过（见 tools.ts）。
 */
export function visibleFacts(facts: EvolutionFact[]): EvolutionFact[] {
  const superseded = new Set<string>();
  for (const f of facts) {
    for (const id of f.supersedes ?? []) superseded.add(id);
  }
  return facts.filter(
    (f) =>
      !superseded.has(f.factId) && !f.statement.startsWith("[tombstoned]"),
  );
}

function truncate(s: string, n: number): string {
  if (s.length <= n) return s;
  return s.slice(0, n - 1) + "…";
}