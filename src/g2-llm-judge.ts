/**
 * G2 LLM 判分 — 用 subagent 评估 skill 对任务的真实效用。
 *
 * 效度缺陷修复：原 evaluateSkillAgainstTasks 用 BM25 检索排名作为分数，
 * 测的是「能否被检索到」而非「是否有用」——一个措辞与 query 匹配但内容
 * 空洞的 skill 能通过评测，真正有用但措辞不同的 skill 反而可能被误杀。
 *
 * 本模块让 LLM 阅读任务与 skill 内容，判断后者对前者的真实效用（0-1）。
 * 调用方用「目标 skill 分数 vs 无关替代 skill 分数」构造 injected/baseline
 * 对，替代原来基于检索排名的对。
 *
 * 无 subagent 接缝时由调用方回退到检索评分（本模块不负责 fallback，
 * 返回 null 表示「本次判分不可用」）。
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

/** 评测用 subagent 接缝（与 reflector 同源，duck-type 避免硬依赖）。 */
export interface JudgeSeam {
  /**
   * 真实 DSH SubagentRuntime 只有 `startActivation`（v2.2 修复：旧版只调
   * `start`，生产环境永远抛 TypeError 并静默回退检索评分）；同时保留
   * `start(provider, opts)` 以兼容既有 mock 与旧宿主。
   */
  subagents: {
    start?(
      provider: string,
      opts: JudgeStartOpts,
    ): Promise<JudgeRunHandle>;
    startActivation?(opts: JudgeStartOpts & {
      provider: string;
      delivery?: "caller";
    }): Promise<JudgeRunHandle>;
  };
  /** 父会话/agent（subagent 挂靠点）。 */
  parent: unknown;
  /** 取消信号（插件 dispose 时中断进行中的判分）。 */
  signal: AbortSignal;
}

const JUDGE_PROMPT_TEMPLATE = `You are evaluating whether a piece of guidance helps complete a task.

Task: {TASK}

Guidance: {GUIDANCE}

Rate from 0.0 to 1.0 how much this guidance helps complete the task:
- 1.0 = directly provides the key method, insight, or steps needed
- 0.5 = partially relevant but not directly actionable
- 0.0 = irrelevant, generic, or misleading

Respond with ONLY a single number between 0 and 1 (for example: 0.7). No other text.`;

/** 截断过长的 guidance，避免判分 prompt 超预算。 */
const MAX_GUIDANCE_CHARS = 2000;

/** 单次判分超时（ms）——subagent 挂起时不让后台评测永久卡死。 */
const JUDGE_TIMEOUT_MS = 60_000;

/**
 * 让 LLM 判分：guidance 对任务 query 的效用（0-1）。
 *
 * 返回 null 表示判分不可用（subagent 失败、超时、输出不可解析），
 * 由调用方决定 fallback 策略（通常回退到检索评分）。
 */
export async function judgeSkillUsefulness(
  seam: JudgeSeam,
  taskQuery: string,
  guidance: string,
): Promise<number | null> {
  // 用替换函数而非字符串第二参数：杜绝 guidance/taskQuery 里的 `$&`、
  // `` $` `` 等特殊替换模式，以及链式 replace 时 `{GUIDANCE}` 被 taskQuery
  // 先填进 Task 槽的互相污染（probe query 常含 prompt 模板/正则字面量）。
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
      run = await seam.subagents.startActivation({
        ...opts,
        provider: "spawn",
        delivery: "caller",
      });
    } else if (typeof seam.subagents.start === "function") {
      run = await seam.subagents.start("spawn", opts);
    } else {
      throw new Error("subagent runtime has neither startActivation nor start");
    }
    // 超时兜底：subagent 挂起（provider 卡住 / result 永不 settle）时不让
    // 后台评测永久卡死（skill 会停在 pending-eval 且无日志）。
    const result = await Promise.race([
      run.result,
      new Promise<never>((_, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`g2 judge timeout after ${JUDGE_TIMEOUT_MS}ms`)),
          JUDGE_TIMEOUT_MS,
        );
        // 不让 timer 挂住进程退出。
        (timer as { unref?: () => void }).unref?.();
      }),
    ]);
    const text = result.output
      .filter(
        (block): block is { type: "text"; text: string } =>
          block.type === "text" && typeof block.text === "string",
      )
      .map((block) => block.text)
      .join("\n");
    return parseScore(text);
  } catch (err) {
    warnOnceOnce(`g2 judge unavailable, falling back to retrieval scoring: ${(err as Error).message}`);
    return null;
  } finally {
    // dispose 自身 reject 不能炸穿已成功的判分（或超时路径）。
    if (run) await Promise.resolve(run.dispose()).catch(() => undefined);
  }
}

let judgeFailureWarned = false;
function warnOnceOnce(message: string): void {
  if (judgeFailureWarned) return;
  judgeFailureWarned = true;
  // eslint-disable-next-line no-console
  console.warn(`[self-evolution] ${message} (further failures silent)`);
}

/**
 * 从 LLM 输出解析 0-1 分数；不可解析 → null。
 *
 * matchAll 收集全部候选、取第一个落在 [0,1] 的——「Confidence: 0.9.
 * Score: 0.5」取 0.9（第一个）、「1.5 (too high), say 0.8」跳过越界的
 * 1.5 取 0.8，而不是像「取首个匹配、越界即放弃」那样整场回退。
 */
export function parseScore(text: string): number | null {
  // 负 lookbehind 排除 "-0.3" 这类负数；负 lookahead 排除 "10" 这类
  // 多位数；第二个分支接受 ".5" 这类无整数位的小数。
  const re = /(?<![-\d.])(?:(?:[01](?:\.\d+)?)|(?:\.\d+))(?!\d)/g;
  for (const m of text.matchAll(re)) {
    const v = Number.parseFloat(m[0]);
    if (Number.isFinite(v) && v >= 0 && v <= 1) return v;
  }
  return null;
}
