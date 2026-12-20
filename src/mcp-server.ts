/**
 * MCP 跨宿主自然语言桥接 server（v2.7.0）：
 *
 * v2.6.0（R07 / R08 / R09）+ v2.7.0 完整闭环升级：
 * 1. 基于 `store.getRevision()` 的进程内 BM25 索引缓存，revision 未变零重建；
 * 2. `evolution_search` / `evolution_recall_facts` 接入 `computeFactStaleness` 证据新鲜度标注；
 * 3. `evolution_metrics` 暴露 `budget-ledger.json` 真实当日消耗与剩余额度；
 * 4. 补齐完整生命周期工具：`evolution_audit`（只读巡检）、`evolution_forget`（`--writable` 门禁）
 *    与 `evolution_promote`（`--writable` 门禁，≥3 条同工作区有效事实晋升为 pending-eval 技能）。
 */
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeWorkspacePath, workspaceExperimentIdFromPath } from "./scope.js";
import type { EvolutionStore } from "./store.js";
import type { IEvolutionStore } from "./store-interface.js";
import type { EvidenceRef } from "./types.js";
import { EvidenceGateError, verifyEvidenceRefs } from "./evidence-gate.js";
import { auditRef, type AuditSummary, type EvidenceAuditRow, type EvidenceVerdict } from "./evidence-audit.js";
import { findDuplicate } from "./dedup.js";
import { Promoter, renderSkillMarkdown } from "./promoter.js";
import { Recall, visibleFacts } from "./recall.js";
import { computeFactStaleness } from "./staleness.js";
import { PersistentBudgetGuard } from "./rsi/budget-ledger.js";
import { buildScopedRsiStatusPayload } from "./v250-wiring.js";

export type McpStorageBackend = "auto" | "file" | "sqlite";

export interface McpServerOptions {
  storageRoot: string;
  cwd?: string;
  backend?: McpStorageBackend;
  writable?: boolean;
}

export function buildMcpNaturalLanguageInstructions(writable: boolean): string {
  const lines = [
    "## Self-Evolution Project Memory (Natural-Language Assistant)",
    "Use this shared project memory naturally without asking the user for tool names, record IDs, experiment IDs, evidence_refs, or SHA-256 hashes.",
    "Before answering project-specific architecture, convention, or debugging questions, call `evolution_search` to recall verified project rules and skills.",
    "Use `evolution_rsi_status`, `evolution_archive_query`, or `evolution_audit` when the user asks about self-evolution progress, Pareto variants, or evidence health.",
  ];
  if (writable) {
    lines.push(
      "When the user asks you to remember a project rule, bug fix, or convention, inspect the supporting workspace file first, compute the line-range or file SHA-256 hash, and persist it with `evolution_record` (G1 evidence gate is enforced automatically). Use `evolution_forget` to retire obsolete facts and `evolution_promote` when >=3 consistent facts form a reusable skill.",
    );
  } else {
    lines.push(
      "This MCP bridge is currently in read-only mode. To enable evidence-gated natural-language writes from this host, start the bridge with `--writable` or `EVOLUTION_MCP_WRITABLE=true`.",
    );
  }
  return lines.join("\n");
}

export function resolveMcpWorkspaceContext(cwd?: string): {
  resolvedCwd?: string;
  experimentId?: string;
} {
  const trimmed = cwd?.trim();
  if (!trimmed) return {};
  const resolvedCwd = normalizeWorkspacePath(trimmed);
  const experimentId = workspaceExperimentIdFromPath(resolvedCwd);
  return { resolvedCwd, experimentId };
}

export function detectMcpStorageBackend(
  storageRoot: string,
  preferred: McpStorageBackend = "auto",
): "file" | "sqlite" {
  if (preferred === "file" || preferred === "sqlite") return preferred;
  const dbPath = path.join(path.resolve(storageRoot), "evolution.db");
  return existsSync(dbPath) ? "sqlite" : "file";
}

export async function withFreshMcpStore<T>(
  options: { storageRoot: string; backend?: McpStorageBackend; requireAudit: boolean },
  fn: (store: IEvolutionStore, activeBackend: "file" | "sqlite") => Promise<T>,
): Promise<T> {
  const activeBackend = detectMcpStorageBackend(options.storageRoot, options.backend ?? "auto");
  if (activeBackend === "sqlite") {
    const { SqliteStore } = await import("./sqlite-store.js");
    const dbPath = path.join(path.resolve(storageRootPath(options.storageRoot)), "evolution.db");
    const sqlite = new SqliteStore({
      root: dbPath,
      requireAudit: options.requireAudit,
    });
    await sqlite.init();
    try {
      return await fn(sqlite, "sqlite");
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

function storageRootPath(storageRoot: string): string {
  return path.resolve(storageRoot);
}

/** v2.7.0：基于 store.getRevision() 的轻量 BM25 缓存，避免高频检索每次全量重建索引。 */
interface CachedRecallEntry {
  revision: string;
  recall: Recall;
}
const mcpRecallCache = new Map<string, CachedRecallEntry>();

export async function getCachedMcpRecall(
  store: IEvolutionStore,
  cacheKey: string,
  experimentId?: string,
): Promise<{ recall: Recall; cacheHit: boolean; revision: string }> {
  const revision = await store.getRevision();
  const cached = mcpRecallCache.get(cacheKey);
  if (cached && cached.revision === revision) {
    return { recall: cached.recall, cacheHit: true, revision };
  }
  const recall = new Recall();
  const [facts, skills] = await Promise.all([
    store.listFacts({ limit: 0, ...(experimentId ? { experimentId } : {}) }),
    store.listSkills({ limit: 0, ...(experimentId ? { experimentId } : {}) }),
  ]);
  recall.index(facts, skills);
  recall.setSyncedRevision(revision);
  mcpRecallCache.set(cacheKey, { revision, recall });
  if (mcpRecallCache.size > 32) {
    const oldest = mcpRecallCache.keys().next().value;
    if (oldest !== undefined) mcpRecallCache.delete(oldest);
  }
  return { recall, cacheHit: false, revision };
}

export function _clearMcpRecallCacheForTest(): void {
  mcpRecallCache.clear();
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

export interface McpForgetFactResult {
  status: "forgotten" | "rejected";
  backend: "file" | "sqlite";
  experimentId: string;
  factId: string;
  tombstoneFactId?: string;
  reason?: string;
}

export interface McpPromoteSkillInput {
  name: string;
  description: string;
  content?: string;
  sourceFactIds: string[];
}

export interface McpPromoteSkillResult {
  status: "promoted" | "rejected";
  backend: "file" | "sqlite";
  experimentId: string;
  skillId?: string;
  name?: string;
  evalStatus?: string;
  reason?: string;
}

/**
 * 跨宿主受控写入原语（v2.6.0：严格对齐 DSH 写入规则，修复 R07 / R08 / R09）。
 */
export async function recordFactViaMcpGate(
  options: {
    storageRoot: string;
    backend?: McpStorageBackend;
    workspaceCwd: string;
    defaultExperimentId: string;
    strictWorkspaceBinding?: boolean;
  },
  input: McpRecordFactInput,
): Promise<McpRecordFactResult> {
  const workspaceRoot = normalizeWorkspacePath(options.workspaceCwd);
  const requestedExp = input.experimentId?.trim();
  const expId = options.strictWorkspaceBinding
    ? options.defaultExperimentId
    : requestedExp || options.defaultExperimentId;
  const source = `agent:${workspaceRoot}`;
  const refs: EvidenceRef[] = input.evidenceRefs.map((r) => ({ ...r }));

  return withFreshMcpStore(
    { storageRoot: options.storageRoot, backend: options.backend, requireAudit: true },
    async (store, backend) => {
      if (
        options.strictWorkspaceBinding &&
        requestedExp &&
        requestedExp !== options.defaultExperimentId
      ) {
        const reason = `cross-workspace write denied in bound mode (${requestedExp} != ${options.defaultExperimentId})`;
        await store.recordRejectedFact({
          reason,
          source,
          evidenceRefs: refs,
          experimentId: options.defaultExperimentId,
          subject: input.subject,
        });
        return {
          status: "rejected",
          backend,
          experimentId: options.defaultExperimentId,
          reason,
        };
      }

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
      const existingById = new Map(existing.map((f) => [f.factId, f]));

      // R08 修复：校验所有 supersedes 目标必须存在且归属当前工作区，拒绝跨项目/未知 ID
      const explicitSupersedes = (input.supersedes ?? [])
        .map((id) => id.trim())
        .filter((id) => id.length > 0);
      for (const supId of explicitSupersedes) {
        if (!existingById.has(supId)) {
          const reason = `supersedes target "${supId}" not found in workspace "${expId}"`;
          await store.recordRejectedFact({
            reason,
            source,
            evidenceRefs: refs,
            experimentId: expId,
            subject: input.subject,
          });
          return { status: "rejected", backend, experimentId: expId, reason };
        }
      }

      // R07 修复：与 DSH tools.ts 共用活动事实集（跳过已遗忘/被取代及本次显式替代的目标）
      const activeFacts = visibleFacts(existing);
      const explicitSet = new Set(explicitSupersedes);
      const dedupCorpus = activeFacts.filter((f) => !explicitSet.has(f.factId));

      const dup = findDuplicate(
        { subject: input.subject, statement: input.statement },
        dedupCorpus,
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

      const supersedes = [...explicitSupersedes];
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

/** v2.7.0：跨宿主受控遗忘原语（严格绑定当前工作区，写入墓碑取代记录并落审计）。 */
export async function forgetFactViaMcpGate(
  options: {
    storageRoot: string;
    backend?: McpStorageBackend;
    workspaceCwd: string;
    defaultExperimentId: string;
  },
  input: { factId: string; reason?: string },
): Promise<McpForgetFactResult> {
  const workspaceRoot = normalizeWorkspacePath(options.workspaceCwd);
  const expId = options.defaultExperimentId;
  const factId = input.factId.trim();

  return withFreshMcpStore(
    { storageRoot: options.storageRoot, backend: options.backend, requireAudit: true },
    async (store, backend) => {
      const target = await store.getFact(factId);
      if (!target || (target.experimentId ?? "default") !== expId) {
        return {
          status: "rejected",
          backend,
          experimentId: expId,
          factId,
          reason: `fact "${factId}" not found in workspace "${expId}"`,
        };
      }
      const tombstone = await store.putFact({
        subject: `forgotten:${target.subject}`,
        statement: input.reason?.trim()
          ? `Forgotten via MCP: ${input.reason.trim()}`
          : "Forgotten via MCP",
        tags: ["forgotten"],
        evidenceRefs: target.evidenceRefs,
        supersedes: [target.factId],
        source: `agent:${workspaceRoot}`,
        sourceUri: "mcp://dsh-self-evolution/evolution_forget",
        experimentId: expId,
      });
      return {
        status: "forgotten",
        backend,
        experimentId: expId,
        factId: target.factId,
        tombstoneFactId: tombstone.factId,
      };
    },
  );
}

/** v2.7.0：跨宿主受控技能晋升原语（要求 >=3 条同工作区有效事实，写入 pending-eval 技能）。 */
export async function promoteSkillViaMcpGate(
  options: {
    storageRoot: string;
    backend?: McpStorageBackend;
    workspaceCwd: string;
    defaultExperimentId: string;
  },
  input: McpPromoteSkillInput,
): Promise<McpPromoteSkillResult> {
  const workspaceRoot = normalizeWorkspacePath(options.workspaceCwd);
  const expId = options.defaultExperimentId;
  const uniqueIds = [...new Set(input.sourceFactIds.map((id) => id.trim()).filter(Boolean))];

  return withFreshMcpStore(
    { storageRoot: options.storageRoot, backend: options.backend, requireAudit: true },
    async (store, backend) => {
      if (uniqueIds.length < 3) {
        return {
          status: "rejected",
          backend,
          experimentId: expId,
          reason: `skill promotion requires at least 3 distinct active facts (got ${uniqueIds.length})`,
        };
      }
      const allFacts = visibleFacts(await store.listFacts({ limit: 0, experimentId: expId }));
      const byId = new Map(allFacts.map((f) => [f.factId, f]));
      const chosen = uniqueIds.map((id) => byId.get(id)).filter((f): f is NonNullable<typeof f> => Boolean(f));
      if (chosen.length !== uniqueIds.length) {
        const missing = uniqueIds.filter((id) => !byId.has(id));
        return {
          status: "rejected",
          backend,
          experimentId: expId,
          reason: `source facts not found or inactive in workspace "${expId}": ${missing.join(", ")}`,
        };
      }

      const evidenceRefs = chosen.flatMap((f) => f.evidenceRefs);
      const promoter = new Promoter();
      const body = input.content?.trim() || promoter.draftStrategyTemplate(chosen).content;
      const rendered = body.trimStart().startsWith("---")
        ? body
        : renderSkillMarkdown({
            name: input.name.trim(),
            description: input.description.trim(),
            content: body,
            invocation: { modelInvocable: true, userInvocable: false },
            sourceFactIds: uniqueIds,
            evidenceRefs,
          });

      const skill = await store.putSkill({
        name: input.name.trim(),
        description: input.description.trim(),
        content: rendered,
        invocation: { modelInvocable: true, userInvocable: false },
        sourceFactIds: uniqueIds,
        evidenceRefs,
        source: `agent:${workspaceRoot}`,
        sourceUri: "mcp://dsh-self-evolution/evolution_promote",
        experimentId: expId,
        evalStatus: "pending-eval",
      });

      return {
        status: "promoted",
        backend,
        experimentId: expId,
        skillId: skill.skillId,
        name: skill.name,
        evalStatus: skill.evalStatus ?? "pending-eval",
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
  const { computeMetrics } = await import("./metrics.js");
  const { isSkillVisible } = await import("./g2-eval.js");

  const storageRoot = path.resolve(options.storageRoot);
  const backend = options.backend ?? "auto";
  const writable = Boolean(options.writable);
  const { resolvedCwd, experimentId: defaultExpId } = resolveMcpWorkspaceContext(options.cwd);

  // R09 修复：绑定工作区模式严格锁定当前工作区，禁止工具参数越权读取其他项目；
  // 仅在宿主显式传入 `--all-workspaces`（defaultExpId === undefined）时才允许参数指定 experimentId。
  const effectiveExpId = (argExp: unknown): string | undefined => {
    if (defaultExpId !== undefined) return defaultExpId;
    return typeof argExp === "string" && argExp.trim() ? argExp.trim() : undefined;
  };

  await withFreshMcpStore({ storageRoot, backend, requireAudit: false }, async () => undefined);

  const server = new McpServer(
    { name: "dsh-self-evolution", version: "2.7.0" },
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
        "Search project memory (verified facts & skills) by BM25 (CJK-aware) with revision-aware caching and staleness annotations. Strictly scoped to the bound workspace.",
      inputSchema: {
        query: z.string().describe("Free-text query"),
        experimentId: z
          .string()
          .describe("Workspace experimentId (honored only when --all-workspaces is enabled)")
          .optional(),
        scope: z.enum(["facts", "skills", "all"]).describe("Scope").optional(),
        limit: z.number().min(1).max(20).describe("Max results").optional(),
      },
    },
    async (args) =>
      withFreshMcpStore({ storageRoot, backend, requireAudit: false }, async (store, activeBackend) => {
        const expId = effectiveExpId(args.experimentId);
        const cacheKey = `${storageRoot}|${activeBackend}|${expId ?? "*"}`;
        const { recall } = await getCachedMcpRecall(store, cacheKey, expId);
        const hits = recall.search({
          query: String(args.query ?? ""),
          scope: (args.scope ?? "all") as "facts" | "skills" | "all",
          limit: Number(args.limit ?? 5),
        });
        hits.skills = hits.skills.filter((h) => isSkillVisible(h.record.evalStatus));
        const staleMemo = new Map();
        const factsWithStaleness = await Promise.all(
          hits.facts.map(async (h) => {
            if (!resolvedCwd) return h;
            const stale = await computeFactStaleness(h.record, staleMemo).catch(() => null);
            return stale ? { ...h, staleness: stale.status } : h;
          }),
        );
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ facts: factsWithStaleness, skills: hits.skills }, null, 2),
            },
          ],
        };
      }),
  );

  server.registerTool(
    "evolution_list",
    {
      title: "Evolution List",
      description: "List active facts/skills metadata for the bound workspace.",
      inputSchema: {
        experimentId: z.string().optional(),
        kind: z.enum(["facts", "skills", "all"]).optional(),
      },
    },
    async (args) =>
      withFreshMcpStore({ storageRoot, backend, requireAudit: false }, async (store) => {
        const expId = effectiveExpId(args.experimentId);
        const kind = (args.kind as string | undefined) ?? "all";
        const out: Record<string, unknown> = {};
        if (kind === "facts" || kind === "all") {
          const allFacts = await store.listFacts({ limit: 0, experimentId: expId });
          out.facts = visibleFacts(allFacts).map((f) => ({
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
    "evolution_audit",
    {
      title: "Evolution Evidence Audit",
      description:
        "Audit active workspace facts against live source files to identify valid, stale, or missing evidence references.",
      inputSchema: {
        experimentId: z.string().optional(),
      },
    },
    async (args) =>
      withFreshMcpStore({ storageRoot, backend, requireAudit: false }, async (store) => {
        const expId = effectiveExpId(args.experimentId);
        const activeFacts = visibleFacts(await store.listFacts({ limit: 0, experimentId: expId }));
        const baseDir = resolvedCwd;
        const rows: EvidenceAuditRow[] = [];
        const summary: AuditSummary = {
          total: activeFacts.length,
          valid: 0,
          stale: 0,
          unverified: 0,
          staleFactIds: [],
        };
        for (const fact of activeFacts) {
          const refResults: Array<{ path: string; ok: boolean; reason?: string }> = [];
          let allOk = true;
          for (const ref of fact.evidenceRefs ?? []) {
            const r = await auditRef(ref, baseDir);
            refResults.push({ path: ref.path, ok: r.ok, reason: r.reason });
            if (!r.ok) allOk = false;
          }
          const verdict: EvidenceVerdict = !baseDir ? "unverified" : allOk ? "valid" : "stale";
          if (verdict === "valid") summary.valid += 1;
          else if (verdict === "stale") {
            summary.stale += 1;
            summary.staleFactIds.push(fact.factId);
          } else summary.unverified += 1;
          rows.push({
            factId: fact.factId,
            experimentId: fact.experimentId ?? "default",
            verdict,
            refs: refResults,
            subject: fact.subject,
          });
        }
        return { content: [{ type: "text", text: JSON.stringify({ rows, summary }, null, 2) }] };
      }),
  );

  server.registerTool(
    "evolution_metrics",
    {
      title: "Evolution Metrics",
      description:
        "Compute M1-M6 health & isolation metrics plus live daily budget-ledger usage for the bound workspace.",
      inputSchema: { experimentId: z.string().optional() },
    },
    async (args) =>
      withFreshMcpStore({ storageRoot, backend, requireAudit: false }, async (store) => {
        const expId = effectiveExpId(args.experimentId);
        const [facts, skills, audit, budgetStatus] = await Promise.all([
          store.listFacts({ limit: 0, experimentId: expId }),
          store.listSkills({ limit: 0, experimentId: expId }),
          store.listAudit({ limit: 0, ...(expId ? { experimentId: expId } : {}) }),
          new PersistentBudgetGuard(storageRoot).check(0),
        ]);
        const wsAudit = expId ? audit.filter((a) => a.experimentId === expId) : audit;
        const actualCalls = budgetStatus.snapshot.calls;
        const actualSpent = budgetStatus.snapshot.spentUsd;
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
            llmCalls: actualCalls,
            estCostPerCall: actualCalls > 0 ? actualSpent / actualCalls : 0,
            days: 1,
          },
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  ...ms,
                  budgetLedger: {
                    utcDate: budgetStatus.snapshot.utcDate,
                    allowed: budgetStatus.allowed,
                    calls: actualCalls,
                    spentUsd: actualSpent,
                    inputTokens: budgetStatus.snapshot.inputTokens,
                    outputTokens: budgetStatus.snapshot.outputTokens,
                    remainingUsd: budgetStatus.remainingUsd,
                    remainingCalls: budgetStatus.remainingCalls,
                    bySource: budgetStatus.snapshot.bySource,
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

  server.registerTool(
    "evolution_recall_facts",
    {
      title: "Evolution Recall Facts",
      description:
        "List active, evidence-backed facts (excluding forgotten/superseded records) with staleness status for the bound workspace.",
      inputSchema: {
        experimentId: z.string().optional(),
        subjectPrefix: z.string().optional(),
        limit: z.number().min(1).max(100).optional(),
      },
    },
    async (args) =>
      withFreshMcpStore({ storageRoot, backend, requireAudit: false }, async (store) => {
        const expId = effectiveExpId(args.experimentId);
        const prefix = ((args.subjectPrefix as string | undefined) ?? "").toLowerCase();
        // R07 修复：只返回可见有效事实（排除已 forget 与被取代的旧记录）
        const facts = visibleFacts(await store.listFacts({ limit: 0, experimentId: expId }));
        const filtered = facts
          .filter((f) => (prefix ? f.subject.toLowerCase().startsWith(prefix) : true))
          .slice(0, Number(args.limit ?? 20));
        const staleMemo = new Map();
        const hits = await Promise.all(
          filtered.map(async (f) => {
            const stale = resolvedCwd
              ? await computeFactStaleness(f, staleMemo).catch(() => null)
              : null;
            return {
              factId: f.factId,
              subject: f.subject,
              statement: f.statement,
              tags: f.tags,
              source: f.source,
              ...(stale ? { staleness: stale.status } : {}),
              evidenceRefs: f.evidenceRefs?.map((r) => ({
                path: r.path,
                startLine: r.startLine,
                endLine: r.endLine,
                symbol: r.symbol,
              })),
            };
          }),
        );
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
        const expId = effectiveExpId(args.experimentId);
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
        const expId = effectiveExpId(args.experimentId);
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
            .describe("Optional factIds in the current workspace superseded by this rule")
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
            strictWorkspaceBinding: true,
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

    server.registerTool(
      "evolution_forget",
      {
        title: "Evolution Forget Fact",
        description:
          "Retire an obsolete or incorrect fact in the bound workspace by appending a superseding tombstone record.",
        inputSchema: {
          fact_id: z.string().describe("Fact ID to retire in the current workspace"),
          reason: z.string().describe("Optional reason for forgetting the fact").optional(),
        },
      },
      async (args) => {
        const result = await forgetFactViaMcpGate(
          {
            storageRoot,
            backend,
            workspaceCwd: resolvedCwd,
            defaultExperimentId: defaultExpId,
          },
          {
            factId: String(args.fact_id ?? "").trim(),
            reason: typeof args.reason === "string" ? args.reason : undefined,
          },
        );
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      },
    );

    server.registerTool(
      "evolution_promote",
      {
        title: "Evolution Promote Skill",
        description:
          "Promote a verified cluster of >=3 consistent active facts in the bound workspace into a pending-eval skill.",
        inputSchema: {
          name: z.string().describe("Concise kebab-case skill name"),
          description: z.string().describe("Short description of when to apply this skill"),
          source_fact_ids: z
            .array(z.string())
            .describe("At least 3 active fact IDs from the current workspace"),
          content: z
            .string()
            .describe("Optional markdown body; auto-drafted from source facts if omitted")
            .optional(),
        },
      },
      async (args) => {
        const result = await promoteSkillViaMcpGate(
          {
            storageRoot,
            backend,
            workspaceCwd: resolvedCwd,
            defaultExperimentId: defaultExpId,
          },
          {
            name: String(args.name ?? "").trim(),
            description: String(args.description ?? "").trim(),
            sourceFactIds: Array.isArray(args.source_fact_ids)
              ? args.source_fact_ids.map(String)
              : [],
            content: typeof args.content === "string" ? args.content : undefined,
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

export type { EvolutionStore, IEvolutionStore };
