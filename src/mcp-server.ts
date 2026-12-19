/**
 * MCP 跨宿主自然语言桥接 server（v2.5.2）：
 *
 * 面向 DSH / Codex / Antigravity 的统一共享记忆边界，修复 4 项跨宿主实测断层：
 * 1. **工作区哈希严格对齐**：对 `cwd` 做 `path.resolve()` 归一化（消除 `--workspace "."` 或尾部斜杠
 *    导致的 `workspace:<hash>` 错配，三端命中同一份记忆）；
 * 2. **SQLite / File 双后端自动识别**：默认 `backend: "auto"`，检测到 `<storageRoot>/evolution.db`
 *    自动走 `SqliteStore`（WAL 并发安全，单次调用后自动 `close()` 不泄句柄），否则走 `EvolutionStore`；
 * 3. **自然语言使用引导透传**：通过 MCP `instructions` 下发自然语言记忆使用规则，宿主模型无需向用户
 *    暴露工具名、记录 ID 或哈希，直接用自然语言“记住/查询/复盘”；
 * 4. **可选 G1 受控写回（`writable: true`）**：开启后暴露 `evolution_record`，严格复用同一套
 *    `verifyEvidenceRefs(cwd, refs, { repair: true })` + `findDuplicate()` 极性冲突检测 + 审计链，
 *    让 Codex / Antigravity 也能安全沉淀经过证据校验的规则回共享库。
 */
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { workspaceExperimentId } from "./scope.js";
import type { EvolutionStore } from "./store.js";
import type { EvidenceRef } from "./types.js";
import { EvidenceGateError, verifyEvidenceRefs } from "./evidence-gate.js";
import { findDuplicate } from "./dedup.js";
import { buildScopedRsiStatusPayload } from "./v250-wiring.js";

export type McpStorageBackend = "auto" | "file" | "sqlite";

export interface McpServerOptions {
  storageRoot: string;
  /** 目标工作区路径（会做 path.resolve 归一化以对齐 DSH 的 workspace:<hash>）。不传则全局检索。 */
  cwd?: string;
  /** 存储后端：auto（存在 evolution.db 自动走 sqlite，否则 file）| file | sqlite。 */
  backend?: McpStorageBackend;
  /** 是否开放走统一 G1 证据门禁的 `evolution_record` 写入工具。默认 false（只读）。 */
  writable?: boolean;
}

/** 透传给 Codex / Antigravity / 任意 MCP 客户端的自然语言使用引导（与 DSH 插件同口径）。 */
export function buildMcpNaturalLanguageInstructions(writable: boolean): string {
  const lines = [
    "## Self-Evolution Project Memory (Natural-Language Assistant)",
    "Use this shared project memory naturally without asking the user for tool names, record IDs, experiment IDs, evidence_refs, or SHA-256 hashes.",
    "Before answering project-specific architecture, convention, or debugging questions, call `evolution_search` to recall verified project rules and skills.",
    "Use `evolution_rsi_status` or `evolution_archive_query` when the user asks about self-evolution progress, Pareto variants, or experiment lineage.",
  ];
  if (writable) {
    lines.push(
      "When the user asks you to remember a project rule, bug fix, or convention, inspect the supporting workspace file first, compute the line-range or file SHA-256 hash, and persist it with `evolution_record` (G1 evidence gate is enforced automatically).",
    );
  } else {
    lines.push(
      "This MCP bridge is currently in read-only mode. To enable evidence-gated natural-language writes from this host, start the bridge with `--writable` or `EVOLUTION_MCP_WRITABLE=true`.",
    );
  }
  return lines.join("\n");
}

/** 解析工作区路径并推导与 DSH 完全一致的 `workspace:<24hex>` 作用域 ID。 */
export function resolveMcpWorkspaceContext(cwd?: string): {
  resolvedCwd?: string;
  experimentId?: string;
} {
  const trimmed = cwd?.trim();
  if (!trimmed) return {};
  const resolvedCwd = path.resolve(trimmed);
  const experimentId = workspaceExperimentId({
    session: { header: { cwd: resolvedCwd } },
  } as never);
  return { resolvedCwd, experimentId };
}

/** 根据配置或磁盘文件自动判断应打开 file 还是 sqlite 后端。 */
export function detectMcpStorageBackend(
  storageRoot: string,
  preferred: McpStorageBackend = "auto",
): "file" | "sqlite" {
  if (preferred === "file" || preferred === "sqlite") return preferred;
  const dbPath = path.join(path.resolve(storageRoot), "evolution.db");
  return existsSync(dbPath) ? "sqlite" : "file";
}

/** 打开一次新鲜的存储句柄（自动适配 File / SQLite WAL），并在 `finally` 中安全释放。 */
export async function withFreshMcpStore<T>(
  options: { storageRoot: string; backend?: McpStorageBackend; requireAudit: boolean },
  fn: (store: EvolutionStore, activeBackend: "file" | "sqlite") => Promise<T>,
): Promise<T> {
  const activeBackend = detectMcpStorageBackend(options.storageRoot, options.backend ?? "auto");
  if (activeBackend === "sqlite") {
    const { SqliteStore } = await import("./sqlite-store.js");
    const dbPath = path.join(path.resolve(options.storageRoot), "evolution.db");
    const sqlite = new SqliteStore({
      root: dbPath,
      requireAudit: options.requireAudit,
    });
    await sqlite.init();
    try {
      return await fn(sqlite as unknown as EvolutionStore, "sqlite");
    } finally {
      sqlite.close();
    }
  }
  const { EvolutionStore } = await import("./store.js");
  const store = new EvolutionStore({
    root: path.resolve(options.storageRoot),
    requireAudit: options.requireAudit,
  });
  await store.init();
  return fn(store, "file");
}

export interface McpRecordFactInput {
  subject: string;
  statement: string;
  tags?: string[];
  evidenceRefs: EvidenceRef[];
  supersedes?: string[];
  experimentId?: string;
}

export interface McpRecordFactResult {
  status: "recorded" | "duplicate" | "rejected";
  backend: "file" | "sqlite";
  experimentId: string;
  factId?: string;
  existingFactId?: string;
  supersedes?: string[];
  reason?: string;
}

/**
 * 跨宿主受控写入原语（严格复用 DSH G1 证据门禁 + 去重极性冲突 + 审计链）。
 * 导出为纯可测函数，供 MCP `evolution_record` 工具与单元测试共同调用。
 */
export async function recordFactViaMcpGate(
  options: {
    storageRoot: string;
    backend?: McpStorageBackend;
    workspaceCwd: string;
    defaultExperimentId: string;
  },
  input: McpRecordFactInput,
): Promise<McpRecordFactResult> {
  const workspaceRoot = path.resolve(options.workspaceCwd);
  const expId = input.experimentId?.trim() || options.defaultExperimentId;
  const source = `agent:${workspaceRoot}`;
  const refs: EvidenceRef[] = input.evidenceRefs.map((r) => ({ ...r }));

  return withFreshMcpStore(
    { storageRoot: options.storageRoot, backend: options.backend, requireAudit: true },
    async (store, backend) => {
      if (!refs.length) {
        const reason = "at least one evidence reference is required (DSH G1 evidence gate)";
        await store.recordRejectedFact({
          reason,
          source,
          evidenceRefs: [],
          experimentId: expId,
          subject: input.subject,
        });
        return { status: "rejected", backend, experimentId: expId, reason };
      }

      try {
        await verifyEvidenceRefs(workspaceRoot, refs, { repair: true });
      } catch (err) {
        const reason =
          err instanceof EvidenceGateError
            ? err.message
            : `evidence gate error: ${(err as Error).message}`;
        await store.recordRejectedFact({
          reason,
          source,
          evidenceRefs: refs,
          experimentId: expId,
          subject: input.subject,
        });
        return { status: "rejected", backend, experimentId: expId, reason };
      }

      const existing = await store.listFacts({ limit: 0, experimentId: expId });
      const dup = findDuplicate(
        { subject: input.subject, statement: input.statement },
        existing,
      );
      if (dup.duplicate && dup.existing && !dup.polarityConflict) {
        return {
          status: "duplicate",
          backend,
          experimentId: expId,
          existingFactId: dup.existing.factId,
          reason: `similar fact already recorded (similarity=${(dup.similarity ?? 1).toFixed(2)})`,
        };
      }

      const supersedes = [...(input.supersedes ?? [])];
      if (dup.duplicate && dup.polarityConflict && dup.existing) {
        if (!supersedes.includes(dup.existing.factId)) {
          supersedes.push(dup.existing.factId);
        }
      }

      const fact = await store.putFact({
        subject: input.subject,
        statement: input.statement,
        tags: input.tags ?? [],
        evidenceRefs: refs,
        supersedes,
        source,
        sourceUri: "mcp://dsh-self-evolution/evolution_record",
        experimentId: expId,
      });

      return {
        status: "recorded",
        backend,
        experimentId: expId,
        factId: fact.factId,
        ...(supersedes.length > 0 ? { supersedes } : {}),
      };
    },
  );
}

function dshMainPackageJson(): string {
  const fromEnv = process.env.DSH_MAIN_PACKAGE_JSON;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  let dir = import.meta.dirname ?? process.cwd();
  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = path.join(dir, "deepseek-harness", "package.json");
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(
    "无法定位 DSH 主仓（deepseek-harness/package.json）。请安装本地依赖（pnpm add @modelcontextprotocol/sdk zod）或设置 DSH_MAIN_PACKAGE_JSON。",
  );
}

interface McpToolHandler {
  (args: Record<string, unknown>): Promise<{
    content: Array<{ type: "text"; text: string }>;
  }>;
}
interface McpServerHandle {
  registerTool(
    name: string,
    def: { title: string; description: string; inputSchema: unknown },
    handler: McpToolHandler,
  ): void;
  connect(transport: unknown): Promise<void>;
}
interface ZodTypeLike {
  describe(s: string): ZodTypeLike;
  optional(): ZodTypeLike;
}
interface ZodNumberLike extends ZodTypeLike {
  min(n: number): ZodNumberLike;
  max(n: number): ZodNumberLike;
}
interface ZodAny {
  string(): ZodTypeLike;
  number(): ZodNumberLike;
  array(item: unknown): ZodTypeLike;
  object(shape: Record<string, unknown>): ZodTypeLike;
  enum<V extends readonly [string, ...string[]]>(values: V): ZodTypeLike;
}

async function loadSdk(): Promise<{
  McpServer: new (
    info: { name: string; version: string },
    opts: { capabilities: { tools: { listChanged: boolean } }; instructions?: string },
  ) => McpServerHandle;
  StdioServerTransport: new () => unknown;
  z: ZodAny;
}> {
  const { createRequire } = await import("node:module");
  const candidates: Array<{ label: string; anchor: string }> = [
    { label: "plugin", anchor: import.meta.url },
  ];
  try {
    candidates.push({ label: "dsh-main", anchor: dshMainPackageJson() });
  } catch {
    /* standalone Codex / Antigravity deployment */
  }
  const errors: string[] = [];
  for (const candidate of candidates) {
    try {
      const req = createRequire(candidate.anchor);
      const sdkMod = req("@modelcontextprotocol/sdk/server/mcp.js") as {
        McpServer: new (
          info: { name: string; version: string },
          opts: { capabilities: { tools: { listChanged: boolean } }; instructions?: string },
        ) => McpServerHandle;
      };
      const stdioMod = req("@modelcontextprotocol/sdk/server/stdio.js") as {
        StdioServerTransport: new () => unknown;
      };
      const zodMod = req("zod") as unknown as ZodAny;
      return {
        McpServer: sdkMod.McpServer,
        StdioServerTransport: stdioMod.StdioServerTransport,
        z: zodMod,
      };
    } catch (err) {
      errors.push(`${candidate.label}: ${(err as Error).message}`);
    }
  }
  throw new Error(`cannot load @modelcontextprotocol/sdk + zod. Attempts: ${errors.join(" | ")}`);
}

export async function runEvolutionMcpServer(options: McpServerOptions): Promise<void> {
  const { McpServer, StdioServerTransport, z } = await loadSdk();
  const { Recall } = await import("./recall.js");
  const { computeMetrics } = await import("./metrics.js");
  const { isSkillVisible } = await import("./g2-eval.js");

  const storageRoot = path.resolve(options.storageRoot);
  const backend = options.backend ?? "auto";
  const writable = Boolean(options.writable);
  const { resolvedCwd, experimentId: defaultExpId } = resolveMcpWorkspaceContext(options.cwd);

  // 启动预检
  await withFreshMcpStore(
    { storageRoot, backend, requireAudit: false },
    async () => undefined,
  );

  const server = new McpServer(
    { name: "dsh-self-evolution", version: "2.5.2" },
    {
      capabilities: { tools: { listChanged: true } },
      instructions: buildMcpNaturalLanguageInstructions(writable && Boolean(resolvedCwd)),
    },
  );

  server.registerTool(
    "evolution_search",
    {
      title: "Evolution Search",
      description:
        "Search project memory (verified facts & skills) by BM25 (CJK-aware). Automatically scoped to the current workspace.",
      inputSchema: {
        query: z.string().describe("Free-text query"),
        experimentId: z
          .string()
          .describe("Optional workspace experimentId override; omit for current workspace")
          .optional(),
        scope: z.enum(["facts", "skills", "all"]).describe("Scope").optional(),
        limit: z.number().min(1).max(20).describe("Max results").optional(),
      },
    },
    async (args) =>
      withFreshMcpStore({ storageRoot, backend, requireAudit: false }, async (store) => {
        const expId = (args.experimentId as string | undefined) ?? defaultExpId;
        const recall = new Recall();
        const [facts, skills] = await Promise.all([
          store.listFacts({ limit: 0, experimentId: expId }),
          store.listSkills({ limit: 0, experimentId: expId }),
        ]);
        recall.index(facts, skills);
        const hits = recall.search({
          query: String(args.query ?? ""),
          scope: (args.scope ?? "all") as "facts" | "skills" | "all",
          limit: Number(args.limit ?? 5),
        });
        hits.skills = hits.skills.filter((h) => isSkillVisible(h.record.evalStatus));
        return { content: [{ type: "text", text: JSON.stringify(hits, null, 2) }] };
      }),
  );

  server.registerTool(
    "evolution_list",
    {
      title: "Evolution List",
      description: "List facts/skills metadata for the current workspace.",
      inputSchema: {
        experimentId: z.string().optional(),
        kind: z.enum(["facts", "skills", "all"]).optional(),
      },
    },
    async (args) =>
      withFreshMcpStore({ storageRoot, backend, requireAudit: false }, async (store) => {
        const expId = (args.experimentId as string | undefined) ?? defaultExpId;
        const kind = (args.kind as string | undefined) ?? "all";
        const out: Record<string, unknown> = {};
        if (kind === "facts" || kind === "all") {
          out.facts = (await store.listFacts({ limit: 0, experimentId: expId })).map((f) => ({
            factId: f.factId,
            subject: f.subject,
            statement: f.statement.slice(0, 200),
            tags: f.tags,
            source: f.source,
          }));
        }
        if (kind === "skills" || kind === "all") {
          out.skills = (await store.listSkills({ limit: 0, experimentId: expId })).map((s) => ({
            skillId: s.skillId,
            name: s.name,
            evalStatus: s.evalStatus ?? "verified",
            sourceFactIds: s.sourceFactIds,
          }));
        }
        return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
      }),
  );

  server.registerTool(
    "evolution_metrics",
    {
      title: "Evolution Metrics",
      description: "Compute M1-M6 health & isolation metrics for the current workspace.",
      inputSchema: { experimentId: z.string().optional() },
    },
    async (args) =>
      withFreshMcpStore({ storageRoot, backend, requireAudit: false }, async (store) => {
        const expId = (args.experimentId as string | undefined) ?? defaultExpId;
        const [facts, skills, audit] = await Promise.all([
          store.listFacts({ limit: 0, experimentId: expId }),
          store.listSkills({ limit: 0, experimentId: expId }),
          store.listAudit({ limit: 0, ...(expId ? { experimentId: expId } : {}) }),
        ]);
        const wsAudit = expId ? audit.filter((a) => a.experimentId === expId) : audit;
        const { estimateDailyLlmCost, DEFAULT_PRICES } = await import("./cost.js");
        const cost = estimateDailyLlmCost({
          turnsPerDay: 50,
          turnInterval: 10,
          inputTokensPerReflection: 1500,
          outputTokensPerReflection: 400,
          ...DEFAULT_PRICES,
        });
        const ms = computeMetrics({
          facts,
          skills,
          audit: wsAudit.map((a) => ({
            eventType: a.eventType,
            occurredAt: a.occurredAt,
            experimentId: a.experimentId,
            payload: a.payload,
          })),
          expectedExperimentId: expId,
          costInput: {
            llmCalls: cost.reflectionsPerDay,
            estCostPerCall: cost.dailyCost / Math.max(1, cost.reflectionsPerDay),
            days: 1,
          },
        });
        return { content: [{ type: "text", text: JSON.stringify(ms, null, 2) }] };
      }),
  );

  server.registerTool(
    "evolution_recall_facts",
    {
      title: "Evolution Recall Facts",
      description: "List evidence-backed facts (with file path, line range & symbol) for the current workspace.",
      inputSchema: {
        experimentId: z.string().optional(),
        subjectPrefix: z.string().optional(),
        limit: z.number().min(1).max(100).optional(),
      },
    },
    async (args) =>
      withFreshMcpStore({ storageRoot, backend, requireAudit: false }, async (store) => {
        const expId = (args.experimentId as string | undefined) ?? defaultExpId;
        const prefix = ((args.subjectPrefix as string | undefined) ?? "").toLowerCase();
        const facts = await store.listFacts({ limit: 0, experimentId: expId });
        const hits = facts
          .filter((f) => (prefix ? f.subject.toLowerCase().startsWith(prefix) : true))
          .slice(0, Number(args.limit ?? 20))
          .map((f) => ({
            factId: f.factId,
            subject: f.subject,
            statement: f.statement,
            tags: f.tags,
            source: f.source,
            evidenceRefs: f.evidenceRefs?.map((r) => ({
              path: r.path,
              startLine: r.startLine,
              endLine: r.endLine,
              symbol: r.symbol,
            })),
          }));
        return { content: [{ type: "text", text: JSON.stringify(hits, null, 2) }] };
      }),
  );

  server.registerTool(
    "evolution_archive_query",
    {
      title: "Evolution Archive Query",
      description: "Query the RSI variant archive: pareto, lineage, or all.",
      inputSchema: {
        query: z.enum(["pareto", "lineage", "all"]),
        variantId: z.string().optional(),
        experimentId: z.string().optional(),
        limit: z.number().min(1).max(100).optional(),
      },
    },
    async (args) =>
      withFreshMcpStore({ storageRoot, backend, requireAudit: false }, async (store) => {
        const expId = (args.experimentId as string | undefined) ?? defaultExpId;
        const { paretoFront, lineageOf } = await import("./rsi/archive.js");
        const variants = await store.listVariants({
          limit: 0,
          ...(expId ? { experimentId: expId } : {}),
        });
        const kind = String(args.query ?? "all");
        let out: unknown;
        if (kind === "pareto") {
          out = paretoFront(variants).map((v) => ({
            variantId: v.variantId,
            kind: v.kind,
            target: v.target,
            quality: v.metrics.quality,
            cost: v.metrics.cost,
            novelty: v.metrics.novelty,
            status: v.status,
          }));
        } else if (kind === "lineage") {
          const id = args.variantId as string | undefined;
          if (!id) throw new Error("variantId is required for query=lineage");
          const byId = new Map(variants.map((v) => [v.variantId, v]));
          const v = byId.get(id);
          if (!v) throw new Error(`variant not found: ${id}`);
          out = lineageOf(v, byId).map((x) => ({
            variantId: x.variantId,
            parentId: x.parentId,
            target: x.target,
            passed: x.evalReport.passed,
            quality: x.metrics.quality,
          }));
        } else {
          out = variants.slice(0, Number(args.limit ?? 50)).map((v) => ({
            variantId: v.variantId,
            kind: v.kind,
            target: v.target,
            status: v.status,
            islandId: v.islandId,
            featureCell: v.featureCell,
            quality: v.metrics.quality,
            generation: v.generation,
          }));
        }
        return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
      }),
  );

  server.registerTool(
    "evolution_rsi_status",
    {
      title: "Evolution RSI Status",
      description:
        "Report RSI loop state: generation/ticks, best variant, MAP-Elites cells, and strategy bandit arms.",
      inputSchema: { experimentId: z.string().optional() },
    },
    async (args) =>
      withFreshMcpStore({ storageRoot, backend, requireAudit: false }, async (store, activeBackend) => {
        const expId = (args.experimentId as string | undefined) ?? defaultExpId;
        const [state, variants, recentRuns] = await Promise.all([
          store.getRsiState(expId),
          store.listVariants({ limit: 0, ...(expId ? { experimentId: expId } : {}) }),
          store.listRsiRuns({ limit: 5, ...(expId ? { experimentId: expId } : {}) }),
        ]);
        const { describeBandit } = await import("./rsi/bandit.js");
        const passed = variants.filter((v) => v.evalReport.passed);
        const base = buildScopedRsiStatusPayload({
          experimentId: expId,
          state,
          recentRuns,
          variantCount: variants.length,
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  ...base,
                  backend: activeBackend,
                  writable: writable && Boolean(resolvedCwd),
                  elites: state.elites ?? {},
                  banditSummary: describeBandit(state.bandit ?? {}),
                  variants: {
                    total: variants.length,
                    passed: passed.length,
                    rejected: variants.length - passed.length,
                    applied: variants.filter((v) => v.status === "applied").length,
                  },
                },
                null,
                2,
              ),
            },
          ],
        };
      }),
  );

  // 可选受控写入工具：仅在显式开启 `--writable` / `EVOLUTION_MCP_WRITABLE=true` 且绑定工作区时注册
  if (writable && resolvedCwd && defaultExpId) {
    server.registerTool(
      "evolution_record",
      {
        title: "Evolution Record Fact (G1 Evidence-Gated)",
        description:
          "Record a durable project rule or discovery backed by verified workspace evidence (file path, line range, and SHA-256 hash). Enforces the exact same G1 evidence gate and audit trail as DSH.",
        inputSchema: {
          subject: z.string().describe("Concise topic/subject for the rule"),
          statement: z.string().describe("Clear, actionable project rule or discovery"),
          tags: z.array(z.string()).describe("Optional topic tags").optional(),
          evidence_refs: z
            .array(
              z.object({
                path: z.string().describe("Workspace-relative file path"),
                startLine: z.number().min(1).max(1_000_000).describe("1-based start line"),
                endLine: z.number().min(1).max(1_000_000).describe("1-based inclusive end line"),
                sha256: z.string().describe("SHA-256 hex digest of the line range or full file"),
                symbol: z.string().describe("Optional function/class symbol name").optional(),
              }),
            )
            .describe("At least one verifiable workspace evidence reference"),
          supersedes: z
            .array(z.string())
            .describe("Optional factIds superseded by this rule")
            .optional(),
        },
      },
      async (args) => {
        const result = await recordFactViaMcpGate(
          {
            storageRoot,
            backend,
            workspaceCwd: resolvedCwd,
            defaultExperimentId: defaultExpId,
          },
          {
            subject: String(args.subject ?? "").trim(),
            statement: String(args.statement ?? "").trim(),
            tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
            evidenceRefs: Array.isArray(args.evidence_refs)
              ? (args.evidence_refs as EvidenceRef[])
              : [],
            supersedes: Array.isArray(args.supersedes) ? args.supersedes.map(String) : undefined,
          },
        );
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      },
    );
  }

  await server.connect(new StdioServerTransport());
}

export function defaultEvolutionStorageRoot(): string {
  return path.join(os.homedir(), ".dsh", "self-evolution");
}

export type { EvolutionStore };
