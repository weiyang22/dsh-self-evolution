/**
 * G2 真实评测 provider — v2.1 S4-3，v0.2.1 修复。
 *
 * 消费评测集（per-scope 优先：`<storageRoot>/eval/<experimentId>/tasks.v1.jsonl`，
 * 回退全局 `<storageRoot>/eval/tasks.v1.jsonl`），并对每个 skill 自动从其
 * sourceFactIds 生成探针任务（query = 源 fact 的 subject——这些 subject
 * 本来就是该 skill 的适用情境），产出 EvalResult[] 供 runSkillEval 判定。
 *
 * 语义（契约 §3.3 + v0.2.1）：注入版无回归且至少一对严格改进 → verified。
 *  - 注入版：recall 索引含目标 skill → 对任务 query 检索，目标 skill 的
 *    命中质量（top-1=1.0 / top-N=0.5 / 未命中=0）
 *  - 基线：无注入索引中是否存在「真正相关的替代 skill」——替代 skill 的
 *    BM25 分数 ≥ 0.35 × 注入检索的 top 分（与召回层 relativeFloor 同口径）。
 *    存在 → 0.5，不存在 → 0。
 *
 * v0.2.1 修复的两处评测器缺陷：
 *  1. 基线死代码：`withoutSkill.skills.length > 0 ? 0.5 : 0.5` 两个分支相同，
 *     「注入版 vs 无注入版」根本不存在对比，域 skill 全局 miss → 全杀。
 *  2. 评测集全局唯一且为元问题（关于自进化系统自身），与任何具体工作区
 *     的域 skill 无关。现在 per-scope 优先 + 自动探针，评测问题来自 skill
 *     自己的源事实。
 *
 * 仍是**规则代理评测**（可复现、可测、无 LLM 成本）；后续可升级为
 * LLM 回答质量对比，但判定入口（decideVerdict）不变。
 */
import { readFile } from "node:fs/promises";
import path from "node:path";

import type { EvolutionFact, EvolutionSkill } from "./types.js";
import type { Recall } from "./recall.js";
import type { EvalResult } from "./g2-eval.js";

export interface EvalTask {
  id: string;
  query: string;
  /** 期望注入的 skill 名（可为空）。 */
  expected_skill?: string;
  /** 期望注入的 fact_id（可为空）。 */
  expected_fact_ids?: string[];
  /** 期望行为（inject-helpful 等）。 */
  expected_behavior?: string;
}

/** 从评测集文件加载任务对。 */
export async function loadEvalTasks(
  file: string,
): Promise<EvalTask[]> {
  const content = await readFile(file, "utf-8");
  return parseEvalTasks(content);
}

/** 评测集不存在时返回 []（per-scope 文件是可选的）。 */
export async function loadEvalTasksIfExists(
  file: string,
): Promise<EvalTask[]> {
  try {
    const content = await readFile(file, "utf-8");
    return parseEvalTasks(content);
  } catch {
    return [];
  }
}

function parseEvalTasks(content: string): EvalTask[] {
  const tasks: EvalTask[] = [];
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      tasks.push(JSON.parse(trimmed) as EvalTask);
    } catch {
      // 跳过坏行（容忍注释/空行）
    }
  }
  return tasks;
}

/**
 * 为指定 skill 运行评测：对评测集每个任务对计算注入/无注入命中质量。
 * 返回 EvalResult[]；空数组表示评测集无相关任务（调用方 fail-closed）。
 *
 * 任务过滤：
 *  - expected_behavior === "no-inject-correct" → 跳过（不属于本 skill 的验证）
 *  - expected_skill 指明其他 skill → 跳过
 */
export function evaluateSkillAgainstTasks(
  skill: EvolutionSkill,
  tasks: EvalTask[],
  makeIndex: (includeSkill: boolean) => Recall,
): EvalResult[] {
  const results: EvalResult[] = [];
  for (const task of tasks) {
    if (task.expected_behavior === "no-inject-correct") continue;
    if (task.expected_skill && task.expected_skill !== skill.name) continue;
    // includeHiddenSkills：评测视图必须能看到目标 skill 本身（它此刻是
    // pending-eval/tombstoned，生产注入层不可见——这正是要评测的对象）。
    const withSkill = makeIndex(true).search({
      query: task.query,
      scope: "skills",
      limit: 4,
      includeHiddenSkills: true,
    });
    const withoutSkill = makeIndex(false).search({
      query: task.query,
      scope: "skills",
      limit: 4,
      includeHiddenSkills: true,
    });
    // 注入版：目标 skill 命中质量
    const injected = skillHitScore(withSkill.skills, skill.name);
    // 基线：无注入时是否存在「真正相关的替代 skill」（relativeFloor 同口径：
    // 替代 skill 分数 ≥ 0.35 × 注入检索 top 分）。存在 → 0.5，否则 → 0。
    const topScore = withSkill.skills[0]?.score ?? 0;
    const relevantAlternative =
      topScore > 0 &&
      withoutSkill.skills.some(
        (h) =>
          h.record.name !== skill.name &&
          h.score >= 0.35 * topScore,
      );
    const baseline = relevantAlternative ? 0.5 : 0;
    results.push({ taskId: task.id, injectedScore: injected, baselineScore: baseline });
  }
  return results;
}

/** 目标 skill 在 top-N 中的命中质量（RSI evaluator 检索回退路径复用）。 */
export function skillHitScore(
  hits: Array<{ record: { name: string } }>,
  skillName: string,
): number {
  if (hits.length === 0) return 0;
  const idx = hits.findIndex((h) => h.record.name === skillName);
  if (idx === -1) return 0;
  return idx === 0 ? 1.0 : 0.5;
}

/**
 * LLM 判分路径（v0.3 效度修复）：用 LLM 评估 skill 内容对任务的真实效用，
 * 替代「BM25 检索排名」这一自证循环的评分。
 *
 * - injectedScore = judge(task.query, 目标 skill.content)
 * - baselineScore = judge(task.query, 最相关替代 skill.content)（无替代 → 0）
 *
 * 与检索路径的关键区别：LLM 读的是 skill 的**内容**对任务是否有用，而不
 * 是 skill 的**名字**能否被检索到——措辞匹配但内容空洞的 skill 会被判
 * 低分，真正有用但措辞不同的 skill 不会因检索 miss 被误杀。
 *
 * 任一判分不可用（judge 返回 null）→ 整体返回 null，调用方回退到
 * `evaluateSkillAgainstTasks`（检索路径）。这保证同一轮评测不混用两种
 * 量纲（LLM 0-1 效用 vs 检索 1.0/0.5/0 排名）。
 */
export async function evaluateSkillWithJudge(
  skill: EvolutionSkill,
  tasks: EvalTask[],
  makeIndex: (includeSkill: boolean) => Recall,
  judge: (taskQuery: string, guidance: string) => Promise<number | null>,
  maxTasks = 12,
): Promise<EvalResult[] | null> {
  // 无注入索引：top 命中即「最相关的替代 skill」，作为基线对照组。
  const altIndex = makeIndex(false);
  const results: EvalResult[] = [];
  let used = 0;
  for (const task of tasks) {
    if (used >= maxTasks) break;
    if (task.expected_behavior === "no-inject-correct") continue;
    if (task.expected_skill && task.expected_skill !== skill.name) continue;
    used += 1;

    const injected = await judge(task.query, skill.content);
    if (injected === null) return null;

    const alt = altIndex
      .search({ query: task.query, scope: "skills", limit: 1 })
      .skills[0];
    // 无可见替代 → 用空 guidance 判一次作为「无注入基线」。硬编码 0 会让
    // 「injected > 0 + ε」的改进判据近乎空洞（任何 content 判分 >0 即通过）。
    const baseline = alt
      ? await judge(task.query, alt.record.content)
      : await judge(task.query, "");
    if (baseline === null) return null;

    results.push({
      taskId: task.id,
      injectedScore: injected,
      baselineScore: baseline,
    });
  }
  return results;
}

/**
 * 从 skill 的源事实自动生成探针任务（v0.2.1）：query = fact.subject，
 * expected_skill = skill.name。这些 subject 是 skill 被蒸馏出来的原始
 * 情境，skill 在自己的「本职主题」必须可召回，否则没有注入价值。
 * 上限 10 条（与 S1 评测集规模对齐）。
 */
export function buildProbeTasks(
  skill: EvolutionSkill,
  sourceFacts: EvolutionFact[],
): EvalTask[] {
  const probes: EvalTask[] = [];
  for (const fact of sourceFacts) {
    const query = (fact.subject ?? "").trim();
    if (!query) continue;
    probes.push({
      id: `probe:${fact.factId}`,
      query,
      expected_skill: skill.name,
      expected_behavior: "inject-helpful",
    });
    if (probes.length >= 10) break;
  }
  return probes;
}

/** 按 query 去重（探针与文件任务可能重叠）。 */
export function dedupeTasks(tasks: EvalTask[]): EvalTask[] {
  const seen = new Set<string>();
  const out: EvalTask[] = [];
  for (const t of tasks) {
    const key = `${t.expected_skill ?? ""}\n${t.query}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

/**
 * 探针与文件任务交错（v0.3）：probe 排在最前会吃满 maxTasks 预算，把
 * 评测文件里人工设计的回归/对抗任务静默截掉（不判、不记、不日志）。
 * 交错后两类任务都能被覆盖。
 */
export function interleaveTasks(
  probes: EvalTask[],
  fileTasks: EvalTask[],
): EvalTask[] {
  const out: EvalTask[] = [];
  const maxLen = Math.max(probes.length, fileTasks.length);
  for (let i = 0; i < maxLen; i += 1) {
    if (i < probes.length) out.push(probes[i] as EvalTask);
    if (i < fileTasks.length) out.push(fileTasks[i] as EvalTask);
  }
  return out;
}

/** 评测文件默认路径：<storageRoot>/eval/tasks.v1.jsonl（全局回退）。 */
export function defaultEvalTasksPath(storageRoot: string): string {
  return path.join(storageRoot, "eval", "tasks.v1.jsonl");
}

/**
 * Per-scope 评测文件路径（v0.2.1）：<storageRoot>/eval/<experimentId>/tasks.v1.jsonl。
 * experimentId 含 `workspace:<hash>` 形式，原样作为目录名（`:` 在 macOS/Linux
 * 合法；Windows 上若需支持再转义）。
 */
export function scopedEvalTasksPath(
  storageRoot: string,
  experimentId: string,
): string {
  return path.join(storageRoot, "eval", experimentId, "tasks.v1.jsonl");
}
