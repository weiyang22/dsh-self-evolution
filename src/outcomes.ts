/**
 * P2 · 效用闭环（v2.6.0 · 修复 R22 跨工作区结果去重键冲突 + R29 未处理 Promise 拒绝）.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import type {
  EvolutionSkill,
  OutcomeDirection,
  OutcomeRecord,
  SkillUtility,
} from "./types.js";
import type { EvolutionStore } from "./store.js";
import { tokenize } from "./recall.js";

const ATTRIBUTION_STOPWORDS = new Set([
  "the", "a", "an", "to", "of", "in", "for", "and", "or", "is", "are", "was",
  "be", "this", "that", "with", "as", "at", "by", "from", "it", "its", "on",
  "how", "when", "what", "which", "use", "used", "using", "can", "will",
  "not", "you", "your", "we", "our", "if", "then", "than", "so", "such",
  "的", "了", "是", "在", "和", "与", "或", "对", "为", "有", "个", "中",
  "及", "等", "可", "将", "把", "被", "从", "以", "并", "但", "而",
]);

export interface AttributionOptions {
  explicitlyUsed?: readonly string[];
  structuralEcho?: boolean;
}

export function normalizeCodeLine(line: string): string | null {
  let s = line.replace(/\s+\/\/.*$/, "").replace(/\s+#.*$/, "").trim();
  if (s.length < 6) return null;
  if (!/[=()[\]{};`]/.test(s)) return null;
  s = s.replace(/\s+/g, " ").toLowerCase();
  return s;
}

export function structuralEcho(skillText: string, assistantText: string): number {
  const target = new Set(
    assistantText
      .split(/\r?\n/)
      .map(normalizeCodeLine)
      .filter((l): l is string => l !== null),
  );
  if (target.size === 0) return 0;
  const seen = new Set<string>();
  let hits = 0;
  for (const line of skillText.split(/\r?\n/)) {
    const norm = normalizeCodeLine(line);
    if (!norm || seen.has(norm)) continue;
    if (!target.has(norm)) continue;
    seen.add(norm);
    hits += 1;
  }
  return hits;
}

export function selectCreditedSkills(
  injected: Array<{ skillId: string; content: string }>,
  assistantText: string,
  minOverlapTerms = 1,
  options: AttributionOptions = {},
): string[] {
  const outTokens = new Set(tokenize(assistantText));
  const explicit = new Set(options.explicitlyUsed ?? []);
  const useEcho = options.structuralEcho ?? true;
  const credited: string[] = [];
  for (const skill of injected) {
    if (explicit.has(skill.skillId)) {
      credited.push(skill.skillId);
      continue;
    }
    const terms = tokenize(skill.content);
    const seen = new Set<string>();
    let hits = 0;
    for (const term of terms) {
      if (seen.has(term)) continue;
      seen.add(term);
      if (term.length < 2 || ATTRIBUTION_STOPWORDS.has(term)) continue;
      if (outTokens.has(term)) {
        hits += 1;
        if (hits >= minOverlapTerms) break;
      }
    }
    if (hits >= minOverlapTerms) {
      credited.push(skill.skillId);
      continue;
    }
    if (useEcho && structuralEcho(skill.content, assistantText) >= 2) {
      credited.push(skill.skillId);
    }
  }
  return credited;
}

export interface OutcomeWatchRule {
  glob: string;
  metric: string;
  pattern: string;
  direction: OutcomeDirection;
}

export function globToRegExp(glob: string): RegExp {
  let re = "";
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i]!;
    if (ch === "*" && glob[i + 1] === "*") {
      re += ".*";
      i += 2;
    } else if (ch === "*") {
      re += "[^/]*";
      i += 1;
    } else if (ch === "?") {
      re += ".";
      i += 1;
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      i += 1;
    }
  }
  return new RegExp(`^${re}$`);
}

export function extractMetric(text: string, pattern: string): number | null {
  let re: RegExp;
  try {
    re = new RegExp(pattern);
  } catch {
    return null;
  }
  const m = re.exec(text);
  if (!m || m[1] === undefined) return null;
  const value = Number.parseFloat(m[1]);
  return Number.isFinite(value) ? value : null;
}

export interface MetricBaseline {
  mean: number;
  var: number;
  n: number;
}

export interface OutcomeTrackerState {
  files: Record<string, { sha256: string }>;
  baselines: Record<string, MetricBaseline>;
}

export function emptyTrackerState(): OutcomeTrackerState {
  return { files: {}, baselines: {} };
}

export function updateBaseline(
  prev: MetricBaseline | undefined,
  value: number,
  alpha: number,
): MetricBaseline {
  if (!prev || prev.n === 0) {
    return { mean: value, var: 0, n: 1 };
  }
  const delta = value - prev.mean;
  const mean = prev.mean + alpha * delta;
  const var_ = (1 - alpha) * (prev.var + alpha * delta * delta);
  return { mean, var: var_, n: prev.n + 1 };
}

const SD_FLOOR = 1e-6;

export function outcomeZScore(
  value: number,
  direction: OutcomeDirection,
  baseline: MetricBaseline | undefined,
): number {
  if (!baseline || baseline.n < 3) return 0;
  const sd = Math.sqrt(Math.max(baseline.var, SD_FLOOR));
  const z = (value - baseline.mean) / sd;
  return direction === "minimize" ? -z : z;
}

export function updateUtility(
  prev: SkillUtility | undefined,
  z: number,
  alpha: number,
  now: string,
): SkillUtility {
  const ewma = prev ? prev.ewma + alpha * (z - prev.ewma) : z;
  return {
    ewma,
    samples: (prev?.samples ?? 0) + 1,
    lastUpdatedAt: now,
  };
}

export function shouldRetireByUtility(
  utility: SkillUtility,
  retireThreshold: number,
  minSamples: number,
): boolean {
  return utility.samples >= minSamples && utility.ewma < retireThreshold;
}

const SKIP_DIRS = new Set([
  "node_modules", ".git", ".venv", "venv", "__pycache__", ".dsh",
  "dist", "build", ".next", "target", ".idea", ".vscode", "coverage",
  ".pytest_cache", ".ruff_cache", "archive",
]);

const MAX_DEPTH = 8;

async function walk(dir: string, rel: string, depth: number, out: string[]): Promise<void> {
  if (depth > MAX_DEPTH) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    const r = rel === "" ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      if (entry.name.startsWith(".")) continue;
      await walk(abs, r, depth + 1, out);
    } else if (entry.isFile()) {
      out.push(r);
    }
  }
}

async function readTrackerState(file: string): Promise<OutcomeTrackerState> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    return emptyTrackerState();
  }
  try {
    const parsed = JSON.parse(raw) as OutcomeTrackerState;
    return {
      files: parsed.files ?? {},
      baselines: parsed.baselines ?? {},
    };
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(`[self-evolution] outcome state corrupted, resetting: ${(err as Error).message}`);
    return emptyTrackerState();
  }
}

async function persistTrackerState(file: string, state: OutcomeTrackerState): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

export interface IngestOptions {
  cwd: string;
  store: EvolutionStore;
  rules: OutcomeWatchRule[];
  creditedSkillIds: string[];
  experimentId: string;
  source: string;
  alpha: number;
  retireThreshold: number;
  minSamples: number;
  stateFile: string;
  maxScanFiles?: number;
}

export interface IngestResult {
  outcomes: OutcomeRecord[];
  utilityUpdates: Array<{
    skill: EvolutionSkill;
    utility: SkillUtility;
    retired: boolean;
    reason?: string;
  }>;
}

const ingestChains = new Map<string, Promise<void>>();

/**
 * R29 修复：
 * - 保存永不拒绝的 `settled` Promise 作为队尾，并用同一 `settled` 引用比较并清理 Map；
 * - 避免 `next.finally(...)` 衍生出未捕获的拒绝 Promise 触发进程级 `unhandledRejection`；
 * - 原始 `next` 异常完整且仅一次返回给调用方。
 */
export function ingestWorkspaceOutcomes(opts: IngestOptions): Promise<IngestResult> {
  const prev = ingestChains.get(opts.stateFile) ?? Promise.resolve();
  const next = prev.then(
    () => ingestWorkspaceOutcomesLocked(opts),
    () => ingestWorkspaceOutcomesLocked(opts),
  );
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  ingestChains.set(opts.stateFile, settled);
  void settled.then(() => {
    if (ingestChains.get(opts.stateFile) === settled) {
      ingestChains.delete(opts.stateFile);
    }
  });
  return next;
}

async function ingestWorkspaceOutcomesLocked(opts: IngestOptions): Promise<IngestResult> {
  const now = new Date().toISOString();
  const state = await readTrackerState(opts.stateFile);
  const compiled = opts.rules.map((rule) => ({
    rule,
    re: globToRegExp(rule.glob),
  }));

  const files: string[] = [];
  await walk(opts.cwd, "", 0, files);

  const outcomes: OutcomeRecord[] = [];
  let scanned = 0;
  const maxScan = opts.maxScanFiles ?? 500;
  for (const rel of files) {
    if (scanned >= maxScan) break;
    const matched = compiled.filter((c) => c.re.test(rel));
    if (!matched.length) continue;
    const abs = path.join(opts.cwd, rel);
    let bytes: Buffer;
    try {
      bytes = await readFile(abs);
    } catch {
      continue;
    }
    scanned += 1;
    const sha = createHash("sha256").update(bytes).digest("hex");
    const text = bytes.toString("utf8");
    const lineCount = Math.max(1, text.split("\n").length);
    for (const { rule } of matched) {
      // R22 修复：去重键绑定 experimentId + rel + metric + glob + pattern，彻底隔离不同工作区
      const key = `${opts.experimentId}#${rel}#${rule.metric}#${rule.glob}#${rule.pattern}`;
      if (state.files[key]?.sha256 === sha) continue;
      const value = extractMetric(text, rule.pattern);
      if (value === null) {
        state.files[key] = { sha256: sha };
        continue;
      }
      const baselineKey = `${opts.experimentId}#${rule.metric}`;
      const z = outcomeZScore(value, rule.direction, state.baselines[baselineKey]);
      state.baselines[baselineKey] = updateBaseline(
        state.baselines[baselineKey],
        value,
        opts.alpha,
      );
      state.files[key] = { sha256: sha };
      outcomes.push(
        await opts.store.putOutcome({
          metric: rule.metric,
          value,
          direction: rule.direction,
          creditedSkillIds: opts.creditedSkillIds,
          zScore: z,
          experimentId: opts.experimentId,
          source: opts.source,
          sourceUri: `file://${rel}`,
          evidenceRefs: [
            {
              path: rel,
              startLine: 1,
              endLine: lineCount,
              sha256: sha,
            },
          ],
          createdAt: now,
        }),
      );
    }
  }

  const utilityUpdates: IngestResult["utilityUpdates"] = [];
  for (const skillId of new Set(opts.creditedSkillIds)) {
    const skill = await opts.store.getSkill(skillId);
    if (!skill || skill.evalStatus === "tombstoned") continue;
    const zs = outcomes
      .filter((o) => o.creditedSkillIds.includes(skillId))
      .map((o) => o.zScore);
    if (!zs.length) continue;
    const zBatch = zs.reduce((a, b) => a + b, 0) / zs.length;
    const utility = updateUtility(skill.utility, zBatch, opts.alpha, now);
    let retired = false;
    let reason: string | undefined;
    if (shouldRetireByUtility(utility, opts.retireThreshold, opts.minSamples)) {
      retired = true;
      reason = `utility EWMA ${utility.ewma.toFixed(3)} < ${opts.retireThreshold} after ${utility.samples} samples`;
      await opts.store.retireSkill(skillId, reason);
    } else {
      await opts.store.updateSkillUtility(skillId, utility);
    }
    utilityUpdates.push({
      skill: retired ? { ...skill, evalStatus: "tombstoned" } : skill,
      utility,
      retired,
      reason,
    });
  }

  await persistTrackerState(opts.stateFile, state);
  return { outcomes, utilityUpdates };
}

export async function recordOutcomeAndUpdateUtility(opts: {
  store: EvolutionStore;
  metric: string;
  value: number;
  direction: OutcomeDirection;
  creditedSkillIds: string[];
  experimentId: string;
  source: string;
  evidenceRefs: OutcomeRecord["evidenceRefs"];
  alpha: number;
  retireThreshold: number;
  minSamples: number;
  stateFile: string;
  createdAt?: string;
}): Promise<IngestResult> {
  const now = opts.createdAt ?? new Date().toISOString();
  const state = await readTrackerState(opts.stateFile);
  const baselineKey = `${opts.experimentId}#${opts.metric}`;
  const z = outcomeZScore(opts.value, opts.direction, state.baselines[baselineKey]);
  state.baselines[baselineKey] = updateBaseline(
    state.baselines[baselineKey],
    opts.value,
    opts.alpha,
  );
  const outcome = await opts.store.putOutcome({
    metric: opts.metric,
    value: opts.value,
    direction: opts.direction,
    creditedSkillIds: opts.creditedSkillIds,
    zScore: z,
    experimentId: opts.experimentId,
    source: opts.source,
    evidenceRefs: opts.evidenceRefs,
    createdAt: now,
  });
  await persistTrackerState(opts.stateFile, state);

  const utilityUpdates: IngestResult["utilityUpdates"] = [];
  for (const skillId of new Set(opts.creditedSkillIds)) {
    const skill = await opts.store.getSkill(skillId);
    if (!skill || skill.evalStatus === "tombstoned") continue;
    const utility = updateUtility(skill.utility, z, opts.alpha, now);
    let retired = false;
    let reason: string | undefined;
    if (shouldRetireByUtility(utility, opts.retireThreshold, opts.minSamples)) {
      retired = true;
      reason = `utility EWMA ${utility.ewma.toFixed(3)} < ${opts.retireThreshold} after ${utility.samples} samples`;
      await opts.store.retireSkill(skillId, reason);
    } else {
      await opts.store.updateSkillUtility(skillId, utility);
    }
    utilityUpdates.push({
      skill: retired ? { ...skill, evalStatus: "tombstoned" } : skill,
      utility,
      retired,
      reason,
    });
  }
  return { outcomes: [outcome], utilityUpdates };
}
