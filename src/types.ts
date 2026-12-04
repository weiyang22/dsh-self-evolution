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
    | "evolution.reflect.completed";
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
