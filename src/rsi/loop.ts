/**
 * RSILoop — 闭环主循环（v0.5.0 · Darwin Loop）。
 *
 * 把系统从"蒸馏器"升级为 RSI 闭环：每 tick 执行
 *
 *   1. select     — 从档案选父代（Pareto + novelty + 子代惩罚）
 *   2. propose    — 子代理生成结构化提案（DGM diagnose→improve 两段式）
 *   3. evaluate   — 级联评估（L0 静态 → L1 沙箱 → L2 基准 → L3 回归）
 *   4. archive    — 通过 → accepted；未过 → rejected（同样入档，失败即数据）
 *   5. apply      — 按 mode：observe（不应用）/ skill-only（写回 skill）/
 *                   supervised（等待 /evolution rsi approve）
 *   6. audit      — RsiRunRecord + 审计链
 *
 * 安全继承（与整个插件同一哲学）：
 *   - 评估在 SandboxRunner 的临时目录中进行，永不触碰原工作区；
 *   - 默认 observe 模式，不应用任何变更；
 *   - 每个变体写入走 store（contentHash + 审计链）；
 *   - 提案必须通过 novelty 门禁（拒绝几乎复制的变异）；
 *   - 档案容量上限 + 修剪（弱者淘汰）。
 *
 * LLM 调用接缝：与 Reflector 相同的 subagents.startActivation 模式；
 * 测试可注入 onPropose 覆盖（纯同步回调）。
 */
import type { SubagentRuntime } from "@deepseek-ai/dsh-subagent";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { createHash } from "node:crypto";

import type { EvolutionStore } from "../store.js";
import type { Recall } from "../recall.js";
import type {
  EvolutionSkill,
  EvolutionVariant,
  RsiRunRecord,
} from "../types.js";
import { readFile } from "node:fs/promises";
import type { EvalTask } from "../g2-provider.js";
import {
  loadEvalTasksIfExists,
  scopedEvalTasksPath,
  defaultEvalTasksPath,
} from "../g2-provider.js";
import type { SandboxRunner } from "./sandbox.js";
import type { CascadeEvaluator, EvaluateInput } from "./evaluator.js";
import {
  assignIsland,
  featureCellOf,
  isStagnated,
  lineageOf,
  noveltyOf,
  parentWeights,
  passesNoveltyGate,
  paretoFront,
  sampleInspiration,
  sampleParent,
} from "./archive.js";
import {
  buildProposalPrompt,
  parseProposal,
  validateProposal,
  type ProposalContext,
  type RsiProposal,
} from "./proposer.js";

export type RsiMode = "observe" | "skill-only" | "supervised";

export interface RsiConfig {
  mode: RsiMode;
  /** 档案容量上限（超出修剪最弱变体）。默认 200。 */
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
}

export const DEFAULT_RSI_CONFIG: RsiConfig = {
  mode: "observe",
  maxVariants: 200,
  islands: 3,
  proposalsPerTick: 2,
  requireImprovement: true,
  noveltyThreshold: 0.05,
  provider: "spawn",
};

export interface RsiLoopDeps {
  store: EvolutionStore;
  recall: Recall;
  sandbox: SandboxRunner;
  evaluator: CascadeEvaluator;
  config: RsiConfig;
  experimentId?: string;
  log?: (msg: string) => void;
  /** 子代理运行时（有则走 LLM 提案）。 */
  subagents?: SubagentRuntime;
  parent?: Agent;
  signal?: AbortSignal;
  /**
   * 测试/无 LLM 回退的提案覆盖：给 prompt，返回提案列表。
   * 未注入且无 subagents 时 tick 返回 errors: ["no proposer available"]。
   */
  onPropose?: (prompt: string) => Promise<RsiProposal[]>;
  /** skill-only 模式的应用回调（index.ts 用 skillRegistry 实现）。 */
  onApplySkill?: (name: string, content: string) => Promise<boolean>;
  /** supervised 模式批准后同上。 */
}

export interface TickResult {
  run: RsiRunRecord;
  /** 本 tick 入档的变体（含 rejected，供调用方展示）。 */
  variants: EvolutionVariant[];
  /** 停滞提示（连续 N tick 无 accepted）。 */
  stagnated: boolean;
}

export class RSILoop {
  constructor(private readonly deps: RsiLoopDeps) {}

  private log(msg: string): void {
    this.deps.log?.(`[rsi-loop] ${msg}`);
  }

  /** 评测任务文件路径：显式配置 > per-scope > 全局回退。 */
  private evalTasksPath(tasksFile: string | undefined): string {
    const scope = this.deps.experimentId;
    if (tasksFile) return tasksFile;
    if (scope) return scopedEvalTasksPath(this.storeRoot(), scope);
    return defaultEvalTasksPath(this.storeRoot());
  }

  private storeRoot(): string {
    // store.root 是私有字段；通过 listFacts 的 IO 反推会太绕——store 暴露
    // root 只读访问器（见 store.ts 的 root getter，v0.5.0 新增）。
    return this.deps.store.root;
  }

  /** 加载评测任务（per-scope 优先的口径与 g2-provider 一致）。 */
  async loadTasks(tasksFile?: string): Promise<EvalTask[]> {
    const explicit = this.evalTasksPath(tasksFile);
    const tasks = await loadEvalTasksIfExists(explicit);
    if (tasks.length > 0) return tasks;
    // 回退：全局文件。
    return loadEvalTasksIfExists(defaultEvalTasksPath(this.storeRoot()));
  }

  /**
   * 运行一轮 RSI 迭代。
   * @param tasksFile 显式评测任务文件（覆盖配置）。
   */
  async tick(tasksFile?: string): Promise<TickResult> {
    const startedAt = new Date().toISOString();
    const errors: string[] = [];
    const archived: EvolutionVariant[] = [];
    let applied: string[] = [];
    let accepted = 0;
    let proposalsCount = 0;

    const state = await this.deps.store.getRsiState();
    const variants = await this.deps.store.listVariants({
      limit: 0,
      experimentId: this.deps.experimentId,
    });

    // ── 1. select 父代 ──
    const childrenCount = new Map<string, number>();
    for (const v of variants) {
      if (v.parentId) {
        childrenCount.set(v.parentId, (childrenCount.get(v.parentId) ?? 0) + 1);
      }
    }
    const weights = parentWeights(variants, childrenCount);
    const parent = sampleParent(variants, weights);

    // 父代 skill（skill 类变体的对照对象）。
    let parentSkill: EvolutionSkill | null = null;
    if (parent && parent.kind === "skill") {
      const skills = await this.deps.store.listSkills({ limit: 0 });
      parentSkill =
        skills.find((s) => s.name === parent.target && (s.evalStatus ?? "verified") === "verified") ??
        null;
    }

    // ── 2. propose ──
    const tasks = await this.loadTasks(tasksFile);
    const inspirations = sampleInspiration(variants, parent, 4);
    const onlineSkills = (await this.deps.store.listSkills({ limit: 0 }))
      .filter((s) => (s.evalStatus ?? "verified") === "verified")
      .map((s) => ({ name: s.name, description: s.description }));
    const ctx: ProposalContext = {
      parent,
      inspirations,
      tasks,
      onlineSkills,
      objective: this.objectiveFor(parent, variants),
    };
    const prompt = buildProposalPrompt(ctx);

    let proposals: RsiProposal[] = [];
    if (this.deps.onPropose) {
      proposals = await this.deps.onPropose(prompt);
    } else if (this.deps.subagents && this.deps.parent) {
      proposals = await this.proposeViaSubagent(prompt);
    } else {
      errors.push("no proposer available (no subagents seam, no onPropose)");
    }
    proposals = proposals.slice(0, this.deps.config.proposalsPerTick);
    proposalsCount = proposals.length;

    // ── 3-5. evaluate / archive / apply ──
    for (const proposal of proposals) {
      try {
        const variant = await this.processProposal(
          proposal,
          parent,
          parentSkill,
          variants,
        );
        archived.push(variant);
        if (variant.status === "accepted" || variant.status === "applied") {
          accepted += 1;
        }
        if (variant.status === "applied") {
          applied = [...applied, variant.variantId];
        }
      } catch (err) {
        errors.push(`proposal ${proposal.target}: ${(err as Error).message}`);
      }
    }

    // ── 档案修剪（容量上限，淘汰最弱）──
    await this.pruneArchive(variants.length + archived.length);

    // ── 6. 状态与运行记录 ──
    const finishedAt = new Date().toISOString();
    const state2 = {
      generation: state.generation + 1,
      totalTicks: state.totalTicks + 1,
      lastTickAt: finishedAt,
    };
    await this.deps.store.putRsiState(state2);
    const run: RsiRunRecord = {
      runId: `run_${Date.now().toString(36)}`,
      experimentId: this.deps.experimentId,
      tickIndex: state2.totalTicks,
      ...(parent ? { parentVariantId: parent.variantId } : {}),
      proposals: proposalsCount,
      accepted,
      applied,
      rejected: proposalsCount - accepted - errors.length,
      errors,
      startedAt,
      finishedAt,
      schemaVersion: "evolution.rsi-run.v1alpha1",
    };
    await this.deps.store.putRsiRun(run);

    const recentRuns = await this.deps.store.listRsiRuns({ limit: 5 });
    return {
      run,
      variants: archived,
      stagnated: isStagnated(recentRuns, 5),
    };
  }

  /** 改进目标： stagnation 时换探索方向；否则用 Pareto 最优的短板。 */
  private objectiveFor(
    parent: EvolutionVariant | null,
    variants: EvolutionVariant[],
  ): string {
    if (!parent || variants.length === 0) {
      return "Seed the archive: propose one concrete improvement to an online skill that is likely to improve benchmark retrieval quality.";
    }
    const front = paretoFront(variants);
    const best = [...front].sort((a, b) => b.metrics.quality - a.metrics.quality)[0];
    return best && best.metrics.quality < 0.6
      ? "Frontier quality is below 0.6: prioritize fixing the weakest benchmark tasks over novel restructuring."
      : "Improve on the parent while staying diverse from the rest of the archive (novelty matters as much as quality).";
  }

  /** 子代理提案（与 Reflector 的 startActivation 同接缝）。 */
  private async proposeViaSubagent(prompt: string): Promise<RsiProposal[]> {
    const { subagents, parent, signal, config } = this.deps;
    if (!subagents || !parent) return [];
    let run: Awaited<ReturnType<SubagentRuntime["startActivation"]>> | undefined;
    try {
      run = await subagents.startActivation({
        provider: config.provider,
        label: "evolution-rsi-proposal",
        prompt: [{ type: "text", text: prompt }],
        parent,
        signal: signal ?? new AbortController().signal,
        delivery: "caller",
        maxDepth: 1,
      });
      const result = await run.result;
      const output = result.output
        .filter((block): block is { type: "text"; text: string } => block.type === "text")
        .map((block) => block.text)
        .join("\n");
      const proposal = parseProposal(output);
      return proposal ? [proposal] : [];
    } catch (err) {
      this.log(`proposal subagent failed: ${(err as Error).message}`);
      return [];
    } finally {
      await run?.dispose();
    }
  }

  /** 单个提案：评估 → 入档 →（按模式）应用。 */
  private async processProposal(
    proposal: RsiProposal,
    parent: EvolutionVariant | null,
    parentSkill: EvolutionSkill | null,
    archive: EvolutionVariant[],
  ): Promise<EvolutionVariant> {
    const check = validateProposal(proposal);
    if (!check.ok) throw new Error(`invalid proposal: ${check.reason}`);

    // novelty 门禁（对整个档案，含 rejected——复制已失败变异同样无意义）。
    if (!passesNoveltyGate(proposal.change, archive, this.deps.config.noveltyThreshold)) {
      throw new Error("novelty gate: candidate duplicates an archived variant");
    }

    // 评测任务文件作为证据锚点（benchmark 契约，sha256 锚定）。
    const evidence = await this.benchmarkEvidence();

    const input: EvaluateInput = {
      kind: proposal.kind,
      target: proposal.target,
      payload: proposal.change,
      parent,
      parentSkill,
    };
    const outcome = await this.deps.evaluator.evaluate(input);
    const novelty = noveltyOf(proposal.change, archive);
    const passed = outcome.report.passed;

    const status = passed ? "accepted" : "rejected";
    const variant = await this.deps.store.putVariant({
      kind: proposal.kind,
      target: proposal.target,
      payload: proposal.change,
      changesDescription: proposal.rationale || "(no rationale)",
      metrics: {
        quality: outcome.quality,
        novelty,
        cost: outcome.cost,
      },
      status,
      islandId: assignIsland(
        { kind: proposal.kind, metrics: { quality: outcome.quality, novelty, cost: outcome.cost }, target: proposal.target },
        this.deps.config.islands,
      ),
      featureCell: featureCellOf({
        kind: proposal.kind,
        metrics: { quality: outcome.quality, novelty, cost: outcome.cost },
      }),
      evalReport: outcome.report,
      ...(parent ? { parentId: parent.variantId } : {}),
      generation: (parent?.generation ?? 0) + 1,
      source: "rsi-loop",
      evidenceRefs: evidence,
      experimentId: this.deps.experimentId,
    });

    // ── apply（按模式）──
    if (passed && this.deps.config.mode === "skill-only" && proposal.kind === "skill") {
      await this.applySkillVariant(proposal, variant);
      return await this.deps.store.updateVariantStatus(variant.variantId, "applied");
    }
    if (passed && this.deps.config.mode === "supervised") {
      // supervised：accepted 记录等待 /evolution rsi approve，不自动应用。
      this.log(
        `variant ${variant.variantId} accepted — awaiting approval (/evolution rsi approve ${variant.variantId})`,
      );
    }
    return variant;
  }

  /** skill-only 应用：写回在线 skill + 触发注入回调。 */
  private async applySkillVariant(
    proposal: RsiProposal,
    variant: EvolutionVariant,
  ): Promise<void> {
    await this.deps.store.updateSkillContent(proposal.target, {
      content: proposal.change,
      source: "rsi-loop:applied",
    });
    if (this.deps.onApplySkill) {
      const ok = await this.deps.onApplySkill(proposal.target, proposal.change);
      if (!ok) this.log(`runtime re-register failed for ${proposal.target}`);
    }
    this.log(
      `applied variant ${variant.variantId} to skill ${proposal.target} (skill-only mode)`,
    );
  }

  /** 评测任务文件的证据引用（path + sha256）。 */
  private async benchmarkEvidence(): Promise<
    import("../types.js").EvidenceRef[]
  > {
    const file = this.evalTasksPath(undefined);
    try {
      const content = await readFile(file, "utf-8");
      const sha256 =
        "sha256:" + createHash("sha256").update(content).digest("hex");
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

  /** 容量修剪：超出 maxVariants 时删最弱（quality 最低，最旧优先）。 */
  private async pruneArchive(currentSize: number): Promise<void> {
    const cap = this.deps.config.maxVariants;
    if (currentSize <= cap) return;
    const all = await this.deps.store.listVariants({
      limit: 0,
      experimentId: this.deps.experimentId,
    });
    const byId = new Map(all.map((v) => [v.variantId, v]));
    // 谱系保护：被引用的 parent 不删。
    const referenced = new Set(all.map((v) => v.parentId).filter(Boolean));
    const survivors = all.filter((v) => !referenced.has(v.variantId));
    const ranked = [...survivors].sort((a, b) => {
      const qa = a.metrics.quality - b.metrics.quality;
      if (Math.abs(qa) > 1e-9) return qa;
      return a.createdAt.localeCompare(b.createdAt);
    });
    let excess = currentSize - cap;
    for (const v of ranked) {
      if (excess <= 0) break;
      if (v.status === "applied") continue;
      await this.deps.store.deleteVariant(v.variantId);
      byId.delete(v.variantId);
      excess -= 1;
    }
    void byId;
    void lineageOf; // 保留导出引用（谱系查询在命令层使用）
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
