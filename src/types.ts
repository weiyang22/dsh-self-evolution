/**
 * DSH protocol types — projected onto DSH ctx.
 *
 * Mirrors the DSH EvidenceEvent contract: every fact, skill and
 * modification carries `content_hash`, `schema_version`, `source`, optional
 * `source_uri`, and an `evidence_refs` array. The schema version pattern
 * `<domain>.<object>.v<n>` matches DSH's `evidence.external_metric.v1`
 * style for forward-compat (each schema migration bumps the suffix).
 */

export const DOMAIN_VERSION = "self-evolution.v1alpha1" as const;

/** Schema versions per record kind. Used as `schema_version` payload field. */
export const SCHEMA_VERSIONS = {
  fact: "evolution.fact.v1alpha1",
  skill: "evolution.skill.v1alpha1",
  modification: "evolution.modification.v1alpha1",
  outcome: "evolution.outcome.v1alpha1",
  audit: "evolution.audit.v1alpha1",
  variant: "evolution.variant.v1alpha1",
  rsiRun: "evolution.rsi-run.v1alpha1",
} as const;

export type SchemaVersion = (typeof SCHEMA_VERSIONS)[keyof typeof SCHEMA_VERSIONS];

/** A pointer to a verified code range — DSH evidence contract. */
export interface EvidenceRef {
  path: string;
  startLine: number;
  endLine: number;
  sha256: string;
  symbol?: string;
}

/**
 * One fact written to the evolution memory table. Distinct from a skill or a
 * modification: it is a short, evidence-anchored observation about the world,
 * not a runnable procedure or a code change.
 *
 * `experimentId` isolates records per project or explicit task scope. Model
 * tools derive it from the workspace by default; direct store callers that
 * omit it use `default`. Filtered list, recall, and command operations do not
 * return records from another scope.
 */
export interface EvolutionFact {
  factId: string;
  experimentId?: string;
  subject: string;
  statement: string;
  tags: string[];
  schemaVersion: typeof SCHEMA_VERSIONS.fact;
  contentHash: string;
  source: string;
  sourceUri?: string;
  createdAt: string;
  evidenceRefs: EvidenceRef[];
  supersedes: string[];
  hardConstraints: string[];
}

export type SkillEvalStatus = "pending-eval" | "verified" | "tombstoned";

export interface EvolutionSkill {
  skillId: string;
  experimentId?: string;
  name: string;
  description: string;
  content: string;
  invocation: {
    modelInvocable: boolean;
    userInvocable: boolean;
  };
  schemaVersion: typeof SCHEMA_VERSIONS.skill;
  contentHash: string;
  source: string;
  sourceUri?: string;
  sourceFactIds: string[];
  createdAt: string;
  evidenceRefs: EvidenceRef[];
  hardConstraints: string[];
  /**
   * v2.1 S3 · G2 三态。缺省 = verified（旧数据无该字段，视为已通过评测，
   * 保持向后兼容）。promote 写入 pending-eval；G2 后台评测后翻
   * verified | tombstoned。召回/注入只读 verified。
   */
  evalStatus?: SkillEvalStatus;
  /**
   * v0.2.2 · P2 效用闭环：该 skill 被注入会话的工作区结果 z 分 EWMA。
   * 正值 = 注入该 skill 的会话持续产出高于工作区基线的结果。
   * 淘汰由效用驱动（见 outcomes.ts），与 G2 准入评测互补。
   */
  utility?: SkillUtility;
  /**
   * v0.4 · 最近一次 G2 评测翻转时间（ISO-8601）。周期性重评据此判定
   * verified skill 是否到期；旧数据缺省时以 createdAt 兜底（升级后首轮
   * 全量到期一次，重评后写入）。
   */
  evaluatedAt?: string;
  /**
   * v0.4 · 连续「注入但未被遵循」的窗口数（跟随率信号）。注入后 agent
   * 输出未出现 skill 内容词 → +1；出现 → 归零。达到 followRetireMisses
   * 阈值淘汰——弱 skill 通路之三（与 G2 判分、效用 EWMA 互补）。
   */
  followMisses?: number;
}

/**
 * Skill 效用状态（z 分指数加权滑动平均）。
 * `ewma` 的无条件零点 = 工作区历史结果基线，不是绝对好坏。
 */
export interface SkillUtility {
  /** z 分 EWMA（alpha 见 Config.utilityAlpha）。 */
  ewma: number;
  /** 参与更新的 outcome 样本数。 */
  samples: number;
  lastUpdatedAt: string;
}

/** 结果指标方向：越小越好（log loss / RMSE）或越大越好（AUC / 命中率）。 */
export type OutcomeDirection = "minimize" | "maximize";

/**
 * 一条工作区结果记录（v0.2.2 · P2 效用闭环的燃料）。
 *
 * 与领域完全解耦：metric 名 + 数值 + 方向 + 被记功的 skill。业务批次的
 * RMSE、竞赛提交的 AUC、模型迭代的 F1 都是同一形状——区别只在
 * Config.outcomeWatch 的提取规则或 evolution_record_outcome 的入参。
 */
export interface OutcomeRecord {
  outcomeId: string;
  experimentId?: string;
  metric: string;
  value: number;
  direction: OutcomeDirection;
  /** 本结果被记功的 skill（本会话注入的 skill，或工具显式指定）。 */
  creditedSkillIds: string[];
  /**
   * 方向翻转后的标准化分（正 = 好于 (scope, metric) 基线）。
   * 基线样本 <3 时为 0（只积累基线，不计功）。由摄取管线写入。
   */
  zScore: number;
  schemaVersion: typeof SCHEMA_VERSIONS.outcome;
  contentHash: string;
  source: string;
  sourceUri?: string;
  createdAt: string;
  evidenceRefs: EvidenceRef[];
  hardConstraints: string[];
}

/** A proposed code change (self-modify layer). */
export interface EvolutionModification {
  modificationId: string;
  experimentId?: string;
  targetPath: string;
  proposedChange: string;
  status: "proposed" | "applied" | "rejected";
  schemaVersion: typeof SCHEMA_VERSIONS.modification;
  contentHash: string;
  source: string;
  sourceUri?: string;
  createdAt: string;
  evidenceRefs: EvidenceRef[];
  hardConstraints: string[];
  protectedPathCheck: {
    allowed: boolean;
    matchedGlobs: string[];
    reason?: string;
  };
}

/** An audit log entry — written for every state-changing action. */
export interface EvolutionAuditEvent {
  eventId: string;
  experimentId?: string;
  eventType:
    | "evolution.fact.recorded"
    | "evolution.fact.rejected"
    | "evolution.skill.promoted"
    | "evolution.skill.evaluated"
    | "evolution.skill.utility-updated"
    | "evolution.modification.proposed"
    | "evolution.modification.applied"
    | "evolution.modification.rejected"
    | "evolution.outcome.recorded"
    | "evolution.reflect.completed"
    | "evolution.variant.recorded"
    | "evolution.variant.evaluated"
    | "evolution.variant.applied"
    | "evolution.variant.rejected"
    | "evolution.rsi.tick.completed";
  aggregateId: string;
  schemaVersion: typeof SCHEMA_VERSIONS.audit;
  contentHash: string;
  occurredAt: string;
  source: string;
  sourceUri?: string;
  evidenceRefs: EvidenceRef[];
  hardConstraints: string[];
  payload: Record<string, unknown>;
}

/** The default experiment id used when a record is written without one. */
export const DEFAULT_EXPERIMENT_ID = "default" as const;

/** Default hard-constraints snapshot applied to every write. */
export const DEFAULT_HARD_CONSTRAINTS = [
  "no_violation_of_protected_paths",
  "no_silent_write",
] as const;

// ─── v0.5.0 · RSI 闭环（Darwin Loop）────────────────────────────────────
//
// 借鉴 Darwin Gödel Machine（archive + 实证评测门禁 + 谱系）、OpenEvolve
// （MAP-Elites 岛屿 + 级联评估 + 多目标指标）与 ShinkaEvolve（novelty/
// inspiration sampling）。系统从"蒸馏器"升级为闭环：
//   select parent → propose → cascade-evaluate → archive → (mode) apply
// 所有记录走既有的 evidence protocol（contentHash / schemaVersion /
// evidenceRefs / audit chain）。

/** 候选变体类型：skill 内容 / 提示词 / 代码补丁。 */
export type VariantKind = "skill" | "prompt" | "code";

/**
 * 多目标指标（OpenEvolve 的 metrics 字段思路，收敛为三个稳定轴）。
 * Pareto 支配与父代选择都基于这三个轴：
 *   quality ↑（评测得分）、novelty ↑（与档案的距离）、cost ↓（评估代价）。
 */
export interface VariantMetrics {
  /** 0-1 主目标：级联评估 L2 基准任务的标准化得分。 */
  quality: number;
  /** 0-1 多样性：与档案中已有变体的最小 token 距离（归一化）。 */
  novelty: number;
  /** 相对评估代价（层级越高越大；同 quality 下偏好低代价）。 */
  cost: number;
}

/** 级联评估报告（L0 静态 → L1 冒烟 → L2 基准 → L3 回归）。 */
export interface EvalReport {
  /** 走到的最深层级；0 = 连静态检查都没过。 */
  level: number;
  /** 总判定：通过全部门槛（含"严格优于父代"）。 */
  passed: boolean;
  /** 逐任务对明细（L2/L3 产出；复用 G2 的 EvalResult 形状）。 */
  results: Array<{
    taskId: string;
    candidateScore: number;
    parentScore: number;
  }>;
  /** 各级产出的标量指标（quality/novelty/cost 之外的自由扩展）。 */
  metrics: Record<string, number>;
  /** 一句话判定依据。 */
  reason: string;
  /** 未达标（candidateScore < parentScore）的任务 id，供 FIX 模式定向修复。 */
  failedTaskIds?: string[];
  /** L2/L3 评分口径：llm-judge（读内容判效用）/ retrieval（检索排名回退）/
   *  execution（代码变体的真实执行评估）。 */
  scoringMode?: "llm-judge" | "retrieval" | "execution";
}

export type VariantStatus = "evaluated" | "accepted" | "rejected" | "applied";

/**
 * 档案中的一个候选变体（DGM archive entry + OpenEvolve Program 的合体）。
 * 失败的候选同样入档（带 evalReport），作为后续提议的反面教材——
 * 这是 DGM 的关键设计：archive 记录"什么有效"，也记录"什么无效"。
 */
export interface EvolutionVariant {
  variantId: string;
  experimentId?: string;
  /** 父代 variantId；undefined = 种子变体（当前在线版本快照）。 */
  parentId?: string;
  generation: number;
  kind: VariantKind;
  /** skill: skill 名；prompt/code: 工作区相对路径。 */
  target: string;
  /** 候选内容：skill/prompt 为全文（或物化后的全文）；code 为补丁。 */
  payload: string;
  /** 一句话改动描述（LLM 生成，供 inspiration 上下文复用）。 */
  changesDescription: string;
  metrics: VariantMetrics;
  status: VariantStatus;
  /** MAP-Elites 岛 id（0..islands-1）。 */
  islandId: number;
  /** 特征网格单元键（kind:qualityBucket）。 */
  featureCell: string;
  evalReport: EvalReport;
  /** 展示给 LLM 的指标（防 reward gaming：不含 held-out 细节与精确私有分）。 */
  publicMetrics?: Record<string, number>;
  /** 仅用于内部排序的私有指标（held-out 回归率、精确基准分等）。 */
  privateMetrics?: Record<string, number>;
  /** OpenEvolve artifact 侧信道：失败任务与脱敏后的错误摘要，回灌下轮提案。 */
  artifact?: {
    failedTaskIds: string[];
    errorSummary?: string;
  };
  /** skill-only 写回前的在线内容快照（回滚依据）。 */
  snapshotBefore?: string;
  /** skill-only 写回前的 description 快照。 */
  descriptionBefore?: string;
  /** 写回完成时间。 */
  appliedAt?: string;
  /** 岛间迁移副本标记（OpenEvolve migrant）。 */
  migrant?: boolean;
  /** 生成本提案时参考的灵感变体 id（ShinkaEvolve inspiration lineage）。 */
  inspirationIds?: string[];
  schemaVersion: typeof SCHEMA_VERSIONS.variant;
  contentHash: string;
  source: string;
  sourceUri?: string;
  createdAt: string;
  evidenceRefs: EvidenceRef[];
  hardConstraints: string[];
}

/** 一次 RSI tick 的运行记录（审计 + 可观测性）。 */
export interface RsiRunRecord {
  runId: string;
  experimentId?: string;
  tickIndex: number;
  parentVariantId?: string;
  proposals: number;
  accepted: number;
  applied: string[];
  rejected: number;
  errors: string[];
  /** 本 tick 是否处于 FIX 模式（无正确变体或停滞时定向修复失败变体）。 */
  fixMode?: boolean;
  /** 本 tick 触发的岛间迁移副本数。 */
  migrated?: number;
  /** 本 tick 总耗时（ms）。 */
  durationMs?: number;
  startedAt: string;
  finishedAt: string;
  schemaVersion: typeof SCHEMA_VERSIONS.rsiRun;
}

/** RSI 循环持久化状态（rsi/state.json）。 */
export interface RsiLoopState {
  generation: number;
  totalTicks: number;
  lastTickAt?: string;
  /** 历史最高 quality 的通过变体（OpenEvolve best_program_id）。 */
  bestVariantId?: string;
  bestQuality?: number;
  /** MAP-Elites 同格精英表：featureCell → 当前占据该格的 variantId。 */
  elites?: Record<string, string>;
  /**
   * 提案策略 bandit 状态（v2.4）：strategyId → { pulls, reward }。
   * 用 UCB1 在多策略（diagnose 两段式 / direct 单段 / crossover 交叉）
   * 之间做探索-利用权衡，避免长期锁死在单一提案方式。
   */
  bandit?: Record<string, { pulls: number; reward: number }>;
}
