/**
 * v2.6.0 收敛补丁回归：不可变内容指纹（contentHash 不覆盖运行时遥测）
 * 与 L0 整文件载荷判定（短整文件不得被误判为 "no change markers"）。
 *
 * 这两个不变量原先只有单后端/单格式覆盖，本套件补上文件后端 + 历史记录迁移
 * + L0 形态判定的缺口。
 */
import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { EvolutionStore, skillContentForHash } from "../src/store.js";
import { contentHash } from "../src/security.js";
import { staticCheck } from "../src/rsi/evaluator.js";

const ev = (p: string, startLine: number, endLine: number) => ({
  path: p,
  startLine,
  endLine,
  sha256: "a".repeat(64),
});

async function tmpRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "evo-hash-"));
  const s = new EvolutionStore(root);
  await s.init();
  return root;
}

/** v2.5.2 旧口径：指纹包含 utility 等运行时遥测。 */
function legacySkillHash(rec: Record<string, unknown>): string {
  const keys = [
    "skillId",
    "experimentId",
    "name",
    "description",
    "content",
    "invocation",
    "sourceFactIds",
    "evidenceRefs",
    "source",
    "sourceUri",
    "hardConstraints",
    "createdAt",
    "evalStatus",
    "evaluatedAt",
    "utility",
    "followMisses",
  ];
  const payload: Record<string, unknown> = {};
  for (const k of keys) {
    if (k in rec && rec[k] !== undefined) payload[k] = rec[k];
  }
  return contentHash(payload);
}

describe("contentHash covers content only", () => {
  it("updateSkillUtility does not move contentHash (file backend)", async () => {
    const root = await tmpRoot();
    const s = new EvolutionStore(root);
    const skill = await s.putSkill({
      name: "telemetry",
      description: "d",
      content: "c",
      invocation: { modelInvocable: true, userInvocable: false },
      sourceFactIds: ["fact_x"],
      evidenceRefs: [ev("s.md", 1, 1)],
    });
    const utility = { ewma: 0.75, samples: 3, lastUpdatedAt: "2026-12-20T00:00:00.000Z" };
    const updated = await s.updateSkillUtility(skill.skillId, utility);
    expect(updated.utility).toEqual(utility);
    expect(updated.contentHash).toBe(skill.contentHash);
    // 落盘记录与内存返回值一致（不允许「返回值不变、落盘变了」）
    const raw = JSON.parse(
      await readFile(path.join(root, "skills", `${skill.skillId}.json`), "utf8"),
    ) as Record<string, unknown>;
    expect(raw["contentHash"]).toBe(skill.contentHash);
    expect(contentHash(skillContentForHash(updated))).toBe(skill.contentHash);
    await rm(root, { recursive: true, force: true });
  });

  it("evalStatus transition does not move contentHash, content edit does", async () => {
    const root = await tmpRoot();
    const s = new EvolutionStore(root);
    const skill = await s.putSkill({
      name: "g2",
      description: "d",
      content: "v1",
      invocation: { modelInvocable: true, userInvocable: false },
      sourceFactIds: ["fact_x"],
      evidenceRefs: [ev("s.md", 1, 1)],
      evalStatus: "pending-eval",
    });
    const verified = await s.updateSkillEvalStatus(skill.skillId, "verified", skill.contentHash);
    expect(verified.evalStatus).toBe("verified");
    expect(verified.contentHash).toBe(skill.contentHash);

    const edited = await s.updateSkillContent(skill.name, {
      content: "v2",
      experimentId: skill.experimentId ?? "default",
      evalStatus: "pending-eval",
    });
    // 内容真的变了 → 指纹必须变（R18 的版本校验才有意义）
    expect(edited.contentHash).not.toBe(skill.contentHash);
    await rm(root, { recursive: true, force: true });
  });

  it("legacy telemetry-inclusive records still verify and migrate", async () => {
    const root = await tmpRoot();
    const s = new EvolutionStore(root);
    const skill = await s.putSkill({
      name: "legacy",
      description: "d",
      content: "old",
      invocation: { modelInvocable: true, userInvocable: false },
      sourceFactIds: ["fact_x"],
      evidenceRefs: [ev("s.md", 1, 1)],
    });
    // 模拟 v2.5.2 落盘：hash 覆盖了 utility 遥测
    const legacy = {
      ...skill,
      utility: { ewma: 0.5, samples: 2, lastUpdatedAt: "2026-11-01T00:00:00.000Z" },
    };
    legacy.contentHash = legacySkillHash(legacy as unknown as Record<string, unknown>);
    await writeFile(
      path.join(root, "skills", `${skill.skillId}.json`),
      JSON.stringify(legacy),
      "utf8",
    );
    const reloaded = new EvolutionStore(root);
    const listed = await reloaded.listSkills({ limit: 10 });
    expect(listed).toHaveLength(1);
    expect(listed[0]?.contentHash).toBe(contentHash(skillContentForHash(listed[0]!)));
    expect(listed[0]?.utility?.ewma).toBe(0.5);
    await rm(root, { recursive: true, force: true });
  });
});

describe("L0 payload shape", () => {
  const globs = ["**/.git/**", "**/node_modules/**"];

  it("accepts a short multi-line full-file payload (38 chars)", () => {
    // 一行 Python 变体的真实尺寸：旧阈值（> 40 字符）会把它误判成无变更标记
    const payload = "def calc(items):\n    return sum(items)\n";
    expect(payload.length).toBeLessThan(40);
    expect(staticCheck({ kind: "code", target: "algo.py", payload }, globs).passed).toBe(true);
  });

  it("still rejects an invalid unified diff at L0", () => {
    const payload = "--- a/x.py\n+++ b/x.py\nnot a hunk header\n";
    const r = staticCheck({ kind: "code", target: "x.py", payload }, globs);
    expect(r.passed).toBe(false);
    expect(r.reason).toMatch(/invalid unified diff/);
  });

  it("still rejects protected paths and empty payloads", () => {
    expect(staticCheck({ kind: "code", target: "node_modules/x.js", payload: "x".repeat(50) }, globs).passed).toBe(false);
    expect(staticCheck({ kind: "code", target: "a.py", payload: "   " }, globs).passed).toBe(false);
  });
});
