/**
 * RSI 循环契约统一出口（纯类型 re-export，编译期擦除，无运行时产物）。
 *
 * 数据记录（EvolutionVariant / EvalReport / RsiRunRecord / RsiLoopState）
 * 定义在 ../types.ts（与 evidence protocol 同处）；本文件汇聚 src/rsi/
 * 内部的配置、提案、评估与循环契约，便于外部一次性导入。
 */
export type { RsiMode, RsiConfig, RsiLoopDeps, RsiSessionContext, TickResult } from "./loop.js";
export { DEFAULT_RSI_CONFIG, RSILoop } from "./loop.js";
export type {
  RsiProposal,
  ProposalContext,
  ProposalDiagnosis,
  ChangeType,
  SearchReplaceBlock,
} from "./proposer.js";
export type {
  EvaluatorConfig,
  EvaluatorDeps,
  EvaluateInput,
  EvaluateOutcome,
  StaticCheckResult,
} from "./evaluator.js";
export type {
  SandboxConfig,
  SandboxCommandResult,
} from "./sandbox.js";
export type {
  MigrationPlan,
} from "./archive.js";
