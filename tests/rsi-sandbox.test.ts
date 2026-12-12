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

  it("writeCandidate 拒绝敏感路径（clowder 拒绝列表）", async () => {
    const sb = new SandboxRunner();
    await sb.withSandbox(async (dir) => {
      await expect(
        sb.writeCandidate(dir, ".env", "SECRET=1"),
      ).rejects.toThrow(/sensitive path denied/);
      await expect(
        sb.writeCandidate(dir, "config/.env.local", "X=1"),
      ).rejects.toThrow(/sensitive path denied/);
      await expect(
        sb.writeCandidate(dir, "certs/server.pem", "x"),
      ).rejects.toThrow(/sensitive path denied/);
      await expect(
        sb.writeCandidate(dir, "keys/id_rsa", "x"),
      ).rejects.toThrow(/sensitive path denied/);
      await expect(
        sb.writeCandidate(dir, ".git/config", "x"),
      ).rejects.toThrow(/sensitive path denied/);
      await expect(
        sb.writeCandidate(dir, "secrets/token.js", "x"),
      ).rejects.toThrow(/sensitive path denied/);
    });
  });

  it("runCommand 拒绝选项注入（- 开头参数，--check 固定形式除外）", async () => {
    const sb = new SandboxRunner();
    await sb.withSandbox(async (dir) => {
      // git 选项注入（-c 可改 hooksPath 等执行配置）。
      await expect(
        sb.runCommand(dir, "git", ["-c", "core.hooksPath=/tmp/x", "status"]),
      ).rejects.toThrow(/denied option in argv/);
      // node -e 任意代码执行（冒烟只允许运行候选文件或 --check）。
      await expect(
        sb.runCommand(dir, "node", ["-e", "process.exit(0)"]),
      ).rejects.toThrow(/denied option in argv/);
      // `--` 分隔符之后的参数放行。
      const ok = await sb.runCommand(dir, "git", ["status", "--", "."]);
      expect(ok.blocked).toBeUndefined();
      // 固定 --check 形式放行。
      await sb.writeCandidate(dir, "c.js", "const a = 1;\n");
      const check = await sb.syntaxCheck(dir, "c.js");
      expect(check.ok).toBe(true);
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
