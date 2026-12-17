/**
 * Failure Taxonomy（v2.4.2 修复 payload exceeds 128KiB 误归类为 empty）。
 */
export type FailureCategory =
  | "empty" | "budget" | "protected-path" | "structure" | "syntax" | "leakage"
  | "regression" | "no-improvement" | "heldout-regression" | "novelty" | "evidence" | "tooling" | "unknown";

export interface FailureInput { level: number; reason: string; metrics?: Readonly<Record<string, number>> | undefined; }

const RULES: ReadonlyArray<{ category: FailureCategory; test: (r: string, m: Record<string, number>) => boolean }> = [
  { category: "empty", test: (r) => /payload is empty/i.test(r) },
  { category: "budget", test: (r) => /exceeds 128KiB|budget|too large/i.test(r) },
  { category: "protected-path", test: (r) => /protected path|protected/i.test(r) },
  { category: "leakage", test: (r) => /leakage|contaminat/i.test(r) },
  { category: "structure", test: (r) => /no change markers|missing frontmatter|frontmatter missing|frontmatter vanished|skill structure/i.test(r) },
  { category: "syntax", test: (r) => /syntax check failed|node --check|tsc --noEmit|strip \+/i.test(r) },
  { category: "heldout-regression", test: (r, m) => m["l3Skipped"] === 1 || /held-?out|L3/i.test(r) },
  { category: "no-improvement", test: (r) => /no improvement|not better|equal to parent/i.test(r) },
  { category: "regression", test: (r) => /regression|worse than parent/i.test(r) },
  { category: "novelty", test: (r) => /novelty|too similar|duplicate/i.test(r) },
  { category: "evidence", test: (r) => /evidence|unsupported|citation/i.test(r) },
  { category: "tooling", test: (r, m) => m["sandboxRuns"] === 0 && /sandbox|command|not allowed|ENOENT/i.test(r) },
];

export function classifyFailure(input: FailureInput): FailureCategory {
  const reason = input.reason ?? "";
  const metrics: Record<string, number> = { ...(input.metrics ?? {}) };
  for (const rule of RULES) if (rule.test(reason, metrics)) return rule.category;
  if (input.level >= 3) return "heldout-regression";
  if (input.level >= 2) return "no-improvement";
  return "unknown";
}

export const FAILURE_HINTS: Readonly<Record<FailureCategory, string>> = {
  empty: "候选为空：必须输出完整、非空的 diff 或全文。",
  budget: "候选超出体积预算：裁剪无关上下文，只保留改动核心。",
  "protected-path": "候选触碰受保护路径：改为编辑允许的源码/技能文件。",
  structure: "缺少结构：代码变体需 EVOLVE-BLOCK 标记；技能需 frontmatter(name/description)。",
  syntax: "语法不通过：先保证改动在目标语言的语法层面可解析，再谈逻辑。",
  leakage: "候选复述了 held-out 任务文本：不要硬编码评测用例，改进通用能力。",
  regression: "相对父代回归：说明改动为什么会让已通过项变差，并避免破坏既有行为。",
  "no-improvement": "与父代等价：需要实质性行为差异，而不是重命名/重排。",
  "heldout-regression": "held-out 上回归或分数不足：过拟合基准集，换更一般的策略。",
  novelty: "与档案既有变体过于相似：换一个不同的假设或实现路径。",
  evidence: "证据不足：改动需附带可核验的文件/行号证据或可执行验证步骤。",
  tooling: "执行环境失败：先确认命令与工作区可用，再评估语义改进。",
  unknown: "未归类失败：阅读完整 reason 与日志，定位最小可复现问题。",
};

export interface FailureInsight { category: FailureCategory; hint: string; reason: string; }
export function toFailureInsight(input: FailureInput): FailureInsight {
  const category = classifyFailure(input);
  return { category, hint: FAILURE_HINTS[category], reason: (input.reason ?? "").slice(0, 200) };
}
export interface FailureSummary { category: FailureCategory; count: number; hint: string; }
export function summarizeFailures(inputs: readonly FailureInput[]): FailureSummary[] {
  const counts = new Map<FailureCategory, number>();
  for (const input of inputs) { const c = classifyFailure(input); counts.set(c, (counts.get(c) ?? 0) + 1); }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([category, count]) => ({ category, count, hint: FAILURE_HINTS[category] }));
}
export function renderFailureSummary(summary: readonly FailureSummary[]): string {
  if (summary.length === 0) return "";
  return `Recent failures (taxonomy):\n${summary.slice(0, 5).map((s) => `- ${s.category} (x${s.count}): ${s.hint}`).join("\n")}`;
}
