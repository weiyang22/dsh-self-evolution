/**
 * ProposalGenerator — 改进提议生成器（v0.5.0 · RSI 闭环）。
 *
 * 借鉴 DGM 的两段式（diagnose problem → self-improve）与 OpenEvolve 的
 * prompt 模板 + artifacts 注入：
 *
 *   1. buildProposalPrompt：组装提议上下文——
 *      父代变体 + 灵感样本（最优/失败/随机）+ 评测任务 + 改进目标，
 *      要求 LLM 以 JSON 提案回复（<PROPOSAL>...</PROPOSAL> 标记，仿
 *      DGM 的 extract_json_between_markers）。
 *   2. parseProposal：解析并做结构校验（kind/target/change 必填）。
 *
 * LLM 调用本身在 loop.ts（subagent 接缝），本模块只管 prompt 与解析——
 * 与 g2-llm-judge 的"装配/判定分离"同一哲学。
 *
 * 提案类型（多变异类型，rsi-projects-analysis.md 第 8 条）：
 *   - skill：重写某 skill 的内容（更准确的触发条件/更完整的步骤）
 *   - prompt：改进注入模板/反思提示（target = 模板名）
 *   - code：对插件自身的补丁（本版本只审计不应用，见 loop 的 mode）
 */
import type { EvalTask } from "../g2-provider.js";
import type { EvolutionVariant, VariantKind } from "../types.js";

export const PROPOSAL_BEGIN = "<PROPOSAL>";
export const PROPOSAL_END = "</PROPOSAL>";

export interface RsiProposal {
  kind: VariantKind;
  /** skill 名或模板名/路径。 */
  target: string;
  /** 候选内容全文（skill/prompt）或补丁（code）。 */
  change: string;
  rationale: string;
  expectedEffect: string;
}

export interface ProposalContext {
  parent: EvolutionVariant | null;
  inspirations: EvolutionVariant[];
  tasks: EvalTask[];
  /** 在线 skill 清单（name + description），供选择改进目标。 */
  onlineSkills: Array<{ name: string; description: string }>;
  /** 改进方向（自由文本，来自配置或上轮失败诊断）。 */
  objective: string;
}

function describeVariant(v: EvolutionVariant, maxPayload = 600): string {
  const payload = v.payload.length > maxPayload
    ? `${v.payload.slice(0, maxPayload)}…`
    : v.payload;
  return [
    `- id: ${v.variantId} (gen ${v.generation}, ${v.kind}, ${v.status})`,
    `  target: ${v.target}`,
    `  metrics: quality=${v.metrics.quality.toFixed(3)} novelty=${v.metrics.novelty.toFixed(3)} cost=${v.metrics.cost.toFixed(2)}`,
    `  changes: ${v.changesDescription}`,
    `  payload excerpt:`,
    payload
      .split("\n")
      .map((l) => `    | ${l}`)
      .join("\n"),
  ].join("\n");
}

export function buildProposalPrompt(ctx: ProposalContext): string {
  const lines: string[] = [];
  lines.push("You are the proposal generator of a self-improving agent harness.");
  lines.push("Your proposal will be cascade-evaluated empirically (static check, sandbox smoke test, benchmark tasks, regression check). Only proposals that strictly beat their parent on the benchmark are accepted into the evolution archive.");
  lines.push("");
  lines.push("## Objective");
  lines.push(ctx.objective || "Improve the harness's measured quality on the benchmark tasks.");
  lines.push("");
  if (ctx.parent) {
    lines.push("## Parent variant (improve THIS)");
    lines.push(describeVariant(ctx.parent));
  } else {
    lines.push("## Parent variant");
    lines.push("(none — this is the seed round; propose an improvement to the current online skills below)");
  }
  lines.push("");
  if (ctx.onlineSkills.length > 0) {
    lines.push("## Online skills (current versions, name: description)");
    for (const s of ctx.onlineSkills.slice(0, 20)) {
      lines.push(`- ${s.name}: ${s.description}`);
    }
    lines.push("");
  }
  if (ctx.inspirations.length > 0) {
    lines.push("## Inspiration samples from the archive (best / failed / diverse)");
    for (const v of ctx.inspirations) {
      lines.push(describeVariant(v));
    }
    lines.push("");
  }
  if (ctx.tasks.length > 0) {
    lines.push("## Benchmark tasks (the candidate must improve retrieval/utility on these)");
    for (const t of ctx.tasks.slice(0, 10)) {
      lines.push(`- [${t.id}] ${t.query}${t.expected_skill ? ` (expects skill: ${t.expected_skill})` : ""}`);
    }
    lines.push("");
  }
  lines.push("## Rules");
  lines.push("1. Choose ONE variant kind: \"skill\" (rewrite an online skill's full content), \"prompt\" (improve an injection/reflection template), or \"code\" (a patch to the plugin itself — audit-only this version).");
  lines.push("2. For \"skill\": target = the exact online skill name; change = the FULL new skill content including `---` frontmatter with name/description.");
  lines.push("3. The change must be a complete replacement, not a description of a change.");
  lines.push("4. Favor concrete, testable improvements (clearer triggers, missing steps, corrected facts).");
  lines.push("5. Reply with EXACTLY one proposal between the markers:");
  lines.push(`${PROPOSAL_BEGIN}`);
  lines.push('{ "kind": "skill", "target": "...", "change": "...", "rationale": "...", "expectedEffect": "..." }');
  lines.push(`${PROPOSAL_END}`);
  return lines.join("\n");
}

/** 解析 LLM 回复中的 JSON 提案（容忍标记外的解释文字）。 */
export function parseProposal(text: string): RsiProposal | null {
  const begin = text.indexOf(PROPOSAL_BEGIN);
  const end = text.indexOf(PROPOSAL_END);
  let json: string | null = null;
  if (begin !== -1 && end !== -1 && end > begin) {
    json = text.slice(begin + PROPOSAL_BEGIN.length, end).trim();
  } else {
    // 退而求其次：找第一个完整 JSON 对象。
    const braceStart = text.indexOf("{");
    const braceEnd = text.lastIndexOf("}");
    if (braceStart !== -1 && braceEnd > braceStart) {
      json = text.slice(braceStart, braceEnd + 1);
    }
  }
  if (!json) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  const kind = obj["kind"];
  const target = obj["target"];
  const change = obj["change"];
  if (typeof kind !== "string") return null;
  if (kind !== "skill" && kind !== "prompt" && kind !== "code") return null;
  if (typeof target !== "string" || !target.trim()) return null;
  if (typeof change !== "string" || !change.trim()) return null;
  return {
    kind,
    target: target.trim(),
    change,
    rationale: typeof obj["rationale"] === "string" ? obj["rationale"] : "",
    expectedEffect:
      typeof obj["expectedEffect"] === "string" ? obj["expectedEffect"] : "",
  };
}

/** 提案的结构校验（不涉及 IO）。 */
export function validateProposal(p: RsiProposal): { ok: true } | { ok: false; reason: string } {
  if (p.kind === "skill" && !p.change.includes("---")) {
    return { ok: false, reason: "skill proposal missing frontmatter" };
  }
  if (p.change.length > 128 * 1024) {
    return { ok: false, reason: "proposal payload exceeds 128KiB" };
  }
  return { ok: true };
}
