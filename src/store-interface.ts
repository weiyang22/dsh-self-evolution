/**
 * IEvolutionStore — 显式双后端存储契约（v2.7.0）。
 *
 * 统一 `EvolutionStore`（文件后端）与 `SqliteStore`（SQLite 后端）的公共类型面，
 * 消除宿主入口与 MCP 桥接中 `as unknown as EvolutionStore` 的不安全强转，
 * 同时允许后端通过可选方法（如 `listSkillsByStatus`、`close`）提供存储下推优化。
 */
import type { EvolutionStore } from "./store.js";
import type { EvolutionSkill, SkillEvalStatus } from "./types.js";

export type IEvolutionStore = Pick<
  EvolutionStore,
  | "init"
  | "getRevision"
  | "putFact"
  | "getFact"
  | "listFacts"
  | "putSkill"
  | "getSkill"
  | "listSkills"
  | "updateSkillEvalStatus"
  | "reopenSkillEval"
  | "recordSkillFollow"
  | "retireSkill"
  | "updateSkillUtility"
  | "updateSkillContent"
  | "putOutcome"
  | "putModification"
  | "listModifications"
  | "recordRejectedFact"
  | "listAudit"
  | "compactAudit"
  | "pruneAudit"
  | "putVariant"
  | "getVariant"
  | "listVariants"
  | "deleteVariant"
  | "updateVariantStatus"
  | "getRsiState"
  | "putRsiState"
  | "updateRsiState"
  | "putRsiLedger"
  | "getRsiLedger"
  | "putRsiQuarantine"
  | "putRsiRun"
  | "listRsiRuns"
> & {
  /** 可选 SQL/索引下推：按 evalStatus 精确筛选技能，避免全表扫描。 */
  listSkillsByStatus?(
    status: SkillEvalStatus,
    experimentId?: string,
  ): Promise<EvolutionSkill[]>;
  /** 可选句柄释放（SQLite 后端实现）。 */
  close?(): void;
};
