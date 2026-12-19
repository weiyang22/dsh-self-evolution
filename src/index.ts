/**
 * dsh-self-evolution — entry point.
 *
 * Four layers, all gated by the DSH evidence protocol:
 *   L1 Memory    — store + recall + system-prompt injection + audit log
 *   L2 Skill     — promoter + runtime-skill registration via ctx.skills
 *   L3 Reflect   — turn-counter driven reflector (no subagent dependency)
 *   L4 Self-mod  — SelfModifyGate protecting tool-cordis writes
 *
 * Injection points:
 *   - `ctx.tools`        — 4 model-facing tools (record / search / promote / self_modify)
 *   - `ctx.commands`     — `/evolution` command tree
 *   - `ctx.systemPrompt` — context provider at order=90
 *   - `ctx.skills`       — runtime-skill register (when reflector decides)
 *   - `ctx.storageDomain` — domain KV (when available)
 *   - `ctx.fs`           — file I/O under .dsh/evolution/
 *   - `ctx.sessionQuery` — historical session reads (optional)
 *   - `ctx.subagents`    — optional deeper reflection
 *
 * DSH protocol mapping:
 *   - content_hash      — sha256 of canonicalized payload (security.ts)
 *   - schema_version    — `evolution.fact.v1alpha1` etc. (SCHEMA_VERSIONS)
 *   - source_uri        — optional producer pointer (DSH session cwd + tool name)
 *   - evidence_refs     — code ranges with sha256 (required for write)
 *   - protected_paths   — checked in selfmodify.ts (default excludes docs/, core/, etc.)
 *   - audit log         — append-only EvolutionAuditEvent per write
 *   - hard_constraints  — DEFAULT_HARD_CONSTRAINTS snapshot on every write
 */
import z from "@deepseek-ai/schemastery";
import path from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type { CommandInvocation } from "@deepseek-ai/dsh-commands";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { Session, SessionEvent } from "@deepseek-ai/dsh-session";
import {
  commandHelpText,
  dispatchCommand,
  type CommandDeps,
} from "./commands.js";
import { buildMemorySection, type InjectConfig } from "./inject.js";
import { renderSkillMarkdown } from "./promoter.js";
import { Promoter } from "./promoter.js";
import { Recall, tokenize } from "./recall.js";
import { recentContextSeed } from "./recall-seed.js";
import { Reflector } from "./reflector.js";
import { StalenessIndex, skillStalenessStatus } from "./staleness.js";
import { SelfModifyGate, DEFAULT_SELF_MODIFY_CONFIG } from "./selfmodify.js";
import { workspaceExperimentId } from "./scope.js";
import { EvolutionStore } from "./store.js";
import {
  DEFAULT_FILE_BACKEND_CONFIG,
  EvolutionFileBackend,
  type FileBackendConfig,
} from "./telemetry-backend.js";
import { runSkillEval } from "./g2-runner.js";
import { defaultUserSkillsRoot, writeSkillMarkdown } from "./skill-files.js";
import { SkillRegistry } from "./skill-registry.js";
import {
  buildProbeTasks,
  dedupeTasks,
  evaluateSkillAgainstTasks,
  evaluateSkillWithJudge,
  interleaveTasks,
  loadScopedEvalTasks,
  type EvalTask,
} from "./g2-provider.js";
import { judgeSkillUsefulness, type JudgeSeam } from "./g2-llm-judge.js";
import { ingestWorkspaceOutcomes, selectCreditedSkills } from "./outcomes.js";
import { OpenAICompatibleEmbedder, type Embedder } from "./embedder.js";
import { VectorIndex } from "./vector-index.js";
import { SqliteStore } from "./sqlite-store.js";
import { selectDueForReeval, type EvalResult } from "./g2-eval.js";
import { registerTools } from "./tools.js";
import { DOMAIN_VERSION } from "./types.js";
import { RSILoop } from "./rsi/loop.js";
import { CascadeEvaluator } from "./rsi/evaluator.js";
import { SandboxRunner } from "./rsi/sandbox.js";
import { WorkspaceExecutor } from "./rsi/executor.js";
import { assertRsiStoreSupported } from "./rsi/state-scope.js";
import { PersistentBudgetGuard, estimateTextTokens } from "./rsi/budget-ledger.js";
import { guardAutonomousLlmCall } from "./v250-wiring.js";

export const name = "self-evolution";

// v0.3：G2 评测的取消信号与 promise 注册表——dispose 时统一 abort + drain。
// 此前 controller 从不 abort、评测 promise 游离在 dispose 管控之外（插件
// 重载后判分 subagent 仍挂着已 dispose 的 parent 跑，随后做文件写/删）。
const g2Controllers = new Set<AbortController>();
const g2Operations = new Set<Promise<unknown>>();
/** dispose drain 的宽限期——某个 operation 永不 settle 时不能拖死插件卸载。 */
const DISPOSE_DRAIN_GRACE_MS = 5_000;
export const inject = [
  "agents",
  "commands",
  "tools",
  "systemPrompt",
  "skills",
  "sessions",
] as const;

/**
 * v0.4.3 · 有界会话 Map：以 session id 为 key 的状态（注入窗口/节流/反思
 * 器等）在长驻宿主里随会话数只增不减（慢泄漏）。宿主没有可从插件侧消费
 * 的可靠会话结束事件，退而求其次做容量上限：超出后按插入序淘汰最旧条目
 * （Map 迭代序 = 插入序；活跃会话会被持续 set 刷新到最新，不会被误淘汰）。
 */
const SESSION_MAP_CAP = 256;

function putCapped<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > SESSION_MAP_CAP) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

const Config = z.object({
  /** Storage root for evolution files. Default `.dsh/evolution`. */
  storageRoot: z.string().default(".dsh/evolution"),
  /** 存储后端：file（默认，JSON 文件 + 写入缓存）| sqlite（node:sqlite）。 */
  storageBackend: z.string().default("file"),
  /** Subdirectory under storageRoot for the file store. */
  // (Reserved for future split; not used by file backend.)
  _subdir: z.string().default("evolution"),
  /** Reflector: turns between automatic reflections. Default 10. */
  reflectEvery: z.number().min(1).max(200).default(10),
  /** SelfModify: extra protected globs (concat with defaults). */
  extraProtectedGlobs: z.array(z.string()).default([]),
  /** SelfModify: enable tool-cordis integration. Default false until
   *  cordis-host-runner is in the profile. */
  enableSelfModify: z.boolean().default(false),
  /**
   * Inject: max approximate tokens per memory block. Default 1000
   * (v0.2.1：600 对 CJK 语料过小——每条 statement 截断后只剩约 60 token，
   * 规则不可执行；1000 ≈ 2 条完整规则 + 2 条摘要）。
   */
  maxContextTokens: z.number().min(64).max(4000).default(1000),
  /** Inject: max facts surfaced per assembly. Default 4. */
  maxFactsInjected: z.number().min(1).max(16).default(4),
  /** Inject: max skills surfaced per assembly. Default 2. */
  maxSkillsInjected: z.number().min(0).max(8).default(2),
  /**
   * BM25 score floor for injection. 0 = off (keep legacy behavior).
   * Calibrated per-workspace; a floor around 10 filters uncorrelated noise
   * while keeping correlated hits. Default 0.
   */
  recallMinScore: z.number().min(0).default(0),
  /**
   * v0.2 · Language-agnostic recall floor: keep only hits scoring at least
   * `recallRelativeFloor × bestScore`. Absolute BM25 scores are not comparable
   * across CJK and Latin workspaces, so a relative cut is the portable knob.
   * Default 0.35; set 0 to disable (keeps legacy "top-N regardless" behavior).
   */
  recallRelativeFloor: z.number().min(0).max(1).default(0.35),
  /**
   * P0-2（v0.2.2）· 证据过期事实的注入策略：
   *  - "annotate"（默认）：行尾 `[STALE: …]` 标注后照常注入；
   *  - "exclude"：过期事实不注入；
   *  - "keep"：不标注不过滤（v0.2.1 及以前的行为）。
   * 过期判定：启动时全量复验 + turn/end 周期刷新（30s 节流，
   * (path,mtime,size) 记忆化，未变文件只 stat）+ evolution_search 前
   * 增量刷新当前工作区。v0.4.1 起按行区间判定：引用行未变的无关编辑
   * 不再误标 STALE。
   */
  staleFactPolicy: z.string().default("annotate"),
  /**
   * v0.4 · 证据过期 **skill** 的注入策略（源事实过期传导，skillStalenessStatus）：
   *  - "annotate"（默认）：行尾 `[STALE: …]` 标注后照常注入；
   *  - "exclude"：源事实已过期的 skill 不注入；
   *  - "keep"：不标注不过滤（v0.3 行为）。
   */
  staleSkillPolicy: z.string().default("annotate"),
  /**
   * Fallback experiment id for programmatic calls without an owning agent.
   * Model tools default to the executing agent's workspace scope.
   */
  defaultExperimentId: z.string().default("default"),
  /** Optional one-shot subagent provider used by automatic reflection. */
  reflectionProvider: z.string().default("spawn"),
  /**
   * v2.1 S1 · telemetry file backend。true 时挂载 EvolutionFileBackend
   * （注册 sessionTelemetry service，与 session-telemetry-otel 互斥——
   * profile 必须禁用后者，见 cordis.patch.yml）。默认 false（未启用时
   * 保持原有行为完全不变）。
   */
  telemetry: z.boolean().default(false),
  /** traces 落盘根目录。默认 `<storageRoot>/traces`。 */
  telemetryTracesRoot: z.string().default(""),
  /** 决策 2b：feedback 转发的 OTLP 端点。留空 = 纯本地（决策 2a，默认）。 */
  telemetryFeedbackUrl: z.string().default(""),
  /**
   * v0.3 效用闭环接线：outcome 自动提取规则。每条规则在 turn/end 扫描
   * 工作区匹配 glob 的文件，用 pattern 的第一个捕获组提取数值，记功给
   * 本会话注入过的 skill。空数组 = 关闭（默认，保持 v0.2.x 行为）。
   */
  outcomeWatch: z
    .array(
      z.object({
        glob: z.string(),
        metric: z.string(),
        pattern: z.string(),
        // schemastery 类型无 enum；运行时归一化（非法值 → maximize）。
        direction: z.string().default("maximize"),
      }),
    )
    .default([]),
  /** 效用 EWMA 平滑系数（0-1，越大越重视新样本）。默认 0.3。 */
  outcomeAlpha: z.number().min(0).max(1).default(0.3),
  /** 效用 EWMA 低于该阈值 → 淘汰（tombstone）。默认 -2（约 2σ）。 */
  outcomeRetireThreshold: z.number().default(-2),
  /** 淘汰前该 skill 累积的最少 outcome 样本数。默认 3。 */
  outcomeMinSamples: z.number().min(1).default(3),
  /** 每次摄取最多扫描的工作区文件数（防超大工作区拖慢 turn/end）。 */
  outcomeMaxScanFiles: z.number().min(1).default(500),
  /**
   * v0.4.3 · audit 保留天数。0 = 永久保留（默认，维持"只追加审计链"
   * 承诺）；>0 时启动合并旧布局后清理超期事件（合规/磁盘约束下显式开）。
   */
  auditRetentionDays: z.number().min(0).max(3650).default(0),
  /**
   * v0.4 · 周期性重评（弱 skill 通路）：verified skill 每 N 天重走一次
   * G2 判分——判分误差或「当时有用、后来失效」的 skill 不会再靠一次
   * 晋升评测混一辈子。无 LLM 判分接缝时跳过（检索评分回退对重评不可靠）。
   * 0 = 关闭。默认 7。
   */
  reevalIntervalDays: z.number().min(0).max(365).default(7),
  /** 每 24h sweep 最多重评多少个 skill（限制 LLM 判分开销）。默认 3。 */
  reevalMaxPerSweep: z.number().min(1).default(3),
  /**
   * v0.4 · 跟随率淘汰（弱 skill 通路，零配置）：连续 N 个注入窗
   * 「agent 输出未体现 skill 内容词（≥2 token）」→ 淘汰。0 = 关闭。
   * 默认 8——单轮偶然不遵循不触发，只杀长期无人理会的 skill。
   */
  followRetireMisses: z.number().min(0).default(8),
  /**
   * v0.3 混合召回：OpenAI 兼容 embeddings 端点。三字段齐全 + enabled=true
   * 才启用；缺省关闭（纯 BM25，零网络依赖不变）。
   */
  embeddingEnabled: z.boolean().default(false),
  embeddingBaseUrl: z.string().default(""),
  embeddingApiKey: z.string().default(""),
  embeddingModel: z.string().default("text-embedding-3-small"),
  /** 向量分数在混合排序中的权重（0-1）。默认 0.3。 */
  embeddingWeight: z.number().min(0).max(1).default(0.3),
  // ─── v2.2 RSI（recursive self-improvement）─────────────────────────
  /** RSI 进化循环总开关。默认 false（显式 opt-in 的重操作）。 */
  rsiEnabled: z.boolean().default(false),
  /**
   * RSI 模式：observe（默认，变异只入档不写回）| skill-only（通过
   * 评测的 skill 变体写回在线 skill 注册与 SKILL.md）|
   * supervised（通过后等待 /evolution rsi approve <id> 人工批准）。
   */
  rsiMode: z.string().default("observe"),
  /** 每 tick 最多提案数。默认 2。 */
  rsiProposalsPerTick: z.number().min(1).max(8).default(2),
  /** 变异档案容量上限（超限修剪最弱非 applied 变体）。默认 200。 */
  rsiMaxVariants: z.number().min(10).default(200),
  /**
   * novelty 门禁：候选与档案最小 token-Jaccard 距离低于该值 → 拒收
   * （防重复变异刷档案）。默认 0.05。
   */
  rsiNoveltyThreshold: z.number().min(0).max(1).default(0.05),
  /** RSI 提案子代理 provider。默认 spawn。 */
  rsiProvider: z.string().default("spawn"),
  /** 进化岛数量（MAP-Elites 多岛）。默认 3。 */
  rsiIslands: z.number().min(1).max(16).default(3),
  /** 是否要求严格优于父代才接受变体。默认 true。 */
  rsiRequireImprovement: z.boolean().default(true),
  /** 未提供独立 held-out 文件时，从评测集切出的回归集比例（0-0.5）。默认 0.3。 */
  rsiHeldoutRatio: z.number().min(0).max(0.5).default(0.3),
  /** 岛间迁移间隔（每 N 代一次；0 = 关闭迁移）。默认 10。 */
  rsiMigrationInterval: z.number().min(0).default(10),
  /**
   * v2.4：是否启用 code 变体的**真实执行评估**（Shadow Workspace）。
   * 默认 false —— 该能力会在一次性副本中真实运行模型生成的代码，
   * 进程权限与宿主用户相同，需运维显式开启（不可信来源请用容器隔离）。
   */
  rsiExecEnabled: z.boolean().default(false),
  /** 执行评估的验证命令（如 "pytest"）；空则回退 LLM 判分。 */
  rsiExecCommand: z.string().default(""),
  /** 验证命令参数（如 ["-q", "--maxfail=1"]）。 */
  rsiExecArgs: z.array(z.string()).default([]),
  /** 触发执行评估的文件扩展名（如 [".py"]）；空 = 所有 code 变体。 */
  rsiExecExtensions: z.array(z.string()).default([]),
  /** 单次执行超时（毫秒）。默认 120000。 */
  rsiExecTimeoutMs: z.number().min(1000).default(120000),
  /** v2.4.2：每日 LLM 预算（USD，0 = 不限制）。默认 0.5。 */
  dailyBudgetUsd: z.number().min(0).default(0.5),
  /** v2.4.2：每日最大 LLM 调用次数（0 = 不限制）。默认 100。 */
  dailyMaxCalls: z.number().min(0).default(100),
});

/**
 * 显式配置接口（v0.3）：替代 `ReturnType<typeof Config>`——后者会把
 * schemastery/cosmokit 的内部类型泄进 .d.ts（TS2742 不可移植）。
 */
export interface SelfEvolutionConfig {
  storageRoot: string;
  storageBackend: string;
  reflectEvery: number;
  extraProtectedGlobs: string[];
  enableSelfModify: boolean;
  maxContextTokens: number;
  maxFactsInjected: number;
  maxSkillsInjected: number;
  recallMinScore: number;
  recallRelativeFloor: number;
  staleFactPolicy: string;
  staleSkillPolicy: string;
  defaultExperimentId: string;
  reflectionProvider: string;
  telemetry: boolean;
  telemetryTracesRoot: string;
  telemetryFeedbackUrl: string;
  outcomeWatch: Array<{
    glob: string;
    metric: string;
    pattern: string;
    direction: string;
  }>;
  outcomeAlpha: number;
  outcomeRetireThreshold: number;
  outcomeMinSamples: number;
  outcomeMaxScanFiles: number;
  auditRetentionDays: number;
  reevalIntervalDays: number;
  reevalMaxPerSweep: number;
  followRetireMisses: number;
  embeddingEnabled: boolean;
  embeddingBaseUrl: string;
  embeddingApiKey: string;
  embeddingModel: string;
  embeddingWeight: number;
  rsiEnabled: boolean;
  rsiMode: string;
  rsiProposalsPerTick: number;
  rsiMaxVariants: number;
  rsiNoveltyThreshold: number;
  rsiProvider: string;
  rsiIslands: number;
  rsiRequireImprovement: boolean;
  rsiHeldoutRatio: number;
  rsiMigrationInterval: number;
  /** v2.4：code 变体真实执行评估（Shadow Workspace）。 */
  rsiExecEnabled: boolean;
  rsiExecCommand: string;
  rsiExecArgs: string[];
  rsiExecExtensions: string[];
  rsiExecTimeoutMs: number;
  /** v2.4.2：每日 LLM 预算（USD，0 = 不限制）。 */
  dailyBudgetUsd: number;
  /** v2.4.2：每日最大 LLM 调用次数（0 = 不限制）。 */
  dailyMaxCalls: number;
}
/** Model guidance that keeps evolution features behind natural-language use. */
export const EVOLUTION_USAGE_GUIDANCE = [
  "## Self-evolution assistant",
  "Use project memory without asking the user for tool names, record IDs, evidence_refs, or hashes.",
  "When the user asks you to remember a project rule, correction, or reusable discovery, inspect the supporting workspace file, calculate the required evidence hash, and record it with evolution_record.",
  "Use evolution_search when recalled context is insufficient. Promote only clusters of at least three consistent, reusable facts. Never persist casual conversation or claims without workspace evidence.",
  "A line ending `[STALE: evidence changed|missing]` means the cited file changed after the fact was recorded — re-read the file before relying on it, and correct the fact with evolution_record + supersedes_fact_id.",
].join("\n");

export function apply(
  ctx: Context,
  rawConfig: Partial<SelfEvolutionConfig> = {},
): void {
  const config = Config(rawConfig as never) as SelfEvolutionConfig;

  // #8 · storageDomain seam — when the host provides `ctx.storageDomain`
  // (a domain facility with `.set`), audit events are mirrored into it so
  // cross-session visibility works. File backend remains authoritative.
  const storageDomain = ctx.get("storageDomain") as
    | { set(key: string, value: unknown): Promise<void> | void }
    | undefined;

  // v0.3：可选 SQLite 后端（node:sqlite，零 native 依赖）。默认 file
  // （JSON 文件 + 写入缓存）。两者公有接口一致（SqliteStore 是超集），
  // 下游无感。as unknown as：两个类的私有字段不同，TypeScript 结构化
  // 判定不兼容——但公有方法签名一致，运行时 duck-type 可互换。
  const store = (
    config.storageBackend === "sqlite"
      ? new SqliteStore({
          root: path.join(config.storageRoot, "evolution.db"),
          requireAudit: true,
          storageDomain,
        })
      : new EvolutionStore({
          root: config.storageRoot,
          requireAudit: true,
          storageDomain,
        })
  ) as unknown as EvolutionStore;

  // v2.5.2：跨进程持久化 + 原子预留每日 LLM 预算硬熔断（重启不归零、损坏 Fail-Closed）。
  const persistentBudgetGuard = new PersistentBudgetGuard(config.storageRoot, {
    dailyBudgetUsd: config.dailyBudgetUsd,
    dailyMaxCalls: config.dailyMaxCalls,
  });

  // ─── v2.1 S1 · telemetry file backend（决策 2b 复合模式） ────────────
  // 挂载后接管 sessionTelemetry service：轨迹全量落本地 traces/，
  // feedback/record 双写转发官方 OTLP 端点。与 session-telemetry-otel
  // 互斥（duplicate service → throw），profile patch 必须禁用后者。
  if (config.telemetry) {
    const tracesRoot = config.telemetryTracesRoot !== ""
      ? config.telemetryTracesRoot
      : path.join(config.storageRoot, "traces");
    const backendConfig: FileBackendConfig = {
      ...DEFAULT_FILE_BACKEND_CONFIG,
      tracesRoot,
      ...(config.telemetryFeedbackUrl
        ? { feedbackForward: { otlpUrl: config.telemetryFeedbackUrl } }
        : {}),
    };
    const fileBackend = new EvolutionFileBackend(ctx, backendConfig);
    // 在挂载后立刻安装 capture 侧（live 全量）。
    fileBackend.installCapture();
  }

  const recall = new Recall();
  const stalenessIndex = new StalenessIndex();
  const promoter = new Promoter();
  const skillRegistry = new SkillRegistry();
  const skillsRoot = defaultUserSkillsRoot();
  const gate = new SelfModifyGate(store, {
    protectedGlobs: [
      ...DEFAULT_SELF_MODIFY_CONFIG.protectedGlobs,
      ...config.extraProtectedGlobs,
    ],
    dynamicCordisAvailable: config.enableSelfModify,
  });

  // ─── P2 · 效用闭环接线（v0.3）─────────────────────────────────────
  // 追踪每个会话实际注入过的 skill（id → content，预算截断后），turn/end
  // 摄取 outcome 时按「内容词出现在 agent 输出」细粒度记功。
  const injectedSkillsBySession = new Map<string, Map<string, string>>();
  const outcomeLastRunBySession = new Map<string, number>();
  /**
   * turn/end 全部异步收尾（向量预计算 / outcome 摄取 / 跟随率 / 重评
   * sweep）的 drain 集合——dispose 时统一等待（带宽限）。
   */
  const turnEndOperations = new Set<Promise<unknown>>();
  /**
   * v0.4 跟随率窗：每轮注入的 skill（id → content），turn/end 与 agent
   * 输出做词面比对后**整窗清空**——与 outcome 归因窗（injectedSkillsBy
   * Session，成功摄取才清）语义不同：跟随率要逐窗精度。
   */
  const followWindowBySession = new Map<string, Map<string, string>>();
  /** v0.4 周期性重评 sweep 的 24h 节流（每会话）。 */
  const reevalLastRunBySession = new Map<string, number>();
  const REEVAL_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;
  /**
   * v0.4.1 · 过期快照周期刷新的节流（每会话）。此前快照只在启动时重建：
   * 会话中途编辑被引用文件后，只要 agent 不调 evolution_search，注入里就
   * 永远没有 [STALE] 标注（stalePolicy: exclude 也照注不误）。配合
   * (path, mtimeMs, size) 记忆化，刷新只对未变文件花 stat 代价。
   */
  const staleLastRunBySession = new Map<string, number>();
  const STALE_REFRESH_MIN_INTERVAL_MS = 30_000;
  const OUTCOME_MIN_INTERVAL_MS = 60_000;
  // v0.3 连续失败计数（M-4）：outcome/向量静默失败只 warn 会整周无人知晓，
  // 计数让「持续性故障」在日志里可见（每次都带 x N 后缀）。
  let outcomeFailures = 0;
  let vectorFailures = 0;

  // ─── 混合召回（v0.3）─────────────────────────────────────────────
  // 默认关闭（零网络依赖不变）。配置 OpenAI 兼容 embeddings 端点后启用：
  // 文档向量在启动/写入时后台预计算并持久化；query 向量在 turn/end 后台
  // 预计算 top-K，注入层同步读缓存（向量召回有一轮延迟，可接受）。
  const embedder: Embedder | undefined =
    config.embeddingEnabled && config.embeddingBaseUrl && config.embeddingModel
      ? new OpenAICompatibleEmbedder({
          baseUrl: config.embeddingBaseUrl,
          apiKey: config.embeddingApiKey,
          model: config.embeddingModel,
        })
      : undefined;
  const vectorIndex = new VectorIndex();
  vectorIndex.setEmbedder(embedder);
  const vectorsDir = path.join(config.storageRoot, "vectors");
  const vectorTopBySession = new Map<
    string,
    { seed: string; boost: Map<string, number> }
  >();

  // ─── L1 · storage + recall + injection ───────────────────────────
  const bootPromise: Promise<void> = store.init();
  void bootPromise
    .then(() => reindex(recall, store))
    .then(async () => {
      // v0.3 混合召回：加载持久化向量 + 后台补嵌缺失文档（不阻断启动）。
      await vectorIndex.load(vectorsDir);
      if (embedder) {
        await embedAllDocs(store, vectorIndex, vectorsDir).catch(
          (err: unknown) => {
            // eslint-disable-next-line no-console
            console.warn(`[self-evolution] vector embed failed: ${(err as Error).message}`);
          },
        );
      }
    })
    // P0-2：启动时全量复验证据 sha256（此后由 turn/end 周期刷新保活）。
    // 失败不阻断后续 reconcile。
    .then(() =>
      stalenessIndex.refreshFromStore(store).catch((err: unknown) => {
        // eslint-disable-next-line no-console
        console.warn(`[self-evolution] staleness refresh failed: ${(err as Error).message}`);
      }),
    )
    .then(() => reconcileTombstonedSkillFiles(store, skillsRoot))
    .then(() =>
      // v0.4.3 · audit 维护：合并旧布局（一事件一文件 → 月度归档）+ 按保留
      // 期清理（默认 0 = 永久）。失败只 warn，不影响记忆功能。
      store
        .compactAudit()
        .then((merged) => {
          if (merged > 0) {
            ctx.logger.info(
              `[self-evolution] audit compacted: merged ${merged} legacy event file(s)`,
            );
          }
          return store.pruneAudit(config.auditRetentionDays);
        })
        .then((removed) => {
          if (removed > 0) {
            ctx.logger.info(
              `[self-evolution] audit pruned: removed ${removed} file(s) older than ${config.auditRetentionDays}d`,
            );
          }
        })
        .catch((err: unknown) => {
          // eslint-disable-next-line no-console
          console.warn(`[self-evolution] audit maintenance failed: ${(err as Error).message}`);
        }),
    )
    .catch((err) => {
      // eslint-disable-next-line no-console
      console.warn(`[self-evolution] storage init failed: ${err.message}`);
    });

  ctx.systemPrompt.context({
    name: "evolution:memory",
    order: 90,
    text: ({ agent }: { agent?: Agent }) => {
      if (!agent) return EVOLUTION_USAGE_GUIDANCE;
      const seed = recentContextSeed(agent.session)
        ?? agent.session.header.cwd?.split(/[\\/]/).pop()
        ?? "";
      const memory = buildMemorySection(recall, seed, {
        maxContextTokens: config.maxContextTokens,
        maxFacts: config.maxFactsInjected,
        maxSkills: config.maxSkillsInjected,
        experimentId: workspaceExperimentId(agent),
        relativeFloor: config.recallRelativeFloor,
        ...(config.recallMinScore ? { minScore: config.recallMinScore } : {}),
        stalePolicy: normalizeStalePolicy(config.staleFactPolicy),
        stalenessOf: (factId) => stalenessIndex.get(factId),
        // v0.4：源事实过期传导到 skill（annotate/exclude，见 inject.ts）。
        staleSkillPolicy: normalizeStalePolicy(config.staleSkillPolicy),
        staleSkillOf: (skill) =>
          skillStalenessStatus(
            skill.sourceFactIds,
            (factId) => stalenessIndex.statusOf(factId),
        ),
        onSkillsInjected: (skills) => {
          const key = String(agent.id);
          const set = injectedSkillsBySession.get(key) ?? new Map<string, string>();
          for (const s of skills) set.set(s.skillId, s.content);
          putCapped(injectedSkillsBySession, key, set);
          // v0.4 跟随率窗：每轮独立，turn/end 比对后整窗清空。
          const fw = followWindowBySession.get(key) ?? new Map<string, string>();
          for (const s of skills) fw.set(s.skillId, s.content);
          putCapped(followWindowBySession, key, fw);
        },
        // v0.3 混合召回：turn/end 预计算的向量 top-K（同步读缓存）。
        // 话题切换检测：当前 seed 与缓存 seed 有词面交集才用 boost——
        // 否则丢弃（旧话题的 boost 对新话题是错向加权，不是「延迟」）。
        vectorBoost: (() => {
          const entry = vectorTopBySession.get(String(agent.id));
          if (!entry) return undefined;
          const cur = new Set(tokenize(seed));
          const prev = new Set(tokenize(entry.seed));
          let inter = 0;
          for (const t of cur) if (prev.has(t)) inter += 1;
          return inter > 0 ? entry.boost : undefined;
        })(),
        embeddingWeight: config.embeddingWeight,
      });
      return memory
        ? `${EVOLUTION_USAGE_GUIDANCE}\n\n${memory}`
        : EVOLUTION_USAGE_GUIDANCE;
    },
  });

  // ─── v2.2 RSI 进化循环（默认关闭）──────────────────────────────────
  // 架构出处：变异档案 + 多目标保留 + 真 MAP-Elites/岛迁移借 OpenEvolve；
  // 两段式诊断与动态门槛借 DGM；rejection sampling / FIX 模式借
  // ShinkaEvolve；沙箱隔离、写前账本与隔离区借 clowder-ai。
  const rsiSandbox = new SandboxRunner();
  /**
   * v2.4 真实执行评估器（默认关闭）：把 code 变体放进一次性影子工作区里
   * 跑项目声明的验证命令，用退出码/测试通过率给客观分，与父代同流程对比。
   * 未配置命令时返回 null，评估器自动回退 LLM/检索判分。
   */
  const rsiExecSpec =
    config.rsiExecEnabled && config.rsiExecCommand.trim()
      ? {
          command: config.rsiExecCommand.trim(),
          args: [...config.rsiExecArgs],
          timeoutMs: config.rsiExecTimeoutMs,
        }
      : null;
  const rsiExecutor = rsiExecSpec
    ? new WorkspaceExecutor(rsiSandbox, {
        commands: Object.fromEntries(
          config.rsiExecExtensions.map((ext) => [
            ext.startsWith(".") ? ext.toLowerCase() : `.${ext.toLowerCase()}`,
            rsiExecSpec,
          ]),
        ),
        ...(config.rsiExecExtensions.length === 0 ? { defaultCommand: rsiExecSpec } : {}),
      })
    : null;
  const rsiController = new AbortController();
  let rsiLoop: RSILoop | undefined;
  if (config.rsiEnabled) {
    // v2.4.2 F-01：启动期显式失败——SQLite 后端缺 RSI 方法时不再在 tick 里
    // 抛 TypeError，而是给出可操作的配置提示（file 后端始终通过）。
    assertRsiStoreSupported(store as unknown as Record<string, unknown>);
    const rsiSubagents = ctx.get("subagents");
    // 任务集惰性缓存（按 experimentId 分键）：per-scope 优先
    // `<root>/eval/<experimentId>/tasks.v1.jsonl`，缺失才回退全局文件。
    // v2.4.2 F-10：走共享 loadScopedEvalTasks（修复 Windows 下冒号 scope
    // 路径无效导致的静默回退全局）。
    const rsiTasksCache = new Map<string, Promise<EvalTask[]>>();
    const loadRsiTasks = (experimentId?: string): Promise<EvalTask[]> => {
      const key = experimentId ?? "";
      let p = rsiTasksCache.get(key);
      if (!p) {
        p = loadScopedEvalTasks(config.storageRoot, experimentId).catch((err: unknown) => {
          ctx.logger.warn(`[self-evolution] rsi task load failed: ${(err as Error).message}`);
          return [] as EvalTask[];
        });
        rsiTasksCache.set(key, p);
      }
      return p;
    };
    const skillsSeam = ctx.get("skills") as
      | {
          register(registration: {
            name: string;
            description: string;
            content: string;
            invocation?: { modelInvocable: boolean; userInvocable: boolean };
          }): () => void;
        }
      | undefined;
    const rsiMode =
      config.rsiMode === "skill-only" || config.rsiMode === "supervised"
        ? config.rsiMode
        : "observe";
    rsiLoop = new RSILoop({
      store,
      recall,
      sandbox: rsiSandbox,
      evaluator: new CascadeEvaluator(
        {
          // 全量竞争池（**按实验作用域过滤**，修复 v2.3 跨工作区 skill 污染）：
          // 同一工作区的 facts + 在线 skills（同名替换为候选）参与竞争。
          buildIndex: async (overrides, experimentId) => {
            const [facts, skills] = await Promise.all([
              store.listFacts({
                limit: 0,
                ...(experimentId ? { experimentId } : {}),
              }),
              store.listSkills({
                limit: 0,
                ...(experimentId ? { experimentId } : {}),
              }),
            ]);
            const overrideMap = new Map(overrides.map((o) => [o.name, o.content]));
            const merged = skills.map((s) =>
              overrideMap.has(s.name)
                ? { ...s, content: overrideMap.get(s.name)!, evalStatus: "verified" as const }
                : s,
            );
            const known = new Set(skills.map((s) => s.name));
            for (const o of overrides) {
              if (known.has(o.name)) continue;
              merged.push({
                skillId: `rsi-eval-${o.name}`,
                name: o.name,
                description: "",
                content: o.content,
                invocation: { modelInvocable: true, userInvocable: false },
                sourceFactIds: [],
                schemaVersion: "evolution.skill.v1alpha1",
                contentHash: "",
                source: "rsi-eval-override",
                createdAt: new Date(0).toISOString(),
                evidenceRefs: [],
                hardConstraints: [],
                evalStatus: "verified",
                utility: { ewma: 0, samples: 0, lastUpdatedAt: new Date(0).toISOString() },
                followMisses: 0,
              });
            }
            const r = new Recall();
            r.index(facts, merged);
            return r;
          },
          sandbox: rsiSandbox,
          tasks: loadRsiTasks,
        },
        {
          requireImprovement: config.rsiRequireImprovement,
          regressionTolerance: 0,
          smokeCheck: true,
          heldoutRatio: config.rsiHeldoutRatio,
        },
      ),
      config: {
        mode: rsiMode,
        maxVariants: config.rsiMaxVariants,
        islands: config.rsiIslands,
        proposalsPerTick: config.rsiProposalsPerTick,
        requireImprovement: config.rsiRequireImprovement,
        noveltyThreshold: config.rsiNoveltyThreshold,
        provider: config.rsiProvider,
        migrationInterval: config.rsiMigrationInterval,
      },
      ...(rsiSubagents ? { subagents: rsiSubagents } : {}),
      ...(rsiExecutor ? { codeEval: { run: (input: Parameters<WorkspaceExecutor["run"]>[0]) => rsiExecutor.run(input) } } : {}),
      persistentBudgetGuard,
      signal: rsiController.signal,
      judgeFactory: (agent) =>
        agent && rsiSubagents
          ? (query, guidance) =>
              judgeSkillUsefulness(
                {
                  subagents: rsiSubagents as unknown as JudgeSeam["subagents"],
                  parent: agent,
                  signal: rsiController.signal,
                },
                query,
                guidance,
              )
          : undefined,
      onApplySkill: async (name, _content, experimentId) => {
        // 写回通道：store 记录是权威（loop 已 updateSkillContent）。
        // 这里先 dispose 旧 runtime 注册（防重名泄漏），再注册新版 + 覆盖 SKILL.md。
        // 按 experimentId 定位同名 skill（防跨工作区同名 skill 误写）。
        const all = await store.listSkills({
          limit: 0,
          ...(experimentId ? { experimentId } : {}),
        });
        const skill = all.find((s) => s.name === name);
        if (!skill) return false;
        await skillRegistry.retire(skill.skillId, skill.name);
        let applied = false;
        if (skillsSeam) {
          try {
            const dispose = skillsSeam.register({
              name: skill.name,
              description: skill.description,
              content: skill.content,
              invocation: { modelInvocable: true, userInvocable: false },
            });
            skillRegistry.track(skill.skillId, {
              name: skill.name,
              ...(typeof dispose === "function" ? { dispose } : {}),
            });
            applied = true;
          } catch {
            // 宿主侧拒绝不阻断磁盘通道，但记录日志。
            ctx.logger.warn(`[self-evolution] rsi runtime re-register failed for ${name}`);
          }
        }
        try {
          const md = skill.content.trimStart().startsWith("---")
            ? skill.content
            : renderSkillMarkdown({
                name: skill.name,
                description: skill.description,
                content: skill.content,
                invocation: skill.invocation,
                sourceFactIds: skill.sourceFactIds,
                evidenceRefs: skill.evidenceRefs,
              });
          await writeSkillMarkdown(skillsRoot, skill.name, md);
          applied = true;
        } catch (err) {
          ctx.logger.warn(`[self-evolution] rsi SKILL.md write failed for ${name}: ${(err as Error).message}`);
        }
        return applied;
      },
      onAfterApply: async (name, agent) => {
        // 写回/回滚后刷新召回索引；若 evalStatus 被重置为 pending-eval，
        // 自动入队 G2 复评，形成「RSI 写回 → G2 复验 → 可见性收敛」闭环。
        const skills = await store.listSkills({ limit: 0 });
        const updated = skills.find((s) => s.name === name);
        if (!updated) return;        const [facts, allSkills] = await Promise.all([
          store.listFacts({ limit: 0 }),
          store.listSkills({ limit: 0 }),
        ]);
        recall.index(facts, allSkills);
        await stalenessIndex.refreshFromStore(store);
        if ((updated.evalStatus ?? "verified") === "pending-eval") {
          enqueueG2Eval(ctx, store, recall, skillRegistry, skillsRoot, updated.skillId, config, agent, vectorIndex);
        }
      },
    });
  }

  // ─── tools ─────────────────────────────────────────────────────────
  const tools = ctx.get("tools") as { register: (d: unknown) => () => void };
  registerTools(
    { register: (definition) => tools.register(definition) },
    {
      store,
      recall,
      gate,
      // v0.4.1：默认不注册 self_modify 工具（guard 恒 deny，白占 token）。
      enableSelfModify: config.enableSelfModify,
      staleness: stalenessIndex,
      // v0.3 混合召回：写入后后台补嵌向量。
      vectorIndex,
      // v0.4.2：写入补嵌后落盘，重启免重嵌。
      vectorsDir,
      defaultExperimentId: config.defaultExperimentId,
      // v2.1 S3 · E2：SKILL.md 落盘到 ~/.dsh/skills（user-dsh root 直下）。
      skillFilesRoot: skillsRoot,
      // v2.1 S3 · P+：promote 产出策略模板（情境→动作→依据→反例）。
      promoterDraft: (facts) => promoter.draftStrategyTemplate(facts),
      // G2 tombstone 闭环：撤销 runtime 注册 + 删除落盘 SKILL.md。
      skillRegistry,
      // v2.1 S3 · G2 异步评测入队。
      enqueueG2Eval: (skillId, agent) =>
        enqueueG2Eval(ctx, store, recall, skillRegistry, skillsRoot, skillId, config, agent, vectorIndex),
      // v2.2 RSI：未启用时不注册（省每轮工具 schema token）。
      ...(rsiLoop ? { rsiLoop, sandbox: rsiSandbox } : {}),
    },
  );

  // ─── /evolution command ────────────────────────────────────────────
  // `ctx.commands.register` shape is owned by @deepseek-ai/dsh-commands;
  // we duck-type so this plugin can be loaded even before the package is
  // installed in the host (e.g. early development environments).
  ctx.commands.register({
    name: "evolution",
    description: commandHelpText,
    input: { hint: "show|list|review|forget|rsi|archive|help" },
    handler: async (invocation: CommandInvocation) => {
      const result = await dispatchCommand(
        {
          store,
          promoter,
          defaultExperimentId: invocation.agent
            ? workspaceExperimentId(invocation.agent)
            : config.defaultExperimentId,
          ...(rsiLoop
            ? {
                rsiLoop,
                rsiSession: {
                  ...(invocation.agent ? { agent: invocation.agent } : {}),
                  ...(invocation.agent
                    ? { experimentId: workspaceExperimentId(invocation.agent) }
                    : {}),
                  ...(invocation.agent?.session.header.cwd
                    ? { workspaceRoot: invocation.agent.session.header.cwd }
                    : {}),
                },
              }
            : {}),
        } satisfies CommandDeps,
        invocation.rawInput,
      );
      return result;
    },
  });

  // ─── L3 · reflector — turn/end listener + in-process subagent ──────
  // Uses `ctx.subagents.start({ provider: 'spawn-in-process', depthLimit: 1,
  // toolFilter: { allow: ['evolution_*'] } })` when the seam is present,
  // falling back to the synchronous `onReflect` (test hook) otherwise.
  const subagents = ctx.get("subagents");

  const reflectors = new Map<string, Reflector>();
  const reflectionOperations = new Set<Promise<boolean>>();
  const activeReflectionBySession = new Map<string, Promise<boolean>>();
  const reflectionControllers = new Set<AbortController>();
  const createReflector = (): Reflector => new Reflector({
    store,
    recall,
    log: (msg) => {
      // eslint-disable-next-line no-console
      console.warn(msg);
    },
    onReflect: async () => {
      // Synchronous fallback used when no ctx.subagents seam exists and by
      // unit tests. In production the subagent path (onTurn) does the work.
      return [];
    },
  }, {
    turnInterval: config.reflectEvery,
    provider: config.reflectionProvider,
    toolNames: ["evolution_record", "evolution_search"],
  });

  // Hook turn/end: every `reflectEvery` turns, run a reflection pass.
  // The DSH `session/event` listener signature is `(session, event)`;
  // we ignore the session and react to `event.type === 'turn/end'`.
  const onSessionEvent = (session: Session, event: SessionEvent): void => {
    if (event.type === "turn/end" && session.header.parentSession === undefined) {
      const agent = ctx.agents.get(session.id);
      if (!agent) return;
      const key = String(session.id);

      // ─── v0.4.1 · 过期快照周期刷新（节流 30s/会话）─────────────────
      // 记忆化后未变文件只 stat；变更/删除的文件重算哈希并更新快照，
      // 下一轮注入的 [STALE] 标注 / exclude 过滤立即生效。
      {
        const now = Date.now();
        const last = staleLastRunBySession.get(key) ?? 0;
        if (now - last >= STALE_REFRESH_MIN_INTERVAL_MS) {
          putCapped(staleLastRunBySession, key, now);
          const op = stalenessIndex
            .refreshFromStore(store)
            .catch((err: unknown) => {
              // eslint-disable-next-line no-console
              console.warn(
                `[self-evolution] staleness refresh failed: ${(err as Error).message}`,
              );
            });
          turnEndOperations.add(op);
          void op.finally(() => turnEndOperations.delete(op));
        }
      }

      // ─── 混合召回（v0.3）：预计算本会话 seed 的向量 top-K ──────────
      // 注入层是同步的，query 向量化在此后台完成后写入缓存，下一轮注入
      // 同步读取（一轮延迟，对记忆召回可接受）。种子为空/纯琐碎时清空
      // 缓存——旧 boost 对新话题是错向加权，不能无限期滞留。
      if (embedder) {
        const seed = recentContextSeed(agent.session) ?? "";
        if (!seed.trim()) {
          vectorTopBySession.delete(key);
        } else {
          const vecOp = (async () => {
            const qv = await embedder.embed(seed);
            const top = vectorIndex.searchWithVector(qv, 20);
            putCapped(vectorTopBySession, key, {
              seed,
              boost: new Map(top.map((h) => [h.id, h.score])),
            });
            vectorFailures = 0;
          })().catch((err: unknown) => {
            vectorFailures += 1;
            // eslint-disable-next-line no-console
            console.warn(
              `[self-evolution] vector search failed (x${vectorFailures} consecutive): ${(err as Error).message}`,
            );
          });
          turnEndOperations.add(vecOp);
          void vecOp.finally(() => turnEndOperations.delete(vecOp));
        }
      }

      // ─── v0.4 弱 skill 通路·跟随率：注入后输出不体现 → 连续计数 ────
      // 每轮独立窗：注入的 skill 在本轮 agent 输出中出现 ≥2 个内容词 =
      // 「遵循」（计数归零）；否则 +1。连续 followRetireMisses 窗未遵循
      // → 淘汰（与效用/G2 同一套 tombstone 三通道闭环）。输出为空的轮
      // 不计数（无法判定遵循与否）。
      if (config.followRetireMisses > 0) {
        const window = followWindowBySession.get(key);
        followWindowBySession.delete(key);
        if (window?.size) {
          const text = recentAssistantText(session, 5);
          if (text.trim()) {
            const op = (async () => {
              const credited = new Set(
                selectCreditedSkills(
                  [...window].map(([skillId, content]) => ({ skillId, content })),
                  text,
                  2,
                ),
              );
              for (const [skillId] of window) {
                const updated = await store.recordSkillFollow(
                  skillId,
                  credited.has(skillId),
                );
                const misses = updated.followMisses ?? 0;
                if (credited.has(skillId) || misses < config.followRetireMisses) {
                  continue;
                }
                const reason = `no follow-through in ${misses} consecutive injected windows`;
                await store.retireSkill(skillId, reason);
                vectorIndex.remove(skillId);
                await skillRegistry.retire(skillId, updated.name, skillsRoot);
                ctx.logger.info(
                  `[self-evolution] follow-through retire: ${updated.name} (${reason})`,
                );
              }
            })().catch((err: unknown) => {
              // eslint-disable-next-line no-console
              console.warn(
                `[self-evolution] follow tracking failed: ${(err as Error).message}`,
              );
            });
            turnEndOperations.add(op);
            void op.finally(() => turnEndOperations.delete(op));
          }
        }
      }

      // ─── v0.4 弱 skill 通路·周期性重评：verified 到期重走 G2 判分 ──
      // evaluatedAt（旧数据兜底 createdAt）超过 reevalIntervalDays 的
      // verified skill → reopen 为 pending-eval → 既有 G2 全链路重评
      // （判分 → verified/tombstoned → 三通道清理 + 召回增量更新）。
      // 无 LLM 判分接缝（subagents/agent）时跳过——检索评分回退是自证
      // 循环，对重评不可靠，宁可不评。24h 节流 + 每轮上限限 LLM 开销。
      if (config.reevalIntervalDays > 0 && subagents && agent) {
        const now = Date.now();
        const last = reevalLastRunBySession.get(key) ?? 0;
        if (now - last >= REEVAL_SWEEP_INTERVAL_MS) {
          putCapped(reevalLastRunBySession, key, now);
          const op = (async () => {
            const cutoff = new Date(
              now - config.reevalIntervalDays * 86_400_000,
            ).toISOString();
            const due = selectDueForReeval(
              await store.listSkills({ limit: 0 }),
              cutoff,
              config.reevalMaxPerSweep,
            );
            for (const s of due) {
              await store.reopenSkillEval(
                s.skillId,
                `periodic re-eval (interval ${config.reevalIntervalDays}d)`,
              );
              enqueueG2Eval(
                ctx,
                store,
                recall,
                skillRegistry,
                skillsRoot,
                s.skillId,
                config,
                agent,
                vectorIndex,
              );
            }
            if (due.length > 0) {
              ctx.logger.info(
                `[self-evolution] re-eval sweep: reopened ${due.length} skill(s) for G2 judging`,
              );
            }
          })().catch((err: unknown) => {
            // eslint-disable-next-line no-console
            console.warn(
              `[self-evolution] re-eval sweep failed: ${(err as Error).message}`,
            );
          });
          turnEndOperations.add(op);
          void op.finally(() => turnEndOperations.delete(op));
        }
      }

      // ─── P2 效用闭环（v0.3）：turn/end 摄取工作区 outcome ──────────
      // 节流（60s/会话）防频繁扫盘；记功给本窗口注入过的 skill（按内容词
      // 出现在 agent 输出中细粒度归因，minOverlapTerms=2 降低单 token
      // 巧合误记功）；摄取后清空窗口——下一窗只记功新注入的 skill。
      // 触发 EWMA 更新与低效用淘汰（tombstone + 三通道清理 + 向量清理）。
      if (config.outcomeWatch.length > 0) {
        const now = Date.now();
        const last = outcomeLastRunBySession.get(key) ?? 0;
        if (now - last >= OUTCOME_MIN_INTERVAL_MS) {
          const cwd = agent.session.header.cwd;
          // cwd 缺失不占节流槽位（否则每个 turn/end 空耗一次 60s 窗口）。
          if (cwd) {
            putCapped(outcomeLastRunBySession, key, now);
            const credited = selectCreditedSkills(
              [...(injectedSkillsBySession.get(key) ?? [])].map(
                ([skillId, content]) => ({ skillId, content }),
              ),
              recentAssistantText(session, 5),
              2,
            );
            const op = ingestWorkspaceOutcomes({
              cwd,
              store,
              rules: config.outcomeWatch.map((r) => ({
                ...r,
                direction:
                  r.direction === "minimize"
                    ? ("minimize" as const)
                    : ("maximize" as const),
              })),
              creditedSkillIds: credited,
              experimentId: workspaceExperimentId(agent),
              source: `agent:${cwd}`,
              alpha: config.outcomeAlpha,
              retireThreshold: config.outcomeRetireThreshold,
              minSamples: config.outcomeMinSamples,
              stateFile: path.join(config.storageRoot, "outcomes", "seen.json"),
              maxScanFiles: config.outcomeMaxScanFiles,
            })
              .then(async (res) => {
                outcomeFailures = 0;
                for (const u of res.utilityUpdates) {
                  if (!u.retired) continue;
                  ctx.logger.info(
                    `[self-evolution] outcome-based retire: ${u.skill.name} (ewma=${u.utility.ewma.toFixed(2)})`,
                  );
                  // 同步清理向量（与 G2 tombstone 的三通道闭环同口径）。
                  vectorIndex.remove(u.skill.skillId);
                  await skillRegistry.retire(
                    u.skill.skillId,
                    u.skill.name,
                    skillsRoot,
                  );
                }
                // 滑动窗口：清空本窗注入记录，下一窗只记功新注入的 skill。
                injectedSkillsBySession.delete(key);
              })
              .catch((err: unknown) => {
                outcomeFailures += 1;
                // L-1：失败回滚节流槽位——瞬时 I/O 错误不该再罚等 60s 才重试。
                outcomeLastRunBySession.delete(key);
                // eslint-disable-next-line no-console
                console.warn(
                  `[self-evolution] outcome ingest failed (x${outcomeFailures} consecutive): ${(err as Error).message}`,
                );
              });
            turnEndOperations.add(op);
            void op.finally(() => turnEndOperations.delete(op));
          }
        }
      }

      if (activeReflectionBySession.has(key)) return;
      const reflector = reflectors.get(key) ?? createReflector();
      putCapped(reflectors, key, reflector);
      const controller = new AbortController();
      reflectionControllers.add(controller);
      let reflectionInputTokens = 0;
      // v2.5.2：反思走跨进程原子预留（tryReserve → commitUsage / release），并采用 CJK 感知 token 估算
      const operation = (async (): Promise<boolean> => {
        const gate = await guardAutonomousLlmCall(persistentBudgetGuard, "reflector", 0.002);
        if (!gate.check.allowed) {
          ctx.logger.warn(
            `[self-evolution] reflection skipped: ${gate.check.reason ?? "daily LLM budget exhausted"}`,
          );
          return false;
        }
        try {
          const didReflect = await reflector.onTurn({
            subagents,
            parent: agent,
            signal: controller.signal,
            experimentId: workspaceExperimentId(agent),
            // v0.4.2 惰性：只在反思触发的轮次构建 transcript（默认 10 轮一次）。
            transcript: () => {
              const transcript = recentTranscript(session, config.reflectEvery);
              reflectionInputTokens = estimateTextTokens(transcript);
              return transcript;
            },
          });
          if (didReflect) {
            await gate.commitUsage({ inputTokens: reflectionInputTokens, outputTokens: 1024 });
          } else {
            await gate.release();
          }
          return didReflect;
        } catch (err) {
          await gate.release();
          throw err;
        }
      })();
      reflectionOperations.add(operation);
      putCapped(activeReflectionBySession, key, operation);
      void operation.catch((err) => {
        // eslint-disable-next-line no-console
        console.warn(`[self-evolution] onTurn failed: ${(err as Error).message}`);
      }).finally(() => {
        reflectionOperations.delete(operation);
        reflectionControllers.delete(controller);
        if (activeReflectionBySession.get(key) === operation) {
          activeReflectionBySession.delete(key);
        }
      });
    }
  };

  ctx.effect(function* () {
    yield async () => {
      rsiController.abort(new Error("self-evolution plugin disposed"));
      for (const controller of [...reflectionControllers, ...g2Controllers]) {
        controller.abort(new Error("self-evolution plugin disposed"));
      }
      // L-3：allSettled 理论挂起兜底——abort 后绝大多数 operation 会立刻
      // reject，但某个游离 promise 永不 settle 时不能拖死 DSH 卸载/重载。
      await Promise.race([
        Promise.allSettled([
          ...reflectionOperations,
          ...turnEndOperations,
          ...g2Operations,
        ]),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, DISPOSE_DRAIN_GRACE_MS);
          // 不让 timer 挂住进程退出。
          (timer as { unref?: () => void }).unref?.();
        }),
      ]);
    };
    yield ctx.on("session/event", onSessionEvent);
  }, "self-evolution reflection + outcome + g2 lifecycle");

  return undefined;
}

/** 配置值容错：非法字符串回退 annotate（与默认一致）。 */
function normalizeStalePolicy(
  value: string,
): NonNullable<InjectConfig["stalePolicy"]> {
  return value === "exclude" || value === "keep" ? value : "annotate";
}

function recentTranscript(session: Session, turns: number): string {
  const events = session.snapshotEvents();
  let start = events.length;
  let remaining = turns;
  while (start > 0 && remaining > 0) {
    start -= 1;
    if (events[start]?.type === "turn/end") remaining -= 1;
  }
  return events.slice(start).flatMap((event) => {
    if (event.type === "user/message") {
      return event.data.content
        .filter((block): block is { type: "text"; text: string } => block.type === "text")
        .map((block) => `user[seq=${event.seq}]: ${block.text}`);
    }
    if (event.type === "assistant/message") {
      return event.data.message.content
        .filter((block): block is { type: "text"; text: string } => block.type === "text")
        .map((block) => `assistant[seq=${event.seq}]: ${block.text}`);
    }
    return [];
  }).join("\n").slice(-12_000);
}

/**
 * 近期 agent 输出（assistant-only，v0.3 效用归因用）：skill 是否「被用上」
 * 的判定依据是 agent 的回答里是否出现 skill 的内容词——用户提问不算。
 */
function recentAssistantText(session: Session, turns: number): string {
  const events = session.snapshotEvents();
  let start = events.length;
  let remaining = turns;
  while (start > 0 && remaining > 0) {
    start -= 1;
    if (events[start]?.type === "turn/end") remaining -= 1;
  }
  return events.slice(start).flatMap((event) => {
    if (event.type !== "assistant/message") return [];
    return event.data.message.content
      .filter((block): block is { type: "text"; text: string } => block.type === "text")
      .map((block) => block.text);
  }).join("\n").slice(-12_000);
}

async function reindex(recall: Recall, store: EvolutionStore): Promise<void> {
  // limit: 0 — full corpus; the list* defaults silently truncated the index.
  const [facts, skills] = await Promise.all([
    store.listFacts({ limit: 0 }),
    store.listSkills({ limit: 0 }),
  ]);
  recall.index(facts, skills);
}

/** 补嵌并发上限——远低于端点限流阈值，又比纯串行快一个数量级。 */
const EMBED_CONCURRENCY = 4;

/** 为缺失向量的 facts/skills 补嵌（v0.3 混合召回，启动/批量路径）。 */
async function embedAllDocs(
  store: EvolutionStore,
  vectorIndex: VectorIndex,
  vectorsDir: string,
): Promise<void> {
  const [facts, skills] = await Promise.all([
    store.listFacts({ limit: 0 }),
    store.listSkills({ limit: 0 }),
  ]);
  // 单文档隔离：一个 429/超时不能让整轮嵌入报废（否则混合召回整体静默
  // 降级到 BM25 直到下次重启）；失败文档下次启动自然补嵌。
  const jobs: Array<() => Promise<void>> = [
    ...facts.map((f) => async () => {
      try {
        await vectorIndex.embedDoc(
          f.factId,
          `${f.subject} ${f.statement}`,
          f.contentHash,
        );
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn(`[self-evolution] embed failed for fact ${f.factId}: ${(err as Error).message}`);
      }
    }),
    ...skills.map((s) => async () => {
      try {
        await vectorIndex.embedDoc(
          s.skillId,
          `${s.name} ${s.description} ${s.content}`,
          s.contentHash,
        );
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn(`[self-evolution] embed failed for skill ${s.skillId}: ${(err as Error).message}`);
      }
    }),
  ];
  // 有界并发：纯串行在大库上要数十分钟，无界并发会被端点 429 整批打回。
  let cursor = 0;
  await Promise.all(
    Array.from(
      { length: Math.min(EMBED_CONCURRENCY, jobs.length) },
      async () => {
        while (cursor < jobs.length) {
          const job = jobs[cursor];
          cursor += 1;
          if (job) await job();
        }
      },
    ),
  );
  // 失败也 persist 已完成的部分（内存向量进程内有效，但持久化防重启重算）。
  await vectorIndex.persist(vectorsDir);
}

/**
 * Boot-time self-healing: remove persisted SKILL.md directories for skills
 * that are already tombstoned in the store. Earlier versions wrote the file
 * at promote time but never removed it on tombstone, so the skill-filesystem
 * kept reloading rejected skills as plain user skills across restarts.
 */
async function reconcileTombstonedSkillFiles(
  store: EvolutionStore,
  skillsRoot: string,
): Promise<void> {
  const registry = new SkillRegistry();
  const skills = await store.listSkills({ limit: 0 });
  for (const skill of skills) {
    // v0.4.1：pending-eval 也清理——旧版本（及任何在 promote 时落盘的
    // 路径）会把未评测的 skill 写到磁盘，重启后被 skill-filesystem 当
    // user skill 复活。磁盘通道只允许 verified。
    if (skill.evalStatus !== "tombstoned" && skill.evalStatus !== "pending-eval") continue;
    const removed = await registry.retire(skill.skillId, skill.name, skillsRoot);
    if (removed) {
      // eslint-disable-next-line no-console
      console.warn(
        `[self-evolution] removed persisted SKILL.md for tombstoned skill ${skill.name}`,
      );
    }
  }
}

/**
 * v2.1 S3 · G2 异步评测入队。setImmediate 不阻塞 promote 响应；
 * 评测在后台跑，失败/异常一律 log（kill-switch 依据 audit 完成事件
 * 发现静默失败）。
 *
 * v0.2.1：评测任务装配改为 探针（从 skill.sourceFactIds 自动生成）+
 * per-scope 评测文件 + 全局评测文件 三层合并。旧逻辑只在全局任务文件
 * 存在且有任务时才评测，而全局文件内容是元问题（关于自进化系统自身），
 * 域 skill 必然全 miss 被误杀（早期工作区大量 skill 因此 tombstone）。
 */
function enqueueG2Eval(
  ctx: Context,
  store: EvolutionStore,
  recall: Recall,
  skillRegistry: SkillRegistry,
  skillsRoot: string,
  skillId: string,
  config: SelfEvolutionConfig,
  /** promote 时的 agent——作为 LLM 判分 subagent 的父会话。 */
  agent?: Agent,
  /** v0.3 混合召回：淘汰 skill 时同步清理其向量。 */
  vectorIndex?: VectorIndex,
): void {
  setImmediate(() => {
    void (async () => {
      const skill = await store.getSkill(skillId);
      if (!skill) return;
      const controller = new AbortController();
      g2Controllers.add(controller);
      let provider: ((sid: string) => Promise<EvalResult[]>) | undefined;
      // v0.3 效度修复：有 subagent 接缝 + promote agent 时，用 LLM 判分
      // skill 内容对任务的真实效用，替代「BM25 检索排名」这一自证循环
      // （措辞匹配但空洞的 skill 不再能靠检索排名通过评测）。
      const subagents = ctx.get("subagents") as
        | {
            start(
              provider: string,
              opts: {
                label: string;
                prompt: Array<{ type: "text"; text: string }>;
                parent: unknown;
                signal: AbortSignal;
                maxDepth: number;
                toolFilter?: { allow: string[] };
              },
            ): Promise<{
              result: Promise<{
                output: Array<{ type: string; text?: string }>;
                stopReason: string;
              }>;
              dispose: () => Promise<void> | void;
            }>;
          }
        | undefined;
      const judge =
        subagents && agent
          ? (query: string, guidance: string) =>
              judgeSkillUsefulness(
                { subagents, parent: agent, signal: controller.signal },
                query,
                guidance,
              )
          : undefined;
      try {
        if (skill.sourceFactIds.length > 0) {
          const scopeId = skill.experimentId ?? config.defaultExperimentId;
          // 文件任务：per-scope 优先；全局文件只用于 default scope——它
          // 的内容是元问题（关于自进化系统自身），对域 skill 是跨域噪声
          // （v0.2.1：此前领域 skill 被判大面积回归的主因之一）。
          // v2.5.2: 统一走 loadScopedEvalTasks（修复 Windows 冒号 scope 路径在 G2 评测中失效）
          const scopedTasks = await loadScopedEvalTasks(config.storageRoot, scopeId);
          const globalTasks: EvalTask[] = [];
          provider = async (sid) => {
            const [facts, skillsAll] = await Promise.all([
              store.listFacts({ limit: 0 }),
              store.listSkills({ limit: 0 }),
            ]);
            const target = skillsAll.find((s) => s.skillId === sid);
            if (!target) return [];
            // 探针：skill 必须在由自己源事实 subject 构成的「本职主题」query 上
            // 可召回且优于替代 skill，否则没有注入价值。
            const probes = buildProbeTasks(
              target,
              facts.filter((f) => target.sourceFactIds.includes(f.factId)),
            );
            const tasks = dedupeTasks(
              interleaveTasks(probes, [...scopedTasks, ...globalTasks]),
            );
            const makeIndex = (include: boolean) => {
              const r = new Recall();
              const set = include ? skillsAll : skillsAll.filter((s) => s.skillId !== sid);
              r.index(facts, set);
              return r;
            };
            // LLM 判分优先（效度修复）：读 skill 内容评真实效用，而非检索
            // 排名。判分不可用（subagent 失败/无接缝）→ 回退检索评分。
            if (judge) {
              const llmResults = await evaluateSkillWithJudge(
                target,
                tasks,
                makeIndex,
                judge,
              );
              if (llmResults) return llmResults;
            }
            return evaluateSkillAgainstTasks(target, tasks, makeIndex);
          };
        }
      } catch (err) {
        // 评测集损坏等 → 保持 pending-eval（不静默，warn）
        ctx.logger.warn(
          `[self-evolution] G2 eval skipped for ${skillId}: ${(err as Error).message}`,
        );
      }
      // provider 构造之后的评测执行 + 收尾也纳入 try——provider 内部
      // （listFacts I/O、judge dispose）的 throw 不能逃逸成 unhandled
      // rejection（skill 会永远 pending-eval 且无日志）。
      try {
        const status = await runSkillEval(store, skillId, provider);
        if (status !== "pending-eval") {
          ctx.logger.info(`[self-evolution] G2 eval: ${skillId} → ${status}`);
        }
        if (status === "tombstoned") {
          // 闭环三通道：撤销 runtime 注册 + 删除落盘 SKILL.md，
          // 否则下次启动 skill-filesystem 会把 tombstoned skill 当用户 skill 复活。
          // v0.3：同步清理向量（否则混合召回里留下幽灵向量）。
          vectorIndex?.remove(skillId);
          const retired = await skillRegistry.retire(skillId, skill.name, skillsRoot);
          if (retired) {
            ctx.logger.info(
              `[self-evolution] retired tombstoned skill ${skill.name} (runtime + disk)`,
            );
          }
        }
        if (status !== "pending-eval") {
          // evalStatus 翻转影响召回可见性（isSkillVisible）。v0.3：增量更新
          // 该 skill（addSkill 是 upsert），替代全量 reindex。
          const updated = await store.getSkill(skillId);
          if (updated) recall.addSkill(updated);
          // v0.4.1 · 持久化增强通道只在 verified 时落盘：旧实现在 promote
          // （pending-eval）就写 SKILL.md，DSH 重启后 skill-filesystem 会把
          // 从未通过评测的 skill 当普通 user skill 复活——G2 准入被磁盘
          // 通道绕过。现在 verified 才写，tombstoned 由上方 retire 删。
          if (status === "verified" && updated && skillsRoot) {
            try {
              const file = await writeSkillMarkdown(
                skillsRoot,
                updated.name,
                renderSkillMarkdown({
                  name: updated.name,
                  description: updated.description,
                  content: updated.content,
                  invocation: updated.invocation,
                  sourceFactIds: updated.sourceFactIds,
                  evidenceRefs: updated.evidenceRefs,
                }),
              );
              ctx.logger.info(
                `[self-evolution] persisted verified skill ${updated.name} → ${file.path}`,
              );
            } catch (err) {
              ctx.logger.warn(
                `[self-evolution] SKILL.md write failed (runtime-only): ${(err as Error).message}`,
              );
            }
          }
        }
      } catch (err) {
        ctx.logger.warn(
          `[self-evolution] G2 eval failed for ${skillId}: ${(err as Error).message}`,
        );
      } finally {
        g2Controllers.delete(controller);
      }
    })().catch((err: unknown) => {
      ctx.logger.warn(
        `[self-evolution] G2 eval failed for ${skillId}: ${(err as Error).message}`,
      );
    });
  });
}

export { DOMAIN_VERSION };
export { EvolutionStore } from "./store.js";
export { Recall } from "./recall.js";
export { recentContextSeed, isTrivialUserSeed } from "./recall-seed.js";
export {
  StalenessIndex,
  computeFactStaleness,
  workspaceRootOfFact,
} from "./staleness.js";
export type { StaleStatus, StalenessEntry } from "./staleness.js";
export { Promoter } from "./promoter.js";
export { Reflector } from "./reflector.js";
export { SelfModifyGate } from "./selfmodify.js";
export { workspaceExperimentId } from "./scope.js";
export { buildMemorySection } from "./inject.js";
export type {
  EvolutionFact,
  EvolutionSkill,
  EvolutionModification,
  EvolutionAuditEvent,
  EvidenceRef,
} from "./types.js";
export {
  DEFAULT_HARD_CONSTRAINTS,
  SCHEMA_VERSIONS,
  DOMAIN_VERSION as DOMAIN_VERSION_TYPE,
} from "./types.js";
