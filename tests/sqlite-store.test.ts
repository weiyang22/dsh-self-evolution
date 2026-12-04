import { describe, expect, it } from "vitest";

import { SqliteStore } from "../src/sqlite-store.js";

const ev = (
  path: string,
  startLine: number,
  endLine: number,
  sha = "a".repeat(64),
) => ({ path, startLine, endLine, sha256: sha });

/** Fresh in-memory store per test — no filesystem cleanup needed. */
const mem = () => new SqliteStore(":memory:");

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

describe("SqliteStore", () => {
  it("putFact/getFact/listFacts round-trip with identical contentHash", async () => {
    const s = mem();
    const fact = await s.putFact({
      subject: "auth header required",
      statement: "every API call must include x-api-key",
      source: "user:local",
      sourceUri: "docs/api.md",
      tags: ["rule"],
      evidenceRefs: [ev("docs/api.md", 12, 14)],
    });
    expect(fact.factId).toMatch(/^fact_/);
    expect(fact.contentHash).toMatch(/^sha256:/);
    expect(fact.schemaVersion).toBe("evolution.fact.v1alpha1");
    expect(fact.hardConstraints).toContain("no_violation_of_protected_paths");
    expect(fact.experimentId).toBe("default");

    // Full record round-trips through the payload column unchanged.
    const reread = await s.getFact(fact.factId);
    expect(reread).toEqual(fact);
    expect(reread?.contentHash).toBe(fact.contentHash);

    const list = await s.listFacts({ limit: 0 });
    expect(list).toHaveLength(1);
    expect(list[0]?.factId).toBe(fact.factId);

    // Explicit factId is honored; misses return null.
    const named = await s.putFact({
      subject: "named",
      statement: "with explicit id",
      source: "user:local",
      evidenceRefs: [ev("n.md", 1, 1)],
      factId: "fact_custom01",
    });
    expect(named.factId).toBe("fact_custom01");
    expect(await s.getFact("fact_missing")).toBeNull();
  });

  it("putFact requires at least one evidence_ref and leaves no partial state", async () => {
    const s = mem();
    await expect(
      s.putFact({
        subject: "x",
        statement: "y",
        source: "user:test",
        evidenceRefs: [],
      }),
    ).rejects.toThrow(/evidence/i);
    expect(await s.listFacts({ limit: 0 })).toHaveLength(0);
    expect(await s.listAudit()).toHaveLength(0);
  });

  it("listFacts filters by experimentId and honors limit (0 = unbounded)", async () => {
    const s = mem();
    const f1 = await s.putFact({
      subject: "a", statement: "one", source: "s",
      evidenceRefs: [ev("a.md", 1, 1)], experimentId: "exp-a",
    });
    await tick();
    const f2 = await s.putFact({
      subject: "b", statement: "two", source: "s",
      evidenceRefs: [ev("b.md", 1, 1)], experimentId: "exp-b",
    });
    await tick();
    const f3 = await s.putFact({
      subject: "c", statement: "three", source: "s",
      evidenceRefs: [ev("c.md", 1, 1)], experimentId: "exp-a",
    });

    const onlyA = await s.listFacts({ limit: 0, experimentId: "exp-a" });
    expect(onlyA.map((f) => f.factId).sort()).toEqual(
      [f1.factId, f3.factId].sort(),
    );
    expect(
      (await s.listFacts({ limit: 0, experimentId: "exp-b" })).map((f) => f.factId),
    ).toEqual([f2.factId]);
    // Omitted filter returns every experiment.
    expect(await s.listFacts({ limit: 0 })).toHaveLength(3);
    // Newest first, then truncated.
    expect(
      (await s.listFacts({ limit: 2 })).map((f) => f.factId),
    ).toEqual([f3.factId, f2.factId]);
    // limit 0 = no truncation.
    expect(await s.listFacts({ limit: 0 })).toHaveLength(3);
  });

  it("putSkill round-trips, lists newest first, and emits evolution.skill.promoted", async () => {
    const s = mem();
    const skill = await s.putSkill({
      name: "runtime:auth",
      description: "How to authenticate API calls",
      content: "## Steps\n\n1. Get the key.\n2. Send x-api-key.",
      invocation: { modelInvocable: true, userInvocable: false },
      sourceFactIds: ["fact_x", "fact_y"],
      evidenceRefs: [ev("docs/api.md", 1, 10)],
    });
    expect(skill.skillId).toMatch(/^skill_/);
    expect(skill.schemaVersion).toBe("evolution.skill.v1alpha1");
    expect(skill.evalStatus).toBeUndefined();

    expect(await s.getSkill(skill.skillId)).toEqual(skill);

    await tick();
    const skill2 = await s.putSkill({
      name: "runtime:retry",
      description: "Backoff recipe",
      content: "retry with jitter",
      invocation: { modelInvocable: false, userInvocable: true },
      sourceFactIds: ["fact_z"],
      evidenceRefs: [ev("retry.md", 1, 5)],
    });
    const list = await s.listSkills({ limit: 0 });
    expect(list.map((k) => k.skillId)).toEqual([skill2.skillId, skill.skillId]);
    expect(
      (await s.listSkills({ limit: 1 })).map((k) => k.skillId),
    ).toEqual([skill2.skillId]);

    const audit = await s.listAudit();
    expect(
      audit.some((a) => a.eventType === "evolution.skill.promoted"),
    ).toBe(true);
  });

  it("putSkill requires sourceFactIds and evidenceRefs", async () => {
    const s = mem();
    await expect(
      s.putSkill({
        name: "x",
        description: "y",
        content: "z",
        invocation: { modelInvocable: true, userInvocable: false },
        sourceFactIds: [],
        evidenceRefs: [],
      }),
    ).rejects.toThrow(/sourceFactIds/i);
    await expect(
      s.putSkill({
        name: "x",
        description: "y",
        content: "z",
        invocation: { modelInvocable: true, userInvocable: false },
        sourceFactIds: ["fact_x"],
        evidenceRefs: [],
      }),
    ).rejects.toThrow(/evidence/i);
    expect(await s.listSkills({ limit: 0 })).toHaveLength(0);
    expect(await s.listAudit()).toHaveLength(0);
  });

  it("listSkills filters by experimentId", async () => {
    const s = mem();
    const k1 = await s.putSkill({
      name: "a", description: "d", content: "c",
      invocation: { modelInvocable: true, userInvocable: false },
      sourceFactIds: ["fact_x"],
      evidenceRefs: [ev("a.md", 1, 1)],
      experimentId: "exp-a",
    });
    const k2 = await s.putSkill({
      name: "b", description: "d", content: "c",
      invocation: { modelInvocable: true, userInvocable: false },
      sourceFactIds: ["fact_x"],
      evidenceRefs: [ev("b.md", 1, 1)],
      experimentId: "exp-b",
    });
    expect(
      (await s.listSkills({ limit: 0, experimentId: "exp-a" })).map((k) => k.skillId),
    ).toEqual([k1.skillId]);
    expect(
      (await s.listSkills({ limit: 0, experimentId: "exp-b" })).map((k) => k.skillId),
    ).toEqual([k2.skillId]);
    expect(await s.listSkills({ limit: 0 })).toHaveLength(2);
  });

  it("updateSkillEvalStatus flips pending-eval → verified, idempotent, guarded", async () => {
    const s = mem();
    const skill = await s.putSkill({
      name: "g2",
      description: "pending skill",
      content: "c",
      invocation: { modelInvocable: true, userInvocable: false },
      sourceFactIds: ["fact_x"],
      evidenceRefs: [ev("s.md", 1, 1)],
      evalStatus: "pending-eval",
    });
    const verified = await s.updateSkillEvalStatus(skill.skillId, "verified");
    expect(verified.evalStatus).toBe("verified");
    // evalStatus 翻转持久化（读取走 payload，与文件后端同构）。
    expect((await s.getSkill(skill.skillId))?.evalStatus).toBe("verified");

    // Idempotent no-op when already in the target state.
    const again = await s.updateSkillEvalStatus(skill.skillId, "verified");
    expect(again.evalStatus).toBe("verified");

    // Only pending-eval can transition (no flip-flopping).
    await expect(
      s.updateSkillEvalStatus(skill.skillId, "tombstoned"),
    ).rejects.toThrow(/only pending-eval/);

    // Missing skill throws.
    await expect(
      s.updateSkillEvalStatus("skill_nope", "verified"),
    ).rejects.toThrow(/not found/);

    const evalAudit = (await s.listAudit()).filter(
      (a) => a.eventType === "evolution.skill.evaluated",
    );
    expect(evalAudit).toHaveLength(1);
    expect(evalAudit[0]?.payload).toMatchObject({
      from: "pending-eval",
      to: "verified",
      skillName: "g2",
    });
    expect(evalAudit[0]?.aggregateId).toBe(skill.skillId);
  });

  it("retireSkill tombstones from verified (idempotent) with utility audit", async () => {
    const s = mem();
    const skill = await s.putSkill({
      name: "util",
      description: "d",
      content: "c",
      invocation: { modelInvocable: true, userInvocable: false },
      sourceFactIds: ["fact_x"],
      evidenceRefs: [ev("s.md", 1, 1)],
    });
    const retired = await s.retireSkill(skill.skillId, "ewma below baseline");
    expect(retired.evalStatus).toBe("tombstoned");
    expect((await s.getSkill(skill.skillId))?.evalStatus).toBe("tombstoned");

    // Idempotent no-op when already tombstoned.
    const again = await s.retireSkill(skill.skillId, "again");
    expect(again.evalStatus).toBe("tombstoned");

    await expect(s.retireSkill("skill_nope", "r")).rejects.toThrow(/not found/);

    const evalAudit = (await s.listAudit()).filter(
      (a) => a.eventType === "evolution.skill.evaluated",
    );
    expect(evalAudit).toHaveLength(1);
    expect(evalAudit[0]?.payload).toMatchObject({
      from: "verified",
      to: "tombstoned",
      channel: "utility",
      reason: "ewma below baseline",
    });
  });

  it("updateSkillUtility sets utility without touching contentHash", async () => {
    const s = mem();
    const skill = await s.putSkill({
      name: "ewma",
      description: "d",
      content: "c",
      invocation: { modelInvocable: true, userInvocable: false },
      sourceFactIds: ["fact_x"],
      evidenceRefs: [ev("s.md", 1, 1)],
    });
    const utility = {
      ewma: 0.42,
      samples: 7,
      lastUpdatedAt: "2026-11-26T00:00:00.000Z",
    };
    const updated = await s.updateSkillUtility(skill.skillId, utility);
    expect(updated.utility).toEqual(utility);
    // contentHash covers skill content, not runtime telemetry.
    expect(updated.contentHash).toBe(skill.contentHash);
    expect((await s.getSkill(skill.skillId))?.utility).toEqual(utility);

    const audit = (await s.listAudit()).filter(
      (a) => a.eventType === "evolution.skill.utility-updated",
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]?.payload).toMatchObject({ ewma: 0.42, samples: 7 });
  });

  it("putOutcome/listOutcomes round-trip with experimentId filter and limit", async () => {
    const s = mem();
    const o1 = await s.putOutcome({
      metric: "rmse",
      value: 0.5,
      direction: "minimize",
      creditedSkillIds: ["skill_x"],
      zScore: 1.2,
      source: "pipeline:test",
      evidenceRefs: [ev("run.py", 1, 20)],
    });
    expect(o1.outcomeId).toMatch(/^outcome_/);
    expect(o1.schemaVersion).toBe("evolution.outcome.v1alpha1");
    expect(o1.contentHash).toMatch(/^sha256:/);
    expect(o1.hardConstraints).toContain("no_silent_write");

    await tick();
    const o2 = await s.putOutcome({
      metric: "auc",
      value: 0.9,
      direction: "maximize",
      creditedSkillIds: [],
      zScore: 0,
      source: "pipeline:test",
      evidenceRefs: [ev("run.py", 21, 40)],
      experimentId: "exp-b",
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    const all = await s.listOutcomes();
    expect(all).toHaveLength(2);
    expect(all[0]?.outcomeId).toBe(o1.outcomeId); // newest first
    expect(all.find((o) => o.outcomeId === o1.outcomeId)).toEqual(o1);

    expect(
      (await s.listOutcomes({ experimentId: "exp-b" })).map((o) => o.outcomeId),
    ).toEqual([o2.outcomeId]);
    expect(
      (await s.listOutcomes({ limit: 1 })).map((o) => o.outcomeId),
    ).toEqual([o1.outcomeId]);
    expect(await s.listOutcomes({ limit: 0 })).toHaveLength(2);
  });

  it("putModification/listModifications round-trip + protected_path_check", async () => {
    const s = mem();
    const mod = await s.putModification({
      targetPath: "src/foo.ts",
      proposedChange: "x = 1\n",
      source: "agent:test",
      evidenceRefs: [ev("src/foo.ts", 1, 5)],
      status: "proposed",
      protectedPathCheck: { allowed: true, matchedGlobs: [] },
    });
    expect(mod.status).toBe("proposed");
    expect(mod.contentHash).toMatch(/^sha256:/);
    expect(mod.protectedPathCheck.allowed).toBe(true);

    const list = await s.listModifications();
    expect(list).toHaveLength(1);
    expect(list[0]).toEqual(mod);

    const audit = await s.listAudit();
    expect(
      audit.some((a) => a.eventType === "evolution.modification.proposed"),
    ).toBe(true);
  });

  it("listAudit returns newest first and filters by experimentId", async () => {
    const s = mem();
    await s.putFact({
      subject: "one", statement: "1", source: "s",
      evidenceRefs: [ev("a.md", 1, 1)],
    });
    await tick();
    await s.recordRejectedFact({
      reason: "sha256 mismatch for bad.md",
      source: "agent:/tmp/x",
      evidenceRefs: [ev("bad.md", 1, 1, "deadbeef")],
      experimentId: "workspace:abc",
      subject: "fake",
    });
    const audit = await s.listAudit();
    expect(audit.map((a) => a.eventType)).toEqual([
      "evolution.fact.rejected",
      "evolution.fact.recorded",
    ]);

    const scoped = await s.listAudit({ experimentId: "workspace:abc" });
    expect(scoped).toHaveLength(1);
    expect(scoped[0]?.payload).toMatchObject({
      reason: "sha256 mismatch for bad.md",
      subject: "fake",
    });
    expect(scoped[0]?.experimentId).toBe("workspace:abc");
    expect(scoped[0]?.contentHash).toMatch(/^sha256:/);
    expect(scoped[0]?.schemaVersion).toBe("evolution.audit.v1alpha1");
  });

  it("listAudit honors limit (0 = unbounded)", async () => {
    const s = mem();
    for (const subject of ["a", "b", "c"]) {
      await s.putFact({
        subject, statement: subject, source: "s",
        evidenceRefs: [ev("x.md", 1, 1)],
      });
      await tick(2);
    }
    expect(await s.listAudit({ limit: 2 })).toHaveLength(2);
    expect(await s.listAudit({ limit: 0 })).toHaveLength(3);
  });

  it("recordRejectedFact is a no-op when auditing is disabled", async () => {
    const s = new SqliteStore({ root: ":memory:", requireAudit: false });
    await s.recordRejectedFact({
      reason: "whatever",
      source: "agent:/tmp/x",
      evidenceRefs: [ev("bad.md", 1, 1, "deadbeef"),
      ],
    });
    expect(await s.listAudit()).toHaveLength(0);
    // Writes still succeed without audit events.
    const fact = await s.putFact({
      subject: "s", statement: "t", source: "src",
      evidenceRefs: [ev("x.md", 1, 1)],
    });
    expect(fact.factId).toMatch(/^fact_/);
    expect(await s.listAudit()).toHaveLength(0);
  });

  it("accepts a config object and an explicit init() re-run", async () => {
    const s = new SqliteStore({ root: ":memory:", requireAudit: true });
    await s.init(); // idempotent
    await s.init();
    const fact = await s.putFact({
      subject: "reinit", statement: "still works", source: "s",
      evidenceRefs: [ev("x.md", 1, 1)],
    });
    expect((await s.listFacts({ limit: 0 })).map((f) => f.factId)).toEqual([fact.factId]);
  });
});
