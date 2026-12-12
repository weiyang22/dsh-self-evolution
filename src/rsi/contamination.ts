/**
 * 评测集泄漏守卫（contamination guard，v2.4）。
 *
 * 动机：RSI 的候选由 LLM 生成，模型在提案时能看到「基准任务」文本。若模型
 * 把 held-out 任务的输入/期望直接硬编码进候选（常见于刷分作弊与无意记忆），
 * 分数会虚高而真实能力不变。本模块在评估前用 **word-shingle 覆盖率** 与
 * **长字面子串** 双重检测 held-out 泄漏，命中即 fail-closed。
 *
 * 设计取舍：
 *  - 用 shingle（连续 8 个归一化 token）而非单 token：单 token 命中率过高，
 *    会把正常领域词汇误判为泄漏；
 *  - 归一化去标点/小写/数字保留，避免「改个标点就绕过」；
 *  - 阈值默认 0.35（覆盖率）——低于该值的重叠视为共享术语而非硬编码；
 *  - 只对 held-out 集检测：基准集本来就给模型看过，检测它没有意义。
 */

import type { EvalTask } from "../g2-provider.js";

export interface ContaminationFinding {
  taskId: string;
  /** held-out 任务 shingle 被候选覆盖的比例（0-1）。 */
  overlap: number;
  /** 命中的代表性片段（截断，供日志与反思）。 */
  sample: string;
}

export interface ContaminationOptions {
  /** shingle 长度（默认 8 个归一化 token）。 */
  shingleSize?: number;
  /** 覆盖率阈值（默认 0.35）。 */
  threshold?: number;
  /** 字面子串最小长度（默认 40 字符），命中即视为泄漏。 */
  verbatimMinChars?: number;
}

const DEFAULT_OPTIONS: Required<ContaminationOptions> = {
  shingleSize: 8,
  threshold: 0.35,
  verbatimMinChars: 40,
};

/** 归一化：小写、去标点、压缩空白。保留数字（数值答案同样可泄漏）。 */
export function normalizeForShingles(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** 生成 word shingles（不足 shingleSize 时退化为整串单 shingle）。 */
export function shingles(text: string, size = 8): string[] {
  const words = normalizeForShingles(text).split(" ").filter(Boolean);
  if (words.length === 0) return [];
  if (words.length <= size) return [words.join(" ")];
  const out: string[] = [];
  for (let i = 0; i + size <= words.length; i++) {
    out.push(words.slice(i, i + size).join(" "));
  }
  return out;
}

/**
 * 检测候选相对 held-out 任务的泄漏。返回空数组 = 无泄漏。
 * 只报告最严重的少量命中（默认 3 条），避免报告体积失控。
 */
export function detectContamination(
  candidate: string,
  heldoutTasks: readonly EvalTask[],
  options: ContaminationOptions = {},
): ContaminationFinding[] {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const haystack = ` ${normalizeForShingles(candidate)} `;
  const rawCandidate = candidate.toLowerCase();
  const findings: ContaminationFinding[] = [];

  for (const task of heldoutTasks) {
    const taskText = `${task.query ?? ""}\n${task.expected_behavior ?? ""}`.trim();
    if (!taskText) continue;

    // ① 长字面子串：held-out 任务的长片段原样出现在候选里。
    const normalizedTask = normalizeForShingles(taskText);
    if (
      normalizedTask.length >= opts.verbatimMinChars &&
      rawCandidate.includes(normalizedTask.toLowerCase())
    ) {
      findings.push({
        taskId: task.id,
        overlap: 1,
        sample: normalizedTask.slice(0, 120),
      });
      continue;
    }

    // ② shingle 覆盖率。
    const taskShingles = shingles(taskText, opts.shingleSize);
    if (taskShingles.length === 0) continue;
    let hit = 0;
    let firstHit = "";
    for (const sh of taskShingles) {
      if (haystack.includes(` ${sh} `)) {
        hit += 1;
        if (!firstHit) firstHit = sh;
      }
    }
    const overlap = hit / taskShingles.length;
    if (overlap >= opts.threshold) {
      findings.push({
        taskId: task.id,
        overlap,
        sample: firstHit.slice(0, 120),
      });
    }
  }

  return findings
    .sort((a, b) => b.overlap - a.overlap)
    .slice(0, 3);
}

/** 供日志/报告使用的一行摘要。 */
export function describeContamination(findings: readonly ContaminationFinding[]): string {
  if (findings.length === 0) return "no held-out leakage detected";
  return findings
    .map((f) => `${f.taskId}(${(f.overlap * 100).toFixed(0)}%: ${f.sample})`)
    .join("; ");
}
