/**
 * G2 async eval runner — v2.6.0（R18：绑定不可变 contentHash 防止旧评测误标新内容）。
 */
import type { IEvolutionStore } from "./store-interface.js";
import { decideVerdict, type EvalResult } from "./g2-eval.js";

export interface G2RunnerConfig {
  /** 评测集任务对来源。undefined = 无评测集（skill 保持 pending-eval）。 */
  evalResultsProvider?: (skillId: string) => Promise<EvalResult[]>;
}

export class StaleSkillVersionError extends Error {
  constructor(skillId: string, expectedHash: string, actualHash: string) {
    super(
      `g2-eval stale version for ${skillId}: expected ${expectedHash}, actual ${actualHash}`,
    );
    this.name = "StaleSkillVersionError";
  }
}

/**
 * 执行单个 skill 的评测并按不可变 contentHash 原子翻转状态（修复 R18）。
 * 若评测期间 skill 内容已被更新，则丢弃过时判分结果并保持 pending-eval。
 */
export async function runSkillEval(
  store: Pick<IEvolutionStore, "getSkill" | "updateSkillEvalStatus">,
  skillId: string,
  provider?: G2RunnerConfig["evalResultsProvider"],
): Promise<"pending-eval" | "verified" | "tombstoned"> {
  const skill = await store.getSkill(skillId);
  if (!skill) {
    throw new Error(`g2-eval: skill ${skillId} not found`);
  }
  if (provider === undefined) {
    return skill.evalStatus ?? "verified";
  }
  const expectedContentHash = skill.contentHash;
  const results = await provider(skillId);
  const report = results.length ? decideVerdict(results) : decideVerdict([]);

  // 提交前二次复核版本并在存储层带 expectedContentHash 原子比较
  const latest = await store.getSkill(skillId);
  if (!latest || latest.contentHash !== expectedContentHash) {
    return "pending-eval";
  }
  try {
    await store.updateSkillEvalStatus(skillId, report.verdict, expectedContentHash);
    return report.verdict;
  } catch (err) {
    if (err instanceof StaleSkillVersionError || /stale skill version/i.test((err as Error).message)) {
      return "pending-eval";
    }
    throw err;
  }
}
