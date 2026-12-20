/**
 * dsh-self-evolution — entry point (v2.6.0 · 全量修复 GPT 6.3 Astra 检视意见).
 *
 * 本文件核心收敛：
 * - R17 (P0)：停止按名称递归清理 `~/.dsh/skills/<name>/`，仅清理托管清单匹配的已淘汰单文件；
 * - R15 (P1)：`pending-eval` 候选只写私有暂存区，绝不提前写入 `~/.dsh/skills/<name>/SKILL.md`；
 * - R16 (P1)：G2 评测仅对默认工作区允许回退全局题，非默认工作区不混入全局元题；
 * - R24 (P1)：`onAfterApply` 按精确 `skillId` 定位目标技能并入队 G2 复评；
 * - R03 (P1)：`judgeFactory` 与 G2 判分器接入 `PersistentBudgetGuard` 逐次预留结算；
 * - R06/R11 (P1/P2)：`dispatchCommand` 传入 `recall`/`vectorIndex`，follow/utility 淘汰同步更新 `recall`；
 * - R23 (P2)：`recentTranscript` / `recentAssistantText` 跳过尾部 `turn/end` 后再向前取足完整轮次。
 */
import z from "@deepseek-ai/schemastery";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type { CommandInvocation } from "@deepseek-ai/dsh-commands";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { Session, SessionEvent } from "@deepseek-ai/dsh-session";
import { commandHelpText, dispatchCommand, type CommandDeps } from "./commands.js";
import { buildMemorySection, type InjectConfig } from "./inject.js";
import { renderSkillMarkdown, Promoter } from "./promoter.js";
import { Recall, syncRecallWithStore, tokenize } from "./recall.js";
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
import {
  JudgeScoreCache,
  judgeSkillUsefulnessWithUsage,
  type JudgeSeam,
  type SubagentTokenUsage,
} from "./g2-llm-judge.js";
import type { IEvolutionStore } from "./store-interface.js";
import { ingestWorkspaceOutcomes, selectCreditedSkills } from "./outcomes.js";
import { OpenAICompatibleEmbedder, type Embedder } from "./embedder.js";
import { VectorIndex } from "./vector-index.js";
import { SqliteStore } from "./sqlite-store.js";
import { selectDueForReeval, type EvalResult } from "./g2-eval.js";
import { registerTools } from "./tools.js";
import { DOMAIN_VERSION } from "./types.js";
import { RSILoop, type AfterApplyMeta } from "./rsi/loop.js";
import { CascadeEvaluator } from "./rsi/evaluator.js";
import { SandboxRunner } from "./rsi/sandbox.js";
import { WorkspaceExecutor } from "./rsi/executor.js";
import { assertRsiStoreSupported } from "./rsi/state-scope.js";
import { PersistentBudgetGuard, estimateTextTokens } from "./rsi/budget-ledger.js";
import { guardAutonomousLlmCall } from "./v250-wiring.js";

export const name = "self-evolution";

const g2Controllers = new Set<AbortController>();
const g2Operations = new Set<Promise<unknown>>();
const DISPOSE_DRAIN_GRACE_MS = 5_000;

export const inject = [
  "agents",
  "commands",
  "tools",
  "systemPrompt",
  "skills",
  "sessions",
] as const;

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
  storageRoot: z.string().default(".dsh/evolution"),
  storageBackend: z.string().default("file"),
  _subdir: z.string().default("evolution"),
  reflectEvery: z.number().min(1).max(200).default(10),
  extraProtectedGlobs: z.array(z.string()).default([]),
  enableSelfModify: z.boolean().default(false),
  maxContextTokens: z.number().min(64).max(4000).default(1000),
  maxFactsInjected: z.number().min(1).max(16).default(4),
  maxSkillsInjected: z.number().min(0).max(8).default(2),
  recallMinScore: z.number().min(0).default(0),
  recallRelativeFloor: z.number().min(0).max(1).default(0.35),
  staleFactPolicy: z.string().default("annotate"),
  staleSkillPolicy: z.string().default("annotate"),
  defaultExperimentId: z.string().default("default"),
  reflectionProvider: z.string().default("spawn"),
  telemetry: z.boolean().default(false),
  telemetryTracesRoot: z.string().default(""),
  telemetryFeedbackUrl: z.string().default(""),
  outcomeWatch: z
    .array(
      z.object({
        glob: z.string(),
        metric: z.string(),
        pattern: z.string(),
        direction: z.string().default("maximize"),
      }),
    )
    .default([]),
  outcomeAlpha: z.number().min(0).max(1).default(0.3),
  outcomeRetireThreshold: z.number().default(-2),
  outcomeMinSamples: z.number().min(1).default(3),
  outcomeMaxScanFiles: z.number().min(1).default(500),
  auditRetentionDays: z.number().min(0).max(3650).default(0),
  reevalIntervalDays: z.number().min(0).max(365).default(7),
  reevalMaxPerSweep: z.number().min(1).default(3),
  followRetireMisses: z.number().min(0).default(8),
  embeddingEnabled: z.boolean().default(false),
  embeddingBaseUrl: z.string().default(""),
  embeddingApiKey: z.string().default(""),
  embeddingModel: z.string().default("text-embedding-3-small"),
  embeddingWeight: z.number().min(0).max(1).default(0.3),
  rsiEnabled: z.boolean().default(false),
  rsiMode: z.string().default("observe"),
  rsiProposalsPerTick: z.number().min(1).max(8).default(2),
  rsiMaxVariants: z.number().min(10).default(200),
  rsiNoveltyThreshold: z.number().min(0).max(1).default(0.05),
  rsiProvider: z.string().default("spawn"),
  rsiIslands: z.number().min(1).max(16).default(3),
  rsiRequireImprovement: z.boolean().default(true),
  rsiHeldoutRatio: z.number().min(0).max(0.5).default(0.3),
  rsiMigrationInterval: z.number().min(0).default(10),
  rsiExecEnabled: z.boolean().default(false),
  rsiExecCommand: z.string().default(""),
  rsiExecArgs: z.array(z.string()).default([]),
  rsiExecExtensions: z.array(z.string()).default([]),
  rsiExecTimeoutMs: z.number().min(1000).default(120000),
  dailyBudgetUsd: z.number().min(0).default(0.5),
  dailyMaxCalls: z.number().min(0).default(100),
});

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
  rsiExecEnabled: boolean;
  rsiExecCommand: string;
  rsiExecArgs: string[];
  rsiExecExtensions: string[];
  rsiExecTimeoutMs: number;
  dailyBudgetUsd: number;
  dailyMaxCalls: number;
}

export const EVOLUTION_USAGE_GUIDANCE = [
  "## Self-evolution assistant",
  "Use project memory without asking the user for tool names, record IDs, evidence_refs, or hashes.",
  "When the user asks you to remember a project rule, correction, or reusable discovery, inspect the supporting workspace file, calculate the required evidence hash, and record it with evolution_record.",
  "Use evolution_search when recalled context is insufficient. Promote only clusters of at least three consistent, reusable facts. Never persist casual conversation or claims without workspace evidence.",
  "A line ending `[STALE: evidence changed|missing]` means the cited file changed after the fact was recorded — re-read the file before relying on it, and correct the fact with evolution_record + supersedes_fact_id.",
].join("\n");

/** R03 + v2.7.0：包装单次判分模型调用，支持 LRU 缓存命中免扣费、逐次原子预留与真实 token usage 结算。 */
function makeBudgetedJudge(
  seam: JudgeSeam,
  budgetGuard: PersistentBudgetGuard,
  source: "g2-judge" | "rsi-evaluator",
  cache?: JudgeScoreCache,
): (query: string, guidance: string) => Promise<number | null> {
  return async (query: string, guidance: string): Promise<number | null> => {
    if (cache) {
      const cached = cache.get(query, guidance);
      if (cached !== undefined) return cached;
    }
    const inTokens = estimateTextTokens(query) + estimateTextTokens(guidance.slice(0, 2000)) + 96;
    const estCost = Math.max(0.0001, budgetGuard.estimateCostUsd(inTokens, 16));
    const gate = await guardAutonomousLlmCall(budgetGuard, source, estCost);
    if (!gate.check.allowed) {
      return null;
    }
    try {
      const { score, usage } = await judgeSkillUsefulnessWithUsage(seam, query, guidance);
      await gate.commitUsage(
        usage ?? { inputTokens: inTokens, outputTokens: 16 },
      );
      if (score !== null && cache) cache.set(query, guidance, score);
      return score;
    } catch (err) {
      await gate.commitUsage({ inputTokens: inTokens, outputTokens: 0 });
      throw err;
    }
  };
}

export function apply(
  ctx: Context,
  rawConfig: Partial<SelfEvolutionConfig> = {},
): void {
  const config = Config(rawConfig as never) as SelfEvolutionConfig;

  const storageDomain = ctx.get("storageDomain") as
    | { set(key: string, value: unknown): Promise<void> | void }
    | undefined;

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

  const persistentBudgetGuard = new PersistentBudgetGuard(config.storageRoot, {
    dailyBudgetUsd: config.dailyBudgetUsd,
    dailyMaxCalls: config.dailyMaxCalls,
  });
  const judgeScoreCache = new JudgeScoreCache(512);

  if (config.telemetry) {
    const tracesRoot =
      config.telemetryTracesRoot !== ""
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

  const injectedSkillsBySession = new Map<string, Map<string, string>>();
  const outcomeLastRunBySession = new Map<string, number>();
  const turnEndOperations = new Set<Promise<unknown>>();
  const followWindowBySession = new Map<string, Map<string, string>>();
  const reevalLastRunBySession = new Map<string, number>();
  const REEVAL_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;
  const staleLastRunBySession = new Map<string, number>();
  const STALE_REFRESH_MIN_INTERVAL_MS = 30_000;
  const OUTCOME_MIN_INTERVAL_MS = 60_000;
  let outcomeFailures = 0;
  let vectorFailures = 0;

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
  const vectorTopBySession = new Map<string, { seed: string; boost: Map<string, number> }>();

  // ─── L1 · storage + recall + injection ───────────────────────────
  const bootPromise: Promise<void> = store.init();
  void bootPromise
    .then(() => reindex(recall, store))
    .then(async () => {
      await vectorIndex.load(vectorsDir);
      if (embedder) {
        await embedAllDocs(store, vectorIndex, vectorsDir).catch((err: unknown) => {
          // eslint-disable-next-line no-console
          console.warn(`[self-evolution] vector embed failed: ${(err as Error).message}`);
        });
      }
    })
    .then(() =>
      stalenessIndex.refreshFromStore(store).catch((err: unknown) => {
        // eslint-disable-next-line no-console
        console.warn(`[self-evolution] staleness refresh failed: ${(err as Error).message}`);
      }),
    )
    .then(() => reconcileTombstonedSkillFiles(store, skillsRoot))
    .then(() =>
      store
        .compactAudit()
        .then((merged) => {
          if (merged > 0) {
            ctx.logger.info(`[self-evolution] audit compacted: merged ${merged} legacy event file(s)`);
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
      const seed =
        recentContextSeed(agent.session) ??
        agent.session.header.cwd?.split(/[\\/]/).pop() ??
        "";
      const memory = buildMemorySection(recall, seed, {
        maxContextTokens: config.maxContextTokens,
        maxFacts: config.maxFactsInjected,
        maxSkills: config.maxSkillsInjected,
        experimentId: workspaceExperimentId(agent),
        relativeFloor: config.recallRelativeFloor,
        ...(config.recallMinScore ? { minScore: config.recallMinScore } : {}),
        stalePolicy: normalizeStalePolicy(config.staleFactPolicy),
        stalenessOf: (factId) => stalenessIndex.get(factId),
        staleSkillPolicy: normalizeStalePolicy(config.staleSkillPolicy),
        staleSkillOf: (skill) =>
          skillStalenessStatus(skill.sourceFactIds, (factId) => stalenessIndex.statusOf(factId)),
        onSkillsInjected: (skills) => {
          const key = String(agent.id);
          const set = injectedSkillsBySession.get(key) ?? new Map<string, string>();
          for (const s of skills) set.set(s.skillId, s.content);
          putCapped(injectedSkillsBySession, key, set);
          const fw = followWindowBySession.get(key) ?? new Map<string, string>();
          for (const s of skills) fw.set(s.skillId, s.content);
          putCapped(followWindowBySession, key, fw);
        },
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
      return memory ? `${EVOLUTION_USAGE_GUIDANCE}\n\n${memory}` : EVOLUTION_USAGE_GUIDANCE;
    },
  });

  // ─── RSI 进化循环 ─────────────────────────────────────────────────
  const rsiSandbox = new SandboxRunner();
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
    assertRsiStoreSupported(store as unknown as Record<string, unknown>);
    const rsiSubagents = ctx.get("subagents");
    // R25：不跨 tick 缓存任务集，保证每次评分/提案都读到最新任务文件
    const loadRsiTasks = (experimentId?: string): Promise<EvalTask[]> =>
      loadScopedEvalTasks(config.storageRoot, experimentId, {
        allowGlobalFallback: true,
      }).catch((err: unknown) => {
        ctx.logger.warn(`[self-evolution] rsi task load failed: ${(err as Error).message}`);
        return [] as EvalTask[];
      });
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
          buildIndex: async (overrides, experimentId) => {
            const [facts, skills] = await Promise.all([
              store.listFacts({ limit: 0, ...(experimentId ? { experimentId } : {}) }),
              store.listSkills({ limit: 0, ...(experimentId ? { experimentId } : {}) }),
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
        heldoutRatio: config.rsiHeldoutRatio,
      },
      ...(rsiSubagents ? { subagents: rsiSubagents } : {}),
      ...(rsiExecutor
        ? {
            codeEval: {
              run: (input: Parameters<WorkspaceExecutor["run"]>[0]) => rsiExecutor.run(input),
            },
          }
        : {}),
      persistentBudgetGuard,
      signal: rsiController.signal,
      // R03 + v2.7.0：判分调用接入 PersistentBudgetGuard 与 JudgeScoreCache
      judgeFactory: (agent) =>
        agent && rsiSubagents
          ? makeBudgetedJudge(
              {
                subagents: rsiSubagents as unknown as JudgeSeam["subagents"],
                parent: agent,
                signal: rsiController.signal,
              },
              persistentBudgetGuard,
              "rsi-evaluator",
              judgeScoreCache,
            )
          : undefined,
      onApplySkill: async (skillName, _content, experimentId) => {
        const all = await store.listSkills({
          limit: 0,
          ...(experimentId ? { experimentId } : {}),
        });
        const skill = all.find((s) => s.name === skillName);
        if (!skill) return false;
        // 仅撤销 runtime 注册，不触碰用户磁盘技能（保留上一份 verified 磁盘文件直到新版本通过 G2）
        await skillRegistry.retire(skill.skillId, skill.name);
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

        // R15 根治：未通过 G2 判定（pending-eval）的候选绝不写入用户目录 ~/.dsh/skills/！
        // 仅落入私有候选区 `<storageRoot>/rsi/candidates/<skillId>.md`，待 G2 翻 verified 后再原子发布。
        if ((skill.evalStatus ?? "verified") !== "verified") {
          try {
            const candidateDir = path.join(config.storageRoot, "rsi", "candidates");
            await mkdir(candidateDir, { recursive: true });
            await writeFile(path.join(candidateDir, `${skill.skillId}.md`), md, "utf8");
            return true;
          } catch (err) {
            ctx.logger.warn(
              `[self-evolution] rsi candidate stage write failed for ${skillName}: ${(err as Error).message}`,
            );
            return false;
          }
        }

        // 已 verified（如回滚恢复已验证版本）：同步 runtime + 托管写盘 SKILL.md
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
              ...(skill.experimentId ? { experimentId: skill.experimentId } : {}),
              ...(typeof dispose === "function" ? { dispose } : {}),
            });
            applied = true;
          } catch {
            ctx.logger.warn(`[self-evolution] rsi runtime re-register failed for ${skillName}`);
          }
        }
        try {
          await writeSkillMarkdown(skillsRoot, skill.name, md, {
            skillId: skill.skillId,
            experimentId: skill.experimentId,
          });
          applied = true;
        } catch (err) {
          ctx.logger.warn(
            `[self-evolution] rsi SKILL.md write failed for ${skillName}: ${(err as Error).message}`,
          );
        }
        return applied;
      },
      onAfterApply: async (skillName, agent, meta?: AfterApplyMeta) => {
        // R24 根治：优先按精确 skillId 定位被修改技能，避免跨工作区同名技能劫持复评
        let updated = meta?.skillId ? await store.getSkill(meta.skillId) : null;
        if (!updated) {
          const skills = await store.listSkills({
            limit: 0,
            ...(meta?.experimentId ? { experimentId: meta.experimentId } : {}),
          });
          updated = skills.find((s) => s.name === skillName) ?? null;
        }
        if (!updated) return;
        await reindex(recall, store);
        await stalenessIndex.refreshFromStore(store);
        if ((updated.evalStatus ?? "verified") === "pending-eval") {
          enqueueG2Eval(
            ctx,
            store,
            recall,
            skillRegistry,
            skillsRoot,
            updated.skillId,
            config,
            persistentBudgetGuard,
            agent,
            vectorIndex,
          );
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
      enableSelfModify: config.enableSelfModify,
      staleness: stalenessIndex,
      vectorIndex,
      vectorsDir,
      defaultExperimentId: config.defaultExperimentId,
      skillFilesRoot: skillsRoot,
      promoterDraft: (facts) => promoter.draftStrategyTemplate(facts),
      skillRegistry,
      enqueueG2Eval: (skillId, agent) =>
        enqueueG2Eval(
          ctx,
          store,
          recall,
          skillRegistry,
          skillsRoot,
          skillId,
          config,
          persistentBudgetGuard,
          agent,
          vectorIndex,
        ),
      ...(rsiLoop ? { rsiLoop, sandbox: rsiSandbox } : {}),
    },
  );

  // ─── /evolution command ────────────────────────────────────────────
  ctx.commands.register({
    name: "evolution",
    description: commandHelpText,
    input: { hint: "show|list|review|forget|rsi|archive|help" },
    handler: async (invocation: CommandInvocation) => {
      const result = await dispatchCommand(
        {
          store,
          promoter,
          // R11：注入运行中 recall 与 vectorIndex，forget 立即生效
          recall,
          vectorIndex,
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

  // ─── L3 · reflector ────────────────────────────────────────────────
  const subagents = ctx.get("subagents");
  const reflectors = new Map<string, Reflector>();
  const reflectionOperations = new Set<Promise<boolean>>();
  const activeReflectionBySession = new Map<string, Promise<boolean>>();
  const reflectionControllers = new Set<AbortController>();
  const createReflector = (): Reflector =>
    new Reflector(
      {
        store,
        recall,
        log: (msg) => {
          // eslint-disable-next-line no-console
          console.warn(msg);
        },
        onReflect: async () => [],
      },
      {
        turnInterval: config.reflectEvery,
        provider: config.reflectionProvider,
        toolNames: ["evolution_record", "evolution_search"],
      },
    );

  const onSessionEvent = (session: Session, event: SessionEvent): void => {
    if (event.type === "turn/end" && session.header.parentSession === undefined) {
      const agent = ctx.agents.get(session.id);
      if (!agent) return;
      const key = String(session.id);

      // R06：每轮边界后台检查外部跨进程写入（MCP）并同步 Recall 索引
      {
        const syncOp = syncRecallWithStore(recall, store).catch(() => false);
        turnEndOperations.add(syncOp);
        void syncOp.finally(() => turnEndOperations.delete(syncOp));
      }

      // 过期快照周期刷新
      {
        const now = Date.now();
        const last = staleLastRunBySession.get(key) ?? 0;
        if (now - last >= STALE_REFRESH_MIN_INTERVAL_MS) {
          putCapped(staleLastRunBySession, key, now);
          const op = stalenessIndex.refreshFromStore(store).catch((err: unknown) => {
            // eslint-disable-next-line no-console
            console.warn(`[self-evolution] staleness refresh failed: ${(err as Error).message}`);
          });
          turnEndOperations.add(op);
          void op.finally(() => turnEndOperations.delete(op));
        }
      }

      // 混合召回预计算
      if (embedder) {
        const seed = recentContextSeed(agent.session) ?? "";
        if (!seed.trim()) {
          vectorTopBySession.delete(key);
        } else {
          const vecOp = (async () => {
            const qv = await embedder.embed(seed);
            const top = vectorIndex.searchWithVector(qv, 20, workspaceExperimentId(agent));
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

      // 跟随率淘汰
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
                const updated = await store.recordSkillFollow(skillId, credited.has(skillId));
                const misses = updated.followMisses ?? 0;
                if (credited.has(skillId) || misses < config.followRetireMisses) {
                  continue;
                }
                const reason = `no follow-through in ${misses} consecutive injected windows`;
                const retired = await store.retireSkill(skillId, reason);
                // R11 补强：淘汰后立即同步 Recall 可见性
                recall.addSkill(retired);
                vectorIndex.remove(skillId);
                await skillRegistry.retire(skillId, updated.name, skillsRoot, updated.experimentId);
                ctx.logger.info(`[self-evolution] follow-through retire: ${updated.name} (${reason})`);
              }
            })().catch((err: unknown) => {
              // eslint-disable-next-line no-console
              console.warn(`[self-evolution] follow tracking failed: ${(err as Error).message}`);
            });
            turnEndOperations.add(op);
            void op.finally(() => turnEndOperations.delete(op));
          }
        }
      }

      // 周期性重评
      if (config.reevalIntervalDays > 0 && subagents && agent) {
        const now = Date.now();
        const last = reevalLastRunBySession.get(key) ?? 0;
        if (now - last >= REEVAL_SWEEP_INTERVAL_MS) {
          putCapped(reevalLastRunBySession, key, now);
          const op = (async () => {
            const cutoff = new Date(now - config.reevalIntervalDays * 86_400_000).toISOString();
            const due = selectDueForReeval(
              await store.listSkills({ limit: 0 }),
              cutoff,
              config.reevalMaxPerSweep,
            );
            for (const s of due) {
              const reopened = await store.reopenSkillEval(
                s.skillId,
                `periodic re-eval (interval ${config.reevalIntervalDays}d)`,
              );
              recall.addSkill(reopened);
              enqueueG2Eval(
                ctx,
                store,
                recall,
                skillRegistry,
                skillsRoot,
                s.skillId,
                config,
                persistentBudgetGuard,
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
            console.warn(`[self-evolution] re-eval sweep failed: ${(err as Error).message}`);
          });
          turnEndOperations.add(op);
          void op.finally(() => turnEndOperations.delete(op));
        }
      }

      // 效用闭环 outcome 摄取
      if (config.outcomeWatch.length > 0) {
        const now = Date.now();
        const last = outcomeLastRunBySession.get(key) ?? 0;
        if (now - last >= OUTCOME_MIN_INTERVAL_MS) {
          const cwd = agent.session.header.cwd;
          if (cwd) {
            putCapped(outcomeLastRunBySession, key, now);
            const credited = selectCreditedSkills(
              [...(injectedSkillsBySession.get(key) ?? [])].map(([skillId, content]) => ({
                skillId,
                content,
              })),
              recentAssistantText(session, 5),
              2,
            );
            const op = ingestWorkspaceOutcomes({
              cwd,
              store,
              rules: config.outcomeWatch.map((r) => ({
                ...r,
                direction: r.direction === "minimize" ? ("minimize" as const) : ("maximize" as const),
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
                  recall.addSkill(u.skill);
                  vectorIndex.remove(u.skill.skillId);
                  await skillRegistry.retire(
                    u.skill.skillId,
                    u.skill.name,
                    skillsRoot,
                    u.skill.experimentId,
                  );
                }
                injectedSkillsBySession.delete(key);
              })
              .catch((err: unknown) => {
                outcomeFailures += 1;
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
      let reflectionUsage: SubagentTokenUsage | null = null;
      let budgetGate: Awaited<ReturnType<typeof guardAutonomousLlmCall>> | undefined;
      const operation = (async (): Promise<boolean> => {
        try {
          const didReflect = await reflector.onTurn({
            subagents,
            parent: agent,
            signal: controller.signal,
            experimentId: workspaceExperimentId(agent),
            beforeSpawn: async () => {
              const gate = await guardAutonomousLlmCall(persistentBudgetGuard, "reflector", 0.002);
              if (!gate.check.allowed) {
                ctx.logger.warn(
                  `[self-evolution] reflection skipped: ${gate.check.reason ?? "daily LLM budget exhausted"}`,
                );
                return false;
              }
              budgetGate = gate;
              return true;
            },
            onUsage: (u) => {
              reflectionUsage = u;
            },
            transcript: () => {
              const transcript = recentTranscript(session, config.reflectEvery);
              reflectionInputTokens = estimateTextTokens(transcript);
              return transcript;
            },
          });
          if (budgetGate) {
            if (didReflect) {
              await budgetGate.commitUsage(
                reflectionUsage ?? { inputTokens: reflectionInputTokens, outputTokens: 1024 },
              );
            } else {
              await budgetGate.release();
            }
          }
          return didReflect;
        } catch (err) {
          if (budgetGate) {
            await budgetGate.release();
          }
          throw err;
        }
      })();
      reflectionOperations.add(operation);
      putCapped(activeReflectionBySession, key, operation);
      void operation
        .catch((err) => {
          // eslint-disable-next-line no-console
          console.warn(`[self-evolution] onTurn failed: ${(err as Error).message}`);
        })
        .finally(() => {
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
      await Promise.race([
        Promise.allSettled([...reflectionOperations, ...turnEndOperations, ...g2Operations]),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, DISPOSE_DRAIN_GRACE_MS);
          (timer as { unref?: () => void }).unref?.();
        }),
      ]);
    };
    yield ctx.on("session/event", onSessionEvent);
  }, "self-evolution reflection + outcome + g2 lifecycle");

  return undefined;
}

function normalizeStalePolicy(value: string): NonNullable<InjectConfig["stalePolicy"]> {
  return value === "exclude" || value === "keep" ? value : "annotate";
}

/**
 * R23 根治：DSH 在触发 `turn/end` 回调前已把当前 `turn/end` 追加进事件列表末尾。
 * 先跳过尾部闭合的 `turn/end`，再向前数足 `turns` 个轮次边界，保证 reflectEvery=1 包含完整一轮。
 */
function sliceRecentTurns<T extends { type: string }>(
  events: readonly T[],
  turns: number,
): T[] {
  if (events.length === 0) return [];
  let idx = events.length - 1;
  if (events[idx]?.type === "turn/end") {
    idx -= 1;
  }
  let remaining = Math.max(1, turns);
  let start = 0;
  while (idx >= 0) {
    if (events[idx]?.type === "turn/end") {
      remaining -= 1;
      if (remaining === 0) {
        start = idx + 1;
        break;
      }
    }
    idx -= 1;
  }
  return events.slice(start);
}

function recentTranscript(session: Session, turns: number): string {
  const events = sliceRecentTurns(session.snapshotEvents(), turns);
  return events
    .flatMap((event) => {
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
    })
    .join("\n")
    .slice(-12_000);
}

function recentAssistantText(session: Session, turns: number): string {
  const events = sliceRecentTurns(session.snapshotEvents(), turns);
  return events
    .flatMap((event) => {
      if (event.type !== "assistant/message") return [];
      return event.data.message.content
        .filter((block): block is { type: "text"; text: string } => block.type === "text")
        .map((block) => block.text);
    })
    .join("\n")
    .slice(-12_000);
}

async function reindex(recall: Recall, store: EvolutionStore): Promise<void> {
  const [facts, skills] = await Promise.all([
    store.listFacts({ limit: 0 }),
    store.listSkills({ limit: 0 }),
  ]);
  recall.index(facts, skills);
  if (typeof store.getRevision === "function") {
    recall.setSyncedRevision(await store.getRevision());
  }
}

const EMBED_CONCURRENCY = 4;

async function embedAllDocs(
  store: EvolutionStore,
  vectorIndex: VectorIndex,
  vectorsDir: string,
): Promise<void> {
  const [facts, skills] = await Promise.all([
    store.listFacts({ limit: 0 }),
    store.listSkills({ limit: 0 }),
  ]);
  const jobs: Array<() => Promise<void>> = [
    ...facts.map((f) => async () => {
      try {
        await vectorIndex.embedDoc(
          f.factId,
          `${f.subject} ${f.statement}`,
          f.contentHash,
          f.experimentId,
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
          s.experimentId,
        );
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn(`[self-evolution] embed failed for skill ${s.skillId}: ${(err as Error).message}`);
      }
    }),
  ];
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(EMBED_CONCURRENCY, jobs.length) }, async () => {
      while (cursor < jobs.length) {
        const job = jobs[cursor];
        cursor += 1;
        if (job) await job();
      }
    }),
  );
  await vectorIndex.persist(vectorsDir);
}

/**
 * R17 P0 根治 + v2.7.0 SQL 下推：
 * 启动对账绝不按技能名递归删除 `~/.dsh/skills/<name>/`！
 * 优先调用 `store.listSkillsByStatus("tombstoned")` 下推过滤，仅对 `tombstoned` 记录
 * 委托 `SkillRegistry.retire` 调用 `removeManagedSkillMarkdown` 安全删除托管单文件。
 */
async function reconcileTombstonedSkillFiles(
  store: IEvolutionStore,
  skillsRoot: string,
): Promise<void> {
  const registry = new SkillRegistry();
  const skills = typeof store.listSkillsByStatus === "function"
    ? await store.listSkillsByStatus("tombstoned")
    : (await store.listSkills({ limit: 0 })).filter((s) => s.evalStatus === "tombstoned");
  for (const skill of skills) {
    const removed = await registry.retire(
      skill.skillId,
      skill.name,
      skillsRoot,
      skill.experimentId,
    );
    if (removed) {
      // eslint-disable-next-line no-console
      console.warn(
        `[self-evolution] removed managed SKILL.md for tombstoned skill ${skill.name} (${skill.skillId})`,
      );
    }
  }
}

function enqueueG2Eval(
  ctx: Context,
  store: EvolutionStore,
  recall: Recall,
  skillRegistry: SkillRegistry,
  skillsRoot: string,
  skillId: string,
  config: SelfEvolutionConfig,
  budgetGuard: PersistentBudgetGuard,
  agent?: Agent,
  vectorIndex?: VectorIndex,
): void {
  setImmediate(() => {
    const op = (async () => {
      const skill = await store.getSkill(skillId);
      if (!skill) return;
      const controller = new AbortController();
      g2Controllers.add(controller);
      let provider: ((sid: string) => Promise<EvalResult[]>) | undefined;
      const subagents = ctx.get("subagents") as JudgeSeam["subagents"] | undefined;
      const judge =
        subagents && agent
          ? makeBudgetedJudge(
              { subagents, parent: agent, signal: controller.signal },
              budgetGuard,
              "g2-judge",
            )
          : undefined;
      try {
        if (skill.sourceFactIds.length > 0) {
          const scopeId = skill.experimentId ?? config.defaultExperimentId;
          // R16 根治：仅默认工作区允许回退全局元题，非默认工作区不混入全局题
          const scopedTasks = await loadScopedEvalTasks(config.storageRoot, scopeId, {
            allowGlobalFallback: scopeId === config.defaultExperimentId,
          });
          provider = async (sid) => {
            const [facts, skillsAll] = await Promise.all([
              store.listFacts({ limit: 0, experimentId: scopeId }),
              store.listSkills({ limit: 0, experimentId: scopeId }),
            ]);
            const target = skillsAll.find((s) => s.skillId === sid);
            if (!target) return [];
            const probes = buildProbeTasks(
              target,
              facts.filter((f) => target.sourceFactIds.includes(f.factId)),
            );
            const tasks = dedupeTasks(interleaveTasks(probes, scopedTasks));
            const makeIndex = (include: boolean) => {
              const r = new Recall();
              const set = include ? skillsAll : skillsAll.filter((s) => s.skillId !== sid);
              r.index(facts, set);
              return r;
            };
            if (judge) {
              const llmResults = await evaluateSkillWithJudge(target, tasks, makeIndex, judge);
              if (llmResults) return llmResults;
            }
            return evaluateSkillAgainstTasks(target, tasks, makeIndex);
          };
        }
      } catch (err) {
        ctx.logger.warn(`[self-evolution] G2 eval skipped for ${skillId}: ${(err as Error).message}`);
      }

      try {
        const status = await runSkillEval(store, skillId, provider);
        if (status !== "pending-eval") {
          ctx.logger.info(`[self-evolution] G2 eval: ${skillId} → ${status}`);
        }
        if (status === "tombstoned") {
          vectorIndex?.remove(skillId);
          const retired = await skillRegistry.retire(
            skillId,
            skill.name,
            skillsRoot,
            skill.experimentId,
          );
          if (retired) {
            ctx.logger.info(`[self-evolution] retired tombstoned skill ${skill.name} (runtime + managed disk)`);
          }
        }
        if (status !== "pending-eval") {
          const updated = await store.getSkill(skillId);
          if (updated) recall.addSkill(updated);
          // R15 + R17：仅在 G2 verified 后才同步运行时 ctx.skills 注册并原子落盘托管 SKILL.md（附带归属清单）
          if (status === "verified" && updated) {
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
            if (skillsSeam) {
              try {
                await skillRegistry.retire(updated.skillId, updated.name);
                const dispose = skillsSeam.register({
                  name: updated.name,
                  description: updated.description,
                  content: updated.content,
                  invocation: updated.invocation ?? { modelInvocable: true, userInvocable: false },
                });
                skillRegistry.track(updated.skillId, {
                  name: updated.name,
                  ...(updated.experimentId ? { experimentId: updated.experimentId } : {}),
                  ...(typeof dispose === "function" ? { dispose } : {}),
                });
              } catch (err) {
                ctx.logger.warn(
                  `[self-evolution] runtime skill re-register failed for ${updated.name}: ${(err as Error).message}`,
                );
              }
            }
            if (skillsRoot) {
              try {
                const md = updated.content.trimStart().startsWith("---")
                  ? updated.content
                  : renderSkillMarkdown({
                      name: updated.name,
                      description: updated.description,
                      content: updated.content,
                      invocation: updated.invocation,
                      sourceFactIds: updated.sourceFactIds,
                      evidenceRefs: updated.evidenceRefs,
                    });
                const file = await writeSkillMarkdown(skillsRoot, updated.name, md, {
                  skillId: updated.skillId,
                  experimentId: updated.experimentId,
                });
                ctx.logger.info(`[self-evolution] persisted verified skill ${updated.name} → ${file.path}`);
              } catch (err) {
                ctx.logger.warn(
                  `[self-evolution] SKILL.md write skipped/failed (runtime-only): ${(err as Error).message}`,
                );
              }
            }
          }
        }
      } catch (err) {
        ctx.logger.warn(`[self-evolution] G2 eval failed for ${skillId}: ${(err as Error).message}`);
      } finally {
        g2Controllers.delete(controller);
      }
    })().catch((err: unknown) => {
      ctx.logger.warn(`[self-evolution] G2 eval failed for ${skillId}: ${(err as Error).message}`);
    });
    g2Operations.add(op);
    void op.finally(() => g2Operations.delete(op));
  });
}

export { DOMAIN_VERSION };
export { EvolutionStore } from "./store.js";
export { Recall } from "./recall.js";
export { recentContextSeed, isTrivialUserSeed } from "./recall-seed.js";
export { StalenessIndex, computeFactStaleness, workspaceRootOfFact } from "./staleness.js";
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
