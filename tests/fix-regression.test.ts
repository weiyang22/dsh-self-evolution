/**
 * Regression tests for the store/registry hardening fix batch (v2.6.0 · R17 + R30).
 */
import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

import { EvolutionStore } from "../src/store.js";
import { Recall } from "../src/recall.js";
import { SelfModifyGate } from "../src/selfmodify.js";
import { SkillRegistry } from "../src/skill-registry.js";
import { writeSkillMarkdown } from "../src/skill-files.js";
import { registerTools, type ToolRuntimeShape } from "../src/tools.js";

function tmp(): string {
  return mkdtempSync(path.join(tmpdir(), "fix-regression-"));
}

const evidence = [{ path: "a.txt", startLine: 1, endLine: 1, sha256: "x".repeat(64) }];

describe("store hardening", () => {
  it("listFacts requires an explicit limit; positive truncates, 0 returns all", async () => {
    const root = tmp();
    try {
      const store = new EvolutionStore(root);
      await store.init();
      for (let i = 0; i < 205; i += 1) {
        await store.putFact({
          subject: `s${i}`,
          statement: `statement ${i}`,
          source: "test",
          evidenceRefs: evidence,
        });
      }
      expect((await store.listFacts({ limit: 200 })).length).toBe(200);
      expect((await store.listFacts({ limit: 0 })).length).toBe(205);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);

  it("rejects unsafe record ids (path escape)", async () => {
    const root = tmp();
    try {
      const store = new EvolutionStore(root);
      await store.init();
      await expect(
        store.putSkill({
          skillId: "../../../tmp/evil",
          name: "evil",
          description: "d",
          content: "c",
          invocation: { modelInvocable: true, userInvocable: false },
          sourceFactIds: ["fact_1"],
          evidenceRefs: evidence,
        }),
      ).rejects.toThrow(/unsafe record id/);
      await expect(store.getSkill("../../etc/passwd")).rejects.toThrow(/unsafe record id/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("skips corrupt records instead of failing the whole listing", async () => {
    const root = tmp();
    try {
      const store = new EvolutionStore(root);
      await store.init();
      await store.putFact({
        subject: "ok",
        statement: "fine",
        source: "test",
        evidenceRefs: evidence,
      });
      await writeFile(path.join(root, "facts", "fact_corrupt.json"), "{not json", "utf8");
      const facts = await store.listFacts({ limit: 0 });
      expect(facts.length).toBe(1);
      expect(facts[0]!.subject).toBe("ok");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("SkillRegistry (G2 tombstone closes runtime registration and managed SKILL.md safely)", () => {
  it("retire() calls the runtime disposer and removes plugin-managed SKILL.md", async () => {
    const root = tmp();
    try {
      const registry = new SkillRegistry();
      let disposed = false;
      registry.track("skill_abc", { name: "doomed-skill", dispose: () => { disposed = true; } });
      await writeSkillMarkdown(root, "doomed-skill", "---\nname: doomed-skill\n---\n", {
        skillId: "skill_abc",
      });

      const dir = path.join(root, "doomed-skill");
      const removed = await registry.retire("skill_abc", "doomed-skill", root);
      expect(removed).toBe(true);
      expect(disposed).toBe(true);
      expect(existsSync(dir)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("retire() removes untracked managed skills (boot reconciliation) while preserving unmanaged user files (R17)", async () => {
    const root = tmp();
    try {
      const registry = new SkillRegistry();
      await writeSkillMarkdown(root, "managed-tombstone", "x", { skillId: "skill_old" });
      const removed = await registry.retire("skill_old", "managed-tombstone", root);
      expect(removed).toBe(true);
      expect(existsSync(path.join(root, "managed-tombstone"))).toBe(false);

      // Unmanaged user directory + sibling file must NEVER be deleted
      const userDir = path.join(root, "user-handwritten");
      await mkdir(userDir, { recursive: true });
      await writeFile(path.join(userDir, "SKILL.md"), "user content", "utf8");
      await writeFile(path.join(userDir, "notes.txt"), "keep me", "utf8");
      const removedUser = await registry.retire("skill_other", "user-handwritten", root);
      expect(removedUser).toBe(false);
      expect(existsSync(path.join(userDir, "SKILL.md"))).toBe(true);
      expect(existsSync(path.join(userDir, "notes.txt"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("evolution_self_modify evidence gate symmetry", () => {
  function fakeExec(cwd: string) {
    return {
      agent: {
        id: "agent-1",
        session: { header: { cwd } },
        ctx: { get: () => undefined },
      },
    };
  }

  function capturedTools() {
    const tools: Array<{ name: string; execute: (a: unknown, e?: unknown) => Promise<unknown> }> = [];
    const runtime: ToolRuntimeShape = {
      register: (def) => {
        tools.push(def as unknown as { name: string; execute: (a: unknown, e?: unknown) => Promise<unknown> });
        return () => {};
      },
    };
    return { runtime, tools };
  }

  it("forged evidence sha256 is rejected and audited (previously passed)", async () => {
    const root = tmp();
    try {
      await writeFile(path.join(root, "a.txt"), "real content\n", "utf8");
      const store = new EvolutionStore(path.join(root, ".dsh", "evolution"));
      await store.init();
      const { runtime, tools } = capturedTools();
      registerTools(runtime, {
        store,
        recall: new Recall(),
        gate: new SelfModifyGate(store, { protectedGlobs: [], dynamicCordisAvailable: true }),
      });
      const selfModify = tools.find((t) => t.name === "evolution_self_modify")!;

      await expect(
        selfModify.execute(
          {
            target_path: "a.txt",
            proposed_change: "change something",
            evidence_refs: [{ path: "a.txt", start_line: 1, end_line: 1, sha256: "0".repeat(64) }],
          },
          fakeExec(root),
        ),
      ).rejects.toThrow(/evidence gate/);
      const mods = await store.listModifications({ limit: 0 });
      expect(mods.length).toBe(1);
      expect(mods[0]!.status).toBe("rejected");

      const real = createHash("sha256").update("real content\n").digest("hex");
      const result = (await selfModify.execute(
        {
          target_path: "a.txt",
          proposed_change: "change something",
          evidence_refs: [{ path: "a.txt", start_line: 1, end_line: 1, sha256: real }],
        },
        fakeExec(root),
      )) as { decision: string };
      expect(result.decision).toBe("allow");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
