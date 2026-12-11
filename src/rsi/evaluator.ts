/**
 * CascadeEvaluator — 级联评估器（v0.5.0 · RSI 闭环）。
 *
 * 借鉴 OpenEvolve evaluator.py 的级联模式（Stage1 快速验证 → Stage2 基础
 * 性能 → Stage3 综合评估，逐级阈值淘汰）与 rsi-projects-analysis.md 第 1 条
 * （级联 G2 评测省 60-80% LLM 成本）：
 *
 *   L0 静态检查（纯函数，零成本）：payload 结构/长度/受保护路径
 *   L1 沙箱冒烟（SandboxRunner）：code → node --check；skill → 结构解析；
 *      prompt → 非空即过（无命令可跑）
 *   L2 基准任务：候选 vs 父代在 EvalTask 集上的检索命中质量（复用
 *      g2-provider 的评分口径：top-1=1.0 / top-N=0.5 / miss=0）
 *   L3 回归检查：held-out 任务集不回归（回归占比 ≤ tolerance）
 *
 * 判定（fail-closed，与 decideVerdict 同哲学）：
 *   passed = 走到配置的最深层级
 *         且 基准无超限回归
 *         且（无父代）quality > 0 /（有父代）严格改进（requireImprovement）
 *
 * novelty 不在这里算（需要全档案），由 loop 算完再入库。
 */
import type { Recall } from "../recall.js";
import type { EvalTask } from "../g2-provider.js";
import { evaluateSkillAgainstTasks } from "../g2-provider.js";
import type {
  EvalReport,
  EvolutionSkill,
  EvolutionVariant,
  VariantKind,
} from "../types.js";
import { checkProtectedPath } from "../security.js";
import type { SandboxRunner } from "./sandbox.js";

export interface EvaluatorConfig {
  /** 必须严格优于父代（默认 true；种子变体无父代，自动豁免）。 */
  requireImprovement: boolean;
  /** L3 held-out 回归占比上限（0 = 任何回归都失败）。默认 0。 */
  regressionTolerance: number;
  /** 是否启用 L1 沙箱冒烟（默认 true）。 */
  smokeCheck: boolean;
}

export const DEFAULT_EVALUATOR_CONFIG: EvaluatorConfig = {
  requireImprovement: true,
  regressionTolerance: 0,
  smokeCheck: true,
};

export interface EvaluatorDeps {
  /**
   * 构建 Recall 索引的工厂（loop 注入）：给一组 skill 覆盖
   * { name, content }，返回可检索的索引。候选变体以 candidate 身份进入
   * 索引（替换父代），对照索引以父代身份进入。
   */
  buildIndex: (overrides: Array<{ name: string; content: string }>) => Recall;
  sandbox: SandboxRunner;
  /** L2 基准任务集（复用 g2-provider 的 EvalTask 格式）。 */
  tasks: EvalTask[];
  /** L3 回归任务集（可与 tasks 相同文件的不同子集）。 */
  heldoutTasks: EvalTask[];
}

export interface EvaluateInput {
  kind: VariantKind;
  /** skill 名或工作区相对路径。 */
  target: string;
  payload: string;
  /** 父代变体（种子变体为 null）。 */
  parent: EvolutionVariant | null;
  /** 父代 skill（kind === "skill" 且父代在线时提供）。 */
  parentSkill: EvolutionSkill | null;
}

export interface EvaluateOutcome {
  report: EvalReport;
  /** L2 基准平均分（quality 轴）。 */
  quality: number;
  /** cost 轴：到达的层级 / 3。 */
  cost: number;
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
  if (!payload.trim()) return { passed: false, reason: "payload is empty" };
  if (payload.length > 128 * 1024) {
    return { passed: false, reason: "payload exceeds 128KiB" };
  }
  // 受保护路径：prompt/code 变体的目标路径必须不在保护列表。
  if (kind !== "skill") {
    const check = checkProtectedPath(target, protectedGlobs);
    if (!check.allowed) {
      return { passed: false, reason: check.reason ?? "protected path" };
    }
  }
  if (kind === "skill") {
    // SKILL.md 结构：必须有 frontmatter name/description。
    const m = /^---\n([\s\S]*?)\n---/.exec(payload);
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
    // diff 或全文补丁至少要有变更标记。
    const isDiff = /^---\s/m.test(payload) && /^\+\+\+\s/m.test(payload);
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
  return sandbox.withSandbox(async (dir) => {
    if (input.kind === "code") {
      const fileName = "candidate.js";
      await sandbox.writeCandidate(dir, fileName, input.payload);
      const result = await sandbox.syntaxCheck(dir, fileName);
      if (!result.ok) {
        return {
          passed: false,
          reason: `syntax check failed: ${
            result.timedOut ? "timeout" : (result.stderr || "exit " + result.exitCode)
          }`,
        };
      }
      return { passed: true, reason: "node --check passed" };
    }
    // skill：结构已由 L0 验证；冒烟 = frontmatter 解析 + 内容非空。
    const fm = /^---\n([\s\S]*?)\n---/.exec(input.payload);
    if (!fm) return { passed: false, reason: "frontmatter vanished" };
    return { passed: true, reason: "skill structure ok" };
  });
}

// ─── L2/L3 基准与回归 ───────────────────────────────────────────────────

function averageScore(results: Array<{ candidateScore: number }>): number {
  if (results.length === 0) return 0;
  return results.reduce((a, r) => a + r.candidateScore, 0) / results.length;
}

export class CascadeEvaluator {
  constructor(
    private readonly deps: EvaluatorDeps,
    private readonly config: EvaluatorConfig = DEFAULT_EVALUATOR_CONFIG,
  ) {}

  async evaluate(input: EvaluateInput): Promise<EvaluateOutcome> {
    const results: EvalReport["results"] = [];
    const metrics: Record<string, number> = {};

    // L0 静态。
    const l0 = staticCheck(input, ["**/.git/**", "**/node_modules/**"]);
    if (!l0.passed) {
      return {
        report: {
          level: 0,
          passed: false,
          results: [],
          metrics,
          reason: `L0 static: ${l0.reason}`,
        },
        quality: 0,
        cost: 0,
      };
    }
    metrics["l0"] = 1;

    // L1 冒烟。
    if (this.config.smokeCheck) {
      const l1 = await smokeCheck(this.deps.sandbox, input);
      metrics["l1"] = l1.passed ? 1 : 0;
      if (!l1.passed) {
        return {
          report: {
            level: 1,
            passed: false,
            results: [],
            metrics,
            reason: `L1 smoke: ${l1.reason}`,
          },
          quality: 0,
          cost: 1 / 3,
        };
      }
    } else {
      metrics["l1"] = -1; // 未启用
    }

    // 任务筛选口径与 g2-provider 一致：跳过 no-inject-correct 与指向
    // 其他 skill 的任务（kind === "skill" 时）。
    const relevant = (tasks: EvalTask[]): EvalTask[] =>
      input.kind === "skill"
        ? tasks.filter(
            (t) =>
              t.expected_behavior !== "no-inject-correct" &&
              (!t.expected_skill || t.expected_skill === input.target),
          )
        : tasks;

    const bench = relevant(this.deps.tasks);
    const heldout = relevant(this.deps.heldoutTasks);

    // L2 基准：候选索引（候选替换父代）vs 父代索引。
    let quality = 0;
    let parentQuality = 0;
    if (bench.length > 0) {
      const candidateSkill =
        input.kind === "skill" ? { name: input.target, content: input.payload } : null;
      const parentSkillObj =
        input.parentSkill !== null &&
        input.kind === "skill" &&
        input.parent?.kind === "skill"
          ? { name: input.parent.target, content: input.parentSkill.content }
          : null;
      // 候选索引：移除父代 skill 条目，注入候选。
      const candidateOverrides = candidateSkill
        ? [candidateSkill]
        : [];
      // 父代索引：注入父代（若存在）。
      const parentOverrides = parentSkillObj ? [parentSkillObj] : [];

      const candidateIndex = this.deps.buildIndex(candidateOverrides);
      const parentIndex = this.deps.buildIndex(parentOverrides);

      const fakeCandidate: EvolutionSkill = {
        skillId: "candidate",
        name: input.target,
        description: "",
        content: input.payload,
        invocation: { modelInvocable: true, userInvocable: false },
        sourceFactIds: [],
        tags: [],
        schemaVersion: "evolution.skill.v1alpha1",
        contentHash: "sha256:candidate",
        source: "rsi-evaluator",
        createdAt: new Date().toISOString(),
        evidenceRefs: [],
        hardConstraints: [],
        evalStatus: "verified",
        utility: { ewma: 0, samples: 0, lastUpdatedAt: "1970-01-01T00:00:00.000Z" },
        followMisses: 0,
      } as EvolutionSkill;

      const candidateResults = evaluateSkillAgainstTasks(
        fakeCandidate,
        bench,
        (include) => (include ? candidateIndex : parentIndex),
      );
      // 注意：evaluateSkillAgainstTasks 的 injected 侧以 fakeCandidate.name
      // 命中候选索引；baseline 侧的「相关替代」判定以 parentIndex 为准。
      for (const r of candidateResults) {
        results.push({
          taskId: r.taskId,
          candidateScore: r.injectedScore,
          parentScore: r.baselineScore,
        });
      }
      quality = averageScore(results);
      parentQuality =
        results.length === 0
          ? 0
          : results.reduce((a, r) => a + r.parentScore, 0) / results.length;
      metrics["parentQuality"] = parentQuality;
    }
    metrics["l2"] = bench.length > 0 ? 1 : -1;

    // L3 回归：held-out 上候选不得低于父代超过 tolerance。
    let regressionRate = 0;
    if (heldout.length > 0) {
      const candidateSkill =
        input.kind === "skill" ? { name: input.target, content: input.payload } : null;
      const parentSkillObj =
        input.parentSkill !== null &&
        input.kind === "skill" &&
        input.parent?.kind === "skill"
          ? { name: input.parent.target, content: input.parentSkill.content }
          : null;
      const candidateIndex = this.deps.buildIndex(
        candidateSkill ? [candidateSkill] : [],
      );
      const parentIndex = this.deps.buildIndex(
        parentSkillObj ? [parentSkillObj] : [],
      );
      const fakeCandidate: EvolutionSkill = {
        skillId: "candidate",
        name: input.target,
        description: "",
        content: input.payload,
        invocation: { modelInvocable: true, userInvocable: false },
        sourceFactIds: [],
        tags: [],
        schemaVersion: "evolution.skill.v1alpha1",
        contentHash: "sha256:candidate",
        source: "rsi-evaluator",
        createdAt: new Date().toISOString(),
        evidenceRefs: [],
        hardConstraints: [],
        evalStatus: "verified",
        utility: { ewma: 0, samples: 0, lastUpdatedAt: "1970-01-01T00:00:00.000Z" },
        followMisses: 0,
      } as EvolutionSkill;
      const heldoutResults = evaluateSkillAgainstTasks(
        fakeCandidate,
        heldout,
        (include) => (include ? candidateIndex : parentIndex),
      );
      const regressions = heldoutResults.filter(
        (r) => r.injectedScore < r.baselineScore,
      ).length;
      regressionRate =
        heldoutResults.length === 0 ? 0 : regressions / heldoutResults.length;
      metrics["heldoutRegressionRate"] = regressionRate;
    }

    // ── 判定（fail-closed）──
    const hasBenchmark = bench.length > 0;
    const noBenchmarkRegression = regressionRate <= this.config.regressionTolerance;
    const improvement =
      input.parent === null
        ? quality > 0 // 种子：有正分即可
        : this.config.requireImprovement
          ? quality > parentQuality + 1e-9
          : quality >= parentQuality;
    const passed =
      hasBenchmark && noBenchmarkRegression && improvement && quality > 0;

    const reason = !hasBenchmark
      ? "no benchmark tasks — cannot verify, rejected (fail-closed)"
      : regressionRate > this.config.regressionTolerance
        ? `held-out regression rate ${(regressionRate * 100).toFixed(0)}% exceeds tolerance`
        : !improvement
          ? `no strict improvement over parent (candidate ${quality.toFixed(3)} vs parent ${parentQuality.toFixed(3)})`
          : `improved: ${quality.toFixed(3)} vs parent ${parentQuality.toFixed(3)} over ${results.length} tasks`;

    return {
      report: {
        level: 3,
        passed,
        results,
        metrics,
        reason,
      },
      quality,
      cost: 1,
    };
  }
}
