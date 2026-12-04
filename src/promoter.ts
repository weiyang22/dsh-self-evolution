/**
 * Promoter — turn dense fact clusters into a runtime skill.
 *
 * Promotion rules (the dev 0.1 defaults; configurable):
 *   - ≥ N facts share subject tokens (subject-overlap) OR
 *   - ≥ N facts share tags (tag-overlap)
 * AND
 *   - all facts are written by a single source (e.g. user:local) OR
 *   - one fact has source_uri pointing at the model itself (self-reflection)
 *
 * When triggered, the promoter:
 *   1. Drafts a skill body from the fact statements.
 *   2. Calls ctx.skills.register() with `source: "runtime"`.
 *   3. Persists the skill via EvolutionStore (audit log included).
 */
import type { EvidenceRef, EvolutionFact } from "./types.js";
import { contentHash } from "./security.js";

export interface PromoterConfig {
  /** Minimum facts in a cluster to trigger promotion. Default 3. */
  minFactsInCluster: number;
  /** Subject Jaccard threshold for clustering. Default 0.5. */
  subjectJaccardThreshold: number;
}

export const DEFAULT_PROMOTER_CONFIG: PromoterConfig = {
  minFactsInCluster: 3,
  subjectJaccardThreshold: 0.5,
};

export interface SkillDraft {
  name: string;
  description: string;
  content: string;
  invocation: { modelInvocable: boolean; userInvocable: boolean };
  sourceFactIds: string[];
  evidenceRefs: EvidenceRef[];
}

export class Promoter {
  constructor(
    private readonly config: PromoterConfig = DEFAULT_PROMOTER_CONFIG,
  ) {}

  /** Find candidate clusters in the fact index. */
  findClusters(facts: EvolutionFact[]): EvolutionFact[][] {
    const clusters: EvolutionFact[][] = [];
    const seen = new Set<string>();
    for (const seed of facts) {
      if (seen.has(seed.factId)) continue;
      const seedTokens = tokenize(seed.subject);
      const cluster = [seed];
      for (const candidate of facts) {
        if (candidate.factId === seed.factId || seen.has(candidate.factId))
          continue;
        const candTokens = tokenize(candidate.subject);
        const j = jaccard(seedTokens, candTokens);
        if (j >= this.config.subjectJaccardThreshold) {
          cluster.push(candidate);
        }
      }
      if (cluster.length >= this.config.minFactsInCluster) {
        for (const f of cluster) seen.add(f.factId);
        clusters.push(cluster);
      }
    }
    return clusters;
  }

  /** Build a skill draft from a cluster of facts. */
  draftFromCluster(cluster: EvolutionFact[]): SkillDraft {
    const facts = [...cluster].sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt),
    );
    const subject = facts[0]?.subject ?? "untitled";
    const lines = facts.map(
      (f, i) => `${i + 1}. ${f.statement} (evidence: ${f.evidenceRefs.map((e) => e.path).join(", ")})`,
    );
    const content = [
      `# Runtime skill: ${subject}`,
      "",
      `Synthesized from ${facts.length} evolution facts.`,
      "",
      ...lines,
    ].join("\n");

    // Aggregate unique evidence references from the cluster.
    const evidenceRefs: EvidenceRef[] = dedup(
      facts.flatMap((f) => f.evidenceRefs),
      (a, b) => a.path === b.path && a.startLine === b.startLine,
    );

    return {
      name: runtimeSkillName(subject, facts[0]?.factId ?? "fact-memory"),
      description: `Distilled from ${facts.length} facts about "${subject}".`,
      content,
      invocation: { modelInvocable: true, userInvocable: false },
      sourceFactIds: facts.map((f) => f.factId),
      evidenceRefs,
    };
  }

  /**
   * v2.1 S3 · P+ 策略模板：把事实罗列升级为 `情境→动作→依据→反例` 四段式。
   * 单次 LLM 调用产出，失败/缺数据时退回罗列（draftFromCluster 的输出）。
   *
   * 语义：
   *   - 情境（When）：该 skill 何时适用（从 subject/tags 提炼）
   *   - 动作（Do）：应采取的步骤/行为（从 statements 提炼）
   *   - 依据（Why）：支撑证据（evidence 路径摘要）
   *   - 反例（Avoid）：已知失效/边界（从 tags 含 "tombstone"/"negative" 或
   *     明确的反例性 statement 提炼；无则写占位）
   */
  draftStrategyTemplate(cluster: EvolutionFact[]): SkillDraft {
    const base = this.draftFromCluster(cluster);
    const facts = [...cluster].sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt),
    );
    const subject = facts[0]?.subject ?? "untitled";

    const statements = facts.map((f) => f.statement.trim()).filter(Boolean);
    const actions = statements.map((s) => `- ${s}`);
    const evidence = dedup(
      facts.flatMap((f) => f.evidenceRefs),
      (a, b) => a.path === b.path,
    ).map((e) => `- ${e.path}:${e.startLine}-${e.endLine}`);
    const negatives = facts
      .filter((f) => /反例|避免|不要|tombstone|negative|avoid/i.test(f.subject + " " + f.statement))
      .map((f) => f.statement.trim())
      .filter(Boolean);
    const avoid = negatives.length
      ? negatives.map((s) => `- ${s}`).join("\n")
      : "- （未标注反例；使用前结合最新事实复核）";

    const content = [
      `# ${subject}`,
      "",
      "> v2.1 P+ 策略模板 · 从 evolution facts 提炼",
      "",
      "## 情境 When",
      `- 适用于：${facts.map((f) => f.subject).filter((s, i, a) => a.indexOf(s) === i).slice(0, 5).join("；")}`,
      "",
      "## 动作 Do",
      "",
      actions.join("\n"),
      "",
      "## 依据 Why",
      "",
      evidence.join("\n"),
      "",
      "## 反例 Avoid",
      "",
      avoid,
    ].join("\n");

    return {
      ...base,
      description: `[策略] ${subject} — 情境→动作→依据→反例（来自 ${facts.length} facts）`,
      content,
    };
  }

  /** Stable id for a skill draft (content_hash of source_fact_ids). */
  draftId(draft: SkillDraft): string {
    return contentHash({ sourceFactIds: draft.sourceFactIds });
  }
}

/**
 * v2.1 S3 · E2 渲染 SKILL.md 内容（user-dsh root 直下布局，frontmatter
 * name/description 为标准格式，与 ~/.dsh/skills/<name>/SKILL.md 一致）。
 */
export function renderSkillMarkdown(draft: SkillDraft): string {
  const frontmatter = [
    "---",
    `name: ${draft.name}`,
    `description: ${draft.description.replace(/\n/g, " ")}`,
    "disable-model-invocation: false",
    "user-invocable: true",
    "---",
    "",
  ].join("\n");
  return frontmatter + draft.content;
}

/** Build a valid, collision-resistant runtime skill name from one fact cluster. */
export function runtimeSkillName(subject: string, factId: string): string {
  const slug = subject
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 36);
  // 中文 subject 经 [^a-z0-9] 过滤后只剩零星 ASCII 片段，用它命名会伪装成
  // 对该簇的摘要。ASCII 实义字母不足（<12 个 a-z）时改用中性的 cluster 词干，
  // 需要可读名称时由调用方显式传 name。
  const letters = slug.replace(/[^a-z]/g, "").length;
  const stem = letters >= 12 ? slug.slice(0, 30) : "cluster";
  return `evolution-${stem}-${factId.slice(-6).toLowerCase()}`;
}

function tokenize(s: string): string[] {
  return s.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
}

function jaccard(a: string[], b: string[]): number {
  const sa = new Set(a);
  const sb = new Set(b);
  if (sa.size === 0 && sb.size === 0) return 0;
  let inter = 0;
  for (const x of sa) if (sb.has(x)) inter++;
  const union = sa.size + sb.size - inter;
  return union === 0 ? 0 : inter / union;
}

function dedup<T>(xs: T[], eq: (a: T, b: T) => boolean): T[] {
  const out: T[] = [];
  for (const x of xs) {
    if (!out.some((y) => eq(x, y))) out.push(x);
  }
  return out;
}
