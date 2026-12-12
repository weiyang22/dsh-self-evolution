/**
 * P2 · 效用闭环（v0.2.2）— 工作区结果 → skill 效用 EWMA → 淘汰。
 *
 * 设计定位：**通用工作区自进化原语，与任何具体领域解耦**。业务批次的
 * RMSE/ROI、竞赛提交的 AUC、排序任务的 IC、模型训练的 F1——都是
 * "一个名字 + 一个数值 + 一个方向"。本模块只认这个形状；数据来源有两条：
 *
 *  1. 自动提取：Config.outcomeWatch 规则（glob + 正则捕获组）在每次
 *     turn/end 时扫描工作区，新内容（按文件 sha256 判重）产出 outcome；
 *  2. 显式记录：模型工具 evolution_record_outcome（人工提交/平台不可打通
 *     场景的回填，如竞赛 public score）。
 *
 * 归因与计分（务实版，非因果推断）：
 *  - outcome 记功给**产出它的会话当时被注入的 skill**（usage 追踪）；
 *  - 每个 (scope, metric) 维护一条全量结果基线（EWMA 均值/方差）；
 *  - outcome 的 z 分 = (value − baselineMean) / max(sd, floor)，按方向
 *    翻转（minimize 取负）——正 = 好于工作区自己的历史趋势；
 *  - 被记功 skill 的 utility.ewma 用同一 alpha 吸收 z 分（同批多 outcome
 *    取均值，避免单 turn 多次提取造成重复计数）；
 *  - ewma < retireThreshold 且 samples ≥ minSamples → 效用淘汰（tombstone）。
 *
 * 全部为纯函数（fs/store 为显式注入边界），可单测、无 LLM 成本。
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

// ─── 细粒度归因（v0.3）────────────────────────────────────────────────

/** 归因时忽略的常见虚词（出现也不算「用了这个 skill」）。 */
const ATTRIBUTION_STOPWORDS = new Set([
  "the", "a", "an", "to", "of", "in", "for", "and", "or", "is", "are", "was",
  "be", "this", "that", "with", "as", "at", "by", "from", "it", "its", "on",
  "how", "when", "what", "which", "use", "used", "using", "can", "will",
  "not", "you", "your", "we", "our", "if", "then", "than", "so", "such",
  "的", "了", "是", "在", "和", "与", "或", "对", "为", "有", "个", "中",
  "及", "等", "可", "将", "把", "被", "从", "以", "并", "但", "而",
]);

/**
 * 细粒度归因：从注入的 skill 中，筛选出「其内容词出现在近期 agent 输出」
 * 的 skill——即 agent 实际可能参考过的。替代「会话注入全量记功」：
 * 一轮注入 3 个 skill 时，只有真正被参考的那个记功，其余不稀释 EWMA。
 *
 * 判定：skill 内容的**非虚词 token**（长度 ≥ 2）至少 `minOverlapTerms`
 * 个出现在 assistantText 中。纯词面启发式——不判定因果，只剔除
 * 「输出与 skill 毫无词汇交集」的明确无关项。
 */
export interface AttributionOptions {
  /**
   * 显式使用证据（v2.4）：agent 通过 skill 工具**实际加载**过的 skillId。
   * 一旦命中即记功，不再依赖词面重叠——这是最强、最不可伪造的信号。
   */
  explicitlyUsed?: readonly string[];
  /**
   * 结构性回响检测（v2.4，默认开启）：比较代码行级重叠。
   *
   * 为什么需要它：代码/算法场景里 agent 常复用「过程」而不复用「措辞」
   * （变量改名、注释重写），纯词面启发式会把真正有用的 skill 判为未遵循，
   * 连续几轮后误淘汰。这里用「规范化代码行」做第二次机会：行去缩进、
   * 去行尾注释、去空白后长度 ≥ 6 且含代码符号，双方各出现 ≥ 2 行即记功。
   */
  structuralEcho?: boolean;
}

/** 规范化代码行：去缩进/行尾注释/压缩空白；非代码行返回 null。 */
export function normalizeCodeLine(line: string): string | null {
  let s = line.replace(/\s+\/\/.*$/, "").replace(/\s+#.*$/, "").trim();
  if (s.length < 6) return null;
  if (!/[=()[\]{};`]/.test(s)) return null;
  s = s.replace(/\s+/g, " ").toLowerCase();
  return s;
}

/** 结构性回响：两条序列中共同出现的规范化代码行数量（去重）。 */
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

/**
 * 细粒度归因：从注入的 skill 中，筛选出「其内容词出现在近期 agent 输出」
 * 的 skill——即 agent 实际可能参考过的。替代「会话注入全量记功」：
 * 一轮注入 3 个 skill 时，只有真正被参考的那个记功，其余不稀释 EWMA。
 *
 * 判定（任一命中即记功，v2.4 三通道）：
 *  1. 显式使用：skillId 在 options.explicitlyUsed 中；
 *  2. 词面重叠：skill 的**非虚词 token**（长度 ≥ 2）至少 `minOverlapTerms`
 *     个出现在 assistantText 中；纯词面启发式——不判定因果，只剔除
 *     「输出与 skill 毫无词汇交集」的明确无关项；
 *  3. 结构性回响（默认开启）：共同规范化代码行 ≥ 2（见 structuralEcho），
 *     解决代码场景「复用过程不复用措辞」导致的误杀。
 */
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

// ─── 规则与提取 ────────────────────────────────────────────────────────

/** 一条自动提取规则（Config.outcomeWatch 的元素）。 */
export interface OutcomeWatchRule {
  /** 工作区相对路径 glob；支持 `**`、`*`、`?`。 */
  glob: string;
  /** 指标名（自由文本，同一 scope 同名指标共享一条基线）。 */
  metric: string;
  /** JS 正则源码；第一个捕获组必须为数值（如 "rmse":\s*([0-9.]+)）。 */
  pattern: string;
  direction: OutcomeDirection;
}

/** glob → 正则（posix 相对路径；`**` 跨目录，`*` 不跨目录）。 */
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

/** 用规则正则从文本提取指标值；无匹配/非数值返回 null。 */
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

// ─── 基线与效用数学 ─────────────────────────────────────────────────────

/** (scope, metric) 的结果基线：EWMA 均值/方差。 */
export interface MetricBaseline {
  mean: number;
  /** 方差 EWMA（West 递推近似，只用于 z 分缩放）。 */
  var: number;
  n: number;
}

/** 判重/基线状态文件形状（<storageRoot>/outcomes/seen.json）。 */
export interface OutcomeTrackerState {
  files: Record<string, { sha256: string }>;
  baselines: Record<string, MetricBaseline>;
}

export function emptyTrackerState(): OutcomeTrackerState {
  return { files: {}, baselines: {} };
}

/** 用新观测值更新基线 EWMA（alpha 同 Config.utilityAlpha）。 */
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

/** 最小标准差下限：方差极小时避免 z 分爆炸。 */
const SD_FLOOR = 1e-6;

/**
 * outcome 的方向翻转 z 分。基线样本 <3 时返回 0（不向 skill 记功也不
 * 惩罚——前期只积累基线，避免冷启动误杀）。
 */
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

/** skill 效用 EWMA 更新（首个样本即初始化，不再额外乘 alpha）。 */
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

/** 效用淘汰判定：样本足够且 EWMA 持续低于阈值。 */
export function shouldRetireByUtility(
  utility: SkillUtility,
  retireThreshold: number,
  minSamples: number,
): boolean {
  return utility.samples >= minSamples && utility.ewma < retireThreshold;
}

// ─── 工作区扫描摄取 ─────────────────────────────────────────────────────

/** 扫描时跳过的目录（体积/无关）。 */
const SKIP_DIRS = new Set([
  "node_modules", ".git", ".venv", "venv", "__pycache__", ".dsh",
  "dist", "build", ".next", "target", ".idea", ".vscode", "coverage",
  ".pytest_cache", ".ruff_cache", "archive",
]);

const MAX_DEPTH = 8;

async function walk(
  dir: string,
  rel: string,
  depth: number,
  out: string[],
): Promise<void> {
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
    return emptyTrackerState(); // 首次启动：文件不存在是正常路径
  }
  try {
    const parsed = JSON.parse(raw) as OutcomeTrackerState;
    return {
      files: parsed.files ?? {},
      baselines: parsed.baselines ?? {},
    };
  } catch (err) {
    // 文件存在但损坏（并发写/磁盘满）——不能静默当空：那会丢全部判重
    // 状态与基线，outcome 重复入库 + EWMA 冷启动。至少告警留痕。
    // eslint-disable-next-line no-console
    console.warn(
      `[self-evolution] outcome state corrupted, resetting: ${(err as Error).message}`,
    );
    return emptyTrackerState();
  }
}

async function persistTrackerState(
  file: string,
  state: OutcomeTrackerState,
): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  // tmp 加随机后缀：同 pid 的并发摄取（多会话）不会写同一个 tmp 互相截断。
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
  /** 产出这些结果的会话当时被注入的 skill（usage 追踪的归因）。 */
  creditedSkillIds: string[];
  experimentId: string;
  source: string;
  alpha: number;
  retireThreshold: number;
  minSamples: number;
  stateFile: string;
  /** 单轮扫描文件上限（防超大工作区拖慢 turn/end）。 */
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

/**
 * 摄取管线：扫描 cwd → 提取新结果（文件 sha256 判重）→ 写 outcome 记录
 * → 更新被记功 skill 的效用 EWMA → 触发效用淘汰（tombstone + audit；
 * 运行态清理——撤销 runtime 注册、删 SKILL.md——由调用方负责，与 G2
 * tombstone 闭环同口径）。
 */
// 同一 stateFile 的摄取串行化：ingest 是 read-modify-write（读 seen.json →
// 攋 → 写回），并发会丢 outcome/基线，甚至写坏 seen.json（两个 writeFile
// 打开同一 tmp 交错出零洞）。60s 节流是每会话的，多会话仍可并发——必须锁。
const ingestChains = new Map<string, Promise<unknown>>();

export function ingestWorkspaceOutcomes(
  opts: IngestOptions,
): Promise<IngestResult> {
  const prev = ingestChains.get(opts.stateFile) ?? Promise.resolve();
  const next = prev.then(
    () => ingestWorkspaceOutcomesLocked(opts),
    () => ingestWorkspaceOutcomesLocked(opts),
  );
  // 链上存「永不 reject」的版本，保证后续摄取不被前一次的失败卡死；
  // 调用方拿到的 next 本身可以 reject（正常错误传播）。
  ingestChains.set(opts.stateFile, next.catch(() => undefined));
  void next.finally(() => {
    if (ingestChains.get(opts.stateFile) === next) {
      ingestChains.delete(opts.stateFile);
    }
  });
  return next;
}

async function ingestWorkspaceOutcomesLocked(
  opts: IngestOptions,
): Promise<IngestResult> {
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
      const key = `${rel}#${rule.metric}`;
      if (state.files[key]?.sha256 === sha) continue; // 同内容已摄取
      const value = extractMetric(text, rule.pattern);
      if (value === null) {
        // L-4：提取失败也按内容 sha 记 seen——否则每个 turn/end 都重复
        // 读盘+重提取同一文件；文件后续变更 sha 不同，自然重新处理。
        state.files[key] = { sha256: sha };
        continue;
      }
      const baselineKey = `${opts.experimentId}#${rule.metric}`;
      const z = outcomeZScore(
        value,
        rule.direction,
        state.baselines[baselineKey],
      );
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
          evidenceRefs: [{
            path: rel,
            startLine: 1,
            endLine: lineCount,
            sha256: sha,
          }],
          createdAt: now,
        }),
      );
    }
  }

  // 效用更新：同批多 outcome 对同一 skill 取均值记一次（避免单 turn
  // 多文件提取造成重复计数）。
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
      reason =
        `utility EWMA ${utility.ewma.toFixed(3)} < ${opts.retireThreshold} ` +
        `after ${utility.samples} samples`;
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

/** 供工具路径（evolution_record_outcome）使用的单条 outcome 记功。 */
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
  const z = outcomeZScore(
    opts.value,
    opts.direction,
    state.baselines[baselineKey],
  );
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
      reason =
        `utility EWMA ${utility.ewma.toFixed(3)} < ${opts.retireThreshold} ` +
        `after ${utility.samples} samples`;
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
