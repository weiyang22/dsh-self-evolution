/**
 * Unit tests for the MCP bridge server helpers (CLI arg parsing and default
 * storage root; no real process spawn).
 */
import { describe, expect, it } from "vitest";
import os from "node:os";
import path from "node:path";
import { defaultEvolutionStorageRoot } from "../src/mcp-server.js";

describe("mcp-server helpers", () => {
  it("default storage root under HOME/.dsh/self-evolution", () => {
    const root = defaultEvolutionStorageRoot();
    // 跨平台断言：Windows 下 path.join 产出反斜杠，不能写死 POSIX 分隔符。
    expect(root).toBe(path.join(os.homedir(), ".dsh", "self-evolution"));
    expect(path.isAbsolute(root)).toBe(true);
  });
});
