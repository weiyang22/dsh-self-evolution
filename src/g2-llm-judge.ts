/**
 * G2 LLM 判分 — v2.4.2 窗口节流告警。
 */
export interface JudgeRunHandle {
  result: Promise<{ output: Array<{ type: string; text?: string }>; stopReason: string }>;
  dispose: () => Promise<void> | void;
}
export interface JudgeStartOpts {
  label: string;
  prompt: Array<{ type: "text"; text: string }>;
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

export async function judgeSkillUsefulness(
  seam: JudgeSeam,
  taskQuery: string,
  guidance: string,
): Promise<number | null> {
  const prompt = JUDGE_PROMPT_TEMPLATE.replace("{TASK}", () => taskQuery).replace(
    "{GUIDANCE}",
    () => guidance.slice(0, MAX_GUIDANCE_CHARS),
  );
  let run: JudgeRunHandle | undefined;
  try {
    const opts: JudgeStartOpts = {
      label: "evolution-g2-judge",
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
    return parseScore(text);
  } catch (err) {
    warnThrottled(`g2 judge unavailable, falling back to retrieval scoring: ${(err as Error).message}`);
    return null;
  } finally {
    if (run) await Promise.resolve(run.dispose()).catch(() => undefined);
  }
}

export function parseScore(text: string): number | null {
  const re = /(?<![\d.-])(?:\d+(?:\.\d+)?|\.\d+)(?!\d)/g;
  for (const match of text.matchAll(re)) {
    const v = Number(match[0]);
    if (Number.isFinite(v) && v >= 0 && v <= 1) return v;
  }
  return null;
}
