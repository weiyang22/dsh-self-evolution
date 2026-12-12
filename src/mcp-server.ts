/**
 * MCP 桥接 server（薄封装 evolution 能力）。
 *
 * 把 dsh-self-evolution 的核心能力暴露为标准 MCP 工具，供外部 MCP 客户端
 * （DSH mcp-client 插件、其他 Agent）跨会话/跨进程检索本库：
 *
 *   evolution_search   — 跨 workspace 检索 facts/skills（BM25）
 *   evolution_list     — 列出某 workspace 的 facts/skills 元数据
 *   evolution_metrics  — 计算 M1-M6 度量（复用 M 度量环）
 *
 * 设计：独立可执行 server（stdio）。SDK（@modelcontextprotocol/sdk）在
 * 运行时从 DSH 主仓 node_modules 动态 import（共享 anchor 加载，插件零
 * 硬依赖、编译期零类型依赖——与本插件 S1 OtlpFeedbackForwarder 同理念）。
 *
 * 运行：
 *   tsx src/mcp-server-cli.ts [--storage-root <root>] [--workspace <cwd>]
 *
 * MCP 桥接价值：跨 Agent 复用记忆库（v2.1 §架构 Skills=交付面、MCP=跨
 * Agent 复用边界）。本文件薄封装——不复制 recall/metrics 逻辑，全部复用。
 */
import { existsSync } from "node:fs";
import path from "node:path";

import { workspaceExperimentId } from "./scope.js";
import type { EvolutionStore } from "./store.js";

export interface McpServerOptions {
  storageRoot: string;
  /** 默认 workspace（cwd）。不传则全库检索。 */
  cwd?: string;
}

/**
 * 定位 DSH 主仓的 package.json（createRequire 需要一个锚点穿透 pnpm 布局）。
 * 解析顺序：
 *  1. 环境变量 DSH_MAIN_PACKAGE_JSON（显式指定，优先级最高）
 *  2. 从本文件所在目录向上逐级查找 `<dir>/deepseek-harness/package.json`
 * 都找不到时抛出带修复指引的错误（不硬编码任何本机路径）。
 */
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
    "无法定位 DSH 主仓（deepseek-harness/package.json）。" +
      "请设置环境变量 DSH_MAIN_PACKAGE_JSON 指向该文件，" +
      "或将插件clone到 deepseek-harness 检出可按目录层级发现的布局中" +
      "（见 docs/DEPLOY.md）。",
  );
}

/** 运行时 SDK 的极简类型面（仅本桥接用到）。 */
interface McpToolHandler {
  (
    args: Record<string, unknown>,
  ): Promise<{ content: Array<{ type: "text"; text: string }> }>;
}
interface McpServerHandle {
  registerTool(
    name: string,
    def: {
      title: string;
      description: string;
      inputSchema: unknown; // SDK 接受 Zod schema 或 raw shape
    },
    handler: McpToolHandler,
  ): void;
  connect(transport: unknown): Promise<void>;
}

/** 编译期 zod 极简类型面（运行时从主仓解析真实 zod）。 */
interface ZodTypeLike<T> {
  describe(s: string): ZodTypeLike<T>;
  optional(): ZodTypeLike<T | undefined>;
}
interface ZodAny {
  string(): ZodTypeLike<string>;
  number(): ZodNumberLike;
  enum<V extends string[]>(
    values: [...V],
  ): ZodTypeLike<V[number]>;
}
interface ZodNumberLike extends ZodTypeLike<number> {
  min(n: number): ZodNumberLike;
  max(n: number): ZodNumberLike;
}

async function loadSdk(): Promise<{
  McpServer: new (
    info: { name: string; version: string },
    opts: { capabilities: { tools: { listChanged: boolean } } },
  ) => McpServerHandle;
  StdioServerTransport: new () => unknown;
  z: ZodAny;
}> {
  // v2.4：解析顺序改为「先本地，后宿主仓」——桥接不再强依赖 DSH 检出。
  //  1. 本包自身 node_modules（宿主已把 @modelcontextprotocol/sdk + zod 装进
  //     插件依赖树，或插件以独立 CLI 部署时自带依赖）——跨宿主首选；
  //  2. DSH 主仓的 node_modules（兼容 DSH 内嵌部署、穿透 pnpm 布局）；
  //  3. 都失败 → 抛带安装指引的错误（不再静默崩溃）。
  const { createRequire } = await import("node:module");
  const candidates: Array<{ label: string; anchor: string }> = [
    { label: "plugin", anchor: import.meta.url },
  ];
  try {
    candidates.push({ label: "dsh-main", anchor: dshMainPackageJson() });
  } catch {
    // 宿主仓不可定位不是错误：独立部署（Codex/Antigravity 等）本就没有它。
  }
  const errors: string[] = [];
  for (const candidate of candidates) {
    try {
      const req = createRequire(candidate.anchor);
      const sdkMod = req("@modelcontextprotocol/sdk/server/mcp.js") as {
        McpServer: new (
          info: { name: string; version: string },
          opts: { capabilities: { tools: { listChanged: boolean } } },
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
  throw new Error(
    "cannot load @modelcontextprotocol/sdk + zod for the evolution MCP server. " +
      "Install them next to this package (pnpm add @modelcontextprotocol/sdk zod) " +
      "or point DSH_MAIN_PACKAGE_JSON at a host checkout that provides them. " +
      `Attempts: ${errors.join(" | ")}`,
  );
}

export async function runEvolutionMcpServer(
  options: McpServerOptions,
): Promise<void> {
  const { McpServer, StdioServerTransport, z } = await loadSdk();

  const { EvolutionStore } = await import("./store.js");
  const { Recall } = await import("./recall.js");
  const { computeMetrics } = await import("./metrics.js");
  const { isSkillVisible } = await import("./g2-eval.js");

  const store = new EvolutionStore({
    root: options.storageRoot,
    requireAudit: false,
  });
  await store.init();

  const defaultExpId = options.cwd
    ? workspaceExperimentId({
        session: { header: { cwd: options.cwd } },
      } as never)
    : undefined;

  const server = new McpServer(
    { name: "dsh-self-evolution", version: "0.1.0" },
    { capabilities: { tools: { listChanged: true } } },
  );

  server.registerTool(
    "evolution_search",
    {
      title: "Evolution Search",
      description:
        "Search evolution facts/skills by BM25 (CJK-aware). Optionally filter by experiment_id/workspace and scope.",
      inputSchema: {
        query: z.string().describe("Free-text query"),
        experimentId: z
          .string()
          .describe("Workspace experiment id (e.g. workspace:<sha>:24); omit for all")
          .optional(),
        scope: z
          .enum(["facts", "skills", "all"])
          .describe("Scope")
          .optional(),
        limit: z.number().min(1).max(20).describe("Max results").optional(),
      },
    },
    async (args) => {
      const recall = new Recall();
      const [facts, skills] = await Promise.all([
        store.listFacts({
          limit: 0,
          experimentId: args.experimentId as string | undefined,
        }),
        store.listSkills({
          limit: 0,
          experimentId: args.experimentId as string | undefined,
        }),
      ]);
      recall.index(facts, skills);
      const hits = recall.search({
        query: String(args.query ?? ""),
        scope: (args.scope ?? "all") as "facts" | "skills" | "all",
        limit: Number(args.limit ?? 5),
      });
      // 只暴露 verified skill（与注入层一致）
      hits.skills = hits.skills.filter((h) =>
        isSkillVisible(h.record.evalStatus),
      );
      return {
        content: [{ type: "text", text: JSON.stringify(hits, null, 2) }],
      };
    },
  );

  server.registerTool(
    "evolution_list",
    {
      title: "Evolution List",
      description:
        "List facts/skills metadata for an experiment (default: current workspace).",
      inputSchema: {
        experimentId: z
          .string()
          .describe("Workspace experiment id; omit for default")
          .optional(),
        kind: z.enum(["facts", "skills", "all"]).optional(),
      },
    },
    async (args) => {
      const expId = (args.experimentId as string | undefined) ?? defaultExpId;
      const kind = (args.kind as string | undefined) ?? "all";
      const out: Record<string, unknown> = {};
      if (kind === "facts" || kind === "all") {
        out.facts = (
          await store.listFacts({ limit: 0, experimentId: expId })
        ).map(
          (f) => ({
            factId: f.factId,
            subject: f.subject,
            statement: f.statement.slice(0, 200),
            tags: f.tags,
            source: f.source,
          }),
        );
      }
      if (kind === "skills" || kind === "all") {
        out.skills = (
          await store.listSkills({ limit: 0, experimentId: expId })
        ).map(
          (s) => ({
            skillId: s.skillId,
            name: s.name,
            evalStatus: s.evalStatus ?? "verified",
            sourceFactIds: s.sourceFactIds,
          }),
        );
      }
      return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
    },
  );

  server.registerTool(
    "evolution_metrics",
    {
      title: "Evolution Metrics",
      description:
        "Compute M1-M6 metrics for an experiment (default: current workspace).",
      inputSchema: {
        experimentId: z
          .string()
          .describe("Workspace experiment id; omit for default")
          .optional(),
      },
    },
    async (args) => {
      const expId = (args.experimentId as string | undefined) ?? defaultExpId;
      const [facts, skills, audit] = await Promise.all([
        store.listFacts({ limit: 0, experimentId: expId }),
        store.listSkills({ limit: 0, experimentId: expId }),
        store.listAudit(),
      ]);
      const wsAudit = audit.filter((a) => a.experimentId === expId);
      // M5：配置驱动的 reflector 成本估算（src/cost.ts）。
      const { estimateDailyLlmCost, DEFAULT_PRICES } = await import(
        "./cost.js"
      );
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
          payload: a.payload,
        })),
        costInput: {
          llmCalls: cost.reflectionsPerDay,
          estCostPerCall:
            cost.dailyCost / Math.max(1, cost.reflectionsPerDay),
          days: 1,
        },
      });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              ms.map((m) => ({
                id: m.id,
                value: m.value,
                target: m.target,
                pass: m.pass,
                method: m.method,
                note: m.note,
              })),
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerTool(
    "evolution_recall_facts",
    {
      title: "Evolution Recall Facts",
      description:
        "List evidence-backed facts for an experiment (default: current workspace). Read-only; use the DSH plugin for writes (evidence-gated evolution_record).",
      inputSchema: {
        experimentId: z
          .string()
          .describe("Workspace experiment id; omit for default")
          .optional(),
        subjectPrefix: z
          .string()
          .describe("Optional subject prefix filter (case-insensitive)")
          .optional(),
        limit: z.number().min(1).max(100).describe("Max facts").optional(),
      },
    },
    async (args) => {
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
    },
  );

  server.registerTool(
    "evolution_archive_query",
    {
      title: "Evolution Archive Query",
      description:
        "Query the RSI variant archive: pareto (Pareto front), lineage (ancestor chain of one variant), or all.",
      inputSchema: {
        query: z.enum(["pareto", "lineage", "all"]).describe("Query kind"),
        variantId: z
          .string()
          .describe("Required for query=lineage")
          .optional(),
        experimentId: z
          .string()
          .describe("Workspace experiment id; omit for default")
          .optional(),
        limit: z.number().min(1).max(100).describe("Max variants").optional(),
      },
    },
    async (args) => {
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
    },
  );

  server.registerTool(
    "evolution_rsi_status",
    {
      title: "Evolution RSI Status",
      description:
        "Report RSI loop state: generation/ticks, best variant, MAP-Elites cells and the proposal-strategy bandit arms.",
      inputSchema: {
        experimentId: z
          .string()
          .describe("Workspace experiment id; omit for default")
          .optional(),
      },
    },
    async (args) => {
      const expId = (args.experimentId as string | undefined) ?? defaultExpId;
      const [state, variants] = await Promise.all([
        store.getRsiState(),
        store.listVariants({ limit: 0, ...(expId ? { experimentId: expId } : {}) }),
      ]);
      const { describeBandit } = await import("./rsi/bandit.js");
      const passed = variants.filter((v) => v.evalReport.passed);
      const out = {
        generation: state.generation,
        totalTicks: state.totalTicks,
        lastTickAt: state.lastTickAt,
        bestVariantId: state.bestVariantId,
        bestQuality: state.bestQuality,
        elites: state.elites ?? {},
        bandit: state.bandit ?? {},
        banditSummary: describeBandit(state.bandit ?? {}),
        variants: {
          total: variants.length,
          passed: passed.length,
          rejected: variants.length - passed.length,
          applied: variants.filter((v) => v.status === "applied").length,
        },
      };
      return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
    },
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

/** 默认 storage root（与 store/index 一致）。 */
export function defaultEvolutionStorageRoot(): string {
  const home = process.env.HOME ?? process.env.USERPROFILE ?? ".";
  return `${home}/.dsh/self-evolution`;
}

export type { EvolutionStore };
