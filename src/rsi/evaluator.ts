/**
 * CascadeEvaluator — 级联评估器（v2.6.0 · 修复 R19/R20/R21）：
 *
 * 1. R19/R25：支持由 loop 传入单次切分好的 `overrideTasks: { bench, heldout }`，
 *    确保提案、评分、归档证据使用完全一致的任务快照，且留出集绝不泄漏到提案阶段；
 * 2. R20：当存在 held-out 任务且触发 `skipL3` 省成本分支（未完成 L3 回归核验）时，
 *    严格 Fail-Closed（`passed = false`，保留 `l3Skipped = 1` 供档案记录）；
 * 3. R21：L1 冒烟按目标语言分派（不再把 `.py` 当 `.js` 送进 `node --check`），
 *    且真实执行模式下强校验 `exec.ok === true`，套件加载失败或非零退出不得通过。
 */
import path from "node:path";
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
  requireImprovement: boolean;
  regressionTolerance: number;
  smokeCheck: boolean;
  heldoutRatio?: number;
  fullEvalThreshold?: number;
}

export const DEFAULT_EVALUATOR_CONFIG: EvaluatorConfig = {
  requireImprovement: true,
  regressionTolerance: 0,
  smokeCheck: true,
  heldoutRatio: 0.3,
};

export interface EvaluatorDeps {
  buildIndex: (
    overrides: Array<{ name: string; content: string }>,
    experimentId?: string,
  ) => Recall | Promise<Recall>;
  sandbox: SandboxRunner;
  tasks: EvalTask[] | ((experimentId?: string) => Promise<EvalTask[]>);
  heldoutTasks?: EvalTask[];
  judge?: (taskQuery: string, guidance: string) => Promise<number | null>;
}

export interface EvaluateInput {
  kind: VariantKind;
  target: string;
  payload: string;
  parent: EvolutionVariant | null;
  parentSkill: EvolutionSkill | null;
  proposalChars?: number;
  fullEvalThreshold?: number;
  judge?: (taskQuery: string, guidance: string) => Promise<number | null>;
  experimentId?: string;
  workspaceRoot?: string;
  /** R19/R25：由 RSILoop 预先在提案前切分好的同一快照任务集。 */
  overrideTasks?: {
    bench: EvalTask[];
    heldout: EvalTask[];
  };
  codeEval?: {
    run: (input: {
      target: string;
      payload: string;
      parentPayload?: string;
      workspaceRoot?: string;
    }) => Promise<{ score: number; parentScore: number; ok: boolean; detail: string } | null>;
  };
}

export interface EvaluateOutcome {
  report: EvalReport;
  quality: number;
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
    // L0 只裁决「载荷形态」：统一 diff 在这里做纯字符串校验（非法 diff 即拒绝）；
    // 其余非空载荷一律视为整文件替换（含 `// EVOLVE-BLOCK` 形态），语法正确性
    // 交由 L1 按目标语言分派（R21）。绝不按载荷长度猜「是不是补丁」——那会把
    // 合法的短整文件（例如一行 Python 变体）误判成 "no change markers"。
    const isDiff = /^---\s+\S/m.test(payload) && /^\+\+\+\s+\S/m.test(payload);
    if (isDiff) {
      const diff = SandboxRunner.checkUnifiedDiff(payload);
      if (!diff.ok) {
        return { passed: false, reason: `invalid unified diff: ${diff.reason}` };
      }
    }
  }
  return { passed: true, reason: "static checks passed" };
}

// ─── L1 沙箱冒烟（R21 按语言分派）───────────────────────────────────────

async function smokeCheck(
  sandbox: SandboxRunner,
  input: Pick<EvaluateInput, "kind" | "target" | "payload">,
): Promise<StaticCheckResult> {
  if (input.kind === "prompt") {
    return { passed: true, reason: "prompt payload: no smoke check needed" };
  }
  if (
    input.kind === "code" &&
    /^---\s+\S/m.test(input.payload) &&
    /^\+\+\+\s+\S/m.test(input.payload)
  ) {
    const diff = SandboxRunner.checkUnifiedDiff(input.payload);
    return { passed: diff.ok, reason: diff.reason };
  }
  return sandbox.withSandbox(async (dir) => {
    if (input.kind === "code") {
      const ext = path.extname(input.target).toLowerCase();
      const looksLikeJsx = /<[A-Za-z][A-Za-z0-9]*(?:\s[^>]*)?\/?>/.test(input.payload);
      if ((ext === ".tsx" || ext === ".jsx") && looksLikeJsx) {
        const fileName = `candidate${ext}`;
        await sandbox.writeCandidate(dir, fileName, input.payload);
        const tscArgs = [
          "--noEmit",
          "--jsx=preserve",
          ...(ext === ".jsx" ? ["--allowJs"] : []),
          fileName,
        ];
        const result = await sandbox.runCommand(dir, "tsc", tscArgs);
        if (result.blocked || (result.exitCode === null && !result.timedOut)) {
          return {
            passed: true,
            reason: `tsc unavailable for JSX (${ext}) in L1; deferred to execution evaluator`,
          };
        }
        // tsc --noEmit 可能报缺失 react 类型但语法本身有效；仅拦截真实语法错误 (TS1xxx)
        const combined = `${result.stdout}\n${result.stderr}`;
        if (!result.ok && /\bTS1\d{3}:/.test(combined)) {
          return {
            passed: false,
            reason: `JSX syntax check failed: ${
              result.timedOut ? "timeout" : combined.trim().slice(0, 300)
            }`,
          };
        }
        return { passed: true, reason: `tsc JSX syntax check (${ext}) passed` };
      }

      if (/^\.(?:[cm]?ts|tsx)$/.test(ext)) {
        const fileName = "candidate.ts";
        await sandbox.writeCandidate(dir, fileName, input.payload);
        const result = await sandbox.typecheckCandidate(dir, fileName);
        if (!result.ok) {
          return {
            passed: false,
            reason: `syntax check failed: ${
              result.timedOut ? "timeout" : result.stderr || "exit " + result.exitCode
            }`,
          };
        }
        return { passed: true, reason: "TS strip + node --check passed" };
      }

      if (/^\.(?:[cm]?js|jsx)$/.test(ext) || ext === "") {
        // v2.7.0：Node 22 对含 ESM 语法的 `.js` 文件 `node --check` 可能静默退出 0，
        // 检测到 import/export 时改以 `.mjs` 写入，确保 ESM 语法错误必被 L1 捕获。
        const isEsm = ext === ".mjs" || /^\s*(?:import|export)\b/m.test(input.payload);
        const fileName = isEsm ? "candidate.mjs" : "candidate.js";
        await sandbox.writeCandidate(dir, fileName, input.payload);
        const result = await sandbox.syntaxCheck(dir, fileName);
        if (!result.ok) {
          return {
            passed: false,
            reason: `syntax check failed: ${
              result.timedOut ? "timeout" : result.stderr || "exit " + result.exitCode
            }`,
          };
        }
        return { passed: true, reason: "node --check passed" };
      }

      // R21 修复：Python 代码走 python3 -m py_compile，绝不送进 node --check 误杀
      if (ext === ".py") {
        const fileName = "candidate.py";
        await sandbox.writeCandidate(dir, fileName, input.payload);
        const result = await sandbox.runCommand(dir, "python3", ["-m", "py_compile", fileName]);
        if (result.blocked || (result.exitCode === null && !result.timedOut)) {
          return { passed: true, reason: "python3 unavailable in L1; deferred to execution evaluator" };
        }
        if (!result.ok) {
          return {
            passed: false,
            reason: `python syntax check failed: ${
              result.timedOut ? "timeout" : result.stderr || "exit " + result.exitCode
            }`,
          };
        }
        return { passed: true, reason: "python3 py_compile passed" };
      }

      // 其他语言（Go/Rust/Java 等）：明确降级放行 L1，由后续真实执行评估裁决
      return {
        passed: true,
        reason: `non-JS/TS target (${ext}): L1 syntax smoke deferred to codeEval`,
      };
    }

    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(input.payload);
    if (!fm) return { passed: false, reason: "frontmatter vanished" };
    return { passed: true, reason: "skill structure ok" };
  });
}

// ─── 任务切分与评分 ────────────────────────────────────────────────────

export function splitTasksDeterministic(
  tasks: EvalTask[],
  heldoutRatio = 0.3,
): { bench: EvalTask[]; heldout: EvalTask[] } {
  if (tasks.length <= 1) return { bench: [...tasks], heldout: [] };
  const ratio = Math.max(0.05, Math.min(0.5, heldoutRatio));
  const heldoutCount = Math.max(1, Math.min(tasks.length - 1, Math.round(tasks.length * ratio)));
  const ranked = tasks.map((t) => ({ t, h: fnv1a(t.id) })).sort((a, b) => a.h - b.h);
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

  private async scoreTasks(tasks: EvalTask[], input: EvaluateInput): Promise<TaskScoreResult> {
    const parentContent = input.parentSkill?.content ?? null;
    const parentName = input.parentSkill?.name ?? input.target;
    const judge = input.judge ?? this.deps.judge;

    if (judge) {
      const llmResults: TaskScoreResult["results"] = [];
      let llmCalls = 0;
      let failed = false;
      const altIndex = input.parentSkill
        ? null
        : await this.deps.buildIndex([], input.experimentId);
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

    const candidateIndex = await this.deps.buildIndex(
      [{ name: input.target, content: input.payload }],
      input.experimentId,
    );
    const parentIndex =
      parentContent !== null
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
      const parentScore =
        parentContent !== null
          ? skillHitScore(withoutCandHits, parentName)
          : withoutCandHits[0]
            ? 1.0
            : 0;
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
      const fullReason = execDetail !== undefined ? `${reason} [exec] ${execDetail}` : reason;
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

    // L0 静态
    const l0 = staticCheck(input, ["**/.git/**", "**/node_modules/**"]);
    if (!l0.passed) {
      return finish(0, false, `L0 static: ${l0.reason}`, 0);
    }
    metrics["l0"] = 1;

    // L1 冒烟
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

    const relevant = (tasks: EvalTask[]): EvalTask[] =>
      input.kind === "skill"
        ? tasks.filter(
            (t) =>
              t.expected_behavior !== "no-inject-correct" &&
              (!t.expected_skill || t.expected_skill === input.target),
          )
        : tasks;

    let bench: EvalTask[];
    let heldout: EvalTask[];
    if (input.overrideTasks) {
      bench = relevant(input.overrideTasks.bench);
      heldout = relevant(input.overrideTasks.heldout).filter(
        (t) => !bench.some((b) => b.id === t.id),
      );
    } else {
      const explicitHeldout = this.deps.heldoutTasks && this.deps.heldoutTasks.length > 0;
      const rawTasks =
        typeof this.deps.tasks === "function"
          ? await this.deps.tasks(input.experimentId)
          : this.deps.tasks;
      const split = explicitHeldout
        ? { bench: rawTasks, heldout: this.deps.heldoutTasks! }
        : splitTasksDeterministic(rawTasks, this.config.heldoutRatio ?? 0.3);
      bench = relevant(split.bench);
      heldout = explicitHeldout
        ? relevant(split.heldout)
        : relevant(split.heldout).filter((t) => !bench.some((b) => b.id === t.id));
    }

    // held-out 泄漏守卫
    if (heldout.length > 0) {
      const findings = detectContamination(input.payload, heldout);
      if (findings.length > 0) {
        metrics["contaminated"] = 1;
        return finish(2, false, `held-out leakage detected: ${describeContamination(findings)}`, 0);
      }
      metrics["contaminated"] = 0;
    }

    // L2 基准
    let quality = 0;
    let parentQuality = 0;
    let executed = false;
    let execCommandOk = true;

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
        execCommandOk = Boolean(exec.ok);
        quality = exec.score;
        parentQuality = exec.parentScore;
        scoringMode = "execution";
        metrics["execScore"] = exec.score;
        metrics["execParentScore"] = exec.parentScore;
        metrics["execOk"] = execCommandOk ? 1 : 0;
        metrics["l2"] = 1;
        if (!execCommandOk) metrics["execFailed"] = 1;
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

    // L3 回归
    let regressionRate = 0;
    const threshold = input.fullEvalThreshold ?? this.config.fullEvalThreshold ?? 0;
    const skipL3ByThreshold =
      !executed &&
      heldout.length > 0 &&
      threshold > 0 &&
      input.parent !== null &&
      quality < threshold;

    if (!executed && heldout.length > 0 && !skipL3ByThreshold) {
      const l3 = await this.scoreTasks(heldout, input);
      llmCalls += l3.llmCalls;
      const regressions = l3.results.filter((r) => r.candidateScore < r.parentScore);
      regressionRate = l3.results.length === 0 ? 0 : regressions.length / l3.results.length;
      metrics["heldoutRegressionRate"] = regressionRate;
      metrics["heldoutTaskCount"] = l3.results.length;
      metrics["l3"] = 1;
    } else {
      metrics["l3"] = -1;
      if (skipL3ByThreshold) metrics["l3Skipped"] = 1;
    }

    // ── 判定（严格 fail-closed：R20 + R21）──
    const hasBenchmark = executed || bench.length > 0;
    const noBenchmarkRegression =
      !skipL3ByThreshold && regressionRate <= this.config.regressionTolerance;
    const executionSucceeded = !executed || execCommandOk;
    const improvement =
      input.parent === null
        ? quality > parentQuality + 1e-9
        : this.config.requireImprovement
          ? quality > parentQuality + 1e-9
          : quality >= parentQuality;
    const passed =
      hasBenchmark && executionSucceeded && noBenchmarkRegression && improvement && quality > 0;

    const failedTaskIds = results
      .filter((r) => r.candidateScore <= r.parentScore)
      .map((r) => r.taskId);

    const reason = !hasBenchmark
      ? "no benchmark tasks — cannot verify, rejected (fail-closed)"
      : !executionSucceeded
        ? `execution check failed (candidate score ${quality.toFixed(3)}, command failed)`
        : skipL3ByThreshold
          ? `L3 held-out skipped below dynamic threshold (${quality.toFixed(3)} < ${threshold.toFixed(3)}) — unverified for acceptance`
          : regressionRate > this.config.regressionTolerance
            ? `held-out regression rate ${(regressionRate * 100).toFixed(0)}% exceeds tolerance`
            : !improvement
              ? `no strict improvement over parent (candidate ${quality.toFixed(3)} vs parent ${parentQuality.toFixed(3)})`
              : `improved: ${quality.toFixed(3)} vs parent ${parentQuality.toFixed(3)} over ${executed ? 1 : results.length} tasks (${scoringMode ?? "n/a"})`;

    return finish(3, passed, reason, quality, passed ? undefined : failedTaskIds);
  }
}
