/**
 * Content hashing + path safety — DSH-style primitives.
 *
 * `contentHash` is sha256 over a canonical JSON serialization (stable key
 * order). `assertSafePath` enforces protected-paths rule: any write targeting
 * a glob in `protectedGlobs` is refused, even if the payload is well-formed.
 */
import { createHash } from "node:crypto";

/**
 * Stable JSON serialization: sort object keys recursively, drop `undefined`,
 * preserve array order. Mirrors DSH's `stableStringify` helper.
 */
export function stableStringify(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  // Plain object: sort keys.
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    if (obj[key] === undefined) continue;
    sorted[key] = canonicalize(obj[key]);
  }
  return sorted;
}

/** sha256 of canonicalized payload; returns `sha256:<hex>`. */
export function contentHash(value: unknown): string {
  return "sha256:" + createHash("sha256").update(stableStringify(value)).digest("hex");
}

/** Strip the `sha256:` prefix and return raw hex. */
export function hashHex(value: unknown): string {
  return contentHash(value).slice("sha256:".length);
}

/**
 * Normalize a repo-relative path: reject absolute, reject `..`.
 *
 * v0.4.1：`./src/x.ts`（模型从 read/grep 输出里抄路径的最常见形式）曾被
 * 当作 traversal 拒绝——是误拒，不是防护。现在丢弃空段与 `.` 段
 * （`./a//b` → `a/b`），只对 `..` 保持硬拒绝。符号链接逃逸仍由调用方的
 * realpath 检查兜底（evidence-gate / staleness）。
 */
export function safeRelativePath(raw: string): string {
  if (!raw) throw new Error("path is empty");
  // Reject absolute paths.
  if (raw.startsWith("/") || /^[A-Za-z]:[\\/]/.test(raw)) {
    throw new Error(`absolute path not allowed: ${raw}`);
  }
  const normalized = raw.replace(/\\/g, "/");
  const kept: string[] = [];
  for (const seg of normalized.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      throw new Error(`path traversal not allowed: ${raw}`);
    }
    kept.push(seg);
  }
  if (kept.length === 0) throw new Error(`path is empty: ${raw}`);
  return kept.join("/");
}

/**
 * Default protected path globs. Refused by self-modify. These mirror the
 * DSH `protected_paths.py` defaults (docs / *.dsl / package.json /
 * core / .dsh).
 */
export const DEFAULT_PROTECTED_GLOBS: readonly string[] = [
  "docs/**",
  "*.dsl",
  "package.json",
  "core/**",
  ".dsh/**",
  "schemas/**",
  "CHANGELOG.md",
  // v0.4.3：版本控制 / 环境文件 / 锁文件——自修改绝不触碰。
  ".git/**",
  ".github/**",
  ".gitlab/**",
  ".env*",
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
];

/**
 * Minimal glob matcher: `**` matches any path segment sequence, `*` one.
 *
 * Patterns without a leading directory match at any depth (so `*.dsl`
 * matches both `main.dsl` and `rules/main.dsl`); this matches the
 * `gitignore` semantics we want for protected-path globs.
 */
export function matchGlob(pattern: string, path: string): boolean {
  // v0.4.3 · 大小写不敏感：macOS/Windows 文件系统不区分大小写，
  // "Package.json" 与 "package.json" 是同一个文件——deny 列表必须同样
  // 不区分（Linux 上宁可过保护，不漏保护）。
  const pat = pattern.replace(/\\/g, "/").toLowerCase();
  const p = path.replace(/\\/g, "/").toLowerCase();
  // gitignore 语义：不含 `/` 的模式匹配任意深度；含 `/` 且不以 `/` 开头
  // 的模式同样在任意深度匹配（旧实现根锚定，"docs/**" 盖不住
  // "pkg/docs/x.md"—— deny 列表漏保护）。以 `/` 开头 = 显式根锚定。
  const expanded = pat.startsWith("/")
    ? pat.slice(1)
    : `**/${pat}`;
  // Convert glob to regex.
  const regexParts: string[] = [];
  let i = 0;
  while (i < expanded.length) {
    const c = expanded[i];
    if (c === "*" && expanded[i + 1] === "*") {
      // `**` matches zero or more segments.
      const next = expanded[i + 2];
      if (next === "/") {
        regexParts.push("(?:.*/)?");
        i += 3;
      } else {
        regexParts.push(".*");
        i += 2;
      }
    } else if (c === "*") {
      regexParts.push("[^/]*");
      i += 1;
    } else if (c !== undefined && "/+^$()[]{}|.\\".includes(c)) {
      regexParts.push("\\" + c);
      i += 1;
    } else {
      regexParts.push(c ?? "");
      i += 1;
    }
  }
  const re = new RegExp("^" + regexParts.join("") + "$");
  return re.test(p);
}

export interface ProtectedPathCheck {
  allowed: boolean;
  matchedGlobs: string[];
  reason?: string;
}

/**
 * Check whether `targetPath` is safe to write under `protectedGlobs`. If any
 * protected glob matches, the path is denied.
 */
export function checkProtectedPath(
  targetPath: string,
  protectedGlobs: readonly string[] = DEFAULT_PROTECTED_GLOBS,
): ProtectedPathCheck {
  const safe = safeRelativePath(targetPath);
  const matched: string[] = [];
  for (const glob of protectedGlobs) {
    if (matchGlob(glob, safe)) matched.push(glob);
  }
  if (matched.length > 0) {
    return {
      allowed: false,
      matchedGlobs: matched,
      reason: `path matches protected glob(s): ${matched.join(", ")}`,
    };
  }
  return { allowed: true, matchedGlobs: [] };
}