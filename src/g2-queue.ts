/**
 * g2-queue — G2 技能评测后台队列与预算感知判分器（v2.7.1）。
 *
 * 从 `src/index.ts` 抽离：
 * - 将原模块级全局 `g2Controllers`/`g2Operations` 收敛为实例级 `G2EvalQueue`，
 *   避免多插件实例/测试间状态串扰；
 * - 统一 `makeBudgetedJudge()`，同时支持 `JudgeScoreCache` 缓存命中免扣费、
 *   `PersistentBudgetGuard` 逐次预留结算与真实 token usage 回传；
 * - 封装 G2 评测通过后的运行时 `ctx.skills` 重注册与托管 `SKILL.md` 原子落盘（R15/R17）。
 */
import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { EvalResult } from "./g2-eval.js";
import {
  JudgeScoreCache,
  judgeSkillUsefulnessWithUsage,
  type JudgeSeam,
} from "./g2-llm-judge.js";
import {
  buildProbeTasks,
  dedupeTasks,
  evaluateSkillAgainstTasks,
  evaluateSkillWithJudge,
  interleaveTasks,
  loadScopedEvalTasks,
} from "./g2-provider.js";
import { runSkillEval } from "./g2-runner.js";
import { renderSkillMarkdown } from "./promoter.js";
import { Recall } from "./recall.js";
import { estimateTextTokens, type PersistentBudgetGuard } from "./rsi/budget-ledger.js";
import { writeSkillMarkdown } from "./skill-files.js";
import type { SkillRegistry } from "./skill-registry.js";
import type { IEvolutionStore } from "./store-interface.js";
import { guardAutonomousLlmCall } from "./v250-wiring.js";
import type { VectorIndex } from "./vector-index.js";

export interface G2QueueDeps {
  ctx: Context;
  store: IEvolutionStore;
  recall: Recall;
  skillRegistry: SkillRegistry;
  skillsRoot: string;
  storageRoot: string;
  defaultExperimentId: string;
  budgetGuard: PersistentBudgetGuard;
  judgeScoreCache?: JudgeScoreCache;
  vectorIndex?: VectorIndex;
}

/**
 * 包装单次判分模型调用：LRU 缓存命中免扣费、逐次原子预算预留、真实 token usage 结算。
 */
export function makeBudgetedJudge(
  seam: JudgeSeam,
  budgetGuard: PersistentBudgetGuard,
  source: "g2-judge" | "rsi-evaluator",
  cache?: JudgeScoreCache,
): (query: string, guidance: string) => Promise<number | null> {
  return async (query: string, guidance: string): Promise<number | null> => {
    if (cache) {
      const cached = cache.get(query, guidance);
      if (cached !== undefined) return cached;
    }
    const inTokens = estimateTextTokens(query) + estimateTextTokens(guidance.slice(0, 2000)) + 96;
    const estCost = Math.max(0.0001, budgetGuard.estimateCostUsd(inTokens, 16));
    const gate = await guardAutonomousLlmCall(budgetGuard, source, estCost);
    if (!gate.check.allowed) {
      return null;
    }
    try {
      const { score, usage } = await judgeSkillUsefulnessWithUsage(seam, query, guidance);
      await gate.commitUsage(usage ?? { inputTokens: inTokens, outputTokens: 16 });
      if (score !== null && cache) cache.set(query, guidance, score);
      return score;
    } catch (err) {
      await gate.commitUsage({ inputTokens: inTokens, outputTokens: 0 });
      throw err;
    }
  };
}

export class G2EvalQueue {
  private readonly controllers = new Set<AbortController>();
  private readonly operations = new Set<Promise<unknown>>();

  constructor(private readonly deps: G2QueueDeps) {}

  enqueue(skillId: string, agent?: Agent): void {
    setImmediate(() => {
      const op = this.runOne(skillId, agent).catch((err: unknown) => {
        this.deps.ctx.logger.warn(
          `[self-evolution] G2 eval failed for ${skillId}: ${(err as Error).message}`,
        );
      });
      this.operations.add(op);
      void op.finally(() => this.operations.delete(op));
    });
  }

  abortAll(reason: Error): void {
    for (const controller of [...this.controllers]) {
      controller.abort(reason);
    }
  }

  pendingOperations(): Promise<unknown>[] {
    return [...this.operations];
  }

  private async runOne(skillId: string, agent?: Agent): Promise<void> {
    const {
      ctx,
      store,
      recall,
      skillRegistry,
      skillsRoot,
      storageRoot,
      defaultExperimentId,
      budgetGuard,
      judgeScoreCache,
      vectorIndex,
    } = this.deps;

    const skill = await store.getSkill(skillId);
    if (!skill) return;

    const controller = new AbortController();
    this.controllers.add(controller);

    let provider: ((sid: string) => Promise<EvalResult[]>) | undefined;
    const subagents = ctx.get("subagents") as JudgeSeam["subagents"] | undefined;
    const judge =
      subagents && agent
        ? makeBudgetedJudge(
            { subagents, parent: agent, signal: controller.signal },
            budgetGuard,
            "g2-judge",
            judgeScoreCache,
          )
        : undefined;

    try {
      if (skill.sourceFactIds.length > 0) {
        const scopeId = skill.experimentId ?? defaultExperimentId;
        // R16：仅默认工作区允许回退全局元题，非默认工作区不混入全局题
        const scopedTasks = await loadScopedEvalTasks(storageRoot, scopeId, {
          allowGlobalFallback: scopeId === defaultExperimentId,
        });
        provider = async (sid) => {
          const [facts, skillsAll] = await Promise.all([
            store.listFacts({ limit: 0, experimentId: scopeId }),
            store.listSkills({ limit: 0, experimentId: scopeId }),
          ]);
          const target = skillsAll.find((s) => s.skillId === sid);
          if (!target) return [];
          const probes = buildProbeTasks(
            target,
            facts.filter((f) => target.sourceFactIds.includes(f.factId)),
          );
          const tasks = dedupeTasks(interleaveTasks(probes, scopedTasks));
          const makeIndex = (include: boolean) => {
            const r = new Recall();
            const set = include ? skillsAll : skillsAll.filter((s) => s.skillId !== sid);
            r.index(facts, set);
            return r;
          };
          if (judge) {
            const llmResults = await evaluateSkillWithJudge(target, tasks, makeIndex, judge);
            if (llmResults) return llmResults;
          }
          return evaluateSkillAgainstTasks(target, tasks, makeIndex);
        };
      }
    } catch (err) {
      ctx.logger.warn(`[self-evolution] G2 eval skipped for ${skillId}: ${(err as Error).message}`);
    }

    try {
      const status = await runSkillEval(store, skillId, provider);
      if (status !== "pending-eval") {
        ctx.logger.info(`[self-evolution] G2 eval: ${skillId} → ${status}`);
      }
      if (status === "tombstoned") {
        vectorIndex?.remove(skillId);
        const retired = await skillRegistry.retire(
          skillId,
          skill.name,
          skillsRoot,
          skill.experimentId,
        );
        if (retired) {
          ctx.logger.info(
            `[self-evolution] retired tombstoned skill ${skill.name} (runtime + managed disk)`,
          );
        }
      }
      if (status !== "pending-eval") {
        const updated = await store.getSkill(skillId);
        if (updated) recall.addSkill(updated);
        // R15 + R17：仅在 G2 verified 后才同步运行时 ctx.skills 注册并原子落盘托管 SKILL.md
        if (status === "verified" && updated) {
          await this.publishVerifiedSkill(updated);
        }
      }
    } catch (err) {
      ctx.logger.warn(`[self-evolution] G2 eval failed for ${skillId}: ${(err as Error).message}`);
    } finally {
      this.controllers.delete(controller);
    }
  }

  private async publishVerifiedSkill(
    updated: NonNullable<Awaited<ReturnType<IEvolutionStore["getSkill"]>>>,
  ): Promise<void> {
    const { ctx, skillRegistry, skillsRoot } = this.deps;
    const skillsSeam = ctx.get("skills") as
      | {
          register(registration: {
            name: string;
            description: string;
            content: string;
            invocation?: { modelInvocable: boolean; userInvocable: boolean };
          }): () => void;
        }
      | undefined;

    if (skillsSeam) {
      try {
        await skillRegistry.retire(updated.skillId, updated.name);
        const dispose = skillsSeam.register({
          name: updated.name,
          description: updated.description,
          content: updated.content,
          invocation: updated.invocation ?? { modelInvocable: true, userInvocable: false },
        });
        skillRegistry.track(updated.skillId, {
          name: updated.name,
          ...(updated.experimentId ? { experimentId: updated.experimentId } : {}),
          ...(typeof dispose === "function" ? { dispose } : {}),
        });
      } catch (err) {
        ctx.logger.warn(
          `[self-evolution] runtime skill re-register failed for ${updated.name}: ${(err as Error).message}`,
        );
      }
    }

    if (skillsRoot) {
      try {
        const md = updated.content.trimStart().startsWith("---")
          ? updated.content
          : renderSkillMarkdown({
              name: updated.name,
              description: updated.description,
              content: updated.content,
              invocation: updated.invocation,
              sourceFactIds: updated.sourceFactIds,
              evidenceRefs: updated.evidenceRefs,
            });
        const file = await writeSkillMarkdown(skillsRoot, updated.name, md, {
          skillId: updated.skillId,
          experimentId: updated.experimentId,
        });
        ctx.logger.info(`[self-evolution] persisted verified skill ${updated.name} → ${file.path}`);
      } catch (err) {
        ctx.logger.warn(
          `[self-evolution] SKILL.md write skipped/failed (runtime-only): ${(err as Error).message}`,
        );
      }
    }
  }
}
