/**
 * Unit tests for the MCP bridge server helpers (CLI arg parsing and default
 * storage root; no real process spawn).
 */
import { describe, expect, it } from "vitest";
import { defaultEvolutionStorageRoot } from "../src/mcp-server.js";

describe("mcp-server helpers", () => {
  it("default storage root under HOME/.dsh/self-evolution", () => {
    const root = defaultEvolutionStorageRoot();
    expect(root).toContain(".dsh/self-evolution");
    expect(root.startsWith("/")).toBe(true);
  });
});
