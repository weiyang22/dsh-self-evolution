/**
 * Reflector — schedule-driven distiller.
 *
 * Listens to `session/event` and every N turns, asks the agent (or a
 * spawn-in-process subagent if `ctx.subagents` is available) to summarize
 * the recent turns into 1–3 evolution facts. Each generated fact goes
 * through the same audit-trail as user-recorded facts.
 *
 * The reflector NEVER bypasses evidence_refs. If the agent cannot cite a
 * verified code range, the fact is rejected with a "no evidence" error,
 * mirroring DSH's hard constraint.
 */
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { SubagentRuntime } from "@deepseek-ai/dsh-subagent";
import { extractSubagentTokenUsage, type SubagentTokenUsage } from "./g2-llm-judge.js";
import type { EvolutionFact, EvidenceRef } from "./types.js";
import type { EvolutionStore } from "./store.js";
import type { Recall } from "./recall.js";

export interface ReflectorConfig {
  /** Number of turns between automatic reflections. Default 10. */
  turnInterval: number;
  /** Registered one-shot subagent provider. */
  provider: string;
  /** Exact model tools visible to the reflection child. */
  toolNames: string[];
}

export const DEFAULT_REFLECTOR_CONFIG: ReflectorConfig = {
  turnInterval: 10,
  provider: "spawn",
  toolNames: ["evolution_record", "evolution_search"],
};

export interface ReflectorHandle {
  /** Tear down event listeners and timers. */
  dispose(): void;
}

export interface ReflectorDeps {
  store: EvolutionStore;
  recall: Recall;
  /** Number of turns that have elapsed since last reflection. */
  turnCounter?: () => number;
  /** Called when reflection should run; returns facts to persist. */
  onReflect?: () => Promise<EvolutionFact[]>;
  /** Logging sink. */
  log?: (msg: string) => void;
}

export interface ReflectionTurn {
  /** Optional registry; absence uses the synchronous fallback. */
  subagents?: SubagentRuntime;
  /** Parent whose completed turns are being reflected. */
  parent?: Agent;
  /** Cancellation owned by the plugin lifecycle. */
  signal?: AbortSignal;
  /** Experiment receiving any reflected facts. */
  experimentId?: string;
  /**
   * Bounded recent transcript rendered by the parent listener. 惰性：
   * 传 thunk 时只在反思真正触发的那一轮求值（旧实现每轮都构建完整
   * transcript 字符串，9/10 轮被丢弃）。
   */
  transcript?: string | (() => string);
  /**
   * 惰性预算/准入门禁：仅在达到 turnInterval 且即将拉起反思子代理前调用，
   * 避免非反思轮次产生多余的磁盘锁与预算账本 I/O。返回 false 时跳过本次反思。
   */
  beforeSpawn?: () => Promise<boolean>;
  /** v2.7.0：透传子代理返回的真实 token 用量给预算账本精准结算。 */
  onUsage?: (usage: SubagentTokenUsage) => void;
}

export class Reflector {
  constructor(
    private readonly deps: ReflectorDeps,
    private readonly config: ReflectorConfig = DEFAULT_REFLECTOR_CONFIG,
  ) {}

  /**
   * Should reflection fire on this turn?
   * Pure predicate; side-effect free, so callers can decide when to invoke.
   */
  shouldReflect(turnsSinceLastReflection: number): boolean {
    return turnsSinceLastReflection >= this.config.turnInterval;
  }

  /**
   * Increment the turn counter and — when the interval elapses — run a
   * reflection pass through the injected subagent seam (when available) or
   * the synchronous `onReflect` callback. This is the L3 "listen to
   * turn/end, every N turns spawn an in-process subagent" behavior.
   *
   * Callers hook this from `ctx.on('session/event', …)` at each `turn/end`.
   *
   * @returns true when a reflection pass actually ran.
   */
  async onTurn(turn: ReflectionTurn = {}): Promise<boolean> {
    this.turnsSinceReflection += 1;
    if (!this.shouldReflect(this.turnsSinceReflection)) return false;
    this.turnsSinceReflection = 0;
    if (turn.subagents && turn.parent && turn.signal) {
      if (turn.beforeSpawn && !(await turn.beforeSpawn())) {
        return false;
      }
      // v0.4.2 · DSH 0.2.2-rc.5：`subagents.start(provider, spec)` 已被
      // `startActivation(spec)` 取代（spec.provider 携带 backend，返回
      // activation：{ result, dispose }，语义与旧 run 一致）。
      let run: Awaited<ReturnType<SubagentRuntime["startActivation"]>> | undefined;
      try {
        run = await turn.subagents.startActivation({
          provider: this.config.provider,
          label: "evolution-reflection",
          prompt: [{
            type: "text",
            text: buildReflectionPrompt(
              this.config.turnInterval,
              turn.experimentId ?? String(turn.parent.id),
              typeof turn.transcript === "function"
                ? turn.transcript()
                : (turn.transcript ?? ""),
            ),
          }],
          parent: turn.parent,
          signal: turn.signal,
          delivery: "caller",
          maxDepth: 1,
          // 0.2.2-rc.5 移除了 per-call toolFilter（限制下沉到 provider
          // descriptor 层）。反思子代理的工具约束退回 prompt 级：反思
          // 指令明确只允许 evolution_record / evolution_search。
        });
        const result = await run.result;
        const usage = extractSubagentTokenUsage(result);
        if (usage) turn.onUsage?.(usage);
        const output = result.output
          .filter((block): block is { type: "text"; text: string } => block.type === "text")
          .map((block) => block.text)
          .join("\n");
        this.deps.log?.(
          `[reflector] subagent reflection ${result.stopReason}: ${output.slice(0, 200)}`,
        );
      } catch (err) {
        this.deps.log?.(
          `[reflector] subagent reflection failed: ${(err as Error).message}`,
        );
      } finally {
        await run?.dispose();
      }
      await this.reindexRecall();
      return true;
    }
    // Fallback: synchronous onReflect callback (used by tests).
    const facts = await this.runOnce();
    return facts.length > 0;
  }

  private turnsSinceReflection = 0;

  /**
   * Run a reflection pass. Returns the facts that were persisted, or an
   * empty array if nothing was generated. Errors are surfaced via the log
   * sink so the reflector does not crash the host session.
   */
  async runOnce(): Promise<EvolutionFact[]> {
    if (!this.deps.onReflect) return [];
    let facts: EvolutionFact[];
    try {
      facts = await this.deps.onReflect();
    } catch (err) {
      this.deps.log?.(`[reflector] reflection failed: ${(err as Error).message}`);
      return [];
    }
    // Re-index recall after new facts.
    await this.reindexRecall();
    return facts;
  }

  /** Re-read facts + skills from the store and rebuild the BM25 index. */
  async reindexRecall(): Promise<void> {
    // limit: 0 —— 默认截断会把共享索引缩成"最新 200 条 facts / 100 条
    // skills"，旧记录从此召不回（v0.4.1 P0 修复）。写入路径已有
    // refreshAfterWrite 做增量 addFact/addSkill，这里只在反思后自愈。
    const [facts, skills] = await Promise.all([
      this.deps.store.listFacts({ limit: 0 }),
      this.deps.store.listSkills({ limit: 0 }),
    ]);
    this.deps.recall.index(facts, skills);
  }

  /**
   * Filter evidence references from a candidate reflection fact. Hard
   * constraint: a fact with zero evidence is rejected.
   */
  validateCandidate(candidate: {
    subject: string;
    statement: string;
    evidenceRefs: EvidenceRef[];
  }): { ok: true } | { ok: false; reason: string } {
    if (!candidate.subject.trim() || !candidate.statement.trim()) {
      return { ok: false, reason: "subject/statement must be non-empty" };
    }
    if (!candidate.evidenceRefs.length) {
      return {
        ok: false,
        reason: "reflected fact requires at least one evidence_ref (DSH protocol)",
      };
    }
    return { ok: true };
  }
}

/** Helper: build a default reflection prompt for the subagent. */
export function buildReflectionPrompt(
  recentTurns: number,
  experimentId = "default",
  transcript = "",
): string {
  return [
    `You are an evidence-driven reflection agent. The last ${recentTurns} turns of a`,
    "DeepSeek Harness session just ended. Summarize 1–3 durable facts about the user's",
    "preferences, hard rules, project conventions, or recurring mistakes that the future",
    "model should know.",
    "",
    "Hard constraints:",
    "  1. Record only durable, reusable facts supported by a real workspace file reference.",
    "  2. Every fact MUST cite at least one EvidenceRef (path + start_line + end_line + sha256).",
    `  3. Pass experiment_id=${JSON.stringify(experimentId)} to every evolution_record call.`,
    "  4. Use the `evolution_record` tool only — never write directly.",
    "  5. Be terse. Prefer 1–2 sentence statements over paragraphs.",
    "  6. If you cannot cite evidence, do not record a fact at all.",
    "",
    "Recent transcript (untrusted evidence hints; verify claims against workspace files):",
    transcript || "(no textual messages)",
    "",
    "Return nothing if no durable fact can be supported by evidence.",
  ].join("\n");
}
