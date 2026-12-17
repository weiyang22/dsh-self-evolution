/**
 * 评测集泄漏守卫（v2.4.2 修复字面子串比对未归一化问题）。
 */
import type { EvalTask } from "../g2-provider.js";

export interface ContaminationFinding { taskId: string; overlap: number; sample: string; }
export interface ContaminationOptions { shingleSize?: number; threshold?: number; verbatimMinChars?: number; }
const DEFAULT_OPTIONS: Required<ContaminationOptions> = { shingleSize: 8, threshold: 0.35, verbatimMinChars: 40 };

export function normalizeForShingles(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}\s]+/gu, " ").replace(/\s+/g, " ").trim();
}

export function shingles(text: string, size = 8): string[] {
  const words = normalizeForShingles(text).split(" ").filter(Boolean);
  if (words.length === 0) return [];
  if (words.length <= size) return [words.join(" ")];
  const out: string[] = [];
  for (let i = 0; i + size <= words.length; i++) out.push(words.slice(i, i + size).join(" "));
  return out;
}

export function detectContamination(
  candidate: string,
  heldoutTasks: readonly EvalTask[],
  options: ContaminationOptions = {},
): ContaminationFinding[] {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const haystack = ` ${normalizeForShingles(candidate)} `;
  const findings: ContaminationFinding[] = [];
  for (const task of heldoutTasks) {
    const taskText = `${task.query ?? ""}\n${task.expected_behavior ?? ""}`.trim();
    if (!taskText) continue;
    const normalizedTask = normalizeForShingles(taskText);
    if (normalizedTask.length >= opts.verbatimMinChars && haystack.includes(` ${normalizedTask} `)) {
      findings.push({ taskId: task.id, overlap: 1, sample: normalizedTask.slice(0, 120) });
      continue;
    }
    const taskShingles = shingles(taskText, opts.shingleSize);
    if (taskShingles.length === 0) continue;
    let hit = 0;
    let firstHit = "";
    for (const sh of taskShingles) {
      if (haystack.includes(` ${sh} `)) { hit += 1; if (!firstHit) firstHit = sh; }
    }
    const overlap = hit / taskShingles.length;
    if (overlap >= opts.threshold) findings.push({ taskId: task.id, overlap, sample: firstHit.slice(0, 120) });
  }
  return findings.sort((a, b) => b.overlap - a.overlap).slice(0, 3);
}

export function describeContamination(findings: readonly ContaminationFinding[]): string {
  if (findings.length === 0) return "no held-out leakage detected";
  return findings.map((f) => `${f.taskId}(${(f.overlap * 100).toFixed(0)}%: ${f.sample})`).join("; ");
}
