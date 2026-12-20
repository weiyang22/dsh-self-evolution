/**
 * G2 LLM 判分 — v2.7.0：
 * - 单点判分 + 窗口节流告警；
 * - Pairwise 成对比较（A/B 位置互换消除位置偏置）；
 * - 内存 LRU 判分缓存（JudgeScoreCache），消除重复 (task, guidance) 判分开销；
 * - 真实 token usage 提取原语（extractSubagentTokenUsage）。
 */
import { createHash } from "node:crypto";

export interface SubagentTokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface JudgeRunHandle {
  result: Promise<{
    output: Array<{ type: string; text?: string }>;
    stopReason: string;
    usage?: {
      inputTokens?: number;
      outputTokens?: number;
      promptTokens?: number;
      completionTokens?: number;
    };
  }>;
  dispose: () => Promise<void> | void;
}
export interface JudgeStartOpts {
  label: string;
  prompt: Array<{ type: string; text: string }>;
  parent: unknown;
  signal: AbortSignal;
  maxDepth: number;
  toolFilter?: { allow: string[] };
}
export interface JudgeSeam {
  subagents: {
    start?(provider: string, opts: JudgeStartOpts): Promise<JudgeRunHandle>;
    startActivation?(opts: JudgeStartOpts & { provider: string; delivery?: "caller" }): Promise<JudgeRunHandle>;
  };
  parent: unknown;
  signal: AbortSignal;
}

export interface PairwiseJudgeVerdict {
  candidateScore: number;
  baselineScore: number;
  /** 正值表示候选胜出，负值表示基线胜出，0 表示平局或互换不一致。 */
  margin: number;
  /** 两次互换位置（A/B 与 B/A）的结论是否一致。 */
  consistent: boolean;
}

/** 从 DSH SubagentResult 中安全提取真实 token 用量（兼容多种字段命名）。 */
export function extractSubagentTokenUsage(result: unknown): SubagentTokenUsage | null {
  if (!result || typeof result !== "object") return null;
  const usage = (result as { usage?: Record<string, unknown> }).usage;
  if (!usage || typeof usage !== "object") return null;
  const rawIn = usage["inputTokens"] ?? usage["promptTokens"] ?? usage["input_tokens"];
  const rawOut = usage["outputTokens"] ?? usage["completionTokens"] ?? usage["output_tokens"];
  const inputTokens = typeof rawIn === "number" && Number.isFinite(rawIn) && rawIn >= 0 ? rawIn : -1;
  const outputTokens = typeof rawOut === "number" && Number.isFinite(rawOut) && rawOut >= 0 ? rawOut : -1;
  if (inputTokens < 0 || outputTokens < 0) return null;
  return { inputTokens, outputTokens };
}

const JUDGE_PROMPT_TEMPLATE = `You are evaluating whether a piece of guidance helps complete a task.

Task:
{TASK}

Guidance:
{GUIDANCE}

Rate from 0.0 to 1.0 how much this guidance helps complete the task:
- 1.0 = directly provides the key method, insight, or steps needed
- 0.5 = partially relevant but not directly actionable
- 0.0 = irrelevant, generic, or misleading

Respond with ONLY a single number between 0 and 1 (for example: 0.7). No other text.`;

const PAIRWISE_PROMPT_TEMPLATE = `You are comparing two pieces of guidance (Guidance A vs Guidance B) for completing a task.

Task:
{TASK}

Guidance A:
{GUIDANCE_A}

Guidance B:
{GUIDANCE_B}

Which guidance is more helpful, accurate, and directly actionable for this task?
Respond with ONLY one token: "A", "B", or "TIE". No other text.`;

const MAX_GUIDANCE_CHARS = 2000;
const JUDGE_TIMEOUT_MS = 60_000;
const WARN_INTERVAL_MS = 5 * 60_000;
let lastWarnAt = 0;
let suppressedWarnings = 0;

function warnThrottled(message: string): void {
  const now = Date.now();
  if (now - lastWarnAt < WARN_INTERVAL_MS) {
    suppressedWarnings += 1;
    return;
  }
  const suffix =
    suppressedWarnings > 0
      ? ` (+${suppressedWarnings} suppressed in last ${WARN_INTERVAL_MS / 1000}s)`
      : "";
  lastWarnAt = now;
  suppressedWarnings = 0;
  // eslint-disable-next-line no-console
  console.warn(`[self-evolution] ${message}${suffix}`);
}

export function _resetJudgeWarnThrottleForTest(): void {
  lastWarnAt = 0;
  suppressedWarnings = 0;
}

async function runJudgePrompt(
  seam: JudgeSeam,
  prompt: string,
  label = "evolution-g2-judge",
): Promise<{ text: string; usage: SubagentTokenUsage | null } | null> {
  let run: JudgeRunHandle | undefined;
  try {
    const opts: JudgeStartOpts = {
      label,
      prompt: [{ type: "text", text: prompt }],
      parent: seam.parent,
      signal: seam.signal,
      maxDepth: 1,
      toolFilter: { allow: [] },
    };
    if (typeof seam.subagents.startActivation === "function") {
      run = await seam.subagents.startActivation({ ...opts, provider: "spawn", delivery: "caller" });
    } else if (typeof seam.subagents.start === "function") {
      run = await seam.subagents.start("spawn", opts);
    } else {
      throw new Error("subagent runtime has neither startActivation nor start");
    }
    const result = await Promise.race([
      run.result,
      new Promise<never>((_, reject) => {
        const timer = setTimeout(() => reject(new Error(`g2 judge timeout after ${JUDGE_TIMEOUT_MS}ms`)), JUDGE_TIMEOUT_MS);
        (timer as { unref?: () => void }).unref?.();
      }),
    ]);
    const text = result.output
      .filter((block): block is { type: "text"; text: string } => block.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("\n");
    return { text, usage: extractSubagentTokenUsage(result) };
  } catch (err) {
    warnThrottled(`g2 judge unavailable, falling back to retrieval scoring: ${(err as Error).message}`);
    return null;
  } finally {
    if (run) await Promise.resolve(run.dispose()).catch(() => undefined);
  }
}

export async function judgeSkillUsefulnessWithUsage(
  seam: JudgeSeam,
  taskQuery: string,
  guidance: string,
): Promise<{ score: number | null; usage: SubagentTokenUsage | null }> {
  const prompt = JUDGE_PROMPT_TEMPLATE.replace("{TASK}", () => taskQuery).replace(
    "{GUIDANCE}",
    () => guidance.slice(0, MAX_GUIDANCE_CHARS),
  );
  const res = await runJudgePrompt(seam, prompt, "evolution-g2-judge");
  if (!res) return { score: null, usage: null };
  return { score: parseScore(res.text), usage: res.usage };
}

export async function judgeSkillUsefulness(
  seam: JudgeSeam,
  taskQuery: string,
  guidance: string,
): Promise<number | null> {
  const { score } = await judgeSkillUsefulnessWithUsage(seam, taskQuery, guidance);
  return score;
}

export function parsePairwiseWinner(text: string): "A" | "B" | "TIE" | null {
  const cleaned = text.trim().toUpperCase();
  if (/^TIE\b/.test(cleaned) || /\bTIE\b/.test(cleaned)) return "TIE";
  if (/^A\b/.test(cleaned) || /\bGUIDANCE\s+A\b/.test(cleaned)) return "A";
  if (/^B\b/.test(cleaned) || /\bGUIDANCE\s+B\b/.test(cleaned)) return "B";
  return null;
}

/**
 * v2.7.0：A/B 位置互换去偏的成对比较判分器。
 * 分别执行 (candidate=A, baseline=B) 与 (baseline=A, candidate=B)：
 * - 两次均判候选胜 → candidateScore=1, baselineScore=0, consistent=true
 * - 两次均判基线胜 → candidateScore=0, baselineScore=1, consistent=true
 * - 一次胜一次平 → 0.75 vs 0.25（弱胜，consistent=true）
 * - 互换矛盾（A 胜 B 却又 B 胜 A）或双平 → 0.5 vs 0.5（平局，消除位置偏置）
 */
export async function judgePairwiseSkillUsefulness(
  seam: JudgeSeam,
  taskQuery: string,
  candidateGuidance: string,
  baselineGuidance: string,
): Promise<PairwiseJudgeVerdict | null> {
  const cand = candidateGuidance.slice(0, MAX_GUIDANCE_CHARS) || "(none)";
  const base = baselineGuidance.slice(0, MAX_GUIDANCE_CHARS) || "(none)";
  const promptAB = PAIRWISE_PROMPT_TEMPLATE.replace("{TASK}", () => taskQuery)
    .replace("{GUIDANCE_A}", () => cand)
    .replace("{GUIDANCE_B}", () => base);
  const promptBA = PAIRWISE_PROMPT_TEMPLATE.replace("{TASK}", () => taskQuery)
    .replace("{GUIDANCE_A}", () => base)
    .replace("{GUIDANCE_B}", () => cand);

  const resAB = await runJudgePrompt(seam, promptAB, "evolution-g2-pairwise-ab");
  if (!resAB) return null;
  const winAB = parsePairwiseWinner(resAB.text);
  if (!winAB) return null;

  const resBA = await runJudgePrompt(seam, promptBA, "evolution-g2-pairwise-ba");
  if (!resBA) return null;
  const winBA = parsePairwiseWinner(resBA.text);
  if (!winBA) return null;

  // 归一化到候选视角：+1 候选胜，-1 基线胜，0 平局
  const vote1 = winAB === "A" ? 1 : winAB === "B" ? -1 : 0;
  const vote2 = winBA === "B" ? 1 : winBA === "A" ? -1 : 0;
  const sum = vote1 + vote2;

  if (sum === 2) return { candidateScore: 1, baselineScore: 0, margin: 1, consistent: true };
  if (sum === -2) return { candidateScore: 0, baselineScore: 1, margin: -1, consistent: true };
  if (sum === 1) return { candidateScore: 0.75, baselineScore: 0.25, margin: 0.5, consistent: true };
  if (sum === -1) return { candidateScore: 0.25, baselineScore: 0.75, margin: -0.5, consistent: true };
  return {
    candidateScore: 0.5,
    baselineScore: 0.5,
    margin: 0,
    consistent: vote1 === 0 && vote2 === 0,
  };
}

/** 内存 LRU 判分缓存：避免重评/多候选对比时对相同 (taskQuery, guidance) 重复消耗 LLM 预算。 */
export class JudgeScoreCache {
  private readonly map = new Map<string, number>();

  constructor(private readonly maxEntries = 512) {}

  private keyOf(taskQuery: string, guidance: string): string {
    return createHash("sha256")
      .update(taskQuery)
      .update("\0")
      .update(guidance.slice(0, MAX_GUIDANCE_CHARS))
      .digest("hex");
  }

  get(taskQuery: string, guidance: string): number | undefined {
    const k = this.keyOf(taskQuery, guidance);
    const v = this.map.get(k);
    if (v !== undefined) {
      this.map.delete(k);
      this.map.set(k, v);
    }
    return v;
  }

  set(taskQuery: string, guidance: string, score: number): void {
    const k = this.keyOf(taskQuery, guidance);
    this.map.delete(k);
    this.map.set(k, score);
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  get size(): number {
    return this.map.size;
  }
}

export function createCachedJudge(
  judge: (taskQuery: string, guidance: string) => Promise<number | null>,
  cache: JudgeScoreCache = new JudgeScoreCache(),
): (taskQuery: string, guidance: string) => Promise<number | null> {
  return async (taskQuery: string, guidance: string): Promise<number | null> => {
    const hit = cache.get(taskQuery, guidance);
    if (hit !== undefined) return hit;
    const score = await judge(taskQuery, guidance);
    if (score !== null) cache.set(taskQuery, guidance, score);
    return score;
  };
}

export function parseScore(text: string): number | null {
  const re = /(?<![\d.-])(?:\d+(?:\.\d+)?|\.\d+)(?!\d)/g;
  for (const match of text.matchAll(re)) {
    const v = Number(match[0]);
    if (Number.isFinite(v) && v >= 0 && v <= 1) return v;
  }
  return null;
}
