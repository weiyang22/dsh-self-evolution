/**
 * BM25 recall — keyword-based memory search (v2.6.0 · R08 按工作区隔离替代关系 + R06 跨进程热同步).
 */
import { DEFAULT_EXPERIMENT_ID } from "./types.js";
import type { EvolutionFact, EvolutionSkill } from "./types.js";
import { isSkillVisible } from "./g2-eval.js";

/** Tokenization: lower-case, split on non-word, keep CJK unigrams + bigrams. */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  const latin = text.toLowerCase().match(/[\p{L}\p{N}_]+/gu);
  if (latin) out.push(...latin);
  const cjk = text.match(/[\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]+/g);
  if (cjk) {
    for (const seq of cjk) {
      const chars = Array.from(seq);
      for (const ch of chars) out.push(ch);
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

export interface RecallQuery {
  query: string;
  limit?: number;
  scope?: "facts" | "skills" | "all";
  experimentId?: string;
  minScore?: number;
  includeHiddenSkills?: boolean;
}

export interface RecallHit<T> {
  record: T;
  score: number;
  matchedTerms: string[];
}

const K1 = 1.5;
const B = 0.75;

export class Recall {
  private facts: EvolutionFact[] = [];
  private skills: EvolutionSkill[] = [];
  private factTokenFreq: Map<string, Map<string, number>> = new Map();
  private skillTokenFreq: Map<string, Map<string, number>> = new Map();
  private factDocLen: Map<string, number> = new Map();
  private skillDocLen: Map<string, number> = new Map();
  private factAvgLen = 0;
  private skillAvgLen = 0;
  private factPostings = new Map<string, Set<string>>();
  private skillPostings = new Map<string, Set<string>>();
  private factLenSum = 0;
  private skillLenSum = 0;
  private syncedRevision: string | undefined;

  constructor(_logger?: { warn: (msg: string) => void }) {
    void _logger;
  }

  /** R06：记录当前索引对应的存储版本号，供 syncRecallWithStore 判断是否需要跨进程刷新。 */
  getSyncedRevision(): string | undefined {
    return this.syncedRevision;
  }

  setSyncedRevision(rev: string | undefined): void {
    this.syncedRevision = rev;
  }

  index(facts: EvolutionFact[], skills: EvolutionSkill[]): void {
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
    for (const f of this.facts) this.indexFactTokens(f.factId, this.factText(f), true);
    for (const sk of this.skills) this.indexSkillTokens(sk.skillId, this.skillText(sk));
  }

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

  addFact(fact: EvolutionFact): void {
    const idx = this.facts.findIndex((f) => f.factId === fact.factId);
    if (idx >= 0) this.facts[idx] = fact;
    else this.facts.push(fact);
    this.facts = visibleFacts(this.facts);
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
      this.removeFromPostings(this.factPostings, fact.factId, this.factTokenFreq.get(fact.factId));
      const prevLen = this.factDocLen.get(fact.factId);
      if (prevLen !== undefined) this.factLenSum -= prevLen;
      this.factTokenFreq.delete(fact.factId);
      this.factDocLen.delete(fact.factId);
      this.factAvgLen = this.factDocLen.size > 0 ? this.factLenSum / this.factDocLen.size : 1;
    }
  }

  removeFact(factId: string): void {
    this.facts = this.facts.filter((f) => f.factId !== factId);
    this.removeFromPostings(this.factPostings, factId, this.factTokenFreq.get(factId));
    const prevLen = this.factDocLen.get(factId);
    if (prevLen !== undefined) this.factLenSum -= prevLen;
    this.factTokenFreq.delete(factId);
    this.factDocLen.delete(factId);
    this.factAvgLen = this.factDocLen.size > 0 ? this.factLenSum / this.factDocLen.size : 1;
  }

  addSkill(skill: EvolutionSkill): void {
    const idx = this.skills.findIndex((s) => s.skillId === skill.skillId);
    if (idx >= 0) this.skills[idx] = skill;
    else this.skills.push(skill);
    this.indexSkillTokens(skill.skillId, this.skillText(skill));
  }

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

    const matchExp = (exp: string | undefined) =>
      experimentId === undefined || (exp ?? DEFAULT_EXPERIMENT_ID) === experimentId;

    const scopedFacts =
      experimentId === undefined
        ? this.facts
        : this.facts.filter((f) => matchExp(f.experimentId));
    const scopedSkills = (
      experimentId === undefined
        ? this.skills
        : this.skills.filter((s) => matchExp(s.experimentId))
    ).filter((s) => q.includeHiddenSkills || isSkillVisible(s.evalStatus));

    const docCount = scopedFacts.length + scopedSkills.length;
    if (docCount === 0) return { facts: [], skills: [] };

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

    const factCandidates =
      scope === "skills" ? [] : candidateIds(uniqueTerms, this.factPostings, scopedFactIds);
    const skillCandidates =
      scope === "facts" ? [] : candidateIds(uniqueTerms, this.skillPostings, scopedSkillIds);

    const N = Math.max(1, docCount);
    const idfMap = new Map<string, number>();
    for (const term of uniqueTerms) {
      const dfv = df(term);
      idfMap.set(term, Math.log(1 + (N - dfv + 0.5) / (dfv + 0.5)));
    }
    const idfOf = (term: string): number => idfMap.get(term) ?? 0;
    const factById = new Map(this.facts.map((f) => [f.factId, f]));
    const skillById = new Map(this.skills.map((s) => [s.skillId, s]));
    const normDenom = (docLen: number, avgLen: number): number =>
      K1 * (1 - B + B * (docLen / Math.max(1, avgLen)));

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

  render(hits: {
    facts: RecallHit<EvolutionFact>[];
    skills: RecallHit<EvolutionSkill>[];
  }): string {
    const lines: string[] = [];
    for (const h of hits.facts) {
      lines.push(
        `fact | ${h.record.contentHash.slice(7, 15)} | ${truncate(h.record.subject, 60)} | ${truncate(h.record.statement, 80)}`,
      );
    }
    for (const h of hits.skills) {
      lines.push(
        `skill | ${h.record.contentHash.slice(7, 15)} | ${truncate(h.record.name, 60)} | ${truncate(h.record.description, 80)}`,
      );
    }
    return lines.join("\n");
  }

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

  private matchingTerms(docTf: Map<string, number>, queryTerms: string[]): string[] {
    const out: string[] = [];
    for (const t of queryTerms) if (docTf.has(t)) out.push(t);
    return out;
  }
}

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
 * v2.6.0 (R08) · 按工作区隔离计算可见事实：
 * A 工作区记录中的 supersedes 绝不可能隐藏 B 工作区的事实，
 * 即使历史脏数据中存在跨工作区 supersedes 引用也完全免疫。
 */
export function visibleFacts(facts: EvolutionFact[]): EvolutionFact[] {
  const supersededByScope = new Map<string, Set<string>>();
  for (const f of facts) {
    const scope = f.experimentId ?? DEFAULT_EXPERIMENT_ID;
    let set = supersededByScope.get(scope);
    if (set === undefined) {
      set = new Set<string>();
      supersededByScope.set(scope, set);
    }
    for (const id of f.supersedes ?? []) set.add(id);
  }
  return facts.filter((f) => {
    const scope = f.experimentId ?? DEFAULT_EXPERIMENT_ID;
    const superseded = supersededByScope.get(scope);
    return !(superseded?.has(f.factId)) && !f.statement.startsWith("[tombstoned]");
  });
}

/**
 * R06 · 跨进程热同步：对比 store 最新版本号，仅在有外部写入时重建 Recall 索引。
 */
export async function syncRecallWithStore(
  recall: Recall,
  store: {
    getRevision?: () => Promise<string>;
    listFacts: (options: { limit: number }) => Promise<EvolutionFact[]>;
    listSkills: (options: { limit: number }) => Promise<EvolutionSkill[]>;
  },
): Promise<boolean> {
  if (typeof store.getRevision !== "function") return false;
  const rev = await store.getRevision();
  if (recall.getSyncedRevision() === rev) return false;
  const [facts, skills] = await Promise.all([
    store.listFacts({ limit: 0 }),
    store.listSkills({ limit: 0 }),
  ]);
  recall.index(facts, skills);
  recall.setSyncedRevision(rev);
  return true;
}

/**
 * v2.7.1 · 全量重建 Recall 索引并同步版本号（统一 `src/index.ts` 与 `src/tools.ts` 的重复实现）。
 */
export async function reindexRecall(
  recall: Recall,
  store: {
    getRevision?: () => Promise<string>;
    listFacts: (options: { limit: number }) => Promise<EvolutionFact[]>;
    listSkills: (options: { limit: number }) => Promise<EvolutionSkill[]>;
  },
): Promise<void> {
  const [facts, skills] = await Promise.all([
    store.listFacts({ limit: 0 }),
    store.listSkills({ limit: 0 }),
  ]);
  recall.index(facts, skills);
  if (typeof store.getRevision === "function") {
    recall.setSyncedRevision(await store.getRevision());
  }
}

export function truncate(s: string, n: number): string {
  if (s.length <= n) return s;
  return s.slice(0, n - 1) + "…";
}
