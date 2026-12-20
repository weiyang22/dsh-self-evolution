/**
 * G2 真实评测 provider — v2.6.0（R16 明确全局回退策略 + R25 返回实际任务源文件与快照摘要）。
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { EvolutionFact, EvolutionSkill } from "./types.js";
import type { Recall } from "./recall.js";
import type { EvalResult } from "./g2-eval.js";

export interface EvalTask {
  id: string;
  query: string;
  expected_skill?: string;
  expected_fact_ids?: string[];
  expected_behavior?: string;
}

export interface LoadedEvalTasksSnapshot {
  tasks: EvalTask[];
  /** 实际命中的任务文件绝对路径（无文件或为空时为 undefined）。 */
  sourcePath?: string;
  /** 实际任务文件内容 SHA-256（含 sha256: 前缀）。 */
  sha256?: string;
  lineCount?: number;
}

export interface LoadScopedEvalTasksOptions {
  /**
   * 是否允许在无 per-scope 任务文件时回退到全局 eval/tasks.v1.jsonl。
   * - 默认 true（保持 RSI 与旧调用方向后兼容）；
   * - G2 评测非默认工作区时必须显式传 false（R16），防全局元题误杀领域 skill。
   */
  allowGlobalFallback?: boolean;
}

export async function loadEvalTasks(file: string): Promise<EvalTask[]> {
  const content = await readFile(file, "utf-8");
  return parseEvalTasks(content);
}

export async function loadEvalTasksIfExists(file: string): Promise<EvalTask[]> {
  try {
    const content = await readFile(file, "utf-8");
    return parseEvalTasks(content);
  } catch {
    return [];
  }
}

export async function loadEvalTasksSnapshotIfExists(
  file: string,
): Promise<LoadedEvalTasksSnapshot> {
  try {
    const content = await readFile(file, "utf-8");
    const tasks = parseEvalTasks(content);
    if (tasks.length === 0) return { tasks: [] };
    return {
      tasks,
      sourcePath: file,
      sha256: "sha256:" + createHash("sha256").update(content).digest("hex"),
      lineCount: Math.max(1, content.split("\n").length),
    };
  } catch {
    return { tasks: [] };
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
      // skip bad lines
    }
  }
  return tasks;
}

export function evaluateSkillAgainstTasks(
  skill: EvolutionSkill,
  tasks: EvalTask[],
  makeIndex: (includeSkill: boolean) => Recall,
): EvalResult[] {
  const results: EvalResult[] = [];
  for (const task of tasks) {
    if (task.expected_behavior === "no-inject-correct") continue;
    if (task.expected_skill && task.expected_skill !== skill.name) continue;
    const withSkill = makeIndex(true).search({ query: task.query, scope: "skills", limit: 4, includeHiddenSkills: true });
    const withoutSkill = makeIndex(false).search({ query: task.query, scope: "skills", limit: 4, includeHiddenSkills: true });
    const injected = skillHitScore(withSkill.skills, skill.name);
    const topScore = withSkill.skills[0]?.score ?? 0;
    const relevantAlternative =
      topScore > 0 &&
      withoutSkill.skills.some((h) => h.record.name !== skill.name && h.score >= 0.35 * topScore);
    results.push({ taskId: task.id, injectedScore: injected, baselineScore: relevantAlternative ? 0.5 : 0 });
  }
  return results;
}

export function skillHitScore(hits: Array<{ record: { name: string } }>, skillName: string): number {
  if (hits.length === 0) return 0;
  const idx = hits.findIndex((h) => h.record.name === skillName);
  if (idx === -1) return 0;
  return idx === 0 ? 1.0 : 0.5;
}

export async function evaluateSkillWithJudge(
  skill: EvolutionSkill,
  tasks: EvalTask[],
  makeIndex: (includeSkill: boolean) => Recall,
  judge: (taskQuery: string, guidance: string) => Promise<number | null>,
  maxTasks = 12,
): Promise<EvalResult[] | null> {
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
    const alt = altIndex.search({ query: task.query, scope: "skills", limit: 1 }).skills[0];
    const baseline = alt ? await judge(task.query, alt.record.content) : await judge(task.query, "");
    if (baseline === null) return null;
    results.push({ taskId: task.id, injectedScore: injected, baselineScore: baseline });
  }
  return results;
}

export function buildProbeTasks(skill: EvolutionSkill, sourceFacts: EvolutionFact[]): EvalTask[] {
  const probes: EvalTask[] = [];
  for (const fact of sourceFacts) {
    const query = (fact.subject ?? "").trim();
    if (!query) continue;
    probes.push({ id: `probe:${fact.factId}`, query, expected_skill: skill.name, expected_behavior: "inject-helpful" });
    if (probes.length >= 10) break;
  }
  return probes;
}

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

export function interleaveTasks(probes: EvalTask[], fileTasks: EvalTask[]): EvalTask[] {
  const out: EvalTask[] = [];
  const maxLen = Math.max(probes.length, fileTasks.length);
  for (let i = 0; i < maxLen; i += 1) {
    if (i < probes.length) out.push(probes[i] as EvalTask);
    if (i < fileTasks.length) out.push(fileTasks[i] as EvalTask);
  }
  return out;
}

export function defaultEvalTasksPath(storageRoot: string): string {
  return path.join(storageRoot, "eval", "tasks.v1.jsonl");
}

export function sanitizeScopeDirName(experimentId: string): string {
  const safe = experimentId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
  if (!safe || safe === "." || safe === "..") {
    throw new Error(`invalid experimentId for filesystem: ${experimentId}`);
  }
  return safe;
}

export function scopedEvalTasksPath(storageRoot: string, experimentId: string): string {
  return path.join(storageRoot, "eval", sanitizeScopeDirName(experimentId), "tasks.v1.jsonl");
}

/**
 * 加载作用域评测任务并返回实际命中的文件路径与内容哈希快照（R16 + R25）。
 */
export async function loadScopedEvalTasksWithSource(
  storageRoot: string,
  experimentId?: string,
  options: LoadScopedEvalTasksOptions = {},
): Promise<LoadedEvalTasksSnapshot> {
  const allowGlobalFallback = options.allowGlobalFallback ?? true;
  if (experimentId) {
    const primary = await loadEvalTasksSnapshotIfExists(
      scopedEvalTasksPath(storageRoot, experimentId),
    );
    if (primary.tasks.length > 0) return primary;

    const safeName = sanitizeScopeDirName(experimentId);
    const isSafeLegacy =
      process.platform !== "win32" &&
      experimentId !== safeName &&
      !experimentId.includes("/") &&
      !experimentId.includes("\\") &&
      !experimentId.includes("..");
    if (isSafeLegacy) {
      const legacy = await loadEvalTasksSnapshotIfExists(
        path.join(storageRoot, "eval", experimentId, "tasks.v1.jsonl"),
      );
      if (legacy.tasks.length > 0) return legacy;
    }
    if (!allowGlobalFallback) {
      return { tasks: [] };
    }
  }
  if (!allowGlobalFallback) {
    return { tasks: [] };
  }
  return loadEvalTasksSnapshotIfExists(defaultEvalTasksPath(storageRoot));
}

export async function loadScopedEvalTasks(
  storageRoot: string,
  experimentId?: string,
  options: LoadScopedEvalTasksOptions = {},
): Promise<EvalTask[]> {
  const snap = await loadScopedEvalTasksWithSource(storageRoot, experimentId, options);
  return snap.tasks;
}
