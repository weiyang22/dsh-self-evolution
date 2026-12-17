import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  findSymbolRange,
  describeSymbolRelocation,
} from "../src/symbols.js";
import { parseTestScore, WorkspaceExecutor } from "../src/rsi/executor.js";
import { SandboxRunner } from "../src/rsi/sandbox.js";
import { normalizeCodeLine, structuralEcho } from "../src/outcomes.js";

const TIMEOUT = { timeout: 30_000 };

describe("symbol relocation (anti-refactor anchors)", () => {
  const tsSource = [
    "// header comment",
    "import { readFile } from 'node:fs/promises';",
    "",
    "export interface Widget {",
    "  id: string;",
    "}",
    "",
    "export class WidgetStore {",
    "  async load(id: string): Promise<Widget> {",
    "    return { id };",
    "  }",
    "}",
    "",
    "export function computeWidgetScore(w: Widget): number {",
    "  return w.id.length;",
    "}",
    "const cache = new Map<string, Widget>();",
  ].join("\n");

  it("locates a function declaration via the TypeScript AST", async () => {
    const found = await findSymbolRange(tsSource, "computeWidgetScore", "a.ts");
    expect(found).toEqual({ startLine: 14, endLine: 16, kind: "function", via: "ast" });
  });

  it("locates class, interface, method and const declarations", async () => {
    expect((await findSymbolRange(tsSource, "Widget", "a.ts"))?.kind).toBe("interface");
    expect((await findSymbolRange(tsSource, "WidgetStore", "a.ts"))?.kind).toBe("class");
    expect((await findSymbolRange(tsSource, "load", "a.ts"))?.kind).toBe("method");
    expect((await findSymbolRange(tsSource, "cache", "a.ts"))?.kind).toBe("const");
  });

  it("falls back to lexical scan for python", async () => {
    const py = ["def alpha():", "    return 1", "", "def compute_widget_score(w):", "    return len(w)", ""].join("\n");
    const found = await findSymbolRange(py, "compute_widget_score", "m.py");
    expect(found?.via).toBe("lexical");
    expect(found?.startLine).toBe(4);
    expect(found?.endLine).toBe(5);
  });

  it("returns null when the symbol is genuinely gone", async () => {
    expect(await findSymbolRange(tsSource, "vanishedSymbol", "a.ts")).toBeNull();
  });

  it("describes a relocation relative to the declared range", async () => {
    const moved = await describeSymbolRelocation(tsSource, "computeWidgetScore", "a.ts", {
      startLine: 3,
      endLine: 5,
    });
    expect(moved).toContain("lines 14-16");
    expect(
      await describeSymbolRelocation(tsSource, "computeWidgetScore", "a.ts", {
        startLine: 14,
        endLine: 16,
      }),
    ).toBeNull();
  });
});

describe("structural echo attribution (code reuse without prose reuse)", () => {
  it("normalizes code lines and rejects prose", () => {
    expect(normalizeCodeLine("    const total = compute(a, b); // sum")).toBe(
      "const total = compute(a, b);",
    );
    expect(normalizeCodeLine("plain english sentence here")).toBeNull();
    expect(normalizeCodeLine("const x=1")).toBe("const x=1");
  });

  it("credits a skill when two code lines are echoed", () => {
    const skill = "```ts\nconst retryBudget = 3;\nif (attempt >= retryBudget) throw new Error('x');\n```";
    const text = "const retryBudget = 3;\nif (attempt >= retryBudget) throw new Error('x');";
    expect(structuralEcho(skill, text)).toBeGreaterThanOrEqual(2);
  });
});

describe("executor score parsing", () => {
  it("parses vitest/jest/pytest/go/cargo styles", () => {
    expect(parseTestScore("Tests  5 passed | 1 failed", "", 1).score).toBeCloseTo(5 / 6);
    expect(parseTestScore("3 passed, 1 failed", "", 1)?.score).toBeCloseTo(0.75);
    expect(parseTestScore("", "2 failed, 1 error", 1).score).toBe(0);
    expect(parseTestScore("ok  3 tests", "", 0).score).toBe(1);
    // v2.4.2 F-11 接线：Vitest 多行汇总必须取 `Tests` 行而非 `Test Files` 行。
    expect(
      parseTestScore(" Test Files  1 failed | 4 passed (5)\n      Tests  2 failed | 40 passed (42)", "", 1).score,
    ).toBeCloseTo(40 / 42, 5);
  });

  it("falls back to exit code when no counters appear", () => {
    expect(parseTestScore("", "", 0)).toMatchObject({ score: 1, ok: true });
    expect(parseTestScore("", "", 2)).toMatchObject({ score: 0, ok: false });
    expect(parseTestScore("", "", 0, true).ok).toBe(false);
  });
});

describe("workspace executor (shadow worktree)", () => {
  let dir: string | undefined;

  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    dir = undefined;
  });

  async function makeWorkspace(): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), "dsh-exec-test-"));
    dir = root;
    await writeFile(
      path.join(root, "run.js"),
      [
        "const fs = require('node:fs');",
        "const body = fs.existsSync('./target.js') ? fs.readFileSync('./target.js', 'utf8') : '';",
        "if (body.includes('GOOD')) { console.log('5 passed'); process.exit(0); }",
        "console.log('1 passed, 4 failed'); process.exit(1);",
      ].join("\n"),
      "utf8",
    );
    await writeFile(path.join(root, "target.js"), "// BAD\n", "utf8");
    return root;
  }

  it("scores candidate and parent by real execution", async () => {
    const root = await makeWorkspace();
    const executor = new WorkspaceExecutor(new SandboxRunner(), {
      workspaceRoot: root,
      commands: { ".js": { command: "node", args: ["run.js"], timeoutMs: 20_000 } },
    });
    const result = await executor.run({
      target: "target.js",
      payload: "// GOOD",
      parentPayload: "// BAD",
      workspaceRoot: root,
    });
    expect(result).not.toBeNull();
    expect(result!.score).toBe(1);
    expect(result!.parentScore).toBeCloseTo(0.2);
    expect(result!.ok).toBe(true);
  }, TIMEOUT);

  it("returns null when no command is configured for the target", async () => {
    const root = await makeWorkspace();
    const executor = new WorkspaceExecutor(new SandboxRunner(), {
      commands: { ".js": { command: "node", args: ["run.js"] } },
    });
    expect(await executor.run({ target: "target.md", payload: "x", workspaceRoot: root })).toBeNull();
  }, TIMEOUT);

  it("never leaks the original workspace file (shadow copy is discarded)", async () => {
    const root = await makeWorkspace();
    const executor = new WorkspaceExecutor(new SandboxRunner(), {
      workspaceRoot: root,
      commands: { ".js": { command: "node", args: ["run.js"] } },
    });
    await executor.run({ target: "target.js", payload: "// GOOD", workspaceRoot: root });
    const { readFile } = await import("node:fs/promises");
    expect(await readFile(path.join(root, "target.js"), "utf8")).toBe("// BAD\n");
  }, TIMEOUT);
});
