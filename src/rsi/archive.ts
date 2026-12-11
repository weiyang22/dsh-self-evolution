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
  return Math.min(3, Math.max(0, Math.floor(quality * 4)));
}

/** 特征单元键：kind:qualityBucket。 */
export function featureCellOf(v: Pick<EvolutionVariant, "kind" | "metrics">): string {
  return `${v.kind}:${qualityBucket(v.metrics.quality)}`;
}

/**
 * 岛分配（OpenEvolve 环状迁移的静态版）：按 (kind, featureCell) 哈希
 * 确定岛 id，同 cell 的变体聚在同一岛内竞争；迁移在 loop 层按代数触发。
 * 确定性（无随机）保证重放一致。
 */
export function assignIsland(
  v: Pick<EvolutionVariant, "kind" | "metrics" | "target">,
  islandCount: number,
): number {
  if (islandCount <= 1) return 0;
  const cell = featureCellOf(v);
  // FNV-1a over cell+target —— 稳定散列，不依赖 Math.random。
  let hash = 0x811c9dc5;
  const key = `${cell}|${v.target}`;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return Math.abs(hash) % islandCount;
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
  if (variants.length === 0) return null;
  let r = rng();
  for (let i = 0; i < variants.length; i++) {
    const w = weights[i] ?? 0;
    if (r < w) return variants[i] as EvolutionVariant;
    r -= w;
  }
  return variants[variants.length - 1] as EvolutionVariant;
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
  return picked;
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
