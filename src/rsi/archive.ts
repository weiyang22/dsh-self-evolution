/**
 * EvolutionArchive — 档案分析层（v0.5.0 · RSI 闭环）。
 *
 * 存储在 EvolutionStore（variants/*.json，见 store.putVariant）；本模块
 * 只做**纯函数分析**，不碰 fs：
 *   - Pareto 支配与前沿（多目标：quality ↑ / novelty ↑ / cost ↓）
 *   - MAP-Elites 特征网格分桶 + 岛（island）分配（OpenEvolve database.py）
 *   - novelty 距离（token Jaccard，零 embedder 依赖，复用 recall.tokenize）
 *   - 父代选择（DGM 的 sigmoid(score)×1/(1+children) 思路 + Pareto 约束）
 *   - 灵感采样（ShinkaEvolve inspiration：最优 + 多样 + 近期失败）
 *
 * 为什么纯函数：与 g2-eval.ts 同一哲学——判定逻辑可复现、可单测、
 * 无 LLM/IO 成本；IO 边界由 loop.ts 显式注入。
 */
import { tokenize } from "../recall.js";
import type { EvolutionVariant, VariantMetrics } from "../types.js";

// ─── Pareto 支配 ────────────────────────────────────────────────────────

/** 目标方向：quality/novelty 越大越好，cost 越小越好。 */
function dominates(a: VariantMetrics, b: VariantMetrics): boolean {
  const ge =
    a.quality >= b.quality && a.novelty >= b.novelty && a.cost <= b.cost;
  const gt =
    a.quality > b.quality || a.novelty > b.novelty || a.cost < b.cost;
  return ge && gt;
}

/** 非支配集（第一前沿）。 */
export function paretoFront(variants: EvolutionVariant[]): EvolutionVariant[] {
  return variants.filter(
    (v) => !variants.some((o) => o.variantId !== v.variantId && dominates(o.metrics, v.metrics)),
  );
}

/** a 是否支配 b（导出供测试与 loop 判定用）。 */
export function variantDominates(
  a: EvolutionVariant,
  b: EvolutionVariant,
): boolean {
  return dominates(a.metrics, b.metrics);
}

// ─── MAP-Elites 特征网格 + 岛 ───────────────────────────────────────────

/** quality → 分桶（0-0.25 / 0.25-0.5 / 0.5-0.75 / 0.75-1.0）。 */
export function qualityBucket(quality: number): number {
  const q = Number.isFinite(quality) ? quality : 0;
  return Math.min(3, Math.max(0, Math.floor(q * 4)));
}

/** cost → 分桶（低 <0.25 / 中 <0.6 / 高）：奖励「同样好但更省」的变体。 */
export function costBucket(cost: number): number {
  const c = Number.isFinite(cost) ? cost : 0;
  if (c < 0.25) return 0;
  if (c < 0.6) return 1;
  return 2;
}

/** novelty → 分桶（低 <0.15 / 中 <0.4 / 高）：保留离群探索者。 */
export function noveltyBucket(novelty: number): number {
  const n = Number.isFinite(novelty) ? novelty : 0;
  if (n < 0.15) return 0;
  if (n < 0.4) return 1;
  return 2;
}

/**
 * 目标键：把 target 粗粒度分组（技能名取首段、路径取前两级），
 * 让「同一子系统」的变体互相竞争，同时避免 cell 数量爆炸。
 */
export function targetKey(target: string): string {
  const cleaned = target
    .replace(/\\/g, "/")
    .replace(/\.[A-Za-z0-9]+$/, "")
    .toLowerCase();
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length === 0) return "root";
  if (parts.length === 1) return parts[0]!;
  return `${parts[0]}/${parts[1]}`;
}

/**
 * MAP-Elites 特征单元键（v2.4 多维化，修复 review 指出的「degenerate to
 * single axis kind:qualityBucket」）：kind × 目标子系统 × 质量 × 代价 × 新颖度。
 * 四个维度让档案同时保留「更好 / 更省 / 更新奇」三类占据者，避免只按
 * 质量分桶时探索者被系统性剪掉。
 */
export function featureCellOf(
  v: Pick<EvolutionVariant, "kind" | "metrics"> & { target?: string },
): string {
  return [
    v.kind,
    v.target ? targetKey(v.target) : "any",
    `q${qualityBucket(v.metrics.quality)}`,
    `c${costBucket(v.metrics.cost)}`,
    `n${noveltyBucket(v.metrics.novelty)}`,
  ].join(":");
}

/**
 * 岛分配（OpenEvolve 多岛独立进化的稳定版）：
 * 按 `kind|target` 哈希确定岛 id——**不含 qualityBucket**，保证同一目标
 * 的谱系跨代留在同一岛内（修复 v2.2 质量变化导致跳岛的问题）。
 * 确定性（无随机）保证重放一致；迁移由 loop 按 migrationInterval 触发。
 */
export function assignIsland(
  v: Pick<EvolutionVariant, "kind" | "metrics" | "target">,
  islandCount: number,
): number {
  if (islandCount <= 1) return 0;
  // FNV-1a over kind|target —— 稳定散列，不依赖 Math.random。
  let hash = 0x811c9dc5;
  const key = `${v.kind}|${v.target}`;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return Math.abs(hash) % islandCount;
}

// ─── MAP-Elites 同格精英竞争 + 绝对最优 + 岛迁移 ───────────────────────

/**
 * 计算每个 featureCell 的占据者（OpenEvolve database.py:604-693）：
 * 仅 `evalReport.passed === true` 的变体参与竞争；同格比 quality，
 * 平分比 cost（低者胜），再平分比 createdAt（新者胜）。
 */
export function computeCellElites(
  variants: EvolutionVariant[],
): Record<string, string> {
  const elites: Record<string, string> = {};
  const byId = new Map(variants.map((v) => [v.variantId, v]));
  const cells = new Set(variants.map((v) => v.featureCell));
  for (const cell of cells) {
    const candidates = variants.filter(
      (v) => v.featureCell === cell && v.evalReport.passed === true,
    );
    if (candidates.length === 0) continue;
    candidates.sort((a, b) => {
      if (Math.abs(a.metrics.quality - b.metrics.quality) > 1e-9) {
        return b.metrics.quality - a.metrics.quality;
      }
      if (Math.abs(a.metrics.cost - b.metrics.cost) > 1e-9) {
        return a.metrics.cost - b.metrics.cost;
      }
      return b.createdAt.localeCompare(a.createdAt);
    });
    const winner = candidates[0];
    if (winner && byId.has(winner.variantId)) elites[cell] = winner.variantId;
  }
  return elites;
}

/** 全局绝对最优追踪（OpenEvolve _update_best_program）。 */
export function bestPassedVariant(
  variants: EvolutionVariant[],
): EvolutionVariant | null {
  let best: EvolutionVariant | null = null;
  for (const v of variants) {
    if (!v.evalReport.passed) continue;
    if (!best || v.metrics.quality > best.metrics.quality + 1e-9) best = v;
  }
  return best;
}

export interface MigrationPlan {
  source: EvolutionVariant;
  targetIsland: number;
}

/**
 * 岛间迁移计划（OpenEvolve migrate_programs + ShinkaEvolve elitist migration）：
 * 每到 migrationInterval 代，把每岛当前精英**复制**到下一岛（环状拓扑），
 * 源岛保留（island elitism）；目标岛已有相同 payload 时跳过。
 */
export function planIslandMigration(
  variants: EvolutionVariant[],
  islandCount: number,
  generation: number,
  interval = 10,
): MigrationPlan[] {
  if (islandCount <= 1 || interval <= 0 || generation <= 0) return [];
  if (generation % interval !== 0) return [];
  const elites = computeCellElites(variants);
  const eliteSet = new Set(Object.values(elites));
  const byIsland = new Map<number, EvolutionVariant[]>();
  for (const v of variants) {
    if (!eliteSet.has(v.variantId)) continue;
    const list = byIsland.get(v.islandId) ?? [];
    list.push(v);
    byIsland.set(v.islandId, list);
  }
  const existingByIsland = new Map<number, Set<string>>();
  for (const v of variants) {
    const set = existingByIsland.get(v.islandId) ?? new Set<string>();
    set.add(v.payload);
    existingByIsland.set(v.islandId, set);
  }
  const plans: MigrationPlan[] = [];
  for (const [islandId, list] of [...byIsland.entries()].sort((a, b) => a[0] - b[0])) {
    const targetIsland = (islandId + 1) % islandCount;
    const targetPayloads = existingByIsland.get(targetIsland) ?? new Set<string>();
    for (const source of list.sort((a, b) => b.metrics.quality - a.metrics.quality)) {
      if (targetPayloads.has(source.payload)) continue;
      plans.push({ source, targetIsland });
      targetPayloads.add(source.payload);
    }
  }
  return plans;
}

// ─── Novelty（ShinkaEvolve novelty search 的轻量版）─────────────────────

/** token Jaccard 距离：0 = 完全相同，1 = 完全不相交。 */
export function tokenJaccardDistance(a: string, b: string): number {
  const sa = new Set(tokenize(a));
  const sb = new Set(tokenize(b));
  if (sa.size === 0 && sb.size === 0) return 0;
  let inter = 0;
  for (const t of sa) {
    if (sb.has(t)) inter++;
  }
  const union = sa.size + sb.size - inter;
  return union === 0 ? 0 : 1 - inter / union;
}

/**
 * novelty：与档案中已有变体 payload 的**最小**距离归一化（0-1）。
 * 距离越大越新颖。档案为空 → 1（首个体完全新颖）。
 */
export function noveltyOf(payload: string, archive: EvolutionVariant[]): number {
  if (archive.length === 0) return 1;
  let min = 1;
  for (const v of archive) {
    const d = tokenJaccardDistance(payload, v.payload);
    if (d < min) min = d;
  }
  return min;
}

/**
 * novelty 门禁（ShinkaEvolve）：与档案最小距离 < threshold 的候选视为
 * 重复变异，拒绝入档（防止单一策略刷屏）。threshold 默认 0.05——
 * 极保守，只拦"几乎原文复制"。
 */
export function passesNoveltyGate(
  payload: string,
  archive: EvolutionVariant[],
  threshold = 0.05,
): boolean {
  return noveltyOf(payload, archive) >= threshold;
}

// ─── 父代选择（DGM sigmoid(score)×1/(1+children) 的多目标版）────────────

/**
 * 父代权重：Pareto 前沿成员 ×5；其余按 (quality + novelty) 衰减，
 * 子代越多权重越低（DGM 的 1/(1+children)，防单点刷屏）。
 * 返回归一化权重数组（与 variants 同序）。
 */
export function parentWeights(
  variants: EvolutionVariant[],
  childrenCount: Map<string, number>,
): number[] {
  if (variants.length === 0) return [];
  const front = new Set(paretoFront(variants).map((v) => v.variantId));
  const raw = variants.map((v) => {
    const base =
      (Math.max(0, Math.min(1, v.metrics.quality)) +
        Math.max(0, Math.min(1, v.metrics.novelty))) /
      2;
    const bonus = front.has(v.variantId) ? 5 : 0;
    const children = childrenCount.get(v.variantId) ?? 0;
    // sigmoid 近似：质量转 (0,1)，避免 0 权重把种子变体饿死。
    const shaped = 1 / (1 + Math.exp(-4 * (base - 0.5)));
    return (shaped + bonus) / (1 + children);
  });
  const sum = raw.reduce((a, b) => a + b, 0);
  if (sum <= 0) return variants.map(() => 1 / variants.length);
  return raw.map((w) => w / sum);
}

/** 按权重采样一个变体（rng 可注入以便单测）。 */
export function sampleParent(
  variants: EvolutionVariant[],
  weights: number[],
  rng: () => number = Math.random,
): EvolutionVariant | null {
  return sampleParentExcluding(variants, weights, new Set(), rng);
}

/**
 * 排斥重采样（ShinkaEvolve rejection sampling）：从候选池中剔除已尝试的
 * 父代后按权重重采样；全部被排除时返回 null。
 */
export function sampleParentExcluding(
  variants: EvolutionVariant[],
  weights: number[],
  excludeIds: ReadonlySet<string>,
  rng: () => number = Math.random,
): EvolutionVariant | null {
  const pool: EvolutionVariant[] = [];
  const poolWeights: number[] = [];
  for (let i = 0; i < variants.length; i++) {
    const v = variants[i]!;
    if (excludeIds.has(v.variantId)) continue;
    pool.push(v);
    poolWeights.push(weights[i] ?? 0);
  }
  if (pool.length === 0) return null;
  const sum = poolWeights.reduce((a, b) => a + b, 0);
  let r = rng() * (sum > 0 ? sum : 1);
  for (let i = 0; i < pool.length; i++) {
    const w = sum > 0 ? poolWeights[i]! : 1;
    if (r < w) return pool[i]!;
    r -= w;
  }
  return pool[pool.length - 1]!;
}

// ─── 灵感采样（ShinkaEvolve inspiration + OpenEvolve 双选择）────────────

/**
 * 为提议器组装灵感上下文（给 LLM 看的样本 ≠ 参与选择的样本）：
 *   1. 质量最优的 min(2, n) 个（exploitation 锚点）；
 *   2. 最新的 min(2, n) 个失败变体（反面教材——DGM 的 improvement_diagnosis）；
 *   3. 随机补足到 k 个（多样性，rng 可注入）。
 * 去重、不包含 parent 本身。
 */
export function sampleInspiration(
  archive: EvolutionVariant[],
  parent: EvolutionVariant | null,
  k = 4,
  rng: () => number = Math.random,
): EvolutionVariant[] {
  const pool = parent
    ? archive.filter((v) => v.variantId !== parent.variantId)
    : [...archive];
  if (pool.length === 0 || k <= 0) return [];
  const byQuality = [...pool].sort((a, b) => b.metrics.quality - a.metrics.quality);
  const failures = pool
    .filter((v) => v.status === "rejected" || v.evalReport.passed === false)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const picked: EvolutionVariant[] = [];
  const seen = new Set<string>();
  const push = (v: EvolutionVariant | undefined): void => {
    if (!v || picked.length >= k) return;
    if (seen.has(v.variantId)) return;
    seen.add(v.variantId);
    picked.push(v);
  };
  push(byQuality[0]);
  push(byQuality[1]);
  push(failures[0]);
  push(failures[1]);
  // 随机补足。
  const rest = pool.filter((v) => !seen.has(v.variantId));
  while (picked.length < k && rest.length > 0) {
    const idx = Math.floor(rng() * rest.length);
    const v = rest.splice(idx, 1)[0];
    if (v) push(v);
  }
  // ShinkaEvolve InspirationContextBuilder（ascending）：按质量从低到高排列，
  // 让最优样本出现在 prompt 末尾，利用 LLM 近因偏好放大好样本的影响力。
  picked.sort((a, b) => a.metrics.quality - b.metrics.quality);
  return picked;
}

// ─── 档案修剪（硬容量上限 + 保护 applied / best / 精英 / 谱系）─────────

/**
 * 计算需要淘汰的变体 id（修复 v2.2 修剪死锁）：
 *  - 硬保护：`applied` 与 `bestVariantId`（绝不删）；
 *  - 软保护：当前 cell 精英与 applied/best 的直系父代（最后才考虑）；
 *  - 其余按 quality 升序（rejected 优先）、同分按 createdAt 升序淘汰，
 *    直到总数 ≤ maxVariants。软保护仅在硬上限仍无法满足时才被突破。
 */
export function selectPruneVictims(
  all: EvolutionVariant[],
  maxVariants: number,
  state: { bestVariantId?: string; elites?: Record<string, string> },
): string[] {
  let excess = all.length - maxVariants;
  if (excess <= 0) return [];
  const hardProtected = new Set<string>();
  if (state.bestVariantId) hardProtected.add(state.bestVariantId);
  const softProtected = new Set<string>();
  for (const id of Object.values(state.elites ?? {})) softProtected.add(id);
  for (const v of all) {
    if ((v.status === "applied" || v.variantId === state.bestVariantId) && v.parentId) {
      softProtected.add(v.parentId);
    }
  }
  const rank = (v: EvolutionVariant): number =>
    v.status === "rejected" ? 0 : 1;
  const sortWeakFirst = (a: EvolutionVariant, b: EvolutionVariant): number => {
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    if (Math.abs(a.metrics.quality - b.metrics.quality) > 1e-9) {
      return a.metrics.quality - b.metrics.quality;
    }
    return a.createdAt.localeCompare(b.createdAt);
  };
  const victims: string[] = [];
  const deletable = all.filter((v) => !hardProtected.has(v.variantId) && v.status !== "applied");
  const normal = deletable.filter((v) => !softProtected.has(v.variantId)).sort(sortWeakFirst);
  const soft = deletable.filter((v) => softProtected.has(v.variantId)).sort(sortWeakFirst);
  for (const v of [...normal, ...soft]) {
    if (excess <= 0) break;
    victims.push(v.variantId);
    excess -= 1;
  }
  return victims;
}

// ─── Top-k 择优（供灵感/迁移/跨代选择使用）────────────────────────────

/**
 * 确定性 Top-k 择优（v2.4）：排序键 = passed 优先 → quality 降序 → cost 升序
 * → createdAt 降序。等价于「在同等质量下奖励更省、更新的变体」，供
 * crossover 选双亲、迁移选精英、以及 UI 展示 Pareto 前置 k 项使用。
 */
export function selectTopK(
  variants: EvolutionVariant[],
  k: number,
  opts: { requirePassed?: boolean } = {},
): EvolutionVariant[] {
  if (k <= 0) return [];
  const pool = opts.requirePassed
    ? variants.filter((v) => v.evalReport.passed === true)
    : variants;
  return [...pool]
    .sort((a, b) => {
      const pa = a.evalReport.passed ? 1 : 0;
      const pb = b.evalReport.passed ? 1 : 0;
      if (pa !== pb) return pb - pa;
      if (Math.abs(a.metrics.quality - b.metrics.quality) > 1e-9) {
        return b.metrics.quality - a.metrics.quality;
      }
      if (Math.abs(a.metrics.cost - b.metrics.cost) > 1e-9) {
        return a.metrics.cost - b.metrics.cost;
      }
      return b.createdAt.localeCompare(a.createdAt);
    })
    .slice(0, k);
}

// ─── 停滞检测（ShinkaEvolve 停滞孵化新岛的启发式）───────────────────────

/**
 * 连续 N 个 tick 无 accepted 变体 → 停滞。loop 层据此切换策略
 * （提高 exploration、换灵感采样、建议人工介入）。
 */
export function isStagnated(
  recentRuns: Array<{ accepted: number }>,
  window = 5,
): boolean {
  const slice = recentRuns.slice(0, window);
  return slice.length >= window && slice.every((r) => r.accepted === 0);
}

/** 谱系链：沿 parentId 向上追溯到种子（环防护，最多 64 跳）。 */
export function lineageOf(
  variant: EvolutionVariant,
  byId: Map<string, EvolutionVariant>,
  maxDepth = 64,
): EvolutionVariant[] {
  const chain: EvolutionVariant[] = [];
  const seen = new Set<string>();
  let current: EvolutionVariant | undefined = variant;
  while (current && chain.length < maxDepth) {
    if (seen.has(current.variantId)) break;
    seen.add(current.variantId);
    chain.push(current);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return chain;
}
