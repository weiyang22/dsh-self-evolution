#!/usr/bin/env node
/**
 * MCP 桥接 server CLI 入口。
 *
 * 用法：
 *   tsx src/mcp-server-cli.ts [--storage-root <root>] [--workspace <cwd>]
 *
 * 例：
 *   tsx src/mcp-server-cli.ts --workspace /path/to/wanttodo
 */
import { runEvolutionMcpServer, defaultEvolutionStorageRoot } from "./mcp-server.js";

function parseArgv(argv: string[]): {
  storageRoot: string;
  cwd?: string;
} {
  let storageRoot = defaultEvolutionStorageRoot();
  let cwd: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--storage-root" || a === "--storageRoot") {
      storageRoot = argv[++i] ?? storageRoot;
    } else if (a === "--workspace" || a === "--cwd") {
      cwd = argv[++i];
    } else if (a === "--help" || a === "-h") {
      console.log(
        "dsh-self-evolution MCP server (v2.4)\n\n" +
          "Usage:\n" +
          "  tsx src/mcp-server-cli.ts [--storage-root <root>] [--workspace <cwd>]\n\n" +
          "Tools (read-only): evolution_search / evolution_list / evolution_metrics /\n" +
          "  evolution_recall_facts / evolution_archive_query / evolution_rsi_status\n\n" +
          "SDK resolution: local node_modules first, then DSH_MAIN_PACKAGE_JSON checkout.\n" +
          "Run standalone hosts (Codex / Antigravity / any MCP client) with:\n" +
          "  pnpm add @modelcontextprotocol/sdk zod\n" +
          "See docs/hosts.md for host-specific wiring.",
      );
      process.exit(0);
    }
  }
  return { storageRoot, cwd };
}

void runEvolutionMcpServer(parseArgv(process.argv.slice(2))).catch((err: unknown) => {
  console.error(`[dsh-self-evolution] MCP server error: ${(err as Error).message}`);
  process.exit(1);
});
