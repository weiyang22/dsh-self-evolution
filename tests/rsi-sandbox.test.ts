import { describe, expect, it } from "vitest";

import {
  DEFAULT_SANDBOX_CONFIG,
  SandboxRunner,
} from "../src/rsi/sandbox.js";

describe("SandboxRunner", () => {
  it("withSandbox 创建并在之后删除目录", async () => {
    const sb = new SandboxRunner();
    let seen: string | null = null;
    const result = await sb.withSandbox(async (dir) => {
      seen = dir;
      return 42;
    });
    expect(result).toBe(42);
    expect(seen).toMatch(/dsh-rsi-/);
    const { stat } = await import("node:fs/promises");
    await expect(stat(seen as string)).rejects.toThrow();
  });

  it("withSandbox 异常路径也清理目录", async () => {
    const sb = new SandboxRunner();
    let seen: string | null = null;
    await expect(
      sb.withSandbox(async (dir) => {
        seen = dir;
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    const { stat } = await import("node:fs/promises");
    await expect(stat(seen as string)).rejects.toThrow();
  });

  it("writeCandidate 拒绝绝对路径与穿越", async () => {
    const sb = new SandboxRunner();
    await sb.withSandbox(async (dir) => {
      await expect(
        sb.writeCandidate(dir, "C:\\Windows\\evil.js", "x"),
      ).rejects.toThrow(/unsafe candidate path/);
      await expect(
        sb.writeCandidate(dir, "../escape.js", "x"),
      ).rejects.toThrow(/unsafe candidate path/);
      await expect(
        sb.writeCandidate(dir, "a/../../b.js", "x"),
      ).rejects.toThrow(/unsafe candidate path/);
    });
  });

  it("writeCandidate 写入合法相对路径并复验边界", async () => {
    const sb = new SandboxRunner();
    await sb.withSandbox(async (dir) => {
      const file = await sb.writeCandidate(dir, "sub/cand.js", "const x = 1;");
      expect(file).toContain("sub");
      const { readFile } = await import("node:fs/promises");
      expect(await readFile(file, "utf-8")).toBe("const x = 1;");
    });
  });

  it("runCommand 拒绝白名单外命令", async () => {
    const sb = new SandboxRunner();
    await sb.withSandbox(async (dir) => {
      const r = await sb.runCommand(dir, "powershell", ["-c", "1"]);
      expect(r.ok).toBe(false);
      expect(r.blocked).toMatch(/allowlist/);
    });
  });

  it("runCommand 拒绝 argv 中的路径穿越/绝对路径", async () => {
    const sb = new SandboxRunner();
    await sb.withSandbox(async (dir) => {
      await expect(sb.runCommand(dir, "node", ["--eval", "..\\x"])).rejects.toThrow(
        /path traversal/,
      );
      await expect(sb.runCommand(dir, "node", ["C:\\evil.js"])).rejects.toThrow(
        /absolute path/,
      );
    });
  });

  it("syntaxCheck 通过合法 JS、拒绝语法错误", async () => {
    const sb = new SandboxRunner({ ...DEFAULT_SANDBOX_CONFIG, timeoutMs: 15_000 });
    await sb.withSandbox(async (dir) => {
      await sb.writeCandidate(dir, "good.js", "const answer = 42;\n");
      const good = await sb.syntaxCheck(dir, "good.js");
      expect(good.ok).toBe(true);

      await sb.writeCandidate(dir, "bad.js", "const broken = ;\n");
      const bad = await sb.syntaxCheck(dir, "bad.js");
      expect(bad.ok).toBe(false);
      expect(bad.exitCode).not.toBe(0);
    });
  });
});
