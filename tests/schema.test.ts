import { readFile, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import Ajv2020 from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { EvolutionStore } from "../src/store.js";

const evidence = [{ path: "src/example.ts", startLine: 1, endLine: 2, sha256: "a".repeat(64) }];

describe("persisted record schema (all 7 record kinds)", () => {
  it("accepts fact, skill (post-G2/utility), modification, outcome, variant, rsiRun, and audit", async () => {
    const schemaPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../schemas/self-evolution-v1alpha1.json");
    const schema = JSON.parse(await readFile(schemaPath, "utf8")) as object;
    const validate = new Ajv2020({ allErrors: true, validateFormats: false }).compile(schema);
    const root = await mkdtemp(path.join(tmpdir(), "evolution-schema-"));
    try {
      const store = new EvolutionStore(root);
      await store.init();
      const fact = await store.putFact({ subject: "schema", statement: "matches schema", source: "test:schema", evidenceRefs: evidence });
      await store.recordRejectedFact({ reason: "sha256 mismatch", source: "test:schema", evidenceRefs: evidence });
      const skill = await store.putSkill({
        name: "evolution-schema-test", description: "Schema test skill", content: "Use schema.",
        invocation: { modelInvocable: true, userInvocable: false }, sourceFactIds: [fact.factId], evidenceRefs: evidence, evalStatus: "pending-eval",
      });
      await store.updateSkillEvalStatus(skill.skillId, "verified");
      await store.updateSkillUtility(skill.skillId, { ewma: 0.4, samples: 2, lastUpdatedAt: new Date().toISOString() });
      const updatedSkill = await store.recordSkillFollow(skill.skillId, false);
      const modification = await store.putModification({
        targetPath: "src/example.ts", proposedChange: "replace", source: "test:schema", evidenceRefs: evidence,
        status: "proposed", protectedPathCheck: { allowed: true, matchedGlobs: [] },
      });
      const sampleVariant = {
        variantId: "var_schema_1", experimentId: "default", generation: 1, kind: "skill", target: "evolution-schema-test",
        payload: "---\nname: evolution-schema-test\ndescription: x\n---\nbody", changesDescription: "refined",
        metrics: { quality: 0.85, novelty: 0.5, cost: 0.2 }, status: "accepted", islandId: 0, featureCell: "skill:evolution-schema-test:q3:c0:n1",
        evalReport: { level: 3, passed: true, results: [{ taskId: "t1", candidateScore: 0.9, parentScore: 0.6 }], metrics: { llmCalls: 4 }, reason: "improved", scoringMode: "llm-judge" },
        schemaVersion: "evolution.variant.v1alpha1", contentHash: "sha256:" + "b".repeat(64), source: "rsi:test",
        createdAt: new Date().toISOString(), evidenceRefs: evidence, hardConstraints: ["no_violation_of_protected_paths"],
      };
      const sampleRun = {
        runId: "run_schema_1", experimentId: "default", tickIndex: 1, parentVariantId: "var_schema_1",
        proposals: 2, accepted: 1, applied: [], rejected: 1, errors: [], fixMode: false, migrated: 0, durationMs: 120,
        startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), schemaVersion: "evolution.rsi-run.v1alpha1",
      };
      const audit = await store.listAudit();
      for (const record of [fact, updatedSkill, modification, sampleVariant, sampleRun, ...audit]) {
        expect(validate(record), JSON.stringify(validate.errors)).toBe(true);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
