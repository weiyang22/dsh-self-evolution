/**
 * MCP 桥接 server（v2.4.2 修复版）。
 */
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { workspaceExperimentId } from "./scope.js";
import type { EvolutionStore } from "./store.js";

export interface McpServerOptions { storageRoot: string; cwd?: string; }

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
  throw new Error("无法定位 DSH 主仓（deepseek-harness/package.json）。请设置 DSH_MAIN_PACKAGE_JSON。");
}

interface McpToolHandler { (args: Record<string, unknown>): Promise<{ content: Array<{ type: "text"; text: string }> }>; }
interface McpServerHandle {
  registerTool(name: string, def: { title: string; description: string; inputSchema: unknown }, handler: McpToolHandler): void;
  connect(transport: unknown): Promise<void>;
}
interface ZodTypeLike { describe(s: string): ZodTypeLike; optional(): ZodTypeLike; }
interface ZodNumberLike extends ZodTypeLike { min(n: number): ZodNumberLike; max(n: number): ZodNumberLike; }
interface ZodAny { string(): ZodTypeLike; number(): ZodNumberLike; enum<V extends readonly [string, ...string[]]>(values: V): ZodTypeLike; }

async function loadSdk(): Promise<{
  McpServer: new (info: { name: string; version: string }, opts: { capabilities: { tools: { listChanged: boolean } } }) => McpServerHandle;
  StdioServerTransport: new () => unknown;
  z: ZodAny;
}> {
  const { createRequire } = await import("node:module");
  const candidates: Array<{ label: string; anchor: string }> = [{ label: "plugin", anchor: import.meta.url }];
  try { candidates.push({ label: "dsh-main", anchor: dshMainPackageJson() }); } catch { /* standalone */ }
  const errors: string[] = [];
  for (const candidate of candidates) {
    try {
      const req = createRequire(candidate.anchor);
      const sdkMod = req("@modelcontextprotocol/sdk/server/mcp.js") as { McpServer: new (info: { name: string; version: string }, opts: { capabilities: { tools: { listChanged: boolean } } }) => McpServerHandle };
      const stdioMod = req("@modelcontextprotocol/sdk/server/stdio.js") as { StdioServerTransport: new () => unknown };
      const zodMod = req("zod") as unknown as ZodAny;
      return { McpServer: sdkMod.McpServer, StdioServerTransport: stdioMod.StdioServerTransport, z: zodMod };
    } catch (err) {
      errors.push(`${candidate.label}: ${(err as Error).message}`);
    }
  }
  throw new Error(`cannot load @modelcontextprotocol/sdk + zod. Attempts: ${errors.join(" | ")}`);
}

export async function runEvolutionMcpServer(options: McpServerOptions): Promise<void> {
  const { McpServer, StdioServerTransport, z } = await loadSdk();
  const { EvolutionStore } = await import("./store.js");
  const { Recall } = await import("./recall.js");
  const { computeMetrics } = await import("./metrics.js");
  const { isSkillVisible } = await import("./g2-eval.js");

  const openFreshStore = async (): Promise<EvolutionStore> => {
    const s = new EvolutionStore({ root: options.storageRoot, requireAudit: false });
    await s.init();
    return s;
  };
  await openFreshStore();

  const defaultExpId = options.cwd
    ? workspaceExperimentId({ session: { header: { cwd: options.cwd } } } as never)
    : undefined;

  const server = new McpServer({ name: "dsh-self-evolution", version: "2.4.2" }, { capabilities: { tools: { listChanged: true } } });

  server.registerTool(
    "evolution_search",
    {
      title: "Evolution Search",
      description: "Search evolution facts/skills by BM25 (CJK-aware). Defaults to the configured workspace experimentId.",
      inputSchema: {
        query: z.string().describe("Free-text query"),
        experimentId: z.string().describe("Workspace experiment id; omit for default workspace").optional(),
        scope: z.enum(["facts", "skills", "all"]).describe("Scope").optional(),
        limit: z.number().min(1).max(20).describe("Max results").optional(),
      },
    },
    async (args) => {
      const store = await openFreshStore();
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
    },
  );

  server.registerTool(
    "evolution_list",
    {
      title: "Evolution List",
      description: "List facts/skills metadata for an experiment (default: current workspace).",
      inputSchema: {
        experimentId: z.string().optional(),
        kind: z.enum(["facts", "skills", "all"]).optional(),
      },
    },
    async (args) => {
      const store = await openFreshStore();
      const expId = (args.experimentId as string | undefined) ?? defaultExpId;
      const kind = (args.kind as string | undefined) ?? "all";
      const out: Record<string, unknown> = {};
      if (kind === "facts" || kind === "all") {
        out.facts = (await store.listFacts({ limit: 0, experimentId: expId })).map((f) => ({
          factId: f.factId, subject: f.subject, statement: f.statement.slice(0, 200), tags: f.tags, source: f.source,
        }));
      }
      if (kind === "skills" || kind === "all") {
        out.skills = (await store.listSkills({ limit: 0, experimentId: expId })).map((s) => ({
          skillId: s.skillId, name: s.name, evalStatus: s.evalStatus ?? "verified", sourceFactIds: s.sourceFactIds,
        }));
      }
      return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
    },
  );

  server.registerTool(
    "evolution_metrics",
    {
      title: "Evolution Metrics",
      description: "Compute M1-M6 metrics for an experiment (default: current workspace).",
      inputSchema: { experimentId: z.string().optional() },
    },
    async (args) => {
      const store = await openFreshStore();
      const expId = (args.experimentId as string | undefined) ?? defaultExpId;
      const [facts, skills, audit] = await Promise.all([
        store.listFacts({ limit: 0, experimentId: expId }),
        store.listSkills({ limit: 0, experimentId: expId }),
        store.listAudit({ limit: 0, ...(expId ? { experimentId: expId } : {}) }),
      ]);
      const wsAudit = expId ? audit.filter((a) => a.experimentId === expId) : audit;
      const { estimateDailyLlmCost, DEFAULT_PRICES } = await import("./cost.js");
      const cost = estimateDailyLlmCost({
        turnsPerDay: 50, turnInterval: 10, inputTokensPerReflection: 1500, outputTokensPerReflection: 400, ...DEFAULT_PRICES,
      });
      const ms = computeMetrics({
        facts, skills,
        audit: wsAudit.map((a) => ({ eventType: a.eventType, occurredAt: a.occurredAt, experimentId: a.experimentId, payload: a.payload })),
        expectedExperimentId: expId,
        costInput: { llmCalls: cost.reflectionsPerDay, estCostPerCall: cost.dailyCost / Math.max(1, cost.reflectionsPerDay), days: 1 },
      });
      return { content: [{ type: "text", text: JSON.stringify(ms, null, 2) }] };
    },
  );

  server.registerTool(
    "evolution_recall_facts",
    {
      title: "Evolution Recall Facts",
      description: "List evidence-backed facts for an experiment (default: current workspace). Read-only.",
      inputSchema: {
        experimentId: z.string().optional(),
        subjectPrefix: z.string().optional(),
        limit: z.number().min(1).max(100).optional(),
      },
    },
    async (args) => {
      const store = await openFreshStore();
      const expId = (args.experimentId as string | undefined) ?? defaultExpId;
      const prefix = ((args.subjectPrefix as string | undefined) ?? "").toLowerCase();
      const facts = await store.listFacts({ limit: 0, experimentId: expId });
      const hits = facts
        .filter((f) => (prefix ? f.subject.toLowerCase().startsWith(prefix) : true))
        .slice(0, Number(args.limit ?? 20))
        .map((f) => ({
          factId: f.factId, subject: f.subject, statement: f.statement, tags: f.tags, source: f.source,
          evidenceRefs: f.evidenceRefs?.map((r) => ({ path: r.path, startLine: r.startLine, endLine: r.endLine, symbol: r.symbol })),
        }));
      return { content: [{ type: "text", text: JSON.stringify(hits, null, 2) }] };
    },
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
    async (args) => {
      const store = await openFreshStore();
      const expId = (args.experimentId as string | undefined) ?? defaultExpId;
      const { paretoFront, lineageOf } = await import("./rsi/archive.js");
      const variants = await store.listVariants({ limit: 0, ...(expId ? { experimentId: expId } : {}) });
      const kind = String(args.query ?? "all");
      let out: unknown;
      if (kind === "pareto") {
        out = paretoFront(variants).map((v) => ({
          variantId: v.variantId, kind: v.kind, target: v.target, quality: v.metrics.quality, cost: v.metrics.cost, novelty: v.metrics.novelty, status: v.status,
        }));
      } else if (kind === "lineage") {
        const id = args.variantId as string | undefined;
        if (!id) throw new Error("variantId is required for query=lineage");
        const byId = new Map(variants.map((v) => [v.variantId, v]));
        const v = byId.get(id);
        if (!v) throw new Error(`variant not found: ${id}`);
        out = lineageOf(v, byId).map((x) => ({ variantId: x.variantId, parentId: x.parentId, target: x.target, passed: x.evalReport.passed, quality: x.metrics.quality }));
      } else {
        out = variants.slice(0, Number(args.limit ?? 50)).map((v) => ({
          variantId: v.variantId, kind: v.kind, target: v.target, status: v.status, islandId: v.islandId, featureCell: v.featureCell, quality: v.metrics.quality, generation: v.generation,
        }));
      }
      return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
    },
  );

  server.registerTool(
    "evolution_rsi_status",
    {
      title: "Evolution RSI Status",
      description: "Report RSI loop state: generation/ticks, best variant, MAP-Elites cells and bandit arms.",
      inputSchema: { experimentId: z.string().optional() },
    },
    async (args) => {
      const store = await openFreshStore();
      const expId = (args.experimentId as string | undefined) ?? defaultExpId;
      const [state, variants] = await Promise.all([
        store.getRsiState(expId),
        store.listVariants({ limit: 0, ...(expId ? { experimentId: expId } : {}) }),
      ]);
      const { describeBandit } = await import("./rsi/bandit.js");
      const passed = variants.filter((v) => v.evalReport.passed);
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            generation: state.generation, totalTicks: state.totalTicks, lastTickAt: state.lastTickAt,
            bestVariantId: state.bestVariantId, bestQuality: state.bestQuality,
            elites: state.elites ?? {}, bandit: state.bandit ?? {}, banditSummary: describeBandit(state.bandit ?? {}),
            variants: { total: variants.length, passed: passed.length, rejected: variants.length - passed.length, applied: variants.filter((v) => v.status === "applied").length },
          }, null, 2),
        }],
      };
    },
  );

  await server.connect(new StdioServerTransport());
}

export function defaultEvolutionStorageRoot(): string {
  return path.join(os.homedir(), ".dsh", "self-evolution");
}

export type { EvolutionStore };
