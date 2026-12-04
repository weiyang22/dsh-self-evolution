import { describe, expect, it } from "vitest";

import {
  contentHash,
  hashHex,
  matchGlob,
  safeRelativePath,
  stableStringify,
  checkProtectedPath,
} from "../src/security.js";

describe("stableStringify", () => {
  it("sorts object keys deterministically", () => {
    expect(stableStringify({ b: 1, a: 2 })).toBe(
      stableStringify({ a: 2, b: 1 }),
    );
  });
  it("drops undefined", () => {
    expect(stableStringify({ a: 1, b: undefined })).toBe('{"a":1}');
  });
  it("preserves array order", () => {
    expect(stableStringify([3, 1, 2])).toBe("[3,1,2]");
  });
  it("handles nested objects", () => {
    expect(stableStringify({ b: { d: 4, c: 3 }, a: [2, 1] })).toBe(
      '{"a":[2,1],"b":{"c":3,"d":4}}',
    );
  });
});

describe("contentHash / hashHex", () => {
  it("produces stable sha256", () => {
    expect(contentHash({ a: 1 })).toMatch(/^sha256:[a-f0-9]{64}$/);
  });
  it("returns hex without prefix via hashHex", () => {
    expect(hashHex({ a: 1 })).toMatch(/^[a-f0-9]{64}$/);
  });
  it("changes when content changes", () => {
    expect(contentHash({ a: 1 })).not.toBe(contentHash({ a: 2 }));
  });
  it("is order-independent for object keys", () => {
    expect(contentHash({ a: 1, b: 2 })).toBe(contentHash({ b: 2, a: 1 }));
  });
});

describe("safeRelativePath", () => {
  it("accepts plain relative paths", () => {
    expect(safeRelativePath("src/foo.ts")).toBe("src/foo.ts");
  });
  it("normalizes backslashes", () => {
    expect(safeRelativePath("src\\foo.ts")).toBe("src/foo.ts");
  });
  it("rejects absolute paths", () => {
    expect(() => safeRelativePath("/etc/passwd")).toThrow(/absolute/);
    expect(() => safeRelativePath("C:\\Windows")).toThrow(/absolute/);
  });
  it("rejects .. traversal", () => {
    expect(() => safeRelativePath("../foo")).toThrow(/traversal/);
    expect(() => safeRelativePath("src/../../etc")).toThrow(/traversal/);
  });
  it("normalizes ./ prefixes and empty segments instead of rejecting (v0.4.1)", () => {
    expect(safeRelativePath("./src/foo.ts")).toBe("src/foo.ts");
    expect(safeRelativePath("./foo/./bar")).toBe("foo/bar");
    expect(safeRelativePath("src//foo.ts")).toBe("src/foo.ts");
    expect(() => safeRelativePath("./")).toThrow(/empty/);
  });
});

describe("matchGlob", () => {
  it("matches ** recursively", () => {
    expect(matchGlob("docs/**", "docs/a/b/c.md")).toBe(true);
    expect(matchGlob("docs/**", "docs/a.md")).toBe(true);
  });
  it("does not cross into wrong top-level", () => {
    expect(matchGlob("docs/**", "src/foo.ts")).toBe(false);
  });
  it("treats * as a single segment (gitignore semantics)", () => {
    expect(matchGlob("*.json", "package.json")).toBe(true);
    // Patterns without `/` are expanded to `**/<pat>` so they match at any
    // depth (gitignore semantics): `*.json` matches both `package.json` and
    // `src/package.json`. To restrict to the root, prefix with `/`.
    expect(matchGlob("*.json", "src/package.json")).toBe(true);
  });
});

describe("checkProtectedPath", () => {
  it("allows non-protected paths", () => {
    expect(checkProtectedPath("src/foo.ts").allowed).toBe(true);
  });
  it("denies docs/**", () => {
    const r = checkProtectedPath("docs/README.md");
    expect(r.allowed).toBe(false);
    expect(r.matchedGlobs).toContain("docs/**");
  });
  it("denies package.json", () => {
    expect(checkProtectedPath("package.json").allowed).toBe(false);
  });
  it("denies *.dsl", () => {
    expect(checkProtectedPath("rules/main.dsl").allowed).toBe(false);
  });
  it("supports custom globs", () => {
    const r = checkProtectedPath("private/secret.md", ["private/**"]);
    expect(r.allowed).toBe(false);
    expect(r.matchedGlobs).toContain("private/**");
  });
  it("includes reason when denied", () => {
    expect(checkProtectedPath("docs/x.md").reason).toMatch(/protected/);
  });
});
describe("matchGlob v0.4.3 (deny-list hardening)", () => {
  it("matches slash patterns at any depth (gitignore semantics)", () => {
    expect(matchGlob("docs/**", "pkg/docs/x.md")).toBe(true);
    expect(matchGlob("core/**", "a/b/core/x.ts")).toBe(true);
    // 显式根锚定：前导 "/"
    expect(matchGlob("/docs/**", "pkg/docs/x.md")).toBe(false);
    expect(matchGlob("/docs/**", "docs/x.md")).toBe(true);
  });
  it("is case-insensitive (macOS/Win filesystems are)", () => {
    expect(matchGlob("package.json", "Package.JSON")).toBe(true);
    expect(matchGlob("docs/**", "Docs/a.md")).toBe(true);
  });
  it("new default protected globs cover VCS/env/lockfiles", () => {
    expect(checkProtectedPath(".git/config").allowed).toBe(false);
    expect(checkProtectedPath(".github/workflows/ci.yml").allowed).toBe(false);
    expect(checkProtectedPath(".env").allowed).toBe(false);
    expect(checkProtectedPath(".env.local").allowed).toBe(false);
    expect(checkProtectedPath("pnpm-lock.yaml").allowed).toBe(false);
    expect(checkProtectedPath("pkg/pnpm-lock.yaml").allowed).toBe(false);
    expect(checkProtectedPath("src/normal.ts").allowed).toBe(true);
  });
});
