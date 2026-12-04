/**
 * System-prompt injection — feeds evolution memory into the model context.
 *
 * Per docs/subsystems/system-prompt.md §3:
 *   `ctx.systemPrompt.context({ name, order, text })` where `text` may be a
 *   static string or a `(ctx: AssembleContext) => string` provider.
 *
 * We register a provider at order=90 (after persona at 0, before tool
 * guidance at 100–199). The provider reads the current session's last user
 * turn (when available) and emits a compact BM25-recalled memory block.
 *
 * Token-budget: capped at `maxContextTokens` (default 1000). Each hit is
 * capped at 120 chars in the rendered output.
 *
 * v0.2 changes (2026-10-19):
 *   - Budget is enforced **line by line**; a line is never cut mid-sentence.
 *     The old implementation did `rendered.slice(0, limit-1) + "…"`, which
 *     could cut a fact in half (or truncate its 8-char content hash).
 *   - Token estimation is CJK-aware. The old flat `length / 3` under-counted
 *     Chinese text by ~2x, so a "600 token" block could really be ~900.
 *   - `relativeFloor` drops hits whose score is far below the best hit. This is
 *     language-agnostic: absolute BM25 scores are not comparable across CJK and
 *     Latin workspaces.
 */
import type { EvolutionSkill } from "./types.js";
import type { Recall } from "./recall.js";
import type { StaleStatus, StalenessEntry } from "./staleness.js";

export interface InjectConfig {
  maxContextTokens: number;
  maxFacts: number;
  maxSkills: number;
  /**
   * Per-entry character cap for the rendered statement/description column
   * (v0.2.1). Default 220 — the old 120-char cap left ~60 CJK tokens per
   * entry, too little for an actionable rule.
   */
  maxEntryChars?: number;
  /** Restrict recalled memory to one experiment (experiment isolation). */
  experimentId?: string;
  /**
   * BM25 score floor for injection. 0 = off (keep legacy behavior).
   * Calibrated per-workspace; a floor around 10 filters uncorrelated noise
   * while keeping correlated hits.
   */
  minScore?: number;
  /**
   * Relative floor: keep only hits scoring at least `relativeFloor × bestScore`
   * (applied after {@link minScore}). Default 0.35. Set to 0 to disable.
   * This is the language-agnostic counterpart of `minScore`.
   */
  relativeFloor?: number;
  /**
   * P0-2（v0.2.2）· 证据过期事实的处理策略：
   *  - "annotate"（默认）：行尾追加 `[STALE: …]` 标注后照常注入；
   *  - "exclude"：过期事实直接不注入（静默丢弃，仅计数提示）；
   *  - "keep"：不标注、不过滤（旧行为）。
   * 仅当 {@link stalenessOf} 提供查询时生效。
   */
  stalePolicy?: "annotate" | "exclude" | "keep";
  /** 过期状态查询（StalenessIndex.get 的快照读取）。缺省 = 功能关闭。 */
  stalenessOf?: (factId: string) => StalenessEntry | undefined;
  /**
   * v0.4 · 证据过期 **skill** 的处理策略（源事实过期传导，见
   * staleness.ts 的 skillStalenessStatus）：
   *  - "annotate"（默认）：行尾 `[STALE: …]` 标注后照常注入；
   *  - "exclude"：源事实已过期的 skill 不注入；
   *  - "keep"：不标注不过滤（v0.3 行为）。
   */
  staleSkillPolicy?: "annotate" | "exclude" | "keep";
  /**
   * skill 过期状态查询：返回源事实中最坏的状态；undefined = 无过期源
   * 事实（不标注）。缺省 = 功能关闭。
   */
  staleSkillOf?: (skill: EvolutionSkill) => StaleStatus | undefined;
  /**
   * 注入完成回调（v0.3 效用闭环接线）：返回预算截断后**实际进入上下文**
   * 的 skill（id + content，按注入顺序）。效用归因据此做词面比对记功。
   */
  onSkillsInjected?: (skills: Array<{ skillId: string; content: string }>) => void;
  /**
   * v0.3 混合召回：recordId → 向量余弦分数（0-1）。由 turn/end 后台预计算
   * （query 向量化是异步的，注入层同步读缓存）。缺省 = 纯 BM25。
   */
  vectorBoost?: Map<string, number>;
  /** 向量分数在混合排序中的权重（0-1）。默认 0.3。 */
  embeddingWeight?: number;
}

export const DEFAULT_INJECT_CONFIG: InjectConfig = {
  maxContextTokens: 1000,
  maxFacts: 4,
  maxSkills: 2,
  maxEntryChars: 220,
  relativeFloor: 0.35,
  embeddingWeight: 0.3,
};

/** Header lines are always emitted (cheap, and they label the block). */
const HEADER: readonly string[] = [
  "## Evolution memory",
  "_Durable facts and skills recalled from earlier sessions. Treat as project memory, not as live tool output._",
  "",
];
const HEADER_COST = estimateTokens(HEADER.join("\n"));
/** Shape-only sample used to reserve budget for the "omitted" note. */
const OMITTED_NOTE_TEMPLATE = "_…(99 more recallable items omitted to fit the context budget)_";


/**
 * Conservative token estimate. CJK characters are close to 1 token each;
 * Latin text is roughly 1 token per 3.5 characters. We round up so the cap is
 * never exceeded in practice (a slight under-fill is preferable to overflow).
 */
export function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    const isCjk =
      (cp >= 0x3400 && cp <= 0x9fff) || // CJK ext A + unified
      (cp >= 0xf900 && cp <= 0xfaff) || // compatibility ideographs
      (cp >= 0x3040 && cp <= 0x30ff) || // kana
      (cp >= 0xac00 && cp <= 0xd7af); // hangul
    if (isCjk) cjk += 1;
    else other += 1;
  }
  return cjk + Math.ceil(other / 3.5);
}

export function buildMemorySection(
  recall: Recall,
  recentUserText: string,
  config: InjectConfig = DEFAULT_INJECT_CONFIG,
): string {
  if (!recentUserText.trim()) return "";
  const floor = config.relativeFloor ?? DEFAULT_INJECT_CONFIG.relativeFloor ?? 0.35;
  // Ask for a couple of extra slots per list so the relative floor can drop
  // noise without starving the block.
  const hits = recall.search({
    query: recentUserText,
    limit: Math.max(config.maxFacts, config.maxSkills) + 2,
    scope: "all",
    experimentId: config.experimentId,
    ...(config.minScore ? { minScore: config.minScore } : {}),
  });

  // v0.3 混合召回：向量余弦分数（0-1）与 BM25 分数线性融合。BM25 除以
  // 当前结果集最大值归一到 0-1（与余弦同量纲），按 embeddingWeight 加权。
  // boost 缺省 = 纯 BM25（量纲不变，v0.2.x 行为）。
  const boost = config.vectorBoost;
  const w = config.embeddingWeight ?? DEFAULT_INJECT_CONFIG.embeddingWeight ?? 0.3;
  const blend = <T extends { score: number }>(
    list: T[],
    idOf: (item: T) => string,
  ): T[] => {
    if (!boost || boost.size === 0) return list;
    // EPSILON 仅防除零——不能用 1 当下限：全结果集分数 < 1 时（弱匹配轮
    // 常见）分母被人为抬高，BM25 侧被系统性压低、向量侧相对占优。
    const max = Math.max(...list.map((h) => h.score), Number.EPSILON);
    return list.map((h) => ({
      ...h,
      score: (1 - w) * (h.score / max) + w * (boost.get(idOf(h)) ?? 0),
    }));
  };
  const blendedFacts = blend(hits.facts, (h) => h.record.factId);
  const blendedSkills = blend(hits.skills, (h) => h.record.skillId);

  // P0-2（v0.2.2）：证据已过期的事实。exclude 在截断前过滤，保证预算
  // 仍被新鲜事实填满；annotate 只在行尾加标记（标记在 truncate 之后追加，
  // 不会被 220 字符截断吃掉）。
  const stalePolicy = config.stalePolicy ?? "annotate";
  let factHits = applyRelativeFloor(blendedFacts, floor);
  if (config.stalenessOf && stalePolicy === "exclude") {
    factHits = factHits.filter(
      (h) => !isStaleStatus(config.stalenessOf!(h.record.factId)?.status),
    );
  }
  const facts = factHits.slice(0, config.maxFacts);
  // v0.4：源事实过期的 skill——exclude 在截断前过滤（预算让给新鲜 skill），
  // annotate 只在行尾加标记（截断之后追加，不会被吃掉）。
  const skillStalePolicy = config.staleSkillPolicy ?? "annotate";
  let skillHits = applyRelativeFloor(blendedSkills, floor);
  if (config.staleSkillOf && skillStalePolicy === "exclude") {
    skillHits = skillHits.filter(
      (h) => !isStaleStatus(config.staleSkillOf!(h.record)),
    );
  }
  const skills = skillHits.slice(0, config.maxSkills);
  if (!facts.length && !skills.length) return "";

  // Skills render before facts (v0.2.1)：skill 是可执行策略，优先级高于
  // 事实罗列；预算不足时牺牲的是 fact 行。
  const entryChars = config.maxEntryChars ?? DEFAULT_INJECT_CONFIG.maxEntryChars ?? 220;
  const entries: Array<{ line: string; skillId?: string; skillContent?: string }> = [];
  for (const s of skills) {
    const marker =
      config.staleSkillOf && skillStalePolicy === "annotate"
        ? staleLineMarker(config.staleSkillOf(s.record))
        : "";
    entries.push({
      line: `- skill   | ${s.record.contentHash.slice(7, 15)} | ${truncate(s.record.name, 60)} | ${truncate(s.record.description, entryChars)}${marker}`,
      skillId: s.record.skillId,
      skillContent: s.record.content,
    });
  }
  for (const f of facts) {
    const marker =
      config.stalenessOf && stalePolicy === "annotate"
        ? staleLineMarker(config.stalenessOf(f.record.factId)?.status)
        : "";
    entries.push({
      line: `- fact    | ${f.record.contentHash.slice(7, 15)} | ${truncate(f.record.subject, 60)} | ${truncate(f.record.statement, entryChars)}${marker}`,
    });
  }

  // Budget assembly: emit whole lines until the next one would overflow.
  // We reserve room for the "omitted" note up front so the note itself is never
  // the thing that gets squeezed out (which would hide that memory was dropped).
  const noteCost = estimateTokens(OMITTED_NOTE_TEMPLATE) + 1;
  const effectiveCap = Math.max(HEADER_COST, config.maxContextTokens - noteCost);

  const rendered: string[] = [...HEADER];
  let spent = HEADER_COST;
  let omitted = 0;
  const injectedSkills: Array<{ skillId: string; content: string }> = [];
  for (const entry of entries) {
    const cost = estimateTokens(entry.line) + 1; // +1 for the newline
    if (spent + cost > effectiveCap) {
      omitted += 1;
      continue;
    }
    rendered.push(entry.line);
    if (entry.skillId && entry.skillContent) {
      injectedSkills.push({ skillId: entry.skillId, content: entry.skillContent });
    }
    spent += cost;
  }
  if (omitted > 0) {
    const note = `_…(${omitted} more recallable items omitted to fit the context budget)_`;
    if (spent + estimateTokens(note) + 1 <= config.maxContextTokens) rendered.push(note);
  }
  config.onSkillsInjected?.(injectedSkills);
  return rendered.join("\n");
}

function applyRelativeFloor<T extends { score: number }>(hits: T[], floor: number): T[] {
  const best = hits[0]?.score ?? 0;
  if (!hits.length || floor <= 0 || best <= 0) return hits;
  const cutoff = best * floor;
  return hits.filter((h) => h.score >= cutoff);
}

function isStaleStatus(status: StaleStatus | undefined): boolean {
  return status === "changed" || status === "missing";
}

/** 行尾过期标记（在 statement 截断之后追加，保证始终可见）。 */
function staleLineMarker(status: StaleStatus | undefined): string {
  if (status === "changed") return " [STALE: evidence changed]";
  if (status === "missing") return " [STALE: evidence missing]";
  return "";
}

function truncate(s: string, n: number): string {
  if (s.length <= n) return s;
  return s.slice(0, n - 1) + "…";
}
