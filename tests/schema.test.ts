import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import Ajv2020 from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";

import { EvolutionStore } from "../src/store.js";

const evidence = [{
  path: "src/example.ts",
  startLine: 1,
  endLine: 2,
  sha256: "a".repeat(64),
}];

describe("persisted record schema", () => {
  it("accepts every record kind emitted by EvolutionStore", async () => {
    const schemaPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../schemas/self-evolution-v1alpha1.json",
    );
    const schema = JSON.parse(await readFile(schemaPath, "utf8")) as object;
    const validate = new Ajv2020({ allErrors: true, validateFormats: false }).compile(schema);
    const root = await mkdtemp(path.join(tmpdir(), "evolution-schema-"));
    try {
      const store = new EvolutionStore(root);
      await store.init();
      const fact = await store.putFact({
        subject: "schema",
        statement: "persisted records match their exported schema",
        source: "test:schema",
        evidenceRefs: evidence,
      });
      const skill = await store.putSkill({
        name: "evolution-schema-test",
        description: "Schema test skill",
        content: "Use the exported schema.",
        invocation: { modelInvocable: true, userInvocable: false },
        sourceFactIds: [fact.factId],
        evidenceRefs: evidence,
      });
      const modification = await store.putModification({
        targetPath: "src/example.ts",
        proposedChange: "replace example",
        source: "test:schema",
        evidenceRefs: evidence,
        status: "proposed",
        protectedPathCheck: { allowed: true, matchedGlobs: [] },
      });
      const audit = await store.listAudit();

      for (const record of [fact, skill, modification, ...audit]) {
        expect(validate(record), JSON.stringify(validate.errors)).toBe(true);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
