/**
 * RSI 真实执行评估器（Shadow Workspace Executor）。
 *
 * 动机（v2.4，来自外部 review 的 P0）：
 *   v2.3 对 `code` 变体只做「LLM 读代码猜分数」——对算法/工程迭代场景效度
 *   极低（模型无法可靠推断性能、边界行为与回归）。本模块用**影子工作区**
 *   在一次性目录里重建可运行的项目副本，把候选 payload 写到目标路径，
 *   再执行项目声明的验证命令（pytest / cargo test / node --check / tsc …），
 *   用退出码与测试计数给出客观分数；同一流程对父代 payload 再跑一遍，
 *   得到父代基线，从而支持「必须真实优于父代」的改进判定。
 *
 * 安全姿态（与 sandbox.ts 同源，但有一步额外风险必须显式承认）：
 *   - 只读源工作区：一切写入发生在 mkdtemp 出来的影子目录，源目录零写入；
 *   - 命令与参数来自**配置**（运维声明的验证命令），不来自模型输出
 *     （模型输出只进文件内容，替换命令执行面）；
 *   - 命令仍经 SandboxRunner 的白名单 + 选项策略 + argv 穿越检查；
 *   - 候选代码在影子目录中**真实执行**，进程权限与宿主用户相同 —— 因此
 *     该能力默认关闭（`rsiExecEnabled: false`），需运维显式开启；
 *     若候选来源不可信，应把 DSH 本身跑在容器/VM 内。
 */

import { readdir, readFile, stat } from "node:fs/promises";
import * as path from "node:path";

import type { SandboxCommandResult, SandboxRunner } from "./sandbox.js";

/** 一条验证命令：可执行文件 + 参数（参数来自配置，不来自模型）。 */
export interface ExecCommandSpec {
  command: string;
  args: string[];
  /** 单次执行超时（毫秒），默认用 SandboxRunner 的配置值。 */
  timeoutMs?: number;
}

export interface WorkspaceExecutorConfig {
  /** 默认源工作区根（只读）；每次 run 可用 input.workspaceRoot 覆写。 */
  workspaceRoot?: string;
  /** 扩展名（含点，小写）→ 验证命令。 */
  commands?: Readonly<Record<string, ExecCommandSpec>>;
  /** 未匹配扩展名时的默认命令。 */
  defaultCommand?: ExecCommandSpec;
  /** 影子副本的文件数上限（默认 2000）。 */
  maxFiles?: number;
  /** 影子副本的累计字节上限（默认 32MB）。 */
  maxBytes?: number;
  /** 额外忽略的目录名（默认已含 node_modules/.git 等）。 */
  ignoreDirs?: readonly string[];
}

export interface ExecMeasurement {
  /** 客观分数（0-1；测试通过率或编译/语法检查的 0/1）。 */
  score: number;
  ok: boolean;
  /** 供变体 artifact 与提案反思使用的失败摘要（已截断）。 */
  detail: string;
  /** 执行耗时。 */
  durationMs: number;
}

const DEFAULT_IGNORE_DIRS: readonly string[] = [
  "node_modules",
  ".git",
  ".hg",
  ".svn",
  "dist",
  "build",
  "out",
  "target",
  ".venv",
  "venv",
  ".tox",
  "__pycache__",
  ".pytest_cache",
  ".next",
  ".turbo",
  "coverage",
  ".idea",
  ".vscode",
];

/** 只拷贝「可能参与构建/运行」的文本类文件，避免把二进制资产拖进来。 */
const COPYABLE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".py", ".pyi", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json",
  ".toml", ".cfg", ".ini", ".txt", ".md", ".yaml", ".yml", ".go", ".rs",
  ".java", ".kt", ".cs", ".c", ".h", ".cc", ".cpp", ".hpp", ".rb", ".sh",
  ".ps1", ".sql", ".html", ".css", ".scss", ".proto", ".lock", ".gradle",
  ".properties", ".xml", ".csv",
]);

/** 无扩展名但可能影响构建/测试的文件名。 */
const COPYABLE_BASENAMES: ReadonlySet<string> = new Set([
  "Makefile",
  "makefile",
  "Dockerfile",
  "requirements.txt",
  "pyproject.toml",
  "setup.py",
  "setup.cfg",
  "pytest.ini",
  "tox.ini",
  "package.json",
  "tsconfig.json",
  "Cargo.toml",
  "go.mod",
  "go.sum",
  ".gitignore",
]);

/** 摘要截断长度。 */
const DETAIL_CAP = 400;

/**
 * 解析测试输出为客观分数：
 *  - 测试框架给出明确的 passed/failed 计数 → 通过率；
 *  - 无计数（语法/编译检查、单脚本运行）→ 退出码 0 记 1、非 0 记 0。
 */
export function parseTestScore(
  stdout: string,
  stderr: string,
  exitCode: number | null,
  timedOut = false,
): { score: number; ok: boolean; summary: string } {
  const text = `${stdout}\n${stderr}`;
  const passed = firstNumber(text, [
    /(\d+)\s+passed/i,
    /Tests:\s+.*?(\d+)\s+passed/i,
    /(\d+)\s+ok\b/i,
  ]);
  const failed = firstNumber(text, [
    /(\d+)\s+failed/i,
    /(\d+)\s+errors?/i,
    /(\d+)\s+failing/i,
  ]);
  if (passed !== null && (failed !== null || passed > 0)) {
    const total = passed + (failed ?? 0);
    const score = total > 0 ? passed / total : 0;
    const ok = score >= 1 && !timedOut && (exitCode === 0 || exitCode === null);
    return {
      score,
      ok,
      summary: `${passed} passed / ${failed ?? 0} failed${timedOut ? " (timed out)" : ""}`,
    };
  }
  if (timedOut) return { score: 0, ok: false, summary: "timed out" };
  const ok = exitCode === 0;
  return { score: ok ? 1 : 0, ok, summary: ok ? "exit 0" : `exit ${exitCode ?? "null"}` };
}

function firstNumber(text: string, patterns: readonly RegExp[]): number | null {
  for (const re of patterns) {
    const m = re.exec(text);
    if (m?.[1]) {
      const n = Number.parseInt(m[1], 10);
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

function tail(text: string, cap = DETAIL_CAP): string {
  const trimmed = text.trim();
  if (trimmed.length <= cap) return trimmed;
  return `…${trimmed.slice(trimmed.length - cap)}`;
}

interface ManifestEntry {
  /** 工作区相对路径（正斜杠）。 */
  rel: string;
  /** 绝对源路径。 */
  abs: string;
  bytes: number;
}

/**
 * 影子工作区执行器：一次 measure = 建副本 + 写候选 + 跑验证命令 + 打分。
 */
export class WorkspaceExecutor {
  private manifestCache: { root: string; entries: ManifestEntry[]; at: number } | null = null;

  constructor(
    private readonly sandbox: SandboxRunner,
    private readonly config: WorkspaceExecutorConfig,
  ) {}

  /** 目标扩展名决定验证命令；未配置则返回 null（调用方回退到 LLM 判分）。 */
  resolveCommand(target: string): ExecCommandSpec | null {
    const ext = path.extname(target).toLowerCase();
    const byExt = this.config.commands?.[ext];
    if (byExt) return byExt;
    if (/\.(test|spec)\.[^.]+$/i.test(target)) {
      // `x.test.ts` / `x.spec.py`：按内层扩展名再查一次。
      const inner = path.extname(target.slice(0, -path.extname(target).length));
      const innerSpec = this.config.commands?.[inner.toLowerCase()];
      if (innerSpec) return innerSpec;
    }
    return this.config.defaultCommand ?? null;
  }

  /**
   * 对候选 payload 与（可选）父代 payload 各跑一次，返回客观分。
   * 命令运行时缺失（ENOENT）或影子副本不可建时返回 null，由调用方回退。
   */
  async run(input: {
    target: string;
    payload: string;
    parentPayload?: string;
    workspaceRoot?: string;
  }): Promise<{ score: number; parentScore: number; ok: boolean; detail: string } | null> {
    const spec = this.resolveCommand(input.target);
    if (!spec) return null;
    const root = input.workspaceRoot ?? this.config.workspaceRoot;
    if (!root || !root.trim()) return null;

    const candidate = await this.measure(root, input.target, input.payload, spec);
    if (!candidate) return null;

    let parentScore = 0;
    let detail = candidate.detail;
    if (input.parentPayload !== undefined) {
      const parent = await this.measure(root, input.target, input.parentPayload, spec);
      if (!parent) return null;
      parentScore = parent.score;
      detail = `${candidate.detail} | parent: ${parent.detail}`;
    }

    return {
      score: candidate.score,
      parentScore,
      ok: candidate.ok,
      detail: tail(detail, DETAIL_CAP * 2),
    };
  }

  private async measure(
    root: string,
    target: string,
    payload: string,
    spec: ExecCommandSpec,
  ): Promise<ExecMeasurement | null> {
    const startedAt = Date.now();
    try {
      return await this.sandbox.withSandbox(async (dir) => {
        const copied = await this.materialize(root, dir, target);
        // 目标文件本身总是用 payload 覆盖（它在清单里被跳过）。
        await this.sandbox.writeCandidate(dir, target, payload);
        const args = [...spec.args];
        const result: SandboxCommandResult = await this.sandbox.runCommand(
          dir,
          spec.command,
          args,
          spec.timeoutMs !== undefined ? { timeoutMs: spec.timeoutMs } : undefined,
        );
        if (result.blocked) return null;
        if (
          result.exitCode === null &&
          !result.timedOut &&
          /not in allowlist|ENOENT|no option policy/i.test(result.stderr)
        ) {
          return null;
        }
        const parsed = parseTestScore(
          result.stdout,
          result.stderr,
          result.exitCode,
          result.timedOut,
        );
        const detailParts = [parsed.summary];
        if (!parsed.ok) detailParts.push(tail(result.stderr || result.stdout));
        return {
          score: parsed.score,
          ok: parsed.ok,
          detail: `[${copied.files} files] ${detailParts.join(" — ")}`,
          durationMs: Date.now() - startedAt,
        };
      });
    } catch {
      // 副本建立失败、边界拒绝、命令策略拒绝：一律回退。
      return null;
    }
  }

  /** 把源工作区（文本类工程文件）拷进影子目录，跳过目标文件自身。 */
  private async materialize(
    root: string,
    dir: string,
    target: string,
  ): Promise<{ files: number }> {
    const entries = await this.manifest(root);
    const targetRel = target.replace(/\\/g, "/");
    let files = 0;
    for (const entry of entries) {
      if (entry.rel === targetRel) continue;
      try {
        const content = await readFile(entry.abs, "utf-8");
        await this.sandbox.writeCandidate(dir, entry.rel, content);
        files += 1;
      } catch {
        // 敏感路径拒绝（.env 等）或不可读文件：跳过，不中断评估。
      }
    }
    return { files };
  }

  /** 扫描工作区清单（带 60s 缓存；源目录变化由 mtime 触发重建即可，保持简单）。 */
  private async manifest(rootPath: string): Promise<ManifestEntry[]> {
    const root = path.resolve(rootPath);
    const cached = this.manifestCache;
    if (cached && cached.root === root && Date.now() - cached.at < 60_000) {
      return cached.entries;
    }
    const maxFiles = this.config.maxFiles ?? 2000;
    const maxBytes = this.config.maxBytes ?? 32 * 1024 * 1024;
    const ignore = new Set([...DEFAULT_IGNORE_DIRS, ...(this.config.ignoreDirs ?? [])]);

    const entries: ManifestEntry[] = [];
    let bytes = 0;
    const walk = async (cur: string, relBase: string): Promise<void> => {
      if (entries.length >= maxFiles || bytes >= maxBytes) return;
      let dirents: Array<{
        name: string;
        isDirectory(): boolean;
        isFile(): boolean;
        isSymbolicLink(): boolean;
      }>;
      try {
        dirents = await readdir(cur, { withFileTypes: true });
      } catch {
        return;
      }
      for (const dirent of dirents) {
        if (entries.length >= maxFiles || bytes >= maxBytes) return;
        if (dirent.isSymbolicLink()) continue;
        const rel = relBase ? `${relBase}/${dirent.name}` : dirent.name;
        const abs = path.join(cur, dirent.name);
        if (dirent.isDirectory()) {
          if (ignore.has(dirent.name)) continue;
          await walk(abs, rel);
          continue;
        }
        if (!dirent.isFile()) continue;
        if (!this.isCopyable(dirent.name)) continue;
        try {
          const info = await stat(abs);
          if (info.size > 2 * 1024 * 1024) continue; // 单文件 2MB 上限
          bytes += info.size;
          if (bytes > maxBytes) return;
          entries.push({ rel, abs, bytes: info.size });
        } catch {
          continue;
        }
      }
    };
    await walk(root, "");
    this.manifestCache = { root, entries, at: Date.now() };
    return entries;
  }

  private isCopyable(name: string): boolean {
    if (COPYABLE_BASENAMES.has(name)) return true;
    const ext = path.extname(name).toLowerCase();
    return COPYABLE_EXTENSIONS.has(ext);
  }
}
