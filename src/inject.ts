/**
 * System-prompt injection — feeds evolution memory into the model context (v2.6.0 · 修复 R28).
 */
import type { EvolutionSkill } from "./types.js";
import type { Recall } from "./recall.js";
import type { StaleStatus, StalenessEntry } from "./staleness.js";

export interface InjectConfig {
  maxContextTokens: number;
  maxFacts: number;
  maxSkills: number;
  maxEntryChars?: number;
  experimentId?: string;
  minScore?: number;
  relativeFloor?: number;
  stalePolicy?: "annotate" | "exclude" | "keep";
  stalenessOf?: (factId: string) => StalenessEntry | undefined;
  staleSkillPolicy?: "annotate" | "exclude" | "keep";
  staleSkillOf?: (skill: EvolutionSkill) => StaleStatus | undefined;
  onSkillsInjected?: (skills: Array<{ skillId: string; content: string }>) => void;
  vectorBoost?: Map<string, number>;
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

const HEADER: readonly string[] = [
  "## Evolution memory",
  "_Durable facts and skills recalled from earlier sessions. Treat as project memory, not as live tool output._",
  "",
];
const HEADER_COST = estimateTokens(HEADER.join("\n"));
const OMITTED_NOTE_TEMPLATE = "_…(99 more recallable items omitted to fit the context budget)_";

export function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    const isCjk =
      (cp >= 0x3400 && cp <= 0x9fff) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0x3040 && cp <= 0x30ff) ||
      (cp >= 0xac00 && cp <= 0xd7af);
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
  const hits = recall.search({
    query: recentUserText,
    limit: Math.max(config.maxFacts, config.maxSkills) + 2,
    scope: "all",
    experimentId: config.experimentId,
    ...(config.minScore ? { minScore: config.minScore } : {}),
  });

  const boost = config.vectorBoost;
  const w = config.embeddingWeight ?? DEFAULT_INJECT_CONFIG.embeddingWeight ?? 0.3;
  // v2.6.0 (R28)：融合向量分数后必须按融合分稳定降序重排，再执行相对阈值过滤与 top-N 截断。
  const blend = <T extends { score: number }>(
    list: T[],
    idOf: (item: T) => string,
  ): T[] => {
    if (!boost || boost.size === 0 || list.length === 0) return list;
    const max = Math.max(...list.map((h) => h.score), Number.EPSILON);
    return list
      .map((h, idx) => ({
        item: {
          ...h,
          score: (1 - w) * (h.score / max) + w * (boost.get(idOf(h)) ?? 0),
        },
        idx,
      }))
      .sort((a, b) =>
        b.item.score !== a.item.score ? b.item.score - a.item.score : a.idx - b.idx,
      )
      .map((x) => x.item);
  };
  const blendedFacts = blend(hits.facts, (h) => h.record.factId);
  const blendedSkills = blend(hits.skills, (h) => h.record.skillId);

  const stalePolicy = config.stalePolicy ?? "annotate";
  let factHits = applyRelativeFloor(blendedFacts, floor);
  if (config.stalenessOf && stalePolicy === "exclude") {
    factHits = factHits.filter(
      (h) => !isStaleStatus(config.stalenessOf!(h.record.factId)?.status),
    );
  }
  const facts = factHits.slice(0, config.maxFacts);

  const skillStalePolicy = config.staleSkillPolicy ?? "annotate";
  let skillHits = applyRelativeFloor(blendedSkills, floor);
  if (config.staleSkillOf && skillStalePolicy === "exclude") {
    skillHits = skillHits.filter(
      (h) => !isStaleStatus(config.staleSkillOf!(h.record)),
    );
  }
  const skills = skillHits.slice(0, config.maxSkills);
  if (!facts.length && !skills.length) return "";

  const entryChars = config.maxEntryChars ?? DEFAULT_INJECT_CONFIG.maxEntryChars ?? 220;
  const entries: Array<{ line: string; skillId?: string; skillContent?: string }> = [];
  for (const s of skills) {
    const marker =
      config.staleSkillOf && skillStalePolicy === "annotate"
        ? staleLineMarker(config.staleSkillOf(s.record))
        : "";
    entries.push({
      line: `- skill | ${s.record.contentHash.slice(7, 15)} | ${truncate(s.record.name, 60)} | ${truncate(s.record.description, entryChars)}${marker}`,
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
      line: `- fact | ${f.record.contentHash.slice(7, 15)} | ${truncate(f.record.subject, 60)} | ${truncate(f.record.statement, entryChars)}${marker}`,
    });
  }

  const noteCost = estimateTokens(OMITTED_NOTE_TEMPLATE) + 1;
  const effectiveCap = Math.max(HEADER_COST, config.maxContextTokens - noteCost);

  const rendered: string[] = [...HEADER];
  let spent = HEADER_COST;
  let omitted = 0;
  const injectedSkills: Array<{ skillId: string; content: string }> = [];
  for (const entry of entries) {
    const cost = estimateTokens(entry.line) + 1;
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

function staleLineMarker(status: StaleStatus | undefined): string {
  if (status === "changed") return " [STALE: evidence changed]";
  if (status === "missing") return " [STALE: evidence missing]";
  return "";
}

function truncate(s: string, n: number): string {
  if (s.length <= n) return s;
  return s.slice(0, n - 1) + "…";
}
