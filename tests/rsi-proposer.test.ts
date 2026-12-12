import { describe, expect, it } from "vitest";

import type { EvolutionVariant } from "../src/types.js";
import {
  applySearchReplaceDiff,
  buildProposalPrompt,
  parseDiagnosis,
  parseProposals,
  redactSecrets,
} from "../src/rsi/proposer.js";

function variant(overrides: Partial<EvolutionVariant> = {}): EvolutionVariant {
  return {
    variantId: "var_p1",
    generation: 1,
    kind: "skill",
    target: "s",
    payload: "---\nname: s\ndescription: p\n---\nline1\nline2\nline3",
    changesDescription: "test",
    metrics: { quality: 0.5, novelty: 0.5, cost: 0.2 },
    status: "accepted",
    islandId: 0,
    featureCell: "skill:2",
    evalReport: { level: 3, passed: true, results: [], metrics: {}, reason: "ok" },
    schemaVersion: "evolution.variant.v1alpha1",
    contentHash: "sha256:x",
    source: "test",
    createdAt: new Date(0).toISOString(),
    evidenceRefs: [],
    hardConstraints: [],
    ...overrides,
  };
}

describe("redactSecrets", () => {
  it("脱敏常见凭据格式", () => {
    const raw = "Authorization: Bearer abcdefghijklmnop token=sk-1234567890abcdef api_key: 'supersecretvalue'";
    const clean = redactSecrets(raw);
    expect(clean).not.toContain("abcdefghijklmnop");
    expect(clean).not.toContain("sk-1234567890abcdef");
    expect(clean).not.toContain("supersecretvalue");
    expect(clean).toContain("[REDACTED]");
  });
});

describe("parseDiagnosis / parseProposals", () => {
  it("解析诊断 JSON", () => {
    const d = parseDiagnosis('<DIAGNOSIS>{"problemStatement":"missing trigger","rootCause":"vague","suggestedStrategy":"diff"}</DIAGNOSIS>');
    expect(d?.problemStatement).toBe("missing trigger");
    expect(d?.suggestedStrategy).toBe("diff");
  });

  it("支持多个 PROPOSAL 块与 JSON 数组", () => {
    const multi = parseProposals(`
      <PROPOSAL>{"kind":"skill","target":"a","change":"---\\nname: a\\ndescription: x\\n---\\n1"}</PROPOSAL>
      <PROPOSAL>{"kind":"skill","target":"b","changeType":"diff","change":"<<<<<<< SEARCH\\n1\\n=======\\n2\\n>>>>>>> REPLACE"}</PROPOSAL>
    `);
    expect(multi).toHaveLength(2);
    expect(multi[1]?.changeType).toBe("diff");

    const arr = parseProposals('[{"kind":"prompt","target":"p","change":"hello world"}]');
    expect(arr).toHaveLength(1);
  });
});

describe("buildProposalPrompt · public/private 指标分离", () => {
  it("不泄漏 privateMetrics，回灌脱敏后的 artifact", () => {
    const parent = variant({
      privateMetrics: { heldoutRegressionRate: 0.42, secretExactScore: 0.98765 },
      artifact: { failedTaskIds: ["t3"], errorSummary: "failed with api_key=abcdefghijkl" },
    });
    const prompt = buildProposalPrompt({
      parent,
      inspirations: [],
      tasks: [],
      onlineSkills: [{ name: "s", description: "p" }],
      objective: "improve",
    });
    expect(prompt).not.toContain("0.42");
    expect(prompt).not.toContain("0.98765");
    expect(prompt).not.toContain("abcdefghijkl");
    expect(prompt).toContain("t3");
    expect(prompt).toContain("[REDACTED]");
  });
});

describe("applySearchReplaceDiff", () => {
  const base = "alpha\nbeta\ngamma\ndelta";

  it("顺序精确替换唯一匹配", () => {
    const res = applySearchReplaceDiff(
      base,
      "<<<<<<< SEARCH\nbeta\n=======\nBETA\n>>>>>>> REPLACE\n<<<<<<< SEARCH\ndelta\n=======\nDELTA\n>>>>>>> REPLACE",
    );
    expect(res).toEqual({ ok: true, content: "alpha\nBETA\ngamma\nDELTA" });
  });

  it("SEARCH 不存在或歧义时拒绝", () => {
    expect(applySearchReplaceDiff(base, "<<<<<<< SEARCH\nnope\n=======\nx\n>>>>>>> REPLACE").ok).toBe(false);
    const dup = "same\nsame";
    const amb = applySearchReplaceDiff(dup, "<<<<<<< SEARCH\nsame\n=======\nx\n>>>>>>> REPLACE");
    expect(amb.ok).toBe(false);
    if (!amb.ok) expect(amb.reason).toMatch(/ambiguous/);
  });

  it("EVOLVE-BLOCK 外只读：块内放行、块外拒绝", () => {
    const guarded = [
      "// EVOLVE-BLOCK",
      "mutable line",
      "// EVOLVE-BLOCK",
      "readonly line",
    ].join("\n");
    const inside = applySearchReplaceDiff(
      guarded,
      "<<<<<<< SEARCH\nmutable line\n=======\nchanged\n>>>>>>> REPLACE",
    );
    expect(inside.ok).toBe(true);
    const outside = applySearchReplaceDiff(
      guarded,
      "<<<<<<< SEARCH\nreadonly line\n=======\nhacked\n>>>>>>> REPLACE",
    );
    expect(outside.ok).toBe(false);
    if (!outside.ok) expect(outside.reason).toMatch(/EVOLVE-BLOCK/);
  });
});
