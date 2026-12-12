/**
 * ProposalGenerator — 改进提议生成器（DGM 两段式 + OpenEvolve diff/artifacts
 * + ShinkaEvolve FIX 模式 / 多提案）。
 *
 * 升级要点：
 *  1. **两段式（DGM diagnose → implement）**：`buildDiagnosisPrompt` 先让 LLM
 *     阅读父代失败任务与 artifact 错误摘要，产出 `problemStatement`；再由
 *     `buildProposalPrompt(ctx, diagnosis)` 生成具体修改。无子代理或单阶段
 *     回退时仍可只用 `buildProposalPrompt(ctx)`。
 *  2. **多变异算子**：支持 `full`（全文替换）与 `diff`（SEARCH/REPLACE 局部
 *     替换，`applySearchReplaceDiff` 顺序精确应用，EVOLVE-BLOCK 外只读）。
 *  3. **Artifacts 回灌 + 密钥脱敏**：父代/灵感变体的失败任务 id 与脱敏后的
 *     错误摘要（`redactSecrets`）进入诊断与实现提示，LLM 能看到"错在哪"。
 *  4. **public / private 指标分离**：展示给 LLM 的只有 `publicMetrics`（或
 *     分桶后的质量等级），held-out 回归率与精确私有分留在 `privateMetrics`。
 *  5. **FIX 模式（ShinkaEvolve）**：档案无正确变体或停滞时，`buildFixPrompt`
 *     携带失败变体 + 错误输出 + 祖先链做定向修复。
 *  6. **多提案解析**：`parseProposals` 支持多个 `<PROPOSAL>` 块或 JSON 数组，
 *     使 `proposalsPerTick > 1` 在子代理路径下真正生效。
 */
import type { EvalTask } from "../g2-provider.js";
import type { EvidenceRef, EvolutionVariant, VariantKind } from "../types.js";

export const PROPOSAL_BEGIN = "<PROPOSAL>";
export const PROPOSAL_END = "</PROPOSAL>";
export const DIAGNOSIS_BEGIN = "<DIAGNOSIS>";
export const DIAGNOSIS_END = "</DIAGNOSIS>";

export type ChangeType = "full" | "diff";

export interface RsiProposal {
  kind: VariantKind;
  /** skill 名或模板名/路径。 */
  target: string;
  /** full：完整新内容；diff：SEARCH/REPLACE 块或 unified diff。 */
  change: string;
  /** 缺省按 full 处理（向后兼容 v2.2）。 */
  changeType?: ChangeType;
  rationale: string;
  expectedEffect: string;
  /** 可选：提案引用的工作区证据（若提供，loop 会过证据门禁硬校验）。 */
  evidenceRefs?: EvidenceRef[];
}

export interface ProposalDiagnosis {
  problemStatement: string;
  rootCause: string;
  suggestedStrategy: ChangeType | "cross";
}

export interface ProposalContext {
  parent: EvolutionVariant | null;
  inspirations: EvolutionVariant[];
  tasks: EvalTask[];
  /** 在线 skill 清单（name + description），供选择改进目标。 */
  onlineSkills: Array<{ name: string; description: string }>;
  /** 改进方向（自由文本，来自配置或上轮失败诊断/停滞切换）。 */
  objective: string;
  /** 停滞标记：为 true 时鼓励 cross/rewrite 探索。 */
  stagnated?: boolean;
  /** FIX 模式：针对 fixTarget 的失败做定向修复。 */
  fixMode?: boolean;
  fixTarget?: EvolutionVariant | null;
  /** v2.4 轨迹反思：最近失败的分类汇总（failure taxonomy），供定向修复。 */
  failureSummary?: ReadonlyArray<{ category: string; count: number; hint: string }>;
}

const MAX_ARTIFACT_CHARS = 2000;

// ─── 密钥脱敏（OpenEvolve prompt/sampler.py:739-781 思路）──────────────

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{12,}\b/gi,
  /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\b(xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
  /((?:api[_-]?key|apikey|secret|token|password|passwd)\s*[=:]\s*["']?)[^\s"'`]{6,}/gi,
];

/** 脱敏错误摘要 / stderr，防凭据泄漏进 LLM prompt 与档案。 */
export function redactSecrets(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (_match: string, prefix: string | undefined) =>
      prefix !== undefined ? `${prefix}[REDACTED]` : "[REDACTED]",
    );
  }
  return out;
}

// ─── 变体展示（public/private 指标分离 + artifact 注入）────────────────

/** 质量分桶：避免向 LLM 暴露精确基准分（ShinkaEvolve private_metrics 思路）。 */
function qualityBand(q: number): string {
  if (q >= 0.8) return "high";
  if (q >= 0.5) return "medium";
  if (q > 0) return "low";
  return "zero";
}

function describeVariant(v: EvolutionVariant, maxPayload = 1200): string {
  const payload = v.payload.length > maxPayload
    ? `${v.payload.slice(0, maxPayload)}…`
    : v.payload;
  const pub = v.publicMetrics ?? { qualityBand: qualityBand(v.metrics.quality) };
  const pubText = Object.entries(pub)
    .map(([k, val]) => `${k}=${typeof val === "number" ? Number(val.toFixed(3)) : val}`)
    .join(" ");
  const lines = [
    `- id: ${v.variantId} (gen ${v.generation}, ${v.kind}, ${v.status}${v.migrant ? ", migrant" : ""})`,
    `  target: ${v.target}`,
    `  public: ${pubText || `qualityBand=${qualityBand(v.metrics.quality)}`} (level ${v.evalReport.level})`,
    `  changes: ${v.changesDescription}`,
  ];
  const failed = v.artifact?.failedTaskIds ?? v.evalReport.failedTaskIds ?? [];
  if (failed.length > 0) {
    lines.push(`  failed_tasks: ${failed.slice(0, 12).join(", ")}`);
  }
  if (v.artifact?.errorSummary) {
    lines.push(
      `  error_artifact: ${redactSecrets(v.artifact.errorSummary).slice(0, MAX_ARTIFACT_CHARS)}`,
    );
  }
  lines.push(
    `  payload excerpt:`,
    payload
      .split("\n")
      .map((l) => `    | ${l}`)
      .join("\n"),
  );
  return lines.join("\n");
}

function appendCommonContext(lines: string[], ctx: ProposalContext): void {
  lines.push("## Objective");
  lines.push(ctx.objective || "Improve the harness's measured quality on the benchmark tasks.");
  lines.push("");
  if (ctx.parent) {
    lines.push("## Parent variant (improve THIS)");
    lines.push(describeVariant(ctx.parent, 12_000));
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
    lines.push("## Inspiration samples (ordered worst → best; the last ones are the strongest)");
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
}

// ─── 第一段：DGM 诊断 ──────────────────────────────────────────────────

export function buildDiagnosisPrompt(ctx: ProposalContext): string {
  const lines: string[] = [];
  lines.push("You are the diagnosis stage of a two-stage self-improvement loop.");
  lines.push("Analyze WHY the parent harness component falls short on the benchmark tasks. Do NOT write code yet.");
  lines.push("");
  appendCommonContext(lines, ctx);
  lines.push("## Diagnosis rules");
  lines.push("1. Identify concrete failure modes (missing trigger terms, vague steps, wrong assumptions, over-specific hardcoding).");
  lines.push("2. Choose strategy: \"diff\" (targeted SEARCH/REPLACE edits to parent), \"full\" (rewrite from scratch), or \"cross\" (combine insights from two inspirations).");
  lines.push(`3. Reply with EXACTLY one JSON object between ${DIAGNOSIS_BEGIN} and ${DIAGNOSIS_END}:`);
  lines.push(DIAGNOSIS_BEGIN);
  lines.push('{ "problemStatement": "...", "rootCause": "...", "suggestedStrategy": "diff" }');
  lines.push(DIAGNOSIS_END);
  return lines.join("\n");
}

export function parseDiagnosis(text: string): ProposalDiagnosis | null {
  const json = extractTaggedJson(text, DIAGNOSIS_BEGIN, DIAGNOSIS_END);
  if (!json) return null;
  try {
    const raw = JSON.parse(json) as Record<string, unknown>;
    if (typeof raw["problemStatement"] !== "string" || !raw["problemStatement"].trim()) {
      return null;
    }
    const strategy = raw["suggestedStrategy"];
    return {
      problemStatement: raw["problemStatement"].trim(),
      rootCause: typeof raw["rootCause"] === "string" ? raw["rootCause"] : "",
      suggestedStrategy:
        strategy === "diff" || strategy === "full" || strategy === "cross"
          ? strategy
          : "diff",
    };
  } catch {
    return null;
  }
}

// ─── 第二段：实现（或单阶段 / FIX 模式）─────────────────────────────────

export function buildProposalPrompt(
  ctx: ProposalContext,
  diagnosis?: ProposalDiagnosis | null,
): string {
  const lines: string[] = [];
  lines.push("You are the proposal generator of a self-improving agent harness.");
  lines.push("Your proposal will be cascade-evaluated empirically (static check, sandbox smoke test, benchmark tasks, held-out regression). Only proposals that strictly beat their parent are accepted into the evolution archive.");
  lines.push("");
  if (diagnosis) {
    lines.push("## Stage-1 Diagnosis (address this root cause)");
    lines.push(`- Problem: ${diagnosis.problemStatement}`);
    if (diagnosis.rootCause) lines.push(`- Root cause: ${diagnosis.rootCause}`);
    lines.push(`- Suggested strategy: ${diagnosis.suggestedStrategy}`);
    lines.push("");
  }
  appendCommonContext(lines, ctx);
  lines.push("## Rules");
  lines.push("1. Choose ONE variant kind: \"skill\" (improve an online skill), \"prompt\" (improve an injection/reflection template), or \"code\" (a patch to the plugin itself — audit-only).");
  if (ctx.parent && ctx.parent.kind === "skill") {
    lines.push("2. Prefer \"changeType\": \"diff\" with one or more SEARCH/REPLACE blocks against the parent payload below (copy SEARCH verbatim, including indentation):");
    lines.push("   <<<<<<< SEARCH");
    lines.push("   <exact lines from parent>");
    lines.push("   =======");
    lines.push("   <replacement lines>");
    lines.push("   >>>>>>> REPLACE");
    lines.push("   Lines outside the edited blocks stay untouched. Use \"changeType\": \"full\" only for a complete rewrite.");
  } else {
    lines.push("2. Use \"changeType\": \"full\" and provide the complete replacement content.");
  }
  if (ctx.stagnated) {
    lines.push("3. STAGNATION MODE: recent mutations failed. Make a bolder structural change or combine two different inspirations instead of a tiny wording tweak.");
  } else {
    lines.push("3. Favor concrete, testable improvements (clearer triggers, missing steps, corrected facts).");
  }
  lines.push("4. Do NOT stuff benchmark keywords into the skill name/description to game retrieval; improve actual guidance quality.");
  lines.push("5. Reply with up to 2 independent proposals, each between markers (or a single JSON object):");
  lines.push(`${PROPOSAL_BEGIN}`);
  lines.push('{ "kind": "skill", "target": "...", "changeType": "diff|full", "change": "...", "rationale": "...", "expectedEffect": "..." }');
  lines.push(`${PROPOSAL_END}`);
  return lines.join("\n");
}

/** ShinkaEvolve FIX 模式：针对失败变体 + 错误输出做定向修复。 */
export function buildFixPrompt(
  ctx: ProposalContext,
  failed: EvolutionVariant,
): string {
  const lines: string[] = [];
  lines.push("You are in FIX MODE of a self-improving harness.");
  lines.push("The archive has no verified improvement yet (or is stagnating). Your job is to diagnose and FIX the failed candidate below, preserving what worked and correcting what failed.");
  lines.push("");
  lines.push("## Failed candidate to FIX");
  lines.push(describeVariant(failed, 3000));
  lines.push("");
  if (ctx.parent) {
    lines.push("## Ancestor / parent context");
    lines.push(describeVariant(ctx.parent, 1500));
    lines.push("");
  }
  if (ctx.failureSummary && ctx.failureSummary.length > 0) {
    lines.push("## Recent failure taxonomy (fix these classes first)");
    for (const s of ctx.failureSummary.slice(0, 5)) {
      lines.push(`- ${s.category} (x${s.count}): ${s.hint}`);
    }
    lines.push("");
  }
  appendCommonContext(lines, { ...ctx, parent: null });
  lines.push("## Rules");
  lines.push("1. Output a corrected FULL replacement for the failed candidate's target (\"changeType\": \"full\").");
  lines.push("2. Directly address every item in failed_tasks / error_artifact.");
  lines.push("3. Reply with EXACTLY one proposal between the markers:");
  lines.push(`${PROPOSAL_BEGIN}`);
  lines.push('{ "kind": "skill", "target": "...", "changeType": "full", "change": "...", "rationale": "...", "expectedEffect": "..." }');
  lines.push(`${PROPOSAL_END}`);
  return lines.join("\n");
}

/**
 * Crossover（v2.4）：把两个已通过变体的优势机制合并成一个新提案。
 *
 * 为什么由 LLM 做而不是代码拼接：技能文本与实现代码的「可合并单元」不是
 * 语法块而是**机制**（例如 A 的分段策略 + B 的错误恢复），只有模型能判断
 * 哪些片段语义兼容。因此 crossover 是提示层面的重组，不是文本 patch 合并；
 * 合并产物仍要过完整评估门禁（不会因为「父母都好」而放行）。
 */
export function buildCrossoverPrompt(
  ctx: ProposalContext,
  parentA: EvolutionVariant,
  parentB: EvolutionVariant,
): string {
  const lines: string[] = [];
  lines.push("You are performing CROSSOVER in a self-improving harness.");
  lines.push("Two independently verified variants are given below. Each passed the evaluation gate on its own, so each contains mechanisms that work.");
  lines.push("Your job: design ONE new variant that combines the strongest mechanisms of both, targeting the same `target` when they share one (otherwise pick the target whose mechanism is more general).");
  lines.push("");
  lines.push("## Variant A");
  lines.push(describeVariant(parentA, 3200));
  lines.push("");
  lines.push("## Variant B");
  lines.push(describeVariant(parentB, 3200));
  lines.push("");
  if (ctx.failureSummary && ctx.failureSummary.length > 0) {
    lines.push("## Known failure classes to avoid");
    for (const s of ctx.failureSummary.slice(0, 5)) {
      lines.push(`- ${s.category} (x${s.count}): ${s.hint}`);
    }
    lines.push("");
  }
  appendCommonContext(lines, { ...ctx, parent: null });
  lines.push("## Crossover rules");
  lines.push("1. Do NOT concatenate the two texts. Extract the *mechanism* (algorithm, ordering, guard, fallback) from each and re-express it coherently.");
  lines.push("2. If the mechanisms conflict, prefer the one that generalizes better and say why in `rationale`.");
  lines.push("3. Output exactly one proposal between the markers:");
  lines.push(`${PROPOSAL_BEGIN}`);
  lines.push('{ "kind": "skill", "target": "...", "changeType": "full", "change": "...", "rationale": "...", "expectedEffect": "..." }');
  lines.push(`${PROPOSAL_END}`);
  return lines.join("\n");
}

// ─── 解析：单提案 / 多提案 / 诊断 ───────────────────────────────────────

function extractTaggedJson(text: string, begin: string, end: string): string | null {
  const b = text.indexOf(begin);
  const e = text.indexOf(end);
  if (b !== -1 && e !== -1 && e > b) {
    return text.slice(b + begin.length, e).trim();
  }
  const braceStart = text.indexOf("{");
  const braceEnd = text.lastIndexOf("}");
  if (braceStart !== -1 && braceEnd > braceStart) {
    return text.slice(braceStart, braceEnd + 1);
  }
  return null;
}

/** 解析 LLM 回复中的单个 JSON 提案（向后兼容）。 */
export function parseProposal(text: string): RsiProposal | null {
  return parseProposals(text)[0] ?? null;
}

/** 解析全部提案：支持多个 <PROPOSAL> 块或 JSON 数组。 */
export function parseProposals(text: string): RsiProposal[] {
  const blocks: string[] = [];
  const re = /<PROPOSAL>([\s\S]*?)<\/PROPOSAL>/g;
  for (const m of text.matchAll(re)) {
    if (m[1]?.trim()) blocks.push(m[1].trim());
  }
  if (blocks.length === 0) {
    const trimmed = text.trim();
    if (trimmed.startsWith("[")) {
      try {
        const arr = JSON.parse(trimmed) as unknown[];
        if (Array.isArray(arr)) {
          for (const item of arr) blocks.push(JSON.stringify(item));
        }
      } catch {
        // fall through to tagged/brace extraction
      }
    }
    if (blocks.length === 0) {
      const single = extractTaggedJson(text, PROPOSAL_BEGIN, PROPOSAL_END);
      if (single) blocks.push(single);
    }
  }
  const out: RsiProposal[] = [];
  for (const json of blocks) {
    const p = parseOneProposal(json);
    if (p) out.push(p);
  }
  return out;
}

function parseOneProposal(json: string): RsiProposal | null {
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
  const changeType = obj["changeType"] === "diff" ? "diff" : "full";
  const evidenceRefs = Array.isArray(obj["evidenceRefs"])
    ? (obj["evidenceRefs"] as EvidenceRef[])
    : undefined;
  return {
    kind,
    target: target.trim(),
    change,
    changeType,
    rationale: typeof obj["rationale"] === "string" ? obj["rationale"] : "",
    expectedEffect:
      typeof obj["expectedEffect"] === "string" ? obj["expectedEffect"] : "",
    ...(evidenceRefs ? { evidenceRefs } : {}),
  };
}

export function validateProposal(p: RsiProposal): { ok: true } | { ok: false; reason: string } {
  if (p.changeType === "diff") {
    if (p.change.length > 128 * 1024) {
      return { ok: false, reason: "proposal diff exceeds 128KiB" };
    }
    return { ok: true };
  }
  if (p.kind === "skill" && !p.change.includes("---")) {
    return { ok: false, reason: "skill proposal missing frontmatter" };
  }
  if (p.change.length > 128 * 1024) {
    return { ok: false, reason: "proposal payload exceeds 128KiB" };
  }
  return { ok: true };
}

// ─── OpenEvolve SEARCH/REPLACE diff 算子 + EVOLVE-BLOCK 保护 ───────────

export interface SearchReplaceBlock {
  search: string;
  replace: string;
}

const BLOCK_RE = /<{7} SEARCH\r?\n([\s\S]*?)\r?\n?={7}\r?\n([\s\S]*?)\r?\n?>{7} REPLACE/g;

/** 解析 OpenEvolve 风格 SEARCH/REPLACE 块。 */
export function parseSearchReplaceBlocks(diff: string): SearchReplaceBlock[] {
  const out: SearchReplaceBlock[] = [];
  for (const m of diff.matchAll(BLOCK_RE)) {
    out.push({ search: m[1] ?? "", replace: m[2] ?? "" });
  }
  return out;
}

/**
 * 顺序应用 SEARCH/REPLACE 块（OpenEvolve process_parallel.py:438-532）：
 *  - SEARCH 必须在当前文本中**唯一**精确匹配（防误改多处）；
 *  - 若原文含 `// EVOLVE-BLOCK` / `# EVOLVE-BLOCK` 标记，编辑只能落在
 *    标记块内——块外内容逐字保持不变，否则拒绝。
 */
export function applySearchReplaceDiff(
  base: string,
  diff: string,
): { ok: true; content: string } | { ok: false; reason: string } {
  const blocks = parseSearchReplaceBlocks(diff);
  if (blocks.length === 0) {
    return { ok: false, reason: "no SEARCH/REPLACE blocks found in diff" };
  }
  const evolveRegions = extractEvolveRegions(base);
  let current = base;
  for (let i = 0; i < blocks.length; i++) {
    const { search, replace } = blocks[i]!;
    if (!search) return { ok: false, reason: `block ${i + 1}: empty SEARCH` };
    const first = current.indexOf(search);
    if (first === -1) {
      return { ok: false, reason: `block ${i + 1}: SEARCH text not found verbatim` };
    }
    if (current.indexOf(search, first + search.length) !== -1) {
      return { ok: false, reason: `block ${i + 1}: SEARCH text is ambiguous (matches >1 location)` };
    }
    if (evolveRegions) {
      const inside = evolveRegions.some(
        (r) => first >= r.start && first + search.length <= r.end,
      );
      if (!inside) {
        return { ok: false, reason: `block ${i + 1}: edit outside EVOLVE-BLOCK (read-only region)` };
      }
    }
    current = current.slice(0, first) + replace + current.slice(first + search.length);
  }
  if (current === base) {
    return { ok: false, reason: "diff produced no changes" };
  }
  return { ok: true, content: current };
}

function extractEvolveRegions(source: string): Array<{ start: number; end: number }> | null {
  const lines = source.split("\n");
  let offset = 0;
  let openStart: number | null = null;
  const regions: Array<{ start: number; end: number }> = [];
  let sawMarker = false;
  for (const line of lines) {
    if (/^\s*(?:\/\/|#)\s*EVOLVE-BLOCK\b/.test(line)) {
      sawMarker = true;
      if (openStart === null) {
        openStart = offset;
      } else {
        regions.push({ start: openStart, end: offset + line.length });
        openStart = null;
      }
    }
    offset += line.length + 1;
  }
  if (!sawMarker) return null;
  if (openStart !== null) {
    return [{ start: openStart, end: source.length }];
  }
  return regions;
}
