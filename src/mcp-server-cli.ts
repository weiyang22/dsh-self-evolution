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
        "dsh-self-evolution MCP server\n\n" +
          "Usage:\n" +
          "  tsx src/mcp-server-cli.ts [--storage-root <root>] [--workspace <cwd>]\n\n" +
          "Tools: evolution_search / evolution_list / evolution_metrics\n" +
          "Needs @modelcontextprotocol/sdk resolvable from DSH main checkout node_modules.",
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
