/**
 * store-records — File 与 SQLite 双后端共享的纯记录工厂、指纹口径与审计事件构造器（v2.7.1）。
 *
 * 将记录校验、ID 安全检查、不可变内容哈希（contentHash）与审计事件组装收敛到单一真源，
 * 消除 `EvolutionStore` 与 `SqliteStore` 之间数百行重复样板代码，并确保双后端行为完全一致。
 */
import { randomUUID } from "node:crypto";
import { contentHash } from "./security.js";
import {
  DEFAULT_EXPERIMENT_ID,
  DEFAULT_HARD_CONSTRAINTS,
  SCHEMA_VERSIONS,
} from "./types.js";
import type {
  EvalReport,
  EvidenceRef,
  EvolutionAuditEvent,
  EvolutionFact,
  EvolutionModification,
  EvolutionSkill,
  EvolutionVariant,
  OutcomeRecord,
  SkillEvalStatus,
  VariantKind,
  VariantMetrics,
} from "./types.js";

export interface PutFactInput {
  subject: string;
  statement: string;
  source: string;
  sourceUri?: string;
  tags?: string[];
  evidenceRefs: EvidenceRef[];
  supersedes?: string[];
  hardConstraints?: string[];
  factId?: string;
  experimentId?: string;
}

export interface PutSkillInput {
  name: string;
  description: string;
  content: string;
  invocation: { modelInvocable: boolean; userInvocable: boolean };
  sourceFactIds: string[];
  evidenceRefs: EvidenceRef[];
  source?: string;
  sourceUri?: string;
  hardConstraints?: string[];
  skillId?: string;
  experimentId?: string;
  evalStatus?: SkillEvalStatus;
}

export interface PutOutcomeInput {
  metric: string;
  value: number;
  direction: OutcomeRecord["direction"];
  creditedSkillIds: string[];
  zScore: number;
  source: string;
  sourceUri?: string;
  evidenceRefs: EvidenceRef[];
  createdAt?: string;
  outcomeId?: string;
  experimentId?: string;
}

export interface PutModificationInput {
  targetPath: string;
  proposedChange: string;
  source: string;
  sourceUri?: string;
  evidenceRefs: EvidenceRef[];
  status: "proposed" | "applied" | "rejected";
  protectedPathCheck: EvolutionModification["protectedPathCheck"];
  modificationId?: string;
  experimentId?: string;
}

export interface PutVariantInput {
  kind: VariantKind;
  target: string;
  payload: string;
  changesDescription: string;
  metrics: VariantMetrics;
  status: EvolutionVariant["status"];
  islandId: number;
  featureCell: string;
  evalReport: EvalReport;
  parentId?: string;
  generation: number;
  source: string;
  evidenceRefs: EvidenceRef[];
  experimentId?: string;
  variantId?: string;
  createdAt?: string;
  publicMetrics?: Record<string, number>;
  privateMetrics?: Record<string, number>;
  artifact?: { failedTaskIds: string[]; errorSummary?: string };
  snapshotBefore?: string;
  descriptionBefore?: string;
  appliedAt?: string;
  migrant?: boolean;
  inspirationIds?: string[];
}

export interface AuditEventInput {
  eventType: EvolutionAuditEvent["eventType"];
  aggregateId: string;
  experimentId?: string;
  source: string;
  sourceUri?: string;
  evidenceRefs: EvidenceRef[];
  hardConstraints: string[];
  payload: Record<string, unknown>;
}

export interface RsiLedgerEntry {
  id: string;
  action: "apply-skill" | "rollback-skill";
  target: string;
  variantId: string;
  status: "pending" | "done" | "aborted" | "rolled-back";
  detail?: string;
  updatedAt: string;
}

export interface RsiQuarantineSnapshot {
  id: string;
  skillName: string;
  content: string;
  description: string;
  savedAt: string;
  reason: string;
}

export type VariantStatusPatch = Partial<
  Pick<
    EvolutionVariant,
    | "snapshotBefore"
    | "descriptionBefore"
    | "appliedAt"
    | "publicMetrics"
    | "privateMetrics"
    | "artifact"
    | "inspirationIds"
  >
>;

export function assertSafeId(id: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) {
    throw new Error(`unsafe record id: ${JSON.stringify(id)}`);
  }
}

export type SkillContentForHash = Pick<
  EvolutionSkill,
  | "skillId"
  | "experimentId"
  | "name"
  | "description"
  | "content"
  | "invocation"
  | "sourceFactIds"
  | "evidenceRefs"
  | "source"
  | "sourceUri"
  | "hardConstraints"
  | "createdAt"
>;

/**
 * 不可变内容指纹（v2.6.0 收口）：只覆盖技能内容与其来源元数据，绝不包含
 * 运行时遥测（`utility` / `evalStatus` / `evaluatedAt` / `followMisses`）。
 */
export function skillContentForHash(k: SkillContentForHash): Record<string, unknown> {
  return {
    skillId: k.skillId,
    experimentId: k.experimentId,
    name: k.name,
    description: k.description,
    content: k.content,
    invocation: k.invocation,
    sourceFactIds: k.sourceFactIds,
    evidenceRefs: k.evidenceRefs,
    source: k.source,
    sourceUri: k.sourceUri,
    hardConstraints: k.hardConstraints,
    createdAt: k.createdAt,
  };
}

export function factPayloadForHash(f: EvolutionFact): unknown {
  return {
    factId: f.factId,
    experimentId: f.experimentId,
    subject: f.subject,
    statement: f.statement,
    source: f.source,
    sourceUri: f.sourceUri,
    tags: f.tags,
    evidenceRefs: f.evidenceRefs,
    supersedes: f.supersedes,
    hardConstraints: f.hardConstraints,
    createdAt: f.createdAt,
  };
}

export function variantPayloadForHash(v: EvolutionVariant): unknown {
  return {
    variantId: v.variantId,
    experimentId: v.experimentId,
    parentId: v.parentId,
    generation: v.generation,
    kind: v.kind,
    target: v.target,
    payload: v.payload,
    changesDescription: v.changesDescription,
    metrics: v.metrics,
    status: v.status,
    islandId: v.islandId,
    featureCell: v.featureCell,
    evalReport: v.evalReport,
    publicMetrics: v.publicMetrics,
    privateMetrics: v.privateMetrics,
    artifact: v.artifact,
    snapshotBefore: v.snapshotBefore,
    descriptionBefore: v.descriptionBefore,
    appliedAt: v.appliedAt,
    migrant: v.migrant,
    inspirationIds: v.inspirationIds,
    schemaVersion: v.schemaVersion,
    source: v.source,
    sourceUri: v.sourceUri,
    createdAt: v.createdAt,
    evidenceRefs: v.evidenceRefs,
    hardConstraints: v.hardConstraints,
  };
}

export function buildFactRecord(input: PutFactInput): {
  fact: EvolutionFact;
  audit: AuditEventInput;
} {
  if (!input.evidenceRefs.length) {
    throw new Error("at least one evidence reference is required (DSH protocol)");
  }
  const factId = input.factId ?? `fact_${randomUUID().slice(0, 12)}`;
  assertSafeId(factId);
  const experimentId = input.experimentId ?? DEFAULT_EXPERIMENT_ID;
  const createdAt = new Date().toISOString();
  const payload = {
    factId,
    experimentId,
    subject: input.subject,
    statement: input.statement,
    source: input.source,
    sourceUri: input.sourceUri,
    tags: input.tags ?? [],
    evidenceRefs: input.evidenceRefs,
    supersedes: input.supersedes ?? [],
    hardConstraints: input.hardConstraints ?? [...DEFAULT_HARD_CONSTRAINTS],
    createdAt,
  };
  const fact: EvolutionFact = {
    factId: payload.factId,
    experimentId: payload.experimentId,
    subject: payload.subject,
    statement: payload.statement,
    tags: payload.tags,
    schemaVersion: SCHEMA_VERSIONS.fact,
    contentHash: contentHash(payload),
    source: payload.source,
    sourceUri: payload.sourceUri,
    createdAt,
    evidenceRefs: payload.evidenceRefs,
    supersedes: payload.supersedes,
    hardConstraints: payload.hardConstraints,
  };
  return {
    fact,
    audit: {
      eventType: "evolution.fact.recorded",
      aggregateId: fact.factId,
      experimentId,
      source: fact.source,
      sourceUri: fact.sourceUri,
      evidenceRefs: fact.evidenceRefs,
      hardConstraints: fact.hardConstraints,
      payload: {
        subject: fact.subject,
        contentHash: fact.contentHash,
      },
    },
  };
}

export function buildSkillRecord(input: PutSkillInput): {
  skill: EvolutionSkill;
  audit: AuditEventInput;
} {
  if (!input.sourceFactIds.length) {
    throw new Error("skill promotion requires at least one sourceFactIds (provenance)");
  }
  if (!input.evidenceRefs.length) {
    throw new Error("skill promotion requires at least one evidence reference");
  }
  const skillId = input.skillId ?? `skill_${randomUUID().slice(0, 12)}`;
  assertSafeId(skillId);
  const experimentId = input.experimentId ?? DEFAULT_EXPERIMENT_ID;
  const createdAt = new Date().toISOString();
  const payload = {
    skillId,
    experimentId,
    name: input.name,
    description: input.description,
    content: input.content,
    invocation: input.invocation,
    sourceFactIds: input.sourceFactIds,
    evidenceRefs: input.evidenceRefs,
    source: input.source ?? "promoter:v1alpha1",
    sourceUri: input.sourceUri,
    hardConstraints: input.hardConstraints ?? [...DEFAULT_HARD_CONSTRAINTS],
    createdAt,
    ...(input.evalStatus ? { evalStatus: input.evalStatus } : {}),
  };
  const skill: EvolutionSkill = {
    skillId: payload.skillId,
    experimentId: payload.experimentId,
    name: payload.name,
    description: payload.description,
    content: payload.content,
    invocation: payload.invocation,
    schemaVersion: SCHEMA_VERSIONS.skill,
    contentHash: contentHash(skillContentForHash(payload)),
    source: payload.source,
    sourceUri: payload.sourceUri,
    sourceFactIds: payload.sourceFactIds,
    createdAt,
    evidenceRefs: payload.evidenceRefs,
    hardConstraints: payload.hardConstraints,
    ...(input.evalStatus ? { evalStatus: input.evalStatus } : {}),
  };
  return {
    skill,
    audit: {
      eventType: "evolution.skill.promoted",
      aggregateId: skill.skillId,
      experimentId,
      source: skill.source,
      sourceUri: skill.sourceUri,
      evidenceRefs: skill.evidenceRefs,
      hardConstraints: skill.hardConstraints,
      payload: {
        name: skill.name,
        sourceFactIds: skill.sourceFactIds,
        contentHash: skill.contentHash,
        ...(skill.evalStatus ? { evalStatus: skill.evalStatus } : {}),
      },
    },
  };
}

export function buildOutcomeRecord(input: PutOutcomeInput): {
  outcome: OutcomeRecord;
  audit: AuditEventInput;
} {
  const outcomeId = input.outcomeId ?? `outcome_${randomUUID().slice(0, 12)}`;
  assertSafeId(outcomeId);
  const experimentId = input.experimentId ?? DEFAULT_EXPERIMENT_ID;
  const createdAt = input.createdAt ?? new Date().toISOString();
  const payload = {
    outcomeId,
    experimentId,
    metric: input.metric,
    value: input.value,
    direction: input.direction,
    creditedSkillIds: input.creditedSkillIds,
    zScore: input.zScore,
    source: input.source,
    sourceUri: input.sourceUri,
    evidenceRefs: input.evidenceRefs,
    hardConstraints: [...DEFAULT_HARD_CONSTRAINTS],
    createdAt,
  };
  const outcome: OutcomeRecord = {
    outcomeId: payload.outcomeId,
    experimentId: payload.experimentId,
    metric: payload.metric,
    value: payload.value,
    direction: payload.direction,
    creditedSkillIds: payload.creditedSkillIds,
    zScore: payload.zScore,
    schemaVersion: SCHEMA_VERSIONS.outcome,
    contentHash: contentHash(payload),
    source: payload.source,
    sourceUri: payload.sourceUri,
    createdAt,
    evidenceRefs: payload.evidenceRefs,
    hardConstraints: payload.hardConstraints,
  };
  return {
    outcome,
    audit: {
      eventType: "evolution.outcome.recorded",
      aggregateId: outcome.outcomeId,
      experimentId,
      source: outcome.source,
      sourceUri: outcome.sourceUri,
      evidenceRefs: outcome.evidenceRefs,
      hardConstraints: outcome.hardConstraints,
      payload: {
        metric: outcome.metric,
        value: outcome.value,
        direction: outcome.direction,
        zScore: outcome.zScore,
        creditedSkillIds: outcome.creditedSkillIds,
        contentHash: outcome.contentHash,
      },
    },
  };
}

export function buildModificationRecord(input: PutModificationInput): {
  modification: EvolutionModification;
  audit: AuditEventInput;
} {
  const modificationId = input.modificationId ?? `mod_${randomUUID().slice(0, 12)}`;
  assertSafeId(modificationId);
  const experimentId = input.experimentId ?? DEFAULT_EXPERIMENT_ID;
  const createdAt = new Date().toISOString();
  const payload = {
    modificationId,
    experimentId,
    targetPath: input.targetPath,
    proposedChange: input.proposedChange,
    status: input.status,
    source: input.source,
    sourceUri: input.sourceUri,
    evidenceRefs: input.evidenceRefs,
    hardConstraints: [...DEFAULT_HARD_CONSTRAINTS],
    protectedPathCheck: input.protectedPathCheck,
    createdAt,
  };
  const modification: EvolutionModification = {
    modificationId: payload.modificationId,
    experimentId: payload.experimentId,
    targetPath: payload.targetPath,
    proposedChange: payload.proposedChange,
    status: payload.status,
    schemaVersion: SCHEMA_VERSIONS.modification,
    contentHash: contentHash(payload),
    source: payload.source,
    sourceUri: payload.sourceUri,
    createdAt,
    evidenceRefs: payload.evidenceRefs,
    hardConstraints: payload.hardConstraints,
    protectedPathCheck: payload.protectedPathCheck,
  };
  const eventType =
    modification.status === "applied"
      ? "evolution.modification.applied"
      : modification.status === "rejected"
        ? "evolution.modification.rejected"
        : "evolution.modification.proposed";
  return {
    modification,
    audit: {
      eventType,
      aggregateId: modification.modificationId,
      experimentId,
      source: modification.status === "proposed" ? input.source : "tool-cordis",
      sourceUri: input.sourceUri,
      evidenceRefs: modification.evidenceRefs,
      hardConstraints: modification.hardConstraints,
      payload: {
        targetPath: modification.targetPath,
        contentHash: modification.contentHash,
        protectedPathCheck: modification.protectedPathCheck,
      },
    },
  };
}

export function buildVariantRecord(input: PutVariantInput): {
  variant: EvolutionVariant;
  audit: AuditEventInput;
} {
  const variantId = input.variantId ?? `var_${randomUUID().slice(0, 12)}`;
  assertSafeId(variantId);
  const createdAt = input.createdAt ?? new Date().toISOString();
  const variant: EvolutionVariant = {
    variantId,
    ...(input.experimentId ? { experimentId: input.experimentId } : {}),
    ...(input.parentId ? { parentId: input.parentId } : {}),
    generation: input.generation,
    kind: input.kind,
    target: input.target,
    payload: input.payload,
    changesDescription: input.changesDescription,
    metrics: input.metrics,
    status: input.status,
    islandId: input.islandId,
    featureCell: input.featureCell,
    evalReport: input.evalReport,
    ...(input.publicMetrics ? { publicMetrics: input.publicMetrics } : {}),
    ...(input.privateMetrics ? { privateMetrics: input.privateMetrics } : {}),
    ...(input.artifact ? { artifact: input.artifact } : {}),
    ...(input.snapshotBefore !== undefined ? { snapshotBefore: input.snapshotBefore } : {}),
    ...(input.descriptionBefore !== undefined ? { descriptionBefore: input.descriptionBefore } : {}),
    ...(input.appliedAt ? { appliedAt: input.appliedAt } : {}),
    ...(input.migrant ? { migrant: true } : {}),
    ...(input.inspirationIds?.length ? { inspirationIds: [...input.inspirationIds] } : {}),
    schemaVersion: SCHEMA_VERSIONS.variant,
    contentHash: "",
    source: input.source,
    createdAt,
    evidenceRefs: input.evidenceRefs,
    hardConstraints: [...DEFAULT_HARD_CONSTRAINTS],
  };
  variant.contentHash = contentHash(variantPayloadForHash(variant));
  return {
    variant,
    audit: {
      eventType:
        input.status === "rejected"
          ? "evolution.variant.rejected"
          : "evolution.variant.recorded",
      aggregateId: variantId,
      experimentId: input.experimentId,
      source: input.source,
      evidenceRefs: input.evidenceRefs,
      hardConstraints: [...DEFAULT_HARD_CONSTRAINTS],
      payload: {
        kind: input.kind,
        target: input.target,
        status: input.status,
        quality: input.metrics.quality,
        novelty: input.metrics.novelty,
      },
    },
  };
}

export function buildAuditEvent(input: AuditEventInput): EvolutionAuditEvent {
  const eventId = `ev_${randomUUID().slice(0, 12)}`;
  const experimentId = input.experimentId ?? DEFAULT_EXPERIMENT_ID;
  const occurredAt = new Date().toISOString();
  const innerPayload = {
    eventId,
    experimentId,
    eventType: input.eventType,
    aggregateId: input.aggregateId,
    source: input.source,
    sourceUri: input.sourceUri,
    evidenceRefs: input.evidenceRefs,
    hardConstraints: input.hardConstraints,
    occurredAt,
    payload: input.payload,
  };
  return {
    eventId,
    experimentId,
    eventType: input.eventType,
    aggregateId: input.aggregateId,
    schemaVersion: SCHEMA_VERSIONS.audit,
    contentHash: contentHash(innerPayload),
    occurredAt,
    source: input.source,
    sourceUri: input.sourceUri,
    evidenceRefs: input.evidenceRefs,
    hardConstraints: input.hardConstraints,
    payload: input.payload,
  };
}
