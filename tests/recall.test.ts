import { describe, expect, it } from "vitest";

import { Recall, tokenize } from "../src/recall.js";
import type { EvolutionFact, EvolutionSkill } from "../src/types.js";

function fact(
  id: string,
  subject: string,
  statement: string,
  tags: string[] = [],
): EvolutionFact {
  return {
    factId: id,
    subject,
    statement,
    tags,
    schemaVersion: "evolution.fact.v1alpha1",
    contentHash: "sha256:" + "f".repeat(64),
    source: "user:local",
    createdAt: new Date().toISOString(),
    evidenceRefs: [{ path: "x.md", startLine: 1, endLine: 2, sha256: "a".repeat(64) }],
    supersedes: [],
    hardConstraints: ["no_violation_of_protected_paths", "no_silent_write"],
  };
}

function skill(
  id: string,
  name: string,
  description: string,
  content: string,
): EvolutionSkill {
  return {
    skillId: id,
    name,
    description,
    content,
    invocation: { modelInvocable: true, userInvocable: false },
    schemaVersion: "evolution.skill.v1alpha1",
    contentHash: "sha256:" + "s".repeat(64),
    sourceFactIds: ["fact_x"],
    createdAt: new Date().toISOString(),
    evidenceRefs: [{ path: "y.md", startLine: 1, endLine: 2, sha256: "a".repeat(64) }],
  };
}

describe("tokenize", () => {
  it("splits Latin words and digits", () => {
    expect(tokenize("Hello world 42 foo_bar")).toContain("hello");
    expect(tokenize("Hello world 42 foo_bar")).toContain("42");
    expect(tokenize("Hello world 42 foo_bar")).toContain("foo_bar");
  });
  it("emits CJK unigrams + bigrams", () => {
    const toks = tokenize("数据库迁移");
    expect(toks).toContain("数");
    expect(toks).toContain("据");
    expect(toks).toContain("数据");
    expect(toks).toContain("据库");
    expect(toks).toContain("库迁");
    expect(toks).toContain("迁移");
  });
  it("drops punctuation", () => {
    expect(tokenize("a, b! c?").join(" ")).not.toMatch(/[,!?]/);
  });
});

describe("Recall.search", () => {
  it("ranks more relevant docs higher", () => {
    const r = new Recall();
    r.index(
      [
        fact("f1", "auth", "API needs an x-api-key header"),
        fact("f2", "logging", "use pino for structured logs"),
        fact("f3", "auth", "every API call must include the x-api-key"),
      ],
      [],
    );
    const out = r.search({ query: "api x-api-key" });
    // f2 (logging) has no overlap with the query and is filtered out.
    expect(out.facts.length).toBe(2);
    expect(out.facts[0]?.record.factId).toBe("f1");
  });

  it("respects scope filter", () => {
    const r = new Recall();
    r.index([fact("f1", "auth", "API key")], [
      skill("s1", "auth-skill", "auth help", "auth content"),
    ]);
    const facts = r.search({ query: "auth", scope: "facts" });
    const skills = r.search({ query: "auth", scope: "skills" });
    expect(facts.facts).toHaveLength(1);
    expect(skills.skills).toHaveLength(1);
    expect(facts.skills).toHaveLength(0);
    expect(skills.facts).toHaveLength(0);
  });

  it("returns empty for empty query", () => {
    const r = new Recall();
    r.index([fact("f1", "x", "y")], []);
    const out = r.search({ query: "   " });
    expect(out.facts).toHaveLength(0);
    expect(out.skills).toHaveLength(0);
  });

  it("limits results", () => {
    const r = new Recall();
    const facts: EvolutionFact[] = [];
    for (let i = 0; i < 10; i++) {
      facts.push(fact(`f${i}`, "auth", `auth variant ${i} x-api-key`));
    }
    r.index(facts, []);
    const out = r.search({ query: "x-api-key", limit: 3 });
    // All 10 facts contain "x-api-key"; the slice caps the result at 3.
    expect(out.facts).toHaveLength(3);
  });

  it("matches CJK queries", () => {
    const r = new Recall();
    r.index(
      [fact("f1", "数据库", "迁移到 PostgreSQL"), fact("f2", "缓存", "redis 使用")],
      [],
    );
    const out = r.search({ query: "数据库迁移" });
    expect(out.facts[0]?.record.factId).toBe("f1");
  });

  it("minScore filters low-confidence hits (threshold calibration)", () => {
    const r = new Recall();
    r.index(
      [
        fact("f1", "自进化系统", "评审 bug 结论必须有完整调用链证据"),
        fact("f2", "实验", "某次实验的观测指标记录"),
      ],
      [],
    );
    // 强相关查询有命中且分数为正
    const strong = r.search({ query: "评审调用链证据" });
    expect(strong.facts.length).toBeGreaterThan(0);
    expect(strong.facts[0]!.score).toBeGreaterThan(0);
    // 极高阈值 → 全部滤掉，证明 minScore 逻辑生效
    const empty = r.search({ query: "评审调用链证据", minScore: 1_000_000 });
    expect(empty.facts).toHaveLength(0);
  });
});

describe("Recall.render", () => {
  it("emits one line per hit", () => {
    const r = new Recall();
    r.index([fact("f1", "auth", "API key")], []);
    const out = r.search({ query: "auth" });
    const text = r.render(out);
    expect(text.split("\n")).toHaveLength(1);
    expect(text).toContain("fact");
  });
});
describe("postings candidate set (v0.4.2)", () => {
  const fact = (id: string, subject: string, statement: string, experimentId = "default") => ({
    factId: id, experimentId, subject, statement, tags: [],
    schemaVersion: "evolution.fact.v1alpha1" as const,
    contentHash: "sha256:x", source: "test",
    createdAt: new Date(2026, 0, 1).toISOString(),
    evidenceRefs: [], supersedes: [], hardConstraints: [],
  });

  it("scores only matching docs but returns identical results to full scan", () => {
    const facts = Array.from({ length: 50 }, (_, i) =>
      fact(`f${i}`, `topic ${i}`, `common filler text number ${i} about topic ${i}`));
    facts.push(fact("target", "quantum tunneling", "quantum tunneling beats classical"));
    const r = new Recall();
    r.index(facts, []);
    const hits = r.search({ query: "quantum tunneling", limit: 5 });
    expect(hits.facts.map((h) => h.record.factId)).toEqual(["target"]);
    expect(hits.facts[0]!.score).toBeGreaterThan(0);
    expect(hits.facts[0]!.matchedTerms).toContain("quantum");
  });

  it("respects experiment isolation and hidden skills through postings", () => {
    const facts = [fact("a", "alpha subject", "alpha statement", "exp-A"),
                   fact("b", "alpha subject", "alpha statement", "exp-B")];
    const skills = [{
      skillId: "s1", experimentId: "exp-A", name: "alpha skill", description: "alpha",
      content: "alpha", invocation: { modelInvocable: true, userInvocable: false },
      schemaVersion: "evolution.skill.v1alpha1" as const,
      contentHash: "sha256:x", source: "test", sourceFactIds: ["a"],
      createdAt: new Date(2026, 0, 1).toISOString(), evidenceRefs: [],
      hardConstraints: [], evalStatus: "pending-eval" as const,
    }];
    const r = new Recall();
    r.index(facts, skills);
    // pending-eval skill 不可见（postings 里有，但 scope 过滤掉）
    expect(r.search({ query: "alpha" }).skills).toHaveLength(0);
    // experiment 隔离：exp-A 只回 a
    expect(r.search({ query: "alpha", experimentId: "exp-A" }).facts.map((h) => h.record.factId)).toEqual(["a"]);
    expect(r.search({ query: "alpha", experimentId: "exp-B" }).facts.map((h) => h.record.factId)).toEqual(["b"]);
    // includeHiddenSkills 才能看到 pending-eval
    expect(r.search({ query: "alpha", includeHiddenSkills: true }).skills).toHaveLength(1);
  });

  it("upsert + remove keep postings consistent (no ghost hits)", () => {
    const r = new Recall();
    r.index([fact("a", "unique token", "unique token statement")], []);
    expect(r.search({ query: "unique" }).facts).toHaveLength(1);
    r.removeFact("a");
    expect(r.search({ query: "unique" }).facts).toHaveLength(0);
    r.addFact(fact("b", "unique token", "unique token statement"));
    expect(r.search({ query: "unique" }).facts.map((h) => h.record.factId)).toEqual(["b"]);
    // 同 id 覆盖：旧词的 postings 必须清掉
    r.addFact(fact("b", "different wording", "different wording statement"));
    expect(r.search({ query: "unique" }).facts).toHaveLength(0);
    expect(r.search({ query: "different" }).facts.map((h) => h.record.factId)).toEqual(["b"]);
  });
});
