/**
 * RSILoop — 闭环主循环（DGM 两段式 + OpenEvolve MAP-Elites/迁移/artifacts +
 * ShinkaEvolve rejection sampling / FIX 模式 + clowder 写前账本与隔离区）。
 *
 * 每 tick 执行（互斥串行，防并发丢代数）：
 *
 *   1. select     — 父代采样（Pareto + 子代惩罚；FIX 模式选失败变体）
 *   2. propose    — DGM 两段式（diagnose → implement）；novelty 门禁失败时
 *                   排斥父代重采样（≤ maxNoveltyAttempts 次）
 *   3. evaluate   — 级联评估（L0 → L1 TS/JS 冒烟 → L2 内容判分 → L3 独立回归）
 *   4. archive    — accepted / rejected 同权入档（public/private 指标分离 +
 *                   脱敏 artifact 回灌）
 *   5. apply      — observe（不应用）/ skill-only（快照+隔离区+账本写回）/
 *                   supervised（等待 /evolution rsi approve）
 *   6. maintain   — MAP-Elites 同格精英表 + bestVariant + 周期岛间迁移 +
 *                   硬上限修剪 + RsiRunRecord + 审计链
 */
import type { SubagentRuntime } from "@deepseek-ai/dsh-subagent";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import type { EvolutionStore } from "../store.js";
import type { Recall } from "../recall.js";
import type {
  EvidenceRef,
  EvolutionSkill,
  EvolutionVariant,
  RsiLoopState,
  RsiRunRecord,
} from "../types.js";
import type { EvalTask } from "../g2-provider.js";
import {
  loadEvalTasksIfExists,
  loadScopedEvalTasks,
  scopedEvalTasksPath,
  defaultEvalTasksPath,
} from "../g2-provider.js";
import type { DailyBudgetGuard } from "../cost.js";
import type { PersistentBudgetGuard } from "./budget-ledger.js";
import { computeNextRsiState, guardAutonomousLlmCall } from "../v250-wiring.js";
import { verifyEvidenceRefs } from "../evidence-gate.js";
import type { SandboxRunner } from "./sandbox.js";
import type { CascadeEvaluator, EvaluateInput } from "./evaluator.js";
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
  /** 档案容量硬上限（超出修剪最弱变体，applied/best 豁免）。默认 200。 */
  maxVariants: number;
  /** 岛数量（MAP-Elites）。默认 3。 */
  islands: number;
  /** 每 tick 最多提案数。默认 2。 */
  proposalsPerTick: number;
  /** 必须严格优于父代（默认 true）。 */
  requireImprovement: boolean;
  /** novelty 门禁阈值（默认 0.05）。 */
  noveltyThreshold: number;
  /** 子代理 provider（与 Reflector 一致，默认 "spawn"）。 */
  provider: string;
  /** novelty 拒绝后的排斥重采样上限（ShinkaEvolve，默认 3）。 */
  maxNoveltyAttempts?: number;
  /** 岛间迁移间隔（每 N 代一次，OpenEvolve 默认 10）。 */
  migrationInterval?: number;
  /** DGM 动态全量评测门槛下限（默认 0.4）。 */
  dynamicThresholdFloor?: number;
  /** 语义灰区阈值：余弦相似度高于该值时交 LLM noveltyJudge 仲裁（默认 0.92）。 */
  semanticGrayThreshold?: number;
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
};

export interface RsiLoopDeps {
  store: EvolutionStore;
  recall: Recall;
  sandbox: SandboxRunner;
  evaluator: CascadeEvaluator;
  config: RsiConfig;
  experimentId?: string;
  log?: (msg: string) => void;
  /** 子代理运行时（有则走 LLM 两段式提案）。 */
  subagents?: SubagentRuntime;
  parent?: Agent;
  signal?: AbortSignal;
  /** 工作区根（用于校验提案自带的 evidenceRefs；不提供则跳过提案证据门禁）。 */
  workspaceRoot?: string;
  /**
   * 测试/自定义提案覆盖：给 prompt，返回提案列表。
   * 注入后跳过子代理两段式（便于确定性单测）。
   */
  onPropose?: (prompt: string) => Promise<RsiProposal[]>;
  /** 测试/自定义诊断覆盖（仅子代理两段式路径使用）。 */
  onDiagnose?: (prompt: string) => Promise<ProposalDiagnosis | null>;
  /** skill-only / approve / rollback 的 runtime + SKILL.md 写回回调。 */
  onApplySkill?: (name: string, content: string, experimentId?: string) => Promise<boolean>;
  /** 可选：embedding 语义相似度（用于 novelty 灰区预筛）。 */
  semanticSimilarity?: (a: string, b: string) => Promise<number | null>;
  /** 可选：LLM novelty 仲裁（返回 null 表示不可用 → 宁放勿杀）。 */
  noveltyJudge?: (candidate: string, nearest: EvolutionVariant) => Promise<boolean | null>;
  /** 可注入随机源（确定性单测）。 */
  rng?: () => number;
  /** 按当前会话 Agent 构造 LLM 判分器（供 L2/L3 内容判分）。 */
  judgeFactory?: (agent?: Agent) => ((q: string, g: string) => Promise<number | null>) | undefined;
  /** 写回/回滚后的钩子（刷新召回索引、触发 G2 复评）。 */
  onAfterApply?: (name: string, agent?: Agent) => Promise<void>;
  /**
   * v2.4：code 变体的真实执行评估（Shadow Workspace）。
   * 提供时 `kind === "code"` 的变体走客观执行打分（scoringMode:"execution"），
   * 不再依赖 LLM 读代码猜分数；返回 null 时自动回退到 LLM/检索判分。
   */
  codeEval?: {
    run: (input: {
      target: string;
      payload: string;
      parentPayload?: string;
      workspaceRoot?: string;
    }) => Promise<{ score: number; parentScore: number; ok: boolean; detail: string } | null>;
  };
  /** v2.4.2 F-18：每日 LLM 预算熔断器（可选，注入后 tick 前 check、完成后记账）。 */
  budgetGuard?: DailyBudgetGuard;
  /** v2.5.2：跨进程持久化 + 原子预留预算熔断器（优先于内存版 budgetGuard）。 */
  persistentBudgetGuard?: PersistentBudgetGuard;
}

/** 单次 tick / approve / rollback 的会话上下文（来自命令或工具调用）。 */
export interface RsiSessionContext {
  agent?: Agent;
  experimentId?: string;
  workspaceRoot?: string;
}

export interface TickResult {
  run: RsiRunRecord;
  /** 本 tick 入档的变体（含 rejected，供调用方展示）。 */
  variants: EvolutionVariant[];
  /** 停滞提示（连续 N tick 无 accepted）。 */
  stagnated: boolean;
}

export class RSILoop {
  /** 串行互斥链：并发 tick 排队执行，杜绝 getRsiState→+1→putRsiState 竞态。 */
  private tickChain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: RsiLoopDeps) {}

  private log(msg: string): void {
    this.deps.log?.(`[rsi-loop] ${msg}`);
  }

  private readonly rng = (): number => (this.deps.rng ?? Math.random)();

  private evalTasksPath(tasksFile: string | undefined, scopeOverride?: string): string {
    const scope = scopeOverride ?? this.deps.experimentId;
    if (tasksFile) return tasksFile;
    if (scope) return scopedEvalTasksPath(this.deps.store.root, scope);
    return defaultEvalTasksPath(this.deps.store.root);
  }

  /**
   * 加载评测任务（per-scope 优先，空则回退全局；接线层与 tick 共用同一口径）。
   * v2.4.2 F-10：走共享的 `loadScopedEvalTasks`，修复 scope 路径冒号
   * （Windows 无效文件名）导致的静默回退全局。
   */
  async loadTasks(tasksFile?: string, scopeOverride?: string): Promise<EvalTask[]> {
    if (tasksFile) return loadEvalTasksIfExists(tasksFile);
    return loadScopedEvalTasks(this.deps.store.root, scopeOverride ?? this.deps.experimentId);
  }

  /** 串行化入口：并发调用依次执行，不丢 generation / totalTicks。 */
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
    // v2.5.2: 优先走跨进程原子预留门禁（防 TOCTOU + 重启不归零 + 损坏 Fail-Closed）
    const persistentGate = this.deps.persistentBudgetGuard
      ? await guardAutonomousLlmCall(this.deps.persistentBudgetGuard, "rsi-proposer", 0.005)
      : undefined;
    if (persistentGate && !persistentGate.check.allowed) {
      this.log(`tick skipped: ${persistentGate.check.reason ?? "daily LLM budget exhausted"}`);
      throw new Error(`RSI tick blocked by budget guard: ${persistentGate.check.reason ?? "daily LLM budget exhausted"}`);
    }
    const legacyBudget = !persistentGate ? this.deps.budgetGuard?.check() : undefined;
    if (legacyBudget && !legacyBudget.allowed) {
      this.log(`tick skipped: ${legacyBudget.reason ?? "daily LLM budget exhausted"}`);
      throw new Error(`RSI tick blocked by budget guard: ${legacyBudget.reason ?? "daily LLM budget exhausted"}`);
    }
    let committedBudget = false;
    try {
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

    // DGM 动态全量评测门槛：档案通过变体的第二高分（下限 dynamicThresholdFloor）。
    const passedQualities = variants
      .filter((v) => v.evalReport.passed)
      .map((v) => v.metrics.quality)
      .sort((a, b) => b - a);
    const secondBest = passedQualities[1] ?? passedQualities[0] ?? 0;
    const fullEvalThreshold = Math.max(cfg.dynamicThresholdFloor ?? 0.4, secondBest);

    // ShinkaEvolve FIX 模式：有失败记录但无任何通过变体，或停滞且存在可修复变体。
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

    const tasks = await this.loadTasks(tasksFile, experimentId);
    const onlineSkills = (await this.deps.store.listSkills({ limit: 0, ...(experimentId ? { experimentId } : {}) }))
      .filter((s) => (s.evalStatus ?? "verified") === "verified")
      .map((s) => ({ name: s.name, description: s.description }));

    // v2.4 轨迹反思：把最近失败的类目汇总成结构化信号（而非一句自由文本）。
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
      tasks,
      onlineSkills,
      objective: this.objectiveFor(p, variants, stagnated),
      stagnated,
      fixMode,
      fixTarget,
      failureSummary,
    });

    // ── 2. propose（策略 bandit：两段式 / 直出 / crossover；FIX 模式强制）──
    let ctx = buildCtx(parent);
    let proposals: RsiProposal[] = [];
    let proposalChars = 0;
    // v2.4：UCB1 在多策略之间做探索-利用；crossover 需要两个已通过变体。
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
      const activeAgent = agent;
      const generated = await this.proposeViaSubagent(
        ctx,
        activeAgent,
        strategy,
        crossoverA,
        crossoverB,
      );
      proposals = generated.proposals;
      proposalChars = generated.chars;
    } else {
      errors.push("no proposer available (no subagents seam, no onPropose)");
    }
    proposals = proposals.slice(0, cfg.proposalsPerTick);
    proposalsCount = proposals.length;

    // ── 3-5. evaluate / archive / apply（含 novelty 排斥重采样）──
    const usedParents = new Set<string>();
    for (let i = 0; i < proposals.length; i++) {
      let proposal = proposals[i]!;
      try {
        const maxAttempts = this.deps.subagents && agent && !this.deps.onPropose
          ? Math.max(1, cfg.maxNoveltyAttempts ?? 3)
          : 1;
        let outcomeVariant: EvolutionVariant | null = null;
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          const result = await this.processProposal(
            proposal,
            parent,
            parentSkill,
            variants,
            ctx.inspirations,
            proposalChars,
            fullEvalThreshold,
            workspaceRoot,
            this.deps.judgeFactory?.(agent),
            experimentId,
          );
          if (result.duplicate && attempt + 1 < maxAttempts) {
            // ShinkaEvolve rejection sampling：换父代与灵感重新生成。
            if (parent) usedParents.add(parent.variantId);
            const nextParent = sampleParentExcluding(
              pool,
              parentWeights(pool, childrenCount),
              usedParents,
              this.rng,
            );
            if (!nextParent || !agent) {
              // 父代已全部试过：回退到无父代的种子提案再试一次。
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
            const nextProposal = regen.proposals[0];
            if (!nextProposal) break;
            proposal = nextProposal;
            this.log(`novelty gate rejected candidate; resampled parent ${parent?.variantId ?? "(seed)"} (attempt ${attempt + 2})`);
            continue;
          }
          if (result.duplicate) {
            throw new Error("novelty gate: candidate duplicates an archived variant");
          }
          outcomeVariant = result.variant;
          break;
        }
        if (!outcomeVariant) continue;
        archived.push(outcomeVariant);
        if (outcomeVariant.status === "accepted" || outcomeVariant.status === "applied") {
          accepted += 1;
        }
        if (outcomeVariant.status === "applied") {
          applied = [...applied, outcomeVariant.variantId];
          await this.deps.onAfterApply?.(outcomeVariant.target, agent);
        } else if (outcomeVariant.status === "accepted" && cfg.mode === "skill-only" && outcomeVariant.kind === "skill") {
          errors.push(`apply failed for ${outcomeVariant.target} (variant ${outcomeVariant.variantId} kept accepted)`);
        }
        variants = [...variants, outcomeVariant];
      } catch (err) {
        errors.push(`proposal ${proposal.target}: ${(err as Error).message}`);
      }
    }

    // ── 6. MAP-Elites / bestVariant / 岛迁移 / 修剪 / 状态与运行记录 ──
    const nextGeneration = state.generation + 1;
    const allBeforeMaintain = await this.deps.store.listVariants({
      limit: 0,
      ...(experimentId ? { experimentId } : {}),
    });
    const elites = computeCellElites(allBeforeMaintain);
    const best = bestPassedVariant(allBeforeMaintain);
    // v2.5.2: 单调 bestQuality + 幽灵 bestVariantId 清洗 + FIX 隔离 + 原子状态提交
    const computeNext = (cur: RsiLoopState): RsiLoopState =>
      computeNextRsiState({
        prevState: cur,
        strategy,
        archivedThisTick: archived,
        allScopedVariants: allBeforeMaintain,
        elites,
        ...(best ? { bestPassed: best } : {}),
      });
    const state2 =
      typeof this.deps.store.updateRsiState === "function"
        ? await this.deps.store.updateRsiState(experimentId, computeNext)
        : computeNext(state);
    if (typeof this.deps.store.updateRsiState !== "function") {
      await this.deps.store.putRsiState(state2, experimentId);
    }

    // 岛间迁移（OpenEvolve migrate_programs：复制精英到相邻岛）。
    let migrated = 0;
    const plans = planIslandMigration(
      allBeforeMaintain,
      cfg.islands,
      nextGeneration,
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
        generation: nextGeneration,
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
    await this.deps.store.putRsiState(state2, experimentId);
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
    // v2.5.2: 按真实字符估算 token 结算（修复 v2.4.2 record(0, 0) 永不扣 USD 的缺陷）
    const estIn = Math.ceil(proposalChars * 0.7 / 4);
    const estOut = Math.ceil(proposalChars * 0.3 / 4);
    if (persistentGate) {
      await persistentGate.commitUsage({ inputTokens: estIn, outputTokens: estOut });
      committedBudget = true;
    } else {
      this.deps.budgetGuard?.record(estIn, estOut);
    }

    return { run, variants: archived, stagnated };
    } finally {
      if (persistentGate && !committedBudget) {
        await persistentGate.release();
      }
    }
  }

  /** 父代 skill 快照：直接用 parent.payload（修复 v2.2 用在线覆盖版的漂移）。 */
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

  /** 改进目标：停滞时强制换探索方向（接入 isStagnated，修复空转）。 */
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

  /** DGM 两段式子代理提案：diagnose → implement；FIX 模式走定向修复提示。 */
  private async proposeViaSubagent(
    ctx: ProposalContext,
    agent: Agent,
    strategy: ProposalStrategy | "fix" = "diagnose",
    crossoverA: EvolutionVariant | null = null,
    crossoverB: EvolutionVariant | null = null,
  ): Promise<{ proposals: RsiProposal[]; chars: number }> {
    if (strategy === "fix" && ctx.fixTarget) {
      const fixPrompt = buildFixPrompt(ctx, ctx.fixTarget);
      const res = await this.runSubagent(fixPrompt, "evolution-rsi-fix", agent);
      return { proposals: parseProposals(res.text), chars: fixPrompt.length + res.text.length };
    }
    if (strategy === "crossover" && crossoverA && crossoverB) {
      const crossPrompt = buildCrossoverPrompt(ctx, crossoverA, crossoverB);
      const res = await this.runSubagent(crossPrompt, "evolution-rsi-crossover", agent);
      return { proposals: parseProposals(res.text), chars: crossPrompt.length + res.text.length };
    }
    if (strategy === "direct") {
      const directPrompt = buildProposalPrompt(ctx);
      const res = await this.runSubagent(directPrompt, "evolution-rsi-direct", agent);
      return { proposals: parseProposals(res.text), chars: directPrompt.length + res.text.length };
    }
    let diagnosis: ProposalDiagnosis | null = null;
    let chars = 0;
    if (this.deps.onDiagnose) {
      diagnosis = await this.deps.onDiagnose(buildDiagnosisPrompt(ctx));
    } else {
      const diagPrompt = buildDiagnosisPrompt(ctx);
      const diagRes = await this.runSubagent(diagPrompt, "evolution-rsi-diagnose", agent);
      chars += diagPrompt.length + diagRes.text.length;
      diagnosis = parseDiagnosis(diagRes.text);
    }
    const implPrompt = buildProposalPrompt(ctx, diagnosis);
    const implRes = await this.runSubagent(implPrompt, "evolution-rsi-proposal", agent);
    chars += implPrompt.length + implRes.text.length;
    return { proposals: parseProposals(implRes.text), chars };
  }

  private async runSubagent(
    prompt: string,
    label: string,
    agent: Agent,
  ): Promise<{ text: string }> {
    const { subagents, signal, config } = this.deps;
    if (!subagents) return { text: "" };
    let run: Awaited<ReturnType<SubagentRuntime["startActivation"]>> | undefined;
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
      const result = await run.result;
      const text = result.output
        .filter((block): block is { type: "text"; text: string } => block.type === "text")
        .map((block) => block.text)
        .join("\n");
      return { text };
    } catch (err) {
      this.log(`${label} subagent failed: ${(err as Error).message}`);
      return { text: "" };
    } finally {
      await run?.dispose();
    }
  }

  /**
   * 单个提案：diff 物化 → 校验 → novelty 门禁（含语义灰区 LLM 仲裁）→
   * 级联评估 → 入档 →（按模式）应用。duplicate=true 触发上层重采样。
   */
  private async processProposal(
    proposal: RsiProposal,
    parent: EvolutionVariant | null,
    parentSkill: EvolutionSkill | null,
    archive: EvolutionVariant[],
    inspirations: EvolutionVariant[],
    proposalChars: number,
    fullEvalThreshold: number,
    workspaceRoot?: string,
    judge?: (q: string, g: string) => Promise<number | null>,
    experimentId?: string,
  ): Promise<{ duplicate: boolean; variant: EvolutionVariant | null }> {
    const cfg = { ...DEFAULT_RSI_CONFIG, ...this.deps.config };
    const check = validateProposal(proposal);
    if (!check.ok) throw new Error(`invalid proposal: ${check.reason}`);

    // 物化：diff → 基于父代/在线版本应用 SEARCH/REPLACE，得到完整候选内容。
    const materialized = await this.materializeProposal(proposal, parent, experimentId);

    // 提案证据门禁：若提案声明了 evidenceRefs，必须过 sha256 硬校验。
    if (proposal.evidenceRefs && proposal.evidenceRefs.length > 0 && workspaceRoot) {
      await verifyEvidenceRefs(workspaceRoot, proposal.evidenceRefs);
    }

    // novelty 门禁（对整个档案，含 rejected——复制已失败变异同样无意义）。
    const lexicalPass = passesNoveltyGate(materialized, archive, cfg.noveltyThreshold);
    if (!lexicalPass) {
      return { duplicate: true, variant: null };
    }
    // 语义灰区仲裁（OpenEvolve/ShinkaEvolve）：词面过了但语义高度相似时，
    // 交 LLM 判定是否实质不同；解析失败返回 null → 宁放勿杀。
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

    const evidence = await this.benchmarkEvidence(experimentId);
    const input: EvaluateInput = {
      kind: proposal.kind,
      target: proposal.target,
      payload: materialized,
      parent,
      parentSkill,
      proposalChars,
      fullEvalThreshold,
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
        { kind: proposal.kind, metrics: { quality: outcome.quality, novelty, cost: outcome.cost }, target: proposal.target },
        cfg.islands,
      ),
      featureCell: featureCellOf({
        kind: proposal.kind,
        target: proposal.target,
        metrics: { quality: outcome.quality, novelty, cost: outcome.cost },
      }),
      evalReport: outcome.report,
      // public / private 指标分离（ShinkaEvolve 防 reward gaming）。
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
      const ok = await this.applySkillVariant(variant);
      if (ok) {
        return { duplicate: false, variant: await this.deps.store.getVariant(variant.variantId) };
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

  /** diff → 全文物化；full → 原样返回。 */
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
   * 写回（skill-only / approve 共用，clowder 写前账本 + 隔离区）：
   *  1. 快照在线旧版 content/description → 写入 quarantine（可恢复）；
   *  2. 写前账本 pending；
   *  3. store 更新（同步 description，重置 evalStatus=pending-eval 触发 G2 复评）；
   *  4. runtime + SKILL.md 写回——任一步失败落 aborted，**不标 applied**；
   *  5. 全部成功落 done + variant(applied, snapshotBefore, appliedAt)。
   */
  private async applySkillVariant(variant: EvolutionVariant): Promise<boolean> {
    const all = await this.deps.store.listSkills({
      limit: 0,
      ...(variant.experimentId ? { experimentId: variant.experimentId } : {}),
    });
    const target = all.find((s) => s.name === variant.target);
    if (!target) {
      this.log(`cannot apply ${variant.variantId}: skill not found: ${variant.target}`);
      return false;
    }
    // 防 skill 名劫持：候选 frontmatter name 若存在，必须与 target 一致。
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(variant.payload);
    const fmName = fm ? /^name:\s*(\S+)/m.exec(fm[1] ?? "")?.[1]?.trim() : undefined;
    if (fmName && fmName !== variant.target) {
      this.log(`refusing apply ${variant.variantId}: frontmatter name "${fmName}" != target "${variant.target}"`);
      return false;
    }
    const description = fm
      ? (/^description:\s*(.+)$/m.exec(fm[1] ?? "")?.[1]?.trim() ?? target.description)
      : target.description;

    const ledgerId = `apply_${variant.variantId}`;
    await this.deps.store.putRsiQuarantine({
      id: variant.variantId,
      skillName: target.name,
      content: target.content,
      description: target.description,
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

    try {
      await this.deps.store.updateSkillContent(target.name, {
        content: variant.payload,
        description,
        source: "rsi-loop:applied",
        evalStatus: "pending-eval",
        experimentId: variant.experimentId,
      });
      const ok = this.deps.onApplySkill
        ? await this.deps.onApplySkill(
            target.name,
            variant.payload,
            variant.experimentId,
          )
        : true;
      if (!ok) {
        await this.deps.store.putRsiLedger({
          id: ledgerId,
          action: "apply-skill",
          target: target.name,
          variantId: variant.variantId,
          status: "aborted",
          detail: "onApplySkill returned false",
          updatedAt: new Date().toISOString(),
        });
        return false;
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
        snapshotBefore: target.content,
        descriptionBefore: target.description,
        appliedAt: new Date().toISOString(),
      });
      this.log(`applied variant ${variant.variantId} to skill ${target.name}`);
      return true;
    } catch (err) {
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
      return false;
    }
  }

  /** supervised 模式人工批准入口（/evolution rsi approve <variantId>）。 */
  async approve(variantId: string, agent?: Agent): Promise<EvolutionVariant> {
    const variant = await this.deps.store.getVariant(variantId);
    if (!variant) throw new Error(`variant ${variantId} not found`);
    if (variant.status !== "accepted") {
      throw new Error(`variant ${variantId} is ${variant.status}; only accepted can be approved`);
    }
    if (variant.kind !== "skill") {
      throw new Error(`only skill variants can be approved (got ${variant.kind})`);
    }
    const ok = await this.applySkillVariant(variant);
    if (!ok) throw new Error(`apply failed for ${variantId} (ledger recorded aborted)`);
    await this.deps.onAfterApply?.(variant.target, agent);
    const updated = await this.deps.store.getVariant(variantId);
    if (!updated) throw new Error(`variant ${variantId} disappeared after apply`);
    return updated;
  }

  /**
   * 一键回滚（/evolution rsi rollback <variantId>）：
   * 从 variant.snapshotBefore 恢复在线 skill 内容与 description，
   * 恢复 evalStatus=verified，写回 runtime + SKILL.md，并落账本 rolled-back。
   */
  async rollback(variantId: string, agent?: Agent): Promise<EvolutionVariant> {
    const variant = await this.deps.store.getVariant(variantId);
    if (!variant) throw new Error(`variant ${variantId} not found`);
    if (variant.kind !== "skill" || variant.snapshotBefore === undefined) {
      throw new Error(`variant ${variantId} has no pre-apply snapshot to roll back`);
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
    await this.deps.store.updateSkillContent(variant.target, {
      content: variant.snapshotBefore,
      ...(variant.descriptionBefore !== undefined ? { description: variant.descriptionBefore } : {}),
      source: "rsi-loop:rollback",
      evalStatus: "verified",
      experimentId: variant.experimentId,
    });
    const ok = this.deps.onApplySkill
      ? await this.deps.onApplySkill(
          variant.target,
          variant.snapshotBefore,
          variant.experimentId,
        )
      : true;
    if (!ok) {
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
    await this.deps.onAfterApply?.(variant.target, agent);
    return this.deps.store.updateVariantStatus(variantId, "accepted");
  }

  /** 评测任务文件的证据引用（path + sha256）。 */
  private async benchmarkEvidence(experimentId?: string): Promise<EvidenceRef[]> {
    const file = this.evalTasksPath(undefined, experimentId);
    try {
      const content = await readFile(file, "utf-8");
      const sha256 = "sha256:" + createHash("sha256").update(content).digest("hex");
      return [
        {
          path: file,
          startLine: 1,
          endLine: Math.max(1, content.split("\n").length),
          sha256,
          symbol: "rsi-benchmark-tasks",
        },
      ];
    } catch {
      return [];
    }
  }

  /** 容量修剪：委托纯函数 selectPruneVictims（修复 v2.2 修剪死锁与死代码）。 */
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

  /** 查询：Pareto 前沿（供命令层）。 */
  async pareto(variants?: EvolutionVariant[]): Promise<EvolutionVariant[]> {
    const list =
      variants ??
      (await this.deps.store.listVariants({
        limit: 0,
        experimentId: this.deps.experimentId,
      }));
    return paretoFront(list);
  }

  /** 查询：某变体的谱系（供命令层）。 */
  async lineage(variantId: string): Promise<EvolutionVariant[]> {
    const v = await this.deps.store.getVariant(variantId);
    if (!v) return [];
    const all = await this.deps.store.listVariants({
      limit: 0,
      experimentId: this.deps.experimentId,
    });
    return lineageOf(v, new Map(all.map((x) => [x.variantId, x])));
  }
}
