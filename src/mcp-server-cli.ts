#!/usr/bin/env node
/**
 * MCP 跨宿主桥接 CLI 入口（v2.5.2，适配 Codex / Antigravity / 任意 MCP 客户端）。
 *
 * v2.5.2 修复：
 * 1. 读取 `EVOLUTION_STORAGE_ROOT` 环境变量（此前 docs/hosts.md 有文档但代码未读取）；
 * 2. 默认将工作区归一化为 `path.resolve(workspace ?? EVOLUTION_WORKSPACE ?? process.cwd())`，
 *    彻底修复 Antigravity `--workspace "."` 与 Codex `cwd = "..."` 算错哈希、命中不到 DSH 记忆的问题；
 * 3. 支持 `--backend auto|file|sqlite`（及 `EVOLUTION_STORAGE_BACKEND`），自动识别 `evolution.db`；
 * 4. 支持 `--writable`（及 `EVOLUTION_MCP_WRITABLE=true`）开放统一 G1 门禁校验的 `evolution_record`。
 */
import path from "node:path";
import {
  defaultEvolutionStorageRoot,
  runEvolutionMcpServer,
  type McpServerOptions,
  type McpStorageBackend,
} from "./mcp-server.js";

function parseBoolEnv(raw: string | undefined): boolean {
  if (!raw) return false;
  return /^(1|true|yes|on)$/i.test(raw.trim());
}

function normalizeBackend(raw: string | undefined): McpStorageBackend {
  const v = raw?.trim().toLowerCase();
  if (v === "file" || v === "sqlite" || v === "auto") return v;
  return "auto";
}

export function parseMcpCliArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  currentCwd: string = process.cwd(),
): McpServerOptions & { help?: boolean } {
  let storageRoot = env.EVOLUTION_STORAGE_ROOT?.trim() || defaultEvolutionStorageRoot();
  let workspaceArg: string | undefined = env.EVOLUTION_WORKSPACE?.trim() || undefined;
  let allWorkspaces = false;
  let backend: McpStorageBackend = normalizeBackend(env.EVOLUTION_STORAGE_BACKEND);
  let writable = parseBoolEnv(env.EVOLUTION_MCP_WRITABLE);
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--storage-root" || a === "--storageRoot") {
      storageRoot = argv[++i] ?? storageRoot;
    } else if (a === "--workspace" || a === "--cwd") {
      workspaceArg = argv[++i];
    } else if (a === "--all-workspaces") {
      allWorkspaces = true;
    } else if (a === "--backend") {
      backend = normalizeBackend(argv[++i]);
    } else if (a === "--writable") {
      writable = true;
    } else if (a === "--read-only" || a === "--readonly") {
      writable = false;
    } else if (a === "--help" || a === "-h") {
      help = true;
    }
  }

  const resolvedStorageRoot = path.resolve(storageRoot);
  const resolvedCwd = allWorkspaces
    ? undefined
    : path.resolve(currentCwd, workspaceArg ?? ".");

  return {
    storageRoot: resolvedStorageRoot,
    ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
    backend,
    writable,
    ...(help ? { help: true } : {}),
  };
}

export const MCP_CLI_HELP = [
  "dsh-self-evolution MCP bridge (v2.5.2)",
  "",
  "Usage:",
  "  node --import tsx src/mcp-server-cli.ts [options]",
  "",
  "Options:",
  "  --storage-root <dir>     Storage root (env: EVOLUTION_STORAGE_ROOT, default: ~/.dsh/self-evolution)",
  "  --workspace <cwd>        Workspace directory (env: EVOLUTION_WORKSPACE, default: process.cwd())",
  "  --all-workspaces         Disable workspace scoping (search across all workspaces)",
  "  --backend <auto|file|sqlite>  Storage backend (env: EVOLUTION_STORAGE_BACKEND, default: auto)",
  "  --writable               Enable G1 evidence-gated evolution_record tool (env: EVOLUTION_MCP_WRITABLE=true)",
  "  --read-only              Force read-only mode (default)",
  "  -h, --help               Show this help",
  "",
  "Tools:",
  "  Read-only: evolution_search, evolution_list, evolution_metrics,",
  "             evolution_recall_facts, evolution_archive_query, evolution_rsi_status",
  "  Writable:  evolution_record (only when --writable / EVOLUTION_MCP_WRITABLE=true)",
].join("\n");

// 仅作为主模块直接执行时启动 stdio server（便于单测直接 import parseMcpCliArgs）
const invokedAsMain =
  typeof process.argv[1] === "string" &&
  /mcp-server-cli\.(ts|js|mjs|cjs)$/.test(process.argv[1]);

if (invokedAsMain) {
  const parsed = parseMcpCliArgs(process.argv.slice(2));
  if (parsed.help) {
    // eslint-disable-next-line no-console
    console.log(MCP_CLI_HELP);
    process.exit(0);
  }
  void runEvolutionMcpServer(parsed).catch((err: unknown) => {
    console.error(`[dsh-self-evolution] MCP server error: ${(err as Error).message}`);
    process.exit(1);
  });
}
