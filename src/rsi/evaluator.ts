/**
 * CascadeEvaluator — 级联评估器（OpenEvolve cascade + DGM 动态门槛 +
 * G2 LLM 内容判分 / 检索回退）。
 *
 *   L0 静态检查（纯函数，零成本）：payload 结构/长度/受保护路径
 *   L1 沙箱冒烟（SandboxRunner）：code → TS 类型擦除 + node --check（或
 *      unified diff 结构校验）；skill → frontmatter 解析
 *   L2 基准任务：候选全文 vs 父代全文（无父代时对比无候选基线）。
 *      优先用 `judge` 读内容评真实效用（0-1，与 G2 同口径）；judge 不可用
 *      时整体回退到全量在线索引的 BM25 检索排名（top-1=1.0 / top-N=0.5 / 0）。
 *   L3 回归检查：独立 held-out 任务集不回归（回归占比 ≤ tolerance）；
 *      若候选 L2 未达动态全量门槛（DGM 第二高分阈值），跳过昂贵的 L3 判分。
 *
 * 判定（fail-closed）：
 *   passed = 有基准任务 && 基准无超限回归
 *         &&（无父代）quality > parentQuality + ε /（有父代）严格优于父代
 *         && quality > 0
 *
 * cost 轴（0-1）：真实评估代价归一化（LLM 判分调用数 + 处理字符量 +
 * 沙箱执行次数），替代旧版恒为 1 的 `level / 3`。
 */
import type { Recall } from "../recall.js";
import type { EvalTask } from "../g2-provider.js";
import { skillHitScore } from "../g2-provider.js";
import type {
  EvalReport,
  EvolutionSkill,
  EvolutionVariant,
  VariantKind,
} from "../types.js";
import { checkProtectedPath } from "../security.js";
import { SandboxRunner } from "./sandbox.js";
import { detectContamination, describeContamination } from "./contamination.js";

export interface EvaluatorConfig {
  /** 必须严格优于父代（默认 true；种子变体无父代，自动豁免）。 */
  requireImprovement: boolean;
  /** L3 held-out 回归占比上限（0 = 任何回归都失败）。默认 0。 */
  regressionTolerance: number;
  /** 是否启用 L1 沙箱冒烟（默认 true）。 */
  smokeCheck: boolean;
  /** 未显式提供 heldoutTasks 时，从 tasks 确定性切出的 held-out 比例（默认 0.3）。 */
  heldoutRatio?: number;
  /**
   * DGM 动态全量评测门槛（0-1）：L2 quality 低于该值且存在父代时，跳过
   * L3 held-out LLM 判分（记录 metrics.l3Skipped=1，仍按 L2 结果判定）。
   */
  fullEvalThreshold?: number;
}

export const DEFAULT_EVALUATOR_CONFIG: EvaluatorConfig = {
  requireImprovement: true,
  regressionTolerance: 0,
  smokeCheck: true,
  heldoutRatio: 0.3,
};

export interface EvaluatorDeps {
  /**
   * 构建全量 Recall 索引（可同步或异步）：必须包含**同一实验作用域内的
   * 全部在线 skills/facts**（按 experimentId 隔离，防跨工作区污染），并将
   * overrides 中的同名 skill 替换为候选内容（新名字则追加）。
   * 这保证检索回退路径的候选与父代都在同一真实竞争池中比较。
   */
  buildIndex: (
    overrides: Array<{ name: string; content: string }>,
    experimentId?: string,
  ) => Recall | Promise<Recall>;
  sandbox: SandboxRunner;
  /**
   * 评测任务全集或作用域感知加载器（v2.4 修复：按 experimentId 读 per-scope
   * `eval/<experimentId>/tasks.v1.jsonl`，缺失才回退全局文件）。
   * 未给 heldoutTasks 时按 heldoutRatio 确定性切分。
   */
  tasks:
    | EvalTask[]
    | ((experimentId?: string) => Promise<EvalTask[]>);
  /** 显式 held-out 回归任务集（与 tasks 不重叠）。 */
  heldoutTasks?: EvalTask[];
  /** LLM 效用判分（G2 judgeSkillUsefulness 同签名）；返回 null 触发整体回退。 */
  judge?: (taskQuery: string, guidance: string) => Promise<number | null>;
}

export interface EvaluateInput {
  kind: VariantKind;
  /** skill 名或工作区相对路径。 */
  target: string;
  /** 已物化的候选全文（diff 由 loop 层先物化）。 */
  payload: string;
  /** 父代变体（种子变体为 null）。 */
  parent: EvolutionVariant | null;
  /** 父代内容快照（kind === "skill" 时由 parent.payload 构造，而非在线覆盖后的版本）。 */
  parentSkill: EvolutionSkill | null;
  /** 提案阶段消耗的字符量（prompt + output，供 cost 轴估算）。 */
  proposalChars?: number;
  /** DGM 动态全量评测门槛（由 loop 按档案第二高分计算后传入）。 */
  fullEvalThreshold?: number;
  /** 按当前会话装配的 LLM 判分器（优先于 deps.judge）。 */
  judge?: (taskQuery: string, guidance: string) => Promise<number | null>;
  /** 实验作用域（工作区哈希）：索引池、任务集与证据锚点全部按此隔离。 */
  experimentId?: string;
  /** 本次评估的工作区根（供 Shadow Workspace 执行评估读取只读源）。 */
  workspaceRoot?: string;
  /** v2.4：代码变体的真实执行评估（Shadow Worktree + 命令式验证）。 */
  codeEval?: {
    /** 在隔离副本中执行验证命令，返回客观分数（0-1）与失败摘要。 */
    run: (input: {
      target: string;
      payload: string;
      parentPayload?: string;
      /** 本次评估的工作区根（影子副本的只读来源）。 */
      workspaceRoot?: string;
    }) => Promise<{ score: number; parentScore: number; ok: boolean; detail: string } | null>;
  };
}

export interface EvaluateOutcome {
  report: EvalReport;
  /** L2 基准平均分（quality 轴）。 */
  quality: number;
  /** 归一化评估代价（0-1，越小越省）。 */
  cost: number;
}

interface TaskScoreResult {
  results: Array<{ taskId: string; candidateScore: number; parentScore: number }>;
  mode: "llm-judge" | "retrieval";
  llmCalls: number;
}

// ─── L0 静态检查（纯函数）──────────────────────────────────────────────

export interface StaticCheckResult {
  passed: boolean;
  reason: string;
}

export function staticCheck(
  input: Pick<EvaluateInput, "kind" | "target" | "payload">,
  protectedGlobs: readonly string[],
): StaticCheckResult {
  const { kind, target, payload } = input;
  if (!target.trim()) return { passed: false, reason: "target is empty" };
  if (payload.trim().length === 0) return { passed: false, reason: "payload is empty" };
  if (payload.length > 128 * 1024) {
    return { passed: false, reason: "payload exceeds 128KiB" };
  }
  if (kind !== "skill") {
    const check = checkProtectedPath(target, protectedGlobs);
    if (!check.allowed) {
      return { passed: false, reason: check.reason ?? "protected path" };
    }
  }
  if (kind === "skill") {
    const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(payload);
    if (!m) {
      return { passed: false, reason: "skill payload missing frontmatter" };
    }
    const fm = m[1] ?? "";
    if (!/^name:\s*\S/m.test(fm) || !/^description:\s*\S/m.test(fm)) {
      return {
        passed: false,
        reason: "skill frontmatter missing name/description",
      };
    }
  }
  if (kind === "code") {
    const isDiff =
      (/^---\s/m.test(payload) && /^\+\+\+\s/m.test(payload)) ||
      /<{7} SEARCH/.test(payload);
    const isFullPatch = /^\/\/ EVOLVE-BLOCK/m.test(payload) || payload.length > 40;
    if (!isDiff && !isFullPatch) {
      return { passed: false, reason: "code payload has no change markers" };
    }
  }
  return { passed: true, reason: "static checks passed" };
}

// ─── L1 沙箱冒烟 ────────────────────────────────────────────────────────

async function smokeCheck(
  sandbox: SandboxRunner,
  input: Pick<EvaluateInput, "kind" | "target" | "payload">,
): Promise<StaticCheckResult> {
  if (input.kind === "prompt") {
    return { passed: true, reason: "prompt payload: no smoke check needed" };
  }
  if (input.kind === "code" && /^---\s+\S/m.test(input.payload) && /^\+\+\+\s+\S/m.test(input.payload)) {
    const diff = SandboxRunner.checkUnifiedDiff(input.payload);
    return { passed: diff.ok, reason: diff.reason };
  }
  return sandbox.withSandbox(async (dir) => {
    if (input.kind === "code") {
      const isTs = /\.[cm]?ts$/i.test(input.target);
      const fileName = isTs ? "candidate.ts" : "candidate.js";
      await sandbox.writeCandidate(dir, fileName, input.payload);
      const result = isTs
        ? await sandbox.typecheckCandidate(dir, fileName)
        : await sandbox.syntaxCheck(dir, fileName);
      if (!result.ok) {
        return {
          passed: false,
          reason: `syntax check failed: ${
            result.timedOut ? "timeout" : (result.stderr || "exit " + result.exitCode)
          }`,
        };
      }
      return { passed: true, reason: isTs ? "TS strip + node --check passed" : "node --check passed" };
    }
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(input.payload);
    if (!fm) return { passed: false, reason: "frontmatter vanished" };
    return { passed: true, reason: "skill structure ok" };
  });
}

// ─── 任务切分与评分 ────────────────────────────────────────────────────

/**
 * 确定性 L2/L3 任务切分（FNV-1a(task.id)）：
 *  - 0 任务 → 全空；1 任务 → 全归 bench（heldout 为空，不伪造回归）；
 *  - ≥2 任务 → 按 heldoutRatio（默认 0.3）切出 heldout，保证两边都非空。
 */
export function splitTasksDeterministic(
  tasks: EvalTask[],
  heldoutRatio = 0.3,
): { bench: EvalTask[]; heldout: EvalTask[] } {
  if (tasks.length <= 1) return { bench: [...tasks], heldout: [] };
  const ratio = Math.max(0.05, Math.min(0.5, heldoutRatio));
  const heldoutCount = Math.max(1, Math.min(tasks.length - 1, Math.round(tasks.length * ratio)));
  const ranked = tasks
    .map((t) => ({ t, h: fnv1a(t.id) }))
    .sort((a, b) => a.h - b.h);
  const heldout = ranked.slice(0, heldoutCount).map((x) => x.t);
  const heldoutIds = new Set(heldout.map((t) => t.id));
  const bench = tasks.filter((t) => !heldoutIds.has(t.id));
  return { bench, heldout };
}

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function averageScore(results: Array<{ candidateScore: number }>): number {
  if (results.length === 0) return 0;
  return results.reduce((a, r) => a + r.candidateScore, 0) / results.length;
}

export class CascadeEvaluator {
  constructor(
    private readonly deps: EvaluatorDeps,
    private readonly config: EvaluatorConfig = DEFAULT_EVALUATOR_CONFIG,
  ) {}

  /** 候选 vs 父代在指定任务集上逐题打分（LLM 内容判分优先，整体回退检索）。 */
  private async scoreTasks(
    tasks: EvalTask[],
    input: EvaluateInput,
  ): Promise<TaskScoreResult> {
    const parentContent = input.parentSkill?.content ?? null;
    const parentName = input.parentSkill?.name ?? input.target;
    const judge = input.judge ?? this.deps.judge;

    if (judge) {
      const llmResults: TaskScoreResult["results"] = [];
      let llmCalls = 0;
      let failed = false;
      // 种子变体无父代：找当前在线索引中最相关的替代 skill 作为基线。
      const altIndex = input.parentSkill ? null : await this.deps.buildIndex([], input.experimentId);
      for (const task of tasks) {
        const cand = await judge(task.query, input.payload);
        llmCalls += 1;
        if (cand === null) {
          failed = true;
          break;
        }
        let base = 0;
        if (parentContent !== null) {
          const p = await judge(task.query, parentContent);
          llmCalls += 1;
          if (p === null) {
            failed = true;
            break;
          }
          base = p;
        } else if (altIndex) {
          const alt = altIndex.search({ query: task.query, scope: "skills", limit: 1 }).skills[0];
          if (alt) {
            const p = await judge(task.query, alt.record.content);
            llmCalls += 1;
            if (p === null) {
              failed = true;
              break;
            }
            base = p;
          }
        }
        llmResults.push({ taskId: task.id, candidateScore: cand, parentScore: base });
      }
      if (!failed) {
        return { results: llmResults, mode: "llm-judge", llmCalls };
      }
    }

    // 检索回退：候选索引与父代索引都包含全量在线 skills（同池竞争）。
    const candidateIndex = await this.deps.buildIndex(
      [{ name: input.target, content: input.payload }],
      input.experimentId,
    );
    const parentIndex = parentContent !== null
      ? await this.deps.buildIndex([{ name: parentName, content: parentContent }], input.experimentId)
      : await this.deps.buildIndex([], input.experimentId);
    const results = tasks.map((task) => {
      const withCand = candidateIndex.search({
        query: task.query,
        scope: "skills",
        limit: 4,
        includeHiddenSkills: true,
      });
      const candidateScore = skillHitScore(withCand.skills, input.target);
      const withoutCandHits = parentIndex.search({
        query: task.query,
        scope: "skills",
        limit: 4,
        includeHiddenSkills: true,
      }).skills;
      // 有父代：父代在 top-N 的命中分；无父代（种子）：无候选索引的 top-1
      // 命中分（已有相关 skill 命中 top-1 时基线为 1.0，防虚假改进）。
      const parentScore = parentContent !== null
        ? skillHitScore(withoutCandHits, parentName)
        : (withoutCandHits[0] ? 1.0 : 0);
      return { taskId: task.id, candidateScore, parentScore };
    });
    return { results, mode: "retrieval", llmCalls: 0 };
  }

  async evaluate(input: EvaluateInput): Promise<EvaluateOutcome> {
    const startedAt = Date.now();
    const results: EvalReport["results"] = [];
    const metrics: Record<string, number> = {};
    let llmCalls = 0;
    let sandboxRuns = 0;
    let execRuns = 0;
    let execDetail: string | undefined;
    let scoringMode: "llm-judge" | "retrieval" | "execution" | undefined;

    const finish = (
      level: number,
      passed: boolean,
      reason: string,
      quality: number,
      failedTaskIds?: string[],
    ): EvaluateOutcome => {
      const durationMs = Date.now() - startedAt;
      const processedChars = (input.proposalChars ?? 0) + input.payload.length;
      // 归一化代价：每次 LLM 调用 0.08，每 4k 字符 0.02，每次沙箱 0.05，
      // 每次真实执行 0.25，每 30s 耗时 0.1，上限 1。
      const cost = Math.min(
        1,
        Number(
          (
            llmCalls * 0.08 +
            (processedChars / 4096) * 0.02 +
            sandboxRuns * 0.05 +
            execRuns * 0.25 +
            (durationMs / 30_000) * 0.1
          ).toFixed(4),
        ),
      );
      metrics["llmCalls"] = llmCalls;
      metrics["durationMs"] = durationMs;
      if (scoringMode) metrics["llmJudge"] = scoringMode === "llm-judge" ? 1 : 0;
      if (scoringMode) metrics["executionMode"] = scoringMode === "execution" ? 1 : 0;
      const fullReason =
        execDetail !== undefined ? `${reason} [exec] ${execDetail}` : reason;
      return {
        report: {
          level,
          passed,
          results,
          metrics,
          reason: fullReason,
          ...(failedTaskIds?.length ? { failedTaskIds } : {}),
          ...(scoringMode ? { scoringMode } : {}),
        },
        quality,
        cost,
      };
    };

    // L0 静态。
    const l0 = staticCheck(input, ["**/.git/**", "**/node_modules/**"]);
    if (!l0.passed) {
      return finish(0, false, `L0 static: ${l0.reason}`, 0);
    }
    metrics["l0"] = 1;

    // L1 冒烟。
    if (this.config.smokeCheck) {
      sandboxRuns += 1;
      const l1 = await smokeCheck(this.deps.sandbox, input);
      metrics["l1"] = l1.passed ? 1 : 0;
      if (!l1.passed) {
        return finish(1, false, `L1 smoke: ${l1.reason}`, 0);
      }
    } else {
      metrics["l1"] = -1;
    }

    // 任务筛选 + 确定性 L2/L3 切分（修复 v2.2 heldoutTasks === tasks 泄漏）。
    const relevant = (tasks: EvalTask[]): EvalTask[] =>
      input.kind === "skill"
        ? tasks.filter(
            (t) =>
              t.expected_behavior !== "no-inject-correct" &&
              (!t.expected_skill || t.expected_skill === input.target),
          )
        : tasks;

    const explicitHeldout = this.deps.heldoutTasks && this.deps.heldoutTasks.length > 0;
    const rawTasks =
      typeof this.deps.tasks === "function"
        ? await this.deps.tasks(input.experimentId)
        : this.deps.tasks;
    const split = explicitHeldout
      ? { bench: rawTasks, heldout: this.deps.heldoutTasks! }
      : splitTasksDeterministic(rawTasks, this.config.heldoutRatio ?? 0.3);
    const bench = relevant(split.bench);
    const heldout = explicitHeldout
      ? relevant(split.heldout)
      : relevant(split.heldout).filter((t) => !bench.some((b) => b.id === t.id));

    // v2.4：held-out 泄漏守卫（防 metric gaming）。候选若把 held-out 任务的
    // 输入/期望硬编码进去，分数会虚高而真实能力不变 → 命中即 fail-closed。
    if (heldout.length > 0) {
      const findings = detectContamination(input.payload, heldout);
      if (findings.length > 0) {
        metrics["contaminated"] = 1;
        return finish(
          2,
          false,
          `held-out leakage detected: ${describeContamination(findings)}`,
          0,
        );
      }
      metrics["contaminated"] = 0;
    }

    // L2 基准：候选全文 vs 父代全文。
    let quality = 0;
    let parentQuality = 0;
    let executed = false;

    // v2.4：代码变体走**真实执行评估**（Shadow Worktree + 验证命令），
    // 不再用「LLM 读代码猜分数」——这是算法/工程迭代场景的效度前提。
    if (input.kind === "code" && input.codeEval) {
      const exec = await input.codeEval.run({
        target: input.target,
        payload: input.payload,
        ...(input.parent?.payload ? { parentPayload: input.parent.payload } : {}),
        ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
      });
      if (exec) {
        execRuns += 1;
        executed = true;
        quality = exec.score;
        parentQuality = exec.parentScore;
        scoringMode = "execution";
        metrics["execScore"] = exec.score;
        metrics["execParentScore"] = exec.parentScore;
        metrics["execOk"] = exec.ok ? 1 : 0;
        metrics["l2"] = 1;
        if (!exec.ok) metrics["execFailed"] = 1;
        execDetail = exec.detail;
      }
    }

    if (!executed && bench.length > 0) {
      const l2 = await this.scoreTasks(bench, input);
      llmCalls += l2.llmCalls;
      scoringMode = l2.mode;
      results.push(...l2.results);
      quality = averageScore(results);
      parentQuality =
        results.length === 0
          ? 0
          : results.reduce((a, r) => a + r.parentScore, 0) / results.length;
      metrics["parentQuality"] = parentQuality;
      metrics["benchTaskCount"] = results.length;
    }
    metrics["l2"] = executed || bench.length > 0 ? 1 : -1;

    // L3 回归：独立 held-out 任务集（DGM 动态门槛决定是否值得跑全量）。
    // 已被真实执行评估覆盖的 code 变体跳过（执行本身含全量测试回归）。
    let regressionRate = 0;
    const threshold = input.fullEvalThreshold ?? this.config.fullEvalThreshold ?? 0;
    const skipL3 =
      executed ||
      (heldout.length > 0 &&
        threshold > 0 &&
        input.parent !== null &&
        quality < threshold);
    if (!executed && heldout.length > 0 && !skipL3) {
      const l3 = await this.scoreTasks(heldout, input);
      llmCalls += l3.llmCalls;
      const regressions = l3.results.filter((r) => r.candidateScore < r.parentScore);
      regressionRate =
        l3.results.length === 0 ? 0 : regressions.length / l3.results.length;
      metrics["heldoutRegressionRate"] = regressionRate;
      metrics["heldoutTaskCount"] = l3.results.length;
      metrics["l3"] = 1;
    } else {
      metrics["l3"] = -1;
      if (skipL3) metrics["l3Skipped"] = 1;
    }

    // ── 判定（fail-closed）──
    const hasBenchmark = bench.length > 0;
    const noBenchmarkRegression = regressionRate <= this.config.regressionTolerance;
    const improvement =
      input.parent === null
        ? quality > parentQuality + 1e-9
        : this.config.requireImprovement
          ? quality > parentQuality + 1e-9
          : quality >= parentQuality;
    const passed =
      hasBenchmark && noBenchmarkRegression && improvement && quality > 0;

    const failedTaskIds = results
      .filter((r) => r.candidateScore <= r.parentScore)
      .map((r) => r.taskId);

    const reason = !hasBenchmark
      ? "no benchmark tasks — cannot verify, rejected (fail-closed)"
      : regressionRate > this.config.regressionTolerance
        ? `held-out regression rate ${(regressionRate * 100).toFixed(0)}% exceeds tolerance`
        : !improvement
          ? `no strict improvement over parent (candidate ${quality.toFixed(3)} vs parent ${parentQuality.toFixed(3)})`
          : `improved: ${quality.toFixed(3)} vs parent ${parentQuality.toFixed(3)} over ${results.length} tasks (${scoringMode ?? "n/a"})`;

    return finish(3, passed, reason, quality, passed ? undefined : failedTaskIds);
  }
}
