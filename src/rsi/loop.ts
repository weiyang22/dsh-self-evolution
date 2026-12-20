/**
 * RSILoop — 闭环主循环（v2.6.0 · 修复 R01/R03/R12/R13/R14/R19/R24/R25）：
 *
 * 1. R01：移除末尾冗余 `putRsiState`，岛迁移读取原子提交返回的 `state2.generation`；
 * 2. R03：预算预留/结算下沉到每次 `runSubagent` 模型激活边界，达上限立即拦截不再激活；
 * 3. R12：`approve`/`rollback`/`pareto`/`lineage` 强校验当前工作区归属；
 * 4. R13：`onApplySkill` 中止/失败时自动回滚存储记录（内容/描述/评测状态/来源），
 *    隔离区快照使用不可覆盖的独立操作 ID；
 * 5. R14：禁止回滚旧变体覆盖较新的已应用版本；
 * 6. R19/R25：每轮仅加载一次任务快照，先切分 bench/heldout 再提案（留出题绝不进入提案提示），
 *    提案、评分、归档基准证据三处复用同一快照；
 * 7. R24：`onAfterApply` 透传 `{ skillId, experimentId, contentHash }` 按 ID 精确复评。
 */
import type { SubagentRuntime } from "@deepseek-ai/dsh-subagent";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { randomUUID } from "node:crypto";

import type { EvolutionStore } from "../store.js";
import type { Recall } from "../recall.js";
import {
  DEFAULT_EXPERIMENT_ID,
  type EvidenceRef,
  type EvolutionSkill,
  type EvolutionVariant,
  type RsiLoopState,
  type RsiRunRecord,
} from "../types.js";
import type { EvalTask, LoadedEvalTasksSnapshot } from "../g2-provider.js";
import {
  loadEvalTasksSnapshotIfExists,
  loadScopedEvalTasksWithSource,
} from "../g2-provider.js";
import type { DailyBudgetGuard } from "../cost.js";
import { estimateTextTokens, type PersistentBudgetGuard } from "./budget-ledger.js";
import { computeNextRsiState, guardAutonomousLlmCall } from "../v250-wiring.js";
import { verifyEvidenceRefs } from "../evidence-gate.js";
import type { SandboxRunner } from "./sandbox.js";
import {
  splitTasksDeterministic,
  type CascadeEvaluator,
  type EvaluateInput,
} from "./evaluator.js";
import {
  assignIsland,
  bestPassedVariant,
  computeCellElites,
  featureCellOf,
  isStagnated,
  lineageOf,
  noveltyOf,
  parentWeights,
  passesNoveltyGate,
  paretoFront,
  planIslandMigration,
  sampleInspiration,
  sampleParent,
  sampleParentExcluding,
  selectPruneVictims,
  selectTopK,
} from "./archive.js";
import { summarizeFailures, toFailureInsight } from "./taxonomy.js";
import { ucb1Select } from "./bandit.js";
import type { ProposalStrategy } from "./bandit.js";
import {
  applySearchReplaceDiff,
  buildDiagnosisPrompt,
  buildFixPrompt,
  buildCrossoverPrompt,
  buildProposalPrompt,
  parseDiagnosis,
  parseProposals,
  redactSecrets,
  validateProposal,
  type ProposalContext,
  type ProposalDiagnosis,
  type RsiProposal,
} from "./proposer.js";

export type RsiMode = "observe" | "skill-only" | "supervised";

export interface RsiConfig {
  mode: RsiMode;
  maxVariants: number;
  islands: number;
  proposalsPerTick: number;
  requireImprovement: boolean;
  noveltyThreshold: number;
  provider: string;
  maxNoveltyAttempts?: number;
  migrationInterval?: number;
  dynamicThresholdFloor?: number;
  semanticGrayThreshold?: number;
  /** R19：留出集切分比例（与 CascadeEvaluator 保持一致，默认 0.3）。 */
  heldoutRatio?: number;
}

export const DEFAULT_RSI_CONFIG: RsiConfig = {
  mode: "observe",
  maxVariants: 200,
  islands: 3,
  proposalsPerTick: 2,
  requireImprovement: true,
  noveltyThreshold: 0.05,
  provider: "spawn",
  maxNoveltyAttempts: 3,
  migrationInterval: 10,
  dynamicThresholdFloor: 0.4,
  semanticGrayThreshold: 0.92,
  heldoutRatio: 0.3,
};

export interface AfterApplyMeta {
  skillId?: string;
  experimentId?: string;
  contentHash?: string;
}

export interface RsiLoopDeps {
  store: EvolutionStore;
  recall: Recall;
  sandbox: SandboxRunner;
  evaluator: CascadeEvaluator;
  config: RsiConfig;
  experimentId?: string;
  log?: (msg: string) => void;
  subagents?: SubagentRuntime;
  parent?: Agent;
  signal?: AbortSignal;
  workspaceRoot?: string;
  onPropose?: (prompt: string) => Promise<RsiProposal[]>;
  onDiagnose?: (prompt: string) => Promise<ProposalDiagnosis | null>;
  onApplySkill?: (name: string, content: string, experimentId?: string) => Promise<boolean>;
  semanticSimilarity?: (a: string, b: string) => Promise<number | null>;
  noveltyJudge?: (candidate: string, nearest: EvolutionVariant) => Promise<boolean | null>;
  rng?: () => number;
  judgeFactory?: (agent?: Agent) => ((q: string, g: string) => Promise<number | null>) | undefined;
  /** R24：透传目标技能 ID、工作区与内容哈希，按 ID 精确复评。 */
  onAfterApply?: (name: string, agent?: Agent, meta?: AfterApplyMeta) => Promise<void>;
  codeEval?: {
    run: (input: {
      target: string;
      payload: string;
      parentPayload?: string;
      workspaceRoot?: string;
    }) => Promise<{ score: number; parentScore: number; ok: boolean; detail: string } | null>;
  };
  budgetGuard?: DailyBudgetGuard;
  persistentBudgetGuard?: PersistentBudgetGuard;
}

export interface RsiSessionContext {
  agent?: Agent;
  experimentId?: string;
  workspaceRoot?: string;
}

export interface TickResult {
  run: RsiRunRecord;
  variants: EvolutionVariant[];
  stagnated: boolean;
}

export class RSILoop {
  private tickChain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: RsiLoopDeps) {}

  private log(msg: string): void {
    this.deps.log?.(`[rsi-loop] ${msg}`);
  }

  private readonly rng = (): number => (this.deps.rng ?? Math.random)();

  /** R25：单次加载任务快照（含实际命中的文件路径与 SHA-256）。 */
  async loadTaskSnapshot(
    tasksFile?: string,
    scopeOverride?: string,
  ): Promise<LoadedEvalTasksSnapshot> {
    if (tasksFile) return loadEvalTasksSnapshotIfExists(tasksFile);
    return loadScopedEvalTasksWithSource(
      this.deps.store.root,
      scopeOverride ?? this.deps.experimentId,
      { allowGlobalFallback: true },
    );
  }

  async loadTasks(tasksFile?: string, scopeOverride?: string): Promise<EvalTask[]> {
    const snap = await this.loadTaskSnapshot(tasksFile, scopeOverride);
    return snap.tasks;
  }

  tick(tasksFile?: string, session?: RsiSessionContext): Promise<TickResult> {
    const next = this.tickChain.then(
      () => this.tickInner(tasksFile, session),
      () => this.tickInner(tasksFile, session),
    );
    this.tickChain = next.catch(() => undefined);
    return next;
  }

  private async tickInner(tasksFile?: string, session?: RsiSessionContext): Promise<TickResult> {
    const t0 = Date.now();
    const startedAt = new Date(t0).toISOString();

    // R03：入口前先检查当日预算是否已耗尽（具体每次模型激活在 runSubagent / judge 内独立预留与结算）
    if (this.deps.persistentBudgetGuard) {
      const preflight = await this.deps.persistentBudgetGuard.check(0.002);
      if (!preflight.allowed) {
        this.log(`tick skipped: ${preflight.reason ?? "daily LLM budget exhausted"}`);
        throw new Error(
          `RSI tick blocked by budget guard: ${preflight.reason ?? "daily LLM budget exhausted"}`,
        );
      }
    } else if (this.deps.budgetGuard) {
      const legacyBudget = this.deps.budgetGuard.check();
      if (!legacyBudget.allowed) {
        this.log(`tick skipped: ${legacyBudget.reason ?? "daily LLM budget exhausted"}`);
        throw new Error(
          `RSI tick blocked by budget guard: ${legacyBudget.reason ?? "daily LLM budget exhausted"}`,
        );
      }
    }

    const errors: string[] = [];
    const archived: EvolutionVariant[] = [];
    let applied: string[] = [];
    let accepted = 0;
    let proposalsCount = 0;

    const agent = session?.agent ?? this.deps.parent;
    const experimentId = session?.experimentId ?? this.deps.experimentId;
    const workspaceRoot = session?.workspaceRoot ?? this.deps.workspaceRoot;
    const cfg = { ...DEFAULT_RSI_CONFIG, ...this.deps.config };
    const state = await this.deps.store.getRsiState(experimentId);
    let variants = await this.deps.store.listVariants({
      limit: 0,
      ...(experimentId ? { experimentId } : {}),
    });
    const recentRuns = await this.deps.store.listRsiRuns({
      limit: 5,
      ...(experimentId ? { experimentId } : {}),
    });
    const stagnated = isStagnated(recentRuns, 5);

    const passedQualities = variants
      .filter((v) => v.evalReport.passed)
      .map((v) => v.metrics.quality)
      .sort((a, b) => b - a);
    const secondBest = passedQualities[1] ?? passedQualities[0] ?? 0;
    const fullEvalThreshold = Math.max(cfg.dynamicThresholdFloor ?? 0.4, secondBest);

    const rejected = variants
      .filter((v) => !v.evalReport.passed)
      .sort((a, b) => {
        if (a.evalReport.level !== b.evalReport.level) return b.evalReport.level - a.evalReport.level;
        return b.createdAt.localeCompare(a.createdAt);
      });
    const hasPassed = passedQualities.length > 0;
    const fixTarget = !hasPassed || (stagnated && rejected.length > 0) ? (rejected[0] ?? null) : null;
    const fixMode = fixTarget !== null && variants.length > 0;

    // ── 1. select 父代 ──
    const childrenCount = new Map<string, number>();
    for (const v of variants) {
      if (v.parentId) {
        childrenCount.set(v.parentId, (childrenCount.get(v.parentId) ?? 0) + 1);
      }
    }
    const pool = fixMode ? rejected : variants;
    const weights = parentWeights(pool, childrenCount);
    let parent = sampleParent(pool, weights, this.rng);
    let parentSkill = this.skillFromVariant(parent);

    // R19 + R25：本轮只读取一次任务快照，并在提案前先切分 bench / heldout；
    // 提案器仅接收 bench（开发集），留出题绝不进入任何提案/诊断/修复提示。
    const taskSnapshot = await this.loadTaskSnapshot(tasksFile, experimentId);
    const split = splitTasksDeterministic(taskSnapshot.tasks, cfg.heldoutRatio ?? 0.3);
    const benchTasks = split.bench;
    const overrideTasks =
      taskSnapshot.tasks.length > 0 ? { bench: split.bench, heldout: split.heldout } : undefined;

    const onlineSkills = (
      await this.deps.store.listSkills({
        limit: 0,
        ...(experimentId ? { experimentId } : {}),
      })
    )
      .filter((s) => (s.evalStatus ?? "verified") === "verified")
      .map((s) => ({ name: s.name, description: s.description }));

    const failureSummary = summarizeFailures(
      rejected.slice(0, 8).map((v) => ({
        level: v.evalReport.level,
        reason: v.evalReport.reason ?? "",
        metrics: v.evalReport.metrics,
      })),
    );

    const buildCtx = (p: EvolutionVariant | null): ProposalContext => ({
      parent: p,
      inspirations: sampleInspiration(variants, p, 4, this.rng),
      tasks: benchTasks,
      onlineSkills,
      objective: this.objectiveFor(p, variants, stagnated),
      stagnated,
      fixMode,
      fixTarget,
      failureSummary,
    });

    // ── 2. propose ──
    let ctx = buildCtx(parent);
    let proposals: RsiProposal[] = [];
    let proposalChars = 0;
    const passedVariants = variants.filter((v) => v.evalReport.passed === true);
    const arms: ProposalStrategy[] = ["diagnose", "direct"];
    if (passedVariants.length >= 2) arms.push("crossover");
    const strategy: ProposalStrategy | "fix" = fixMode
      ? "fix"
      : ucb1Select(state.bandit ?? {}, arms, this.rng);
    let crossoverA: EvolutionVariant | null = null;
    let crossoverB: EvolutionVariant | null = null;
    if (strategy === "crossover") {
      crossoverA = selectTopK(passedVariants, 1)[0] ?? null;
      const others = passedVariants.filter((v) => v.variantId !== crossoverA?.variantId);
      crossoverB = selectTopK(others, 1)[0] ?? null;
      if (!crossoverA || !crossoverB) {
        crossoverA = null;
        crossoverB = null;
      }
    }

    let usedSubagentProposer = false;
    if (this.deps.onPropose) {
      const prompt =
        strategy === "fix" && fixTarget
          ? buildFixPrompt(ctx, fixTarget)
          : strategy === "crossover" && crossoverA && crossoverB
            ? buildCrossoverPrompt(ctx, crossoverA, crossoverB)
            : buildProposalPrompt(ctx);
      proposals = await this.deps.onPropose(prompt);
      proposalChars = prompt.length;
    } else if (this.deps.subagents && agent) {
      usedSubagentProposer = true;
      const generated = await this.proposeViaSubagent(
        ctx,
        agent,
        strategy,
        crossoverA,
        crossoverB,
      );
      proposals = generated.proposals;
      proposalChars = generated.chars;
      if (generated.budgetBlocked) {
        errors.push("proposal interrupted by daily LLM budget guard");
      }
    } else {
      errors.push("no proposer available (no subagents seam, no onPropose)");
    }

    proposals = proposals.slice(0, cfg.proposalsPerTick);
    proposalsCount = proposals.length;

    // ── 3-5. evaluate / archive / apply ──
    const usedParents = new Set<string>();
    for (let i = 0; i < proposals.length; i++) {
      let proposal = proposals[i]!;
      try {
        const maxAttempts =
          this.deps.subagents && agent && !this.deps.onPropose
            ? Math.max(1, cfg.maxNoveltyAttempts ?? 3)
            : 1;
        let outcomeVariant: EvolutionVariant | null = null;
        let appliedMeta: AfterApplyMeta | undefined;
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          const result = await this.processProposal(
            proposal,
            parent,
            parentSkill,
            variants,
            ctx.inspirations,
            proposalChars,
            fullEvalThreshold,
            taskSnapshot,
            overrideTasks,
            workspaceRoot,
            this.deps.judgeFactory?.(agent),
            experimentId,
          );
          if (result.duplicate && attempt + 1 < maxAttempts) {
            if (parent) usedParents.add(parent.variantId);
            const nextParent = sampleParentExcluding(
              pool,
              parentWeights(pool, childrenCount),
              usedParents,
              this.rng,
            );
            if (!nextParent || !agent) {
              if (!agent || parent === null) break;
              parent = null;
              parentSkill = null;
              ctx = buildCtx(null);
            } else {
              parent = nextParent;
              parentSkill = this.skillFromVariant(parent);
              ctx = buildCtx(parent);
            }
            const regen = await this.proposeViaSubagent(ctx, agent);
            proposalChars += regen.chars;
            if (regen.budgetBlocked) {
              errors.push("novelty resampling stopped by daily LLM budget guard");
              break;
            }
            const nextProposal = regen.proposals[0];
            if (!nextProposal) break;
            proposal = nextProposal;
            this.log(
              `novelty gate rejected candidate; resampled parent ${parent?.variantId ?? "(seed)"} (attempt ${attempt + 2})`,
            );
            continue;
          }
          if (result.duplicate) {
            throw new Error("novelty gate: candidate duplicates an archived variant");
          }
          outcomeVariant = result.variant;
          appliedMeta = result.appliedMeta;
          break;
        }
        if (!outcomeVariant) continue;
        archived.push(outcomeVariant);
        if (outcomeVariant.status === "accepted" || outcomeVariant.status === "applied") {
          accepted += 1;
        }
        if (outcomeVariant.status === "applied") {
          applied = [...applied, outcomeVariant.variantId];
          await this.deps.onAfterApply?.(outcomeVariant.target, agent, appliedMeta);
        } else if (
          outcomeVariant.status === "accepted" &&
          cfg.mode === "skill-only" &&
          outcomeVariant.kind === "skill"
        ) {
          errors.push(
            `apply failed for ${outcomeVariant.target} (variant ${outcomeVariant.variantId} kept accepted)`,
          );
        }
        variants = [...variants, outcomeVariant];
      } catch (err) {
        errors.push(`proposal ${proposal.target}: ${(err as Error).message}`);
      }
    }

    // ── 6. MAP-Elites / bestVariant / 原子状态提交 / 岛迁移 / 修剪 / 运行记录 ──
    const allBeforeMaintain = await this.deps.store.listVariants({
      limit: 0,
      ...(experimentId ? { experimentId } : {}),
    });
    const elites = computeCellElites(allBeforeMaintain);
    const best = bestPassedVariant(allBeforeMaintain);
    const computeNext = (cur: RsiLoopState): RsiLoopState =>
      computeNextRsiState({
        prevState: cur,
        strategy,
        archivedThisTick: archived,
        allScopedVariants: allBeforeMaintain,
        elites,
        ...(best ? { bestPassed: best } : {}),
      });

    // R01 根治：仅此一次原子状态提交，彻底移除循环末尾的冗余 `putRsiState(state2)` 覆写！
    const state2 =
      typeof this.deps.store.updateRsiState === "function"
        ? await this.deps.store.updateRsiState(experimentId, computeNext)
        : await (async () => {
            const next = computeNext(state);
            await this.deps.store.putRsiState(next, experimentId);
            return next;
          })();

    // R01 配套：迁移逻辑读取本次原子提交返回的真实 generation
    let migrated = 0;
    const plans = planIslandMigration(
      allBeforeMaintain,
      cfg.islands,
      state2.generation,
      cfg.migrationInterval ?? 10,
    );
    for (const plan of plans) {
      const s = plan.source;
      await this.deps.store.putVariant({
        kind: s.kind,
        target: s.target,
        payload: s.payload,
        changesDescription: `[migrant from island ${s.islandId}] ${s.changesDescription}`,
        metrics: s.metrics,
        status: "accepted",
        islandId: plan.targetIsland,
        featureCell: s.featureCell,
        evalReport: s.evalReport,
        parentId: s.variantId,
        generation: state2.generation,
        source: "rsi-loop:migration",
        evidenceRefs: s.evidenceRefs,
        ...(experimentId ? { experimentId } : {}),
        ...(s.publicMetrics ? { publicMetrics: s.publicMetrics } : {}),
        ...(s.privateMetrics ? { privateMetrics: s.privateMetrics } : {}),
        migrant: true,
      });
      migrated += 1;
    }

    await this.pruneArchive(state2, experimentId);

    const finishedAt = new Date().toISOString();
    const run: RsiRunRecord = {
      runId: `run_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`,
      ...(experimentId ? { experimentId } : {}),
      tickIndex: state2.totalTicks,
      ...(parent ? { parentVariantId: parent.variantId } : {}),
      proposals: proposalsCount,
      accepted,
      applied,
      rejected: Math.max(0, proposalsCount - accepted - errors.length),
      errors,
      fixMode,
      migrated,
      durationMs: Date.now() - t0,
      startedAt,
      finishedAt,
      schemaVersion: "evolution.rsi-run.v1alpha1",
    };
    await this.deps.store.putRsiRun(run);

    // 兼容旧内存版 budgetGuard（当未接入 persistentBudgetGuard 且未走 per-activation 结算时）
    if (!this.deps.persistentBudgetGuard && this.deps.budgetGuard) {
      const estIn = Math.ceil((proposalChars * 0.7) / 4);
      const estOut = Math.ceil((proposalChars * 0.3) / 4);
      this.deps.budgetGuard.record(estIn, estOut);
    } else if (this.deps.persistentBudgetGuard && !usedSubagentProposer && proposalsCount > 0) {
      // onPropose 测试钩子路径且未触发 subagent 时，不伪造多余 LLM 调用计数
    }

    return { run, variants: archived, stagnated };
  }

  private skillFromVariant(parent: EvolutionVariant | null): EvolutionSkill | null {
    if (!parent || parent.kind !== "skill") return null;
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(parent.payload);
    const nameMatch = fm ? /^name:\s*(\S+)/m.exec(fm[1] ?? "") : null;
    const descMatch = fm ? /^description:\s*(.+)$/m.exec(fm[1] ?? "") : null;
    const name = nameMatch?.[1]?.trim() || parent.target;
    const now = new Date(0).toISOString();
    return {
      skillId: `variant:${parent.variantId}`,
      name,
      description: descMatch?.[1]?.trim() ?? "",
      content: parent.payload,
      invocation: { modelInvocable: true, userInvocable: false },
      sourceFactIds: [],
      schemaVersion: "evolution.skill.v1alpha1",
      contentHash: parent.contentHash,
      source: "rsi-parent-snapshot",
      createdAt: now,
      evidenceRefs: parent.evidenceRefs,
      hardConstraints: [],
      evalStatus: "verified",
      utility: { ewma: 0, samples: 0, lastUpdatedAt: now },
      followMisses: 0,
    };
  }

  private objectiveFor(
    parent: EvolutionVariant | null,
    variants: EvolutionVariant[],
    stagnated: boolean,
  ): string {
    if (stagnated) {
      return "STAGNATION DETECTED (5 ticks without acceptance): abandon incremental wording tweaks. Combine two different inspirations or rewrite the target skill's structure with a concrete new mechanism.";
    }
    if (!parent || variants.length === 0) {
      return "Seed the archive: propose one concrete improvement to an online skill that is likely to improve benchmark task utility.";
    }
    const front = paretoFront(variants);
    const best = [...front].sort((a, b) => b.metrics.quality - a.metrics.quality)[0];
    return best && best.metrics.quality < 0.6
      ? "Frontier quality is below 0.6: prioritize fixing the failing benchmark tasks over novel restructuring."
      : "Improve on the parent while staying diverse from the rest of the archive (novelty matters as much as quality).";
  }

  private async proposeViaSubagent(
    ctx: ProposalContext,
    agent: Agent,
    strategy: ProposalStrategy | "fix" = "diagnose",
    crossoverA: EvolutionVariant | null = null,
    crossoverB: EvolutionVariant | null = null,
  ): Promise<{ proposals: RsiProposal[]; chars: number; budgetBlocked?: boolean }> {
    if (strategy === "fix" && ctx.fixTarget) {
      const fixPrompt = buildFixPrompt(ctx, ctx.fixTarget);
      const res = await this.runSubagent(fixPrompt, "evolution-rsi-fix", agent);
      return {
        proposals: parseProposals(res.text),
        chars: fixPrompt.length + res.text.length,
        ...(res.budgetBlocked ? { budgetBlocked: true } : {}),
      };
    }
    if (strategy === "crossover" && crossoverA && crossoverB) {
      const crossPrompt = buildCrossoverPrompt(ctx, crossoverA, crossoverB);
      const res = await this.runSubagent(crossPrompt, "evolution-rsi-crossover", agent);
      return {
        proposals: parseProposals(res.text),
        chars: crossPrompt.length + res.text.length,
        ...(res.budgetBlocked ? { budgetBlocked: true } : {}),
      };
    }
    if (strategy === "direct") {
      const directPrompt = buildProposalPrompt(ctx);
      const res = await this.runSubagent(directPrompt, "evolution-rsi-direct", agent);
      return {
        proposals: parseProposals(res.text),
        chars: directPrompt.length + res.text.length,
        ...(res.budgetBlocked ? { budgetBlocked: true } : {}),
      };
    }
    let diagnosis: ProposalDiagnosis | null = null;
    let chars = 0;
    if (this.deps.onDiagnose) {
      diagnosis = await this.deps.onDiagnose(buildDiagnosisPrompt(ctx));
    } else {
      const diagPrompt = buildDiagnosisPrompt(ctx);
      const diagRes = await this.runSubagent(diagPrompt, "evolution-rsi-diagnose", agent);
      chars += diagPrompt.length + diagRes.text.length;
      if (diagRes.budgetBlocked) {
        return { proposals: [], chars, budgetBlocked: true };
      }
      diagnosis = parseDiagnosis(diagRes.text);
    }
    const implPrompt = buildProposalPrompt(ctx, diagnosis);
    const implRes = await this.runSubagent(implPrompt, "evolution-rsi-proposal", agent);
    chars += implPrompt.length + implRes.text.length;
    return {
      proposals: implRes.budgetBlocked ? [] : parseProposals(implRes.text),
      chars,
      ...(implRes.budgetBlocked ? { budgetBlocked: true } : {}),
    };
  }

  /**
   * R03 根治：每次模型子代理激活均独立进行预算原子预留与输入/输出分项结算；
   * 达上限则直接拒绝而不调用 `startActivation`；已发出调用即使后续解析失败仍保留真实计费。
   */
  private async runSubagent(
    prompt: string,
    label: string,
    agent: Agent,
  ): Promise<{ text: string; budgetBlocked?: boolean }> {
    const { subagents, signal, config, persistentBudgetGuard } = this.deps;
    if (!subagents) return { text: "" };

    const inTokens = estimateTextTokens(prompt);
    const estCostUsd = persistentBudgetGuard
      ? Math.max(0.0001, persistentBudgetGuard.estimateCostUsd(inTokens, 512))
      : 0.002;
    const gate = persistentBudgetGuard
      ? await guardAutonomousLlmCall(persistentBudgetGuard, "rsi-proposer", estCostUsd)
      : undefined;
    if (gate && !gate.check.allowed) {
      this.log(`${label} blocked by budget guard: ${gate.check.reason ?? "limit reached"}`);
      return { text: "", budgetBlocked: true };
    }

    let run: Awaited<ReturnType<SubagentRuntime["startActivation"]>> | undefined;
    let activationStarted = false;
    let text = "";
    try {
      run = await subagents.startActivation({
        provider: config.provider,
        label,
        prompt: [{ type: "text", text: prompt }],
        parent: agent,
        signal: signal ?? new AbortController().signal,
        delivery: "caller",
        maxDepth: 1,
      });
      activationStarted = true;
      const result = await run.result;
      text = result.output
        .filter((block): block is { type: "text"; text: string } => block.type === "text")
        .map((block) => block.text)
        .join("\n");
      if (gate) {
        await gate.commitUsage({
          inputTokens: inTokens,
          outputTokens: estimateTextTokens(text),
        });
      }
      return { text };
    } catch (err) {
      if (gate) {
        if (activationStarted) {
          // 调用已发出，按实际输入估算结算，绝不退回全部费用
          await gate.commitUsage({
            inputTokens: inTokens,
            outputTokens: estimateTextTokens(text),
          });
        } else {
          await gate.release();
        }
      }
      this.log(`${label} subagent failed: ${(err as Error).message}`);
      return { text: "" };
    } finally {
      await run?.dispose();
    }
  }

  private async processProposal(
    proposal: RsiProposal,
    parent: EvolutionVariant | null,
    parentSkill: EvolutionSkill | null,
    archive: EvolutionVariant[],
    inspirations: EvolutionVariant[],
    proposalChars: number,
    fullEvalThreshold: number,
    taskSnapshot: LoadedEvalTasksSnapshot,
    overrideTasks: { bench: EvalTask[]; heldout: EvalTask[] } | undefined,
    workspaceRoot?: string,
    judge?: (q: string, g: string) => Promise<number | null>,
    experimentId?: string,
  ): Promise<{ duplicate: boolean; variant: EvolutionVariant | null; appliedMeta?: AfterApplyMeta }> {
    const cfg = { ...DEFAULT_RSI_CONFIG, ...this.deps.config };
    const check = validateProposal(proposal);
    if (!check.ok) throw new Error(`invalid proposal: ${check.reason}`);

    const materialized = await this.materializeProposal(proposal, parent, experimentId);

    if (proposal.evidenceRefs && proposal.evidenceRefs.length > 0 && workspaceRoot) {
      await verifyEvidenceRefs(workspaceRoot, proposal.evidenceRefs);
    }

    const lexicalPass = passesNoveltyGate(materialized, archive, cfg.noveltyThreshold);
    if (!lexicalPass) {
      return { duplicate: true, variant: null };
    }
    if (this.deps.semanticSimilarity && archive.length > 0) {
      let nearest: EvolutionVariant | null = null;
      let maxSim = 0;
      for (const v of archive) {
        const sim = await this.deps.semanticSimilarity(materialized, v.payload);
        if (sim !== null && sim > maxSim) {
          maxSim = sim;
          nearest = v;
        }
      }
      if (nearest && maxSim >= (cfg.semanticGrayThreshold ?? 0.92) && this.deps.noveltyJudge) {
        const novel = await this.deps.noveltyJudge(materialized, nearest);
        if (novel === false) return { duplicate: true, variant: null };
      }
    }

    // R25：直接从本轮同一任务快照生成基准证据（包含回退全局文件的真实路径与哈希）
    const evidence = await this.benchmarkEvidence(taskSnapshot, experimentId);
    const input: EvaluateInput = {
      kind: proposal.kind,
      target: proposal.target,
      payload: materialized,
      parent,
      parentSkill,
      proposalChars,
      fullEvalThreshold,
      ...(overrideTasks ? { overrideTasks } : {}),
      ...(judge ? { judge } : {}),
      ...(experimentId ? { experimentId } : {}),
      ...(workspaceRoot ? { workspaceRoot } : {}),
      ...(this.deps.codeEval ? { codeEval: this.deps.codeEval } : {}),
    };
    const outcome = await this.deps.evaluator.evaluate(input);
    const novelty = noveltyOf(materialized, archive);
    const passed = outcome.report.passed;

    const status = passed ? "accepted" : "rejected";
    const failedTaskIds = outcome.report.failedTaskIds ?? [];
    const variant = await this.deps.store.putVariant({
      kind: proposal.kind,
      target: proposal.target,
      payload: materialized,
      changesDescription: proposal.rationale || "(no rationale)",
      metrics: {
        quality: outcome.quality,
        novelty,
        cost: outcome.cost,
      },
      status,
      islandId: assignIsland(
        {
          kind: proposal.kind,
          metrics: { quality: outcome.quality, novelty, cost: outcome.cost },
          target: proposal.target,
        },
        cfg.islands,
      ),
      featureCell: featureCellOf({
        kind: proposal.kind,
        target: proposal.target,
        metrics: { quality: outcome.quality, novelty, cost: outcome.cost },
      }),
      evalReport: outcome.report,
      publicMetrics: {
        quality: Number(outcome.quality.toFixed(1)),
        level: outcome.report.level,
      },
      privateMetrics: {
        exactQuality: outcome.quality,
        ...(outcome.report.metrics["parentQuality"] !== undefined
          ? { parentQuality: outcome.report.metrics["parentQuality"] }
          : {}),
        ...(outcome.report.metrics["heldoutRegressionRate"] !== undefined
          ? { heldoutRegressionRate: outcome.report.metrics["heldoutRegressionRate"] }
          : {}),
      },
      artifact: {
        failedTaskIds,
        errorSummary: redactSecrets(outcome.report.reason).slice(0, 2000),
        ...(passed
          ? {}
          : {
              failure: toFailureInsight({
                level: outcome.report.level,
                reason: outcome.report.reason,
                metrics: outcome.report.metrics,
              }),
            }),
      },
      ...(parent ? { parentId: parent.variantId } : {}),
      generation: (parent?.generation ?? 0) + 1,
      source: "rsi-loop",
      evidenceRefs: proposal.evidenceRefs?.length ? proposal.evidenceRefs : evidence,
      ...(experimentId ? { experimentId } : {}),
      ...(inspirations.length > 0 ? { inspirationIds: inspirations.map((v) => v.variantId) } : {}),
    });

    if (passed && cfg.mode === "skill-only" && proposal.kind === "skill") {
      const appliedRes = await this.applySkillVariant(variant);
      if (appliedRes.ok) {
        return {
          duplicate: false,
          variant: await this.deps.store.getVariant(variant.variantId),
          appliedMeta: appliedRes.meta,
        };
      }
      return { duplicate: false, variant };
    }
    if (passed && cfg.mode === "supervised") {
      this.log(
        `variant ${variant.variantId} accepted — awaiting approval (/evolution rsi approve ${variant.variantId})`,
      );
    }
    return { duplicate: false, variant };
  }

  private async materializeProposal(
    proposal: RsiProposal,
    parent: EvolutionVariant | null,
    experimentId?: string,
  ): Promise<string> {
    if (proposal.changeType !== "diff") return proposal.change;
    let base: string | null = null;
    if (parent && parent.kind === proposal.kind && parent.target === proposal.target) {
      base = parent.payload;
    } else if (proposal.kind === "skill") {
      const skills = await this.deps.store.listSkills({
        limit: 0,
        ...(experimentId ? { experimentId } : {}),
      });
      base = skills.find((s) => s.name === proposal.target)?.content ?? null;
    }
    if (base === null) {
      throw new Error(`diff proposal has no base content for target: ${proposal.target}`);
    }
    const applied = applySearchReplaceDiff(base, proposal.change);
    if (!applied.ok) throw new Error(`diff apply failed: ${applied.reason}`);
    return applied.content;
  }

  /**
   * 写回（R13 修复：中止时完整回滚存储内技能状态，隔离区使用不可覆盖的独立操作 ID；
   * R24 修复：返回被改写技能的精确 skillId/experimentId/contentHash）。
   */
  private async applySkillVariant(
    variant: EvolutionVariant,
  ): Promise<{ ok: boolean; meta?: AfterApplyMeta }> {
    const all = await this.deps.store.listSkills({
      limit: 0,
      ...(variant.experimentId ? { experimentId: variant.experimentId } : {}),
    });
    const target = all.find((s) => s.name === variant.target);
    if (!target) {
      this.log(`cannot apply ${variant.variantId}: skill not found: ${variant.target}`);
      return { ok: false };
    }
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(variant.payload);
    const fmName = fm ? /^name:\s*(\S+)/m.exec(fm[1] ?? "")?.[1]?.trim() : undefined;
    if (fmName && fmName !== variant.target) {
      this.log(
        `refusing apply ${variant.variantId}: frontmatter name "${fmName}" != target "${variant.target}"`,
      );
      return { ok: false };
    }
    const description = fm
      ? (/^description:\s*(.+)$/m.exec(fm[1] ?? "")?.[1]?.trim() ?? target.description)
      : target.description;

    const prevContent = target.content;
    const prevDescription = target.description;
    const prevEvalStatus = target.evalStatus ?? "verified";
    const prevSource = target.source;

    const ledgerId = `apply_${variant.variantId}`;
    // R13：每次写回使用独立不可覆盖的隔离区快照 ID，保留历史现场不被重试覆写
    const quarantineId = `quar_${variant.variantId}_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
    await this.deps.store.putRsiQuarantine({
      id: quarantineId,
      skillName: target.name,
      content: prevContent,
      description: prevDescription,
      savedAt: new Date().toISOString(),
      reason: `before rsi apply ${variant.variantId}`,
    });
    await this.deps.store.putRsiLedger({
      id: ledgerId,
      action: "apply-skill",
      target: target.name,
      variantId: variant.variantId,
      status: "pending",
      updatedAt: new Date().toISOString(),
    });

    const restoreOriginalSkill = async (): Promise<void> => {
      try {
        await this.deps.store.updateSkillContent(target.name, {
          content: prevContent,
          description: prevDescription,
          source: prevSource,
          evalStatus: prevEvalStatus,
          experimentId: variant.experimentId,
        });
      } catch (restoreErr) {
        this.log(
          `CRITICAL: failed to restore skill ${target.name} after abort: ${(restoreErr as Error).message}`,
        );
      }
    };

    try {
      const updatedSkill = await this.deps.store.updateSkillContent(target.name, {
        content: variant.payload,
        description,
        source: "rsi-loop:applied",
        evalStatus: "pending-eval",
        experimentId: variant.experimentId,
      });
      const ok = this.deps.onApplySkill
        ? await this.deps.onApplySkill(target.name, variant.payload, variant.experimentId)
        : true;
      if (!ok) {
        // R13 根治：发布通道失败时立即恢复原技能内容、描述与 evalStatus
        await restoreOriginalSkill();
        await this.deps.store.putRsiLedger({
          id: ledgerId,
          action: "apply-skill",
          target: target.name,
          variantId: variant.variantId,
          status: "aborted",
          detail: "onApplySkill returned false (store restored)",
          updatedAt: new Date().toISOString(),
        });
        return { ok: false };
      }
      await this.deps.store.putRsiLedger({
        id: ledgerId,
        action: "apply-skill",
        target: target.name,
        variantId: variant.variantId,
        status: "done",
        updatedAt: new Date().toISOString(),
      });
      await this.deps.store.updateVariantStatus(variant.variantId, "applied", {
        snapshotBefore: prevContent,
        descriptionBefore: prevDescription,
        appliedAt: new Date().toISOString(),
      });
      this.log(`applied variant ${variant.variantId} to skill ${target.name}`);
      return {
        ok: true,
        meta: {
          skillId: updatedSkill.skillId,
          experimentId: updatedSkill.experimentId,
          contentHash: updatedSkill.contentHash,
        },
      };
    } catch (err) {
      await restoreOriginalSkill();
      await this.deps.store.putRsiLedger({
        id: ledgerId,
        action: "apply-skill",
        target: target.name,
        variantId: variant.variantId,
        status: "aborted",
        detail: (err as Error).message,
        updatedAt: new Date().toISOString(),
      });
      this.log(`apply ${variant.variantId} failed: ${(err as Error).message}`);
      return { ok: false };
    }
  }

  /**
   * supervised 模式人工批准入口（R12 强校验当前会话工作区 + R24 透传精确 skillId）。
   */
  async approve(
    variantId: string,
    agent?: Agent,
    expectedExperimentId?: string,
  ): Promise<EvolutionVariant> {
    const variant = await this.deps.store.getVariant(variantId);
    if (!variant) throw new Error(`variant ${variantId} not found`);
    const scope = expectedExperimentId ?? this.deps.experimentId;
    if (scope && (variant.experimentId ?? DEFAULT_EXPERIMENT_ID) !== scope) {
      throw new Error(
        `variant ${variantId} belongs to another workspace (${variant.experimentId ?? DEFAULT_EXPERIMENT_ID} != ${scope})`,
      );
    }
    if (variant.status !== "accepted") {
      throw new Error(`variant ${variantId} is ${variant.status}; only accepted can be approved`);
    }
    if (variant.kind !== "skill") {
      throw new Error(`only skill variants can be approved (got ${variant.kind})`);
    }
    const appliedRes = await this.applySkillVariant(variant);
    if (!appliedRes.ok) throw new Error(`apply failed for ${variantId} (ledger recorded aborted)`);
    await this.deps.onAfterApply?.(variant.target, agent, appliedRes.meta);
    const updated = await this.deps.store.getVariant(variantId);
    if (!updated) throw new Error(`variant ${variantId} disappeared after apply`);
    return updated;
  }

  /**
   * 一键回滚（R12 校验工作区 + R14 禁止旧变体回滚覆写较新的已应用版本）。
   */
  async rollback(
    variantId: string,
    agent?: Agent,
    expectedExperimentId?: string,
  ): Promise<EvolutionVariant> {
    const variant = await this.deps.store.getVariant(variantId);
    if (!variant) throw new Error(`variant ${variantId} not found`);
    const scope = expectedExperimentId ?? this.deps.experimentId;
    if (scope && (variant.experimentId ?? DEFAULT_EXPERIMENT_ID) !== scope) {
      throw new Error(
        `variant ${variantId} belongs to another workspace (${variant.experimentId ?? DEFAULT_EXPERIMENT_ID} != ${scope})`,
      );
    }
    if (variant.kind !== "skill" || variant.snapshotBefore === undefined) {
      throw new Error(`variant ${variantId} has no pre-apply snapshot to roll back`);
    }
    // R14 根治：仅允许回滚当前正生效的最新已应用变体，拒绝过期或重复回滚
    if (variant.status !== "applied") {
      throw new Error(`variant ${variantId} is ${variant.status}; only an applied variant can be rolled back`);
    }
    const scopedSkills = await this.deps.store.listSkills({
      limit: 0,
      ...(variant.experimentId ? { experimentId: variant.experimentId } : {}),
    });
    const currentSkill = scopedSkills.find((s) => s.name === variant.target);
    if (!currentSkill) {
      throw new Error(`skill ${variant.target} not found for rollback`);
    }
    if (currentSkill.content !== variant.payload) {
      throw new Error(
        `refusing stale rollback of ${variantId}: current skill content no longer matches this variant`,
      );
    }
    const scopedVariants = await this.deps.store.listVariants({
      limit: 0,
      ...(variant.experimentId ? { experimentId: variant.experimentId } : {}),
    });
    const appliedForTarget = scopedVariants
      .filter((v) => v.kind === "skill" && v.target === variant.target && v.status === "applied")
      .sort((a, b) => (b.appliedAt ?? b.createdAt).localeCompare(a.appliedAt ?? a.createdAt));
    if (appliedForTarget.length > 0 && appliedForTarget[0]!.variantId !== variant.variantId) {
      throw new Error(
        `refusing stale rollback of ${variantId}: newer variant ${appliedForTarget[0]!.variantId} is currently applied`,
      );
    }

    const ledgerId = `rollback_${variantId}`;
    await this.deps.store.putRsiLedger({
      id: ledgerId,
      action: "rollback-skill",
      target: variant.target,
      variantId,
      status: "pending",
      updatedAt: new Date().toISOString(),
    });
    const restoredSkill = await this.deps.store.updateSkillContent(variant.target, {
      content: variant.snapshotBefore,
      ...(variant.descriptionBefore !== undefined ? { description: variant.descriptionBefore } : {}),
      source: "rsi-loop:rollback",
      evalStatus: "verified",
      experimentId: variant.experimentId,
    });
    const ok = this.deps.onApplySkill
      ? await this.deps.onApplySkill(variant.target, variant.snapshotBefore, variant.experimentId)
      : true;
    if (!ok) {
      // 回滚通道失败也恢复至回滚前状态
      await this.deps.store.updateSkillContent(variant.target, {
        content: currentSkill.content,
        description: currentSkill.description,
        source: currentSkill.source,
        evalStatus: currentSkill.evalStatus ?? "verified",
        experimentId: variant.experimentId,
      });
      await this.deps.store.putRsiLedger({
        id: ledgerId,
        action: "rollback-skill",
        target: variant.target,
        variantId,
        status: "aborted",
        detail: "onApplySkill returned false during rollback",
        updatedAt: new Date().toISOString(),
      });
      throw new Error(`runtime rollback failed for ${variant.target}`);
    }
    await this.deps.store.putRsiLedger({
      id: ledgerId,
      action: "rollback-skill",
      target: variant.target,
      variantId,
      status: "rolled-back",
      updatedAt: new Date().toISOString(),
    });
    await this.deps.onAfterApply?.(variant.target, agent, {
      skillId: restoredSkill.skillId,
      experimentId: restoredSkill.experimentId,
      contentHash: restoredSkill.contentHash,
    });
    return this.deps.store.updateVariantStatus(variantId, "accepted");
  }

  /** R25：直接复用本轮任务快照的实际路径与哈希，全局回退时不再丢基准证据。 */
  private async benchmarkEvidence(
    taskSnapshot: LoadedEvalTasksSnapshot,
    experimentId?: string,
  ): Promise<EvidenceRef[]> {
    const snap =
      taskSnapshot.sourcePath && taskSnapshot.sha256
        ? taskSnapshot
        : await loadScopedEvalTasksWithSource(this.deps.store.root, experimentId, {
            allowGlobalFallback: true,
          });
    if (!snap.sourcePath || !snap.sha256) return [];
    return [
      {
        path: snap.sourcePath,
        startLine: 1,
        endLine: snap.lineCount ?? 1,
        sha256: snap.sha256,
        symbol: "rsi-benchmark-tasks",
      },
    ];
  }

  private async pruneArchive(state: RsiLoopState, experimentId?: string): Promise<void> {
    const cap = this.deps.config.maxVariants;
    const all = await this.deps.store.listVariants({
      limit: 0,
      ...(experimentId ? { experimentId } : {}),
    });
    if (all.length <= cap) return;
    const victims = selectPruneVictims(all, cap, state);
    for (const id of victims) {
      await this.deps.store.deleteVariant(id);
    }
  }

  async pareto(variants?: EvolutionVariant[], experimentId?: string): Promise<EvolutionVariant[]> {
    const scope = experimentId ?? this.deps.experimentId;
    const list =
      variants ??
      (await this.deps.store.listVariants({
        limit: 0,
        ...(scope ? { experimentId: scope } : {}),
      }));
    return paretoFront(list);
  }

  async lineage(variantId: string, experimentId?: string): Promise<EvolutionVariant[]> {
    const scope = experimentId ?? this.deps.experimentId;
    const v = await this.deps.store.getVariant(variantId);
    if (!v) return [];
    if (scope && (v.experimentId ?? DEFAULT_EXPERIMENT_ID) !== scope) {
      return [];
    }
    const all = await this.deps.store.listVariants({
      limit: 0,
      ...(scope ? { experimentId: scope } : {}),
    });
    return lineageOf(v, new Map(all.map((x) => [x.variantId, x])));
  }
}
