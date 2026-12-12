/**
 * SandboxRunner — 隔离验证执行器（v0.5.0 · RSI 闭环）。
 *
 * 设计借鉴：
 *  - clowder-ai 的沙箱隔离：路径边界校验（symlink-safe：fs.realpath()
 *    二次校验物理路径必须在边界内）、生命周期管理（创建→使用→清理）、
 *    权限最小化。
 *  - DGM 的容器隔离思想：验证永不触碰原工作区——候选 payload 一律写入
 *    os.tmpdir() 下的独立目录，验证后整体删除。
 *
 * 与 dgm 的差异：插件形态不依赖 Docker。v0.5 只运行**固定白名单**的
 * 静态检查命令（node --check / 结构解析），不执行候选代码本身——
 * 这与"沙箱隔离"的目标一致：验证是受限的、可超时的、可清理的。
 *
 * 安全不变量：
 *  1. 沙箱目录由 mkdtemp 创建，路径不可预测；
 *  2. 写入候选文件前后都做 realpath 边界校验（防 symlink 逃逸）；
 *  3. 敏感路径拒绝列表（.env*、*.pem、*.key、id_rsa*、.git、secrets），
 *     词法层 + 物理层各查一次（clowder-ai workspace-security 四步模式）；
 *  4. 选项注入防护：除固定 `node --check` 形式外拒绝 `-` 开头参数
 *     （clowder-ai catagent-tool-guard 的 buildSafeCommand 模式）；
 *  5. 所有命令有硬超时 + 输出截断；
 *  6. withSandbox 保证清理（正常/异常/取消路径都删除临时目录）。
 */
import { spawn } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

export interface SandboxConfig {
  /** 单次命令硬超时（毫秒）。默认 30_000。 */
  timeoutMs: number;
  /** stdout/stderr 截断上限（字节）。默认 65_536。 */
  maxOutputBytes: number;
}

export const DEFAULT_SANDBOX_CONFIG: SandboxConfig = {
  timeoutMs: 30_000,
  maxOutputBytes: 65_536,
};

export interface SandboxCommandResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
  /** 命令被沙箱白名单拒绝（未执行）。 */
  blocked?: string;
}

/**
 * 允许在沙箱内运行的命令白名单（v2.4：扩展到算法/工程真实执行评估所需的
 * 运行时——python/pytest/uv/cargo/go/dotnet/java/npx/pnpm——但仍按「选项
 * 允许表 + 子命令允许/拒绝表」逐命令约束，见 COMMAND_POLICIES）。
 */
const COMMAND_ALLOWLIST: ReadonlySet<string> = new Set([
  "node",
  "git",
  "tsc",
  "python",
  "python3",
  "pytest",
  "uv",
  "cargo",
  "go",
  "dotnet",
  "java",
  "npx",
  "pnpm",
]);

/**
 * 跨命令一律拒绝的选项（配置注入 / 任意代码执行 / 改写仓库布局）：
 *  - git: `-c` / `--config*` 可改 core.hooksPath 等执行配置；`--git-dir`、
 *    `--work-tree`、`--exec-path` 可逃逸边界；`--upload-pack` 可执行外部程序。
 *  - python: `-c` 任意代码；`-i` 交互。
 *  - node: `-e` / `-p` 任意代码。
 */
const GLOBAL_DENIED_OPTIONS: readonly RegExp[] = [
  /^-c$/,
  /^-C$/,
  /^--config(=|$)/,
  /^--config-env(=|$)/,
  /^--git-dir(=|$)/,
  /^--work-tree(=|$)/,
  /^--exec-path(=|$)/,
  /^--upload-pack(=|$)/,
  /^--receive-pack(=|$)/,
  /^--no-verify$/,
  /^--hook[= ]/,
  /^-e$/, // node/python 任意代码
  /^-p$/, // node 任意代码（pytest 的 -p 在 pytest 策略里被显式放行）
  /^-i$/, // python 交互
  /^--eval(=|$)/,
];

/**
 * 每命令的选项策略 + 子命令策略。
 *  - `options`：允许的选项 token 模式（正则匹配整个 token）。
 *  - `denies`：显式拒绝（优先于 options）。
 *  - `subcommands`：第一个非选项 token 的允许/拒绝表（防 `pip install`、
 *    `cargo add`、`go get` 之类联网动作）。
 */
interface CommandPolicy {
  options: readonly RegExp[];
  denies?: readonly RegExp[];
  allowNoSubcommand?: boolean;
  subcommands?: { allow?: readonly RegExp[]; deny?: readonly RegExp[] };
}

const COMMAND_POLICIES: Readonly<Record<string, CommandPolicy>> = {
  node: {
    options: [
      /^--check$/,
      /^--version$/,
      /^-v$/,
      /^--no-warnings$/,
      /^--enable-source-maps$/,
      /^--experimental-[a-z-]+$/,
      /^--max-old-space-size=\d+$/,
    ],
    allowNoSubcommand: true,
  },
  git: {
    options: [
      /^--(stat|short|name-only|numstat|porcelain|oneline|graph|all|decorate|cached|staged|unified=\d+|no-color|color(=.*)?|diff-filter=[AMDCRU]+|apply|check|reverse|binary|no-pager|since=.*|until=.*|format=.*|pretty=.*|summary|quiet|exit-code|full-index|abbrev=\d+)$/,
      /^-(p|u|n\d*|U\d+)$/,
    ],
    // 联网/改写远端/改仓库布局：一律拒绝。
    subcommands: { deny: [/^(push|pull|fetch|clone|remote|submodule|filter-branch|gc|prune|repack|init|worktree)$/] },
  },
  tsc: {
    options: [
      /^--noEmit$/,
      /^--strict$/,
      /^--skipLibCheck$/,
      /^--esModuleInterop$/,
      /^--allowJs$/,
      /^--checkJs$/,
      /^--noUnusedLocals$/,
      /^--noUnusedParameters$/,
      /^--target=[A-Za-z0-9]+$/,
      /^--module=[A-Za-z0-9]+$/,
      /^--moduleResolution=[A-Za-z0-9]+$/,
      /^--jsx=[A-Za-z0-9-]+$/,
      /^--lib=[A-Za-z0-9,]+$/,
      /^--types=[A-Za-z0-9,@\/-]+$/,
      /^--rootDir=.+$/,
      /^--outDir=.+$/,
    ],
  },
  python: {
    options: [/^-u$/, /^-q$/, /^-W$/, /^-X$/, /^-m$/, /^--version$/],
    // `-m` 只允许标准测试模块（防 `python -m http.server` 之类联网动作）。
    subcommands: {
      allow: [/^(pytest|unittest|compileall|py_compile|ruff|black|mypy|flake8)$/],
    },
  },
  python3: {
    options: [/^-u$/, /^-q$/, /^-W$/, /^-X$/, /^-m$/, /^--version$/],
    subcommands: {
      allow: [/^(pytest|unittest|compileall|py_compile|ruff|black|mypy|flake8)$/],
    },
  },
  pytest: {
    options: [
      /^-(q|v|x|s|k|m|n|p|r|W)$/,
      /^-(q[vx]*)$/,
      /^-k$/, /^-m$/, /^-n$/,
      /^--maxfail=\d+$/,
      /^--tb=(long|short|line|native|no)$/,
      /^--timeout=\d+$/,
      /^--cov(=.*)?$/,
      /^--junitxml=.+$/,
      /^--durations=\d+$/,
      /^--disable-warnings$/,
      /^--no-header$/,
      /^--rootdir=.+$/,
      /^--import-mode=(prepend|append|importlib)$/,
      /^--color=(yes|no|auto)$/,
      /^--basetemp=.+$/,
    ],
    allowNoSubcommand: true, // pytest 本身即可执行
  },
  uv: {
    options: [/^--version$/, /^-q$/, /^--python=.+$/, /^--with=.+$/, /^--no-sync$/, /^--offline$/],
    subcommands: {
      // 只读动作用 run / pip list|freeze|show / python 版本信息。
      allow: [/^run$/, /^pip$/, /^tree$/, /^lock--check$/],
      deny: [/^(add|remove|sync|install|uninstall|upgrade|publish|build|init|venv|tool)$/],
    },
  },
  cargo: {
    options: [/^--release$/, /^-q$/, /^--quiet$/, /^--offline$/, /^--all-targets$/, /^--features=.+$/, /^--no-default-features$/],
    subcommands: { allow: [/^(test|check|build|clippy|fmt|run)$/] },
  },
  go: {
    options: [/^-v$/, /^--?run=.+$/, /^-count=\d+$/, /^--?timeout=.+$/],
    subcommands: { allow: [/^(test|build|vet|list)$/] },
  },
  dotnet: {
    options: [/^--no-restore$/, /^--nologo$/, /^--verbosity=(quiet|minimal|normal)$/],
    subcommands: { allow: [/^(test|build|check)$/] },
  },
  java: {
    options: [/^-Xmx\d+[mMgG]$/, /^-Xms\d+[mMgG]$/, /^-D.+$/, /^-jar$/, /^--version$/],
  },
  npx: {
    options: [/^--no-install$/, /^-y$/, /^--version$/],
    subcommands: { allow: [/^(vitest|jest|tsc|eslint|prettier|tsx)$/] },
  },
  pnpm: {
    options: [/^--silent$/, /^--offline$/, /^--frozen-lockfile$/],
    subcommands: { allow: [/^(test|build|lint|exec|run)$/] },
  },
};

/**
 * 敏感路径拒绝列表（借 clowder-ai workspace-security.ts:20-22）：
 * 候选文件不得落在 .env* / *.pem / *.key / id_rsa* / .git / secrets。
 * 词法层与物理层（realpath 之后）各查一次——后者防 symlink 指向
 * root 内的敏感目标。
 */
const DENYLIST_PATTERNS: readonly RegExp[] = [
  /^\.env/i,
  /\.pem$/i,
  /\.key$/i,
  /^id_rsa/i,
];
const DENYLIST_DIRS: ReadonlySet<string> = new Set([".git", "secrets"]);

function assertAllowedRelPath(relForward: string): void {
  const segments = relForward.split("/");
  if (segments.some((s) => DENYLIST_DIRS.has(s.toLowerCase()))) {
    throw new Error(`sandbox: sensitive path denied: ${relForward}`);
  }
  const base = segments[segments.length - 1] ?? "";
  if (DENYLIST_PATTERNS.some((re) => re.test(base))) {
    throw new Error(`sandbox: sensitive path denied: ${relForward}`);
  }
}

/**
 * 校验 argv 不含逃逸向量：参数里不允许出现路径穿越、绝对路径以外的话
 * 只允许普通 token。固定白名单命令的参数由调用方（evaluator）给死，
 * 不透传模型输出——模型输出只进文件内容，不进命令行。
 */
function assertSafeArgv(argv: string[]): void {
  for (const arg of argv) {
    if (arg.includes("..")) {
      throw new Error(`sandbox: path traversal in argv: ${arg}`);
    }
    if (/^[A-Za-z]:[\\/]/.test(arg) || arg.startsWith("/")) {
      throw new Error(`sandbox: absolute path in argv: ${arg}`);
    }
  }
}

/**
 * 选项与子命令注入防护（v2.4，借 clowder-ai buildSafeCommand 的分层思路）：
 *
 *  1. 全局拒绝表（GLOBAL_DENIED_OPTIONS）：`-c`/`-e`/`--config`/`--git-dir`/
 *     `--exec-path`/`--upload-pack` 等可导致配置注入或任意代码执行的选项；
 *  2. 每命令选项允许表：不在表内的 `-` 开头参数一律拒绝——保留 v2.3 的
 *     「除固定形式外拒绝任何选项」安全姿态，同时放行真实执行评估必需的
 *     常用选项（`pytest -q -x --maxfail=1`、`git diff --stat`、`tsc --noEmit`）；
 *  3. 子命令允许/拒绝表：防 `uv add`、`cargo add`、`go get`、`git push`
 *     等联网或改写远端的动作；
 *  4. `--` 之后的参数视为位置参数（仍过 assertSafeArgv 的路径检查）。
 */
function assertNoOptionInjection(command: string, argv: string[]): void {
  const policy = COMMAND_POLICIES[command];
  if (!policy) throw new Error(`sandbox: no option policy for command: ${command}`);

  let afterSeparator = false;
  let firstPositionalSeen = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      afterSeparator = true;
      continue;
    }
    if (afterSeparator) {
      firstPositionalSeen = true;
      continue;
    }
    const isOption = arg.startsWith("-") && arg !== "-";
    if (isOption) {
      if (GLOBAL_DENIED_OPTIONS.some((re) => re.test(arg))) {
        throw new Error(`sandbox: denied option in argv: ${arg}`);
      }
      if (policy.denies?.some((re) => re.test(arg))) {
        throw new Error(`sandbox: denied option in argv: ${arg}`);
      }
      if (!policy.options.some((re) => re.test(arg))) {
        throw new Error(
          `sandbox: option not allowed for ${command}: ${arg}`,
        );
      }
      continue;
    }
    // 第一个位置参数 = 子命令。
    if (!firstPositionalSeen) {
      firstPositionalSeen = true;
      const sub = policy.subcommands;
      if (sub) {
        if (sub.deny?.some((re) => re.test(arg))) {
          throw new Error(`sandbox: denied subcommand for ${command}: ${arg}`);
        }
        if (sub.allow && !sub.allow.some((re) => re.test(arg))) {
          throw new Error(`sandbox: subcommand not allowed for ${command}: ${arg}`);
        }
      } else if (!policy.allowNoSubcommand && !policy.subcommands) {
        // 无子命令策略且不声明可无子命令 → 保守放行（位置参数即文件路径）。
        continue;
      }
    }
  }
}

export class SandboxRunner {
  constructor(
    private readonly config: SandboxConfig = DEFAULT_SANDBOX_CONFIG,
  ) {}

  /**
   * 创建一次性沙箱目录并执行 `fn`；无论成功/失败/取消都删除目录。
   * 返回 fn 的结果。目录前缀 `dsh-rsi-` 便于事故排查。
   */
  async withSandbox<T>(
    fn: (sandboxDir: string) => Promise<T>,
  ): Promise<T> {
    const dir = await mkdtemp(path.join(tmpdir(), "dsh-rsi-"));
    try {
      // 预先解析真实路径（Windows 下 tempdir 可能是符号链接，如
      // C:\Users\...\AppData\Local\Temp → C:\Users\...\TEMP~1 8.3 短名）。
      const real = await realpath(dir);
      return await fn(real);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * 在沙箱内写入候选文件（相对路径，拒绝绝对/穿越），写入后 realpath
   * 复验物理路径仍在沙箱内（clowder-ai 的 symlink-safe 模式）。
   * 返回写入文件的绝对路径。
   */
  async writeCandidate(
    sandboxDir: string,
    relPath: string,
    content: string,
  ): Promise<string> {
    const normalized = relPath.replace(/\\/g, "/");
    if (
      normalized.startsWith("/") ||
      /^[A-Za-z]:[\\/]/.test(normalized) ||
      normalized.split("/").includes("..")
    ) {
      throw new Error(`sandbox: unsafe candidate path: ${relPath}`);
    }
    // 词法层拒绝列表（clowder 四步校验之②）。
    assertAllowedRelPath(normalized);
    const full = path.join(sandboxDir, ...normalized.split("/"));
    // 深层路径先建目录（mkdtemp 只给了根）。
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content, "utf-8");
    const real = await realpath(full);
    const realRoot = await realpath(sandboxDir);
    if (
      real !== realRoot &&
      !real.startsWith(realRoot + path.sep)
    ) {
      throw new Error(
        `sandbox: candidate escaped boundary: ${real} not under ${realRoot}`,
      );
    }
    // 物理层拒绝列表复查（clowder 四步校验之④）——防 symlink 指向
    // 沙箱内或边界上的敏感目标。
    const realRel = path.relative(realRoot, real).replace(/\\/g, "/");
    if (realRel) assertAllowedRelPath(realRel);
    return full;
  }

  /**
   * 在沙箱目录内运行白名单命令。cwd 固定为沙箱目录；env 精简（不带
 * 任何父进程的敏感变量）；stdout/stderr 截断；超时 kill。
   */
  async runCommand(
    sandboxDir: string,
    command: string,
    args: string[],
    opts?: { timeoutMs?: number; env?: Readonly<Record<string, string>> },
  ): Promise<SandboxCommandResult> {
    if (!COMMAND_ALLOWLIST.has(command)) {
      return {
        ok: false,
        exitCode: null,
        stdout: "",
        stderr: `sandbox: command not in allowlist: ${command}`,
        timedOut: false,
        durationMs: 0,
        blocked: `command not allowlisted: ${command}`,
      };
    }
    assertSafeArgv(args);
    assertNoOptionInjection(command, args);
    const startedAt = Date.now();
    const timeoutMs = opts?.timeoutMs ?? this.config.timeoutMs;
    return await new Promise<SandboxCommandResult>((resolve) => {
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;
      const child = spawn(command, args, {
        cwd: sandboxDir,
        env: {
          PATH: process.env["PATH"] ?? "",
          SYSTEMROOT: process.env["SYSTEMROOT"] ?? "",
          // Windows 上 node 需要 SYSTEMROOT；其余一律不带。
          // 执行型评估额外允许调用方声明的少量环境变量（如 PYTHONIOENCODING）。
          ...(opts?.env ?? {}),
        },
        windowsHide: true,
      });
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, timeoutMs);
      const cap = (chunk: Buffer, current: string): string => {
        const next = current + chunk.toString("utf-8");
        return next.length > this.config.maxOutputBytes
          ? next.slice(0, this.config.maxOutputBytes)
          : next;
      };
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout = cap(chunk, stdout);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = cap(chunk, stderr);
      });
      const finish = (exitCode: number | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          ok: !timedOut && exitCode === 0,
          exitCode,
          stdout,
          stderr,
          timedOut,
          durationMs: Date.now() - startedAt,
        });
      };
      child.on("error", (err: Error) => {
        stderr += `\nspawn error: ${err.message}`;
        finish(null);
      });
      child.on("close", (code) => finish(code));
    });
  }

  /**
   * 静态语法检查：node --check（仅对 .js/.mjs/.cjs 候选）。
   * 这是 code 类变体 L1 冒烟的实现——**只做语法解析，不执行代码**。
   */
  async syntaxCheck(
    sandboxDir: string,
    fileName: string,
  ): Promise<SandboxCommandResult> {
    return this.runCommand(sandboxDir, "node", ["--check", fileName]);
  }

  /**
   * TypeScript 候选冒烟（P0 修复：原实现硬编码 candidate.js + node --check，
   * 任何 TS 类型注解都会被误判为语法错误）：
   *  1. 用 Node ≥22.13 内置 `node:module.stripTypeScriptTypes` 在进程内擦除
   *     类型（strip → transform 兜底，支持 enum/namespace），**不执行候选代码**；
   *  2. 把擦除后的 JS 写入沙箱跑 `node --check` 做真实语法解析；
   *  3. 运行时不支持 stripTypeScriptTypes 时回退到沙箱内 `tsc --noEmit`。
   */
  async typecheckCandidate(
    sandboxDir: string,
    fileName: string,
  ): Promise<SandboxCommandResult> {
    const { readFile } = await import("node:fs/promises");
    const full = path.join(sandboxDir, fileName);
    const source = await readFile(full, "utf-8");
    try {
      const mod = (await import("node:module")) as unknown as {
        stripTypeScriptTypes?: (code: string, opts?: { mode?: "strip" | "transform" }) => string;
      };
      if (typeof mod.stripTypeScriptTypes === "function") {
        let js: string;
        try {
          js = mod.stripTypeScriptTypes(source, { mode: "strip" });
        } catch {
          js = mod.stripTypeScriptTypes(source, { mode: "transform" });
        }
        const strippedName = "candidate.stripped.mjs";
        await this.writeCandidate(sandboxDir, strippedName, js);
        return await this.syntaxCheck(sandboxDir, strippedName);
      }
    } catch (err) {
      return {
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: `TypeScript syntax error: ${(err as Error).message}`,
        timedOut: false,
        durationMs: 0,
      };
    }
    // 旧运行时回退：tsc --noEmit（仅做类型/语法检查，不产物）。
    return this.runCommand(sandboxDir, "tsc", ["--noEmit", fileName]);
  }

  /**
   * Unified diff 结构校验（code 补丁无基线文件时的 L1 兜底）：
   * 必须有 ---/+++ 头与至少一个 @@ hunk，不得含合并冲突标记。
   */
  static checkUnifiedDiff(payload: string): { ok: boolean; reason: string } {
    if (/^(<{7}|={7}|>{7})/m.test(payload)) {
      return { ok: false, reason: "unresolved merge conflict markers" };
    }
    if (!/^---\s+\S/m.test(payload) || !/^\+\+\+\s+\S/m.test(payload)) {
      return { ok: false, reason: "missing ---/+++ file headers" };
    }
    if (!/^@@\s+-\d+/m.test(payload)) {
      return { ok: false, reason: "missing @@ hunk header" };
    }
    return { ok: true, reason: "unified diff structure ok" };
  }
}
