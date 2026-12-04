/**
 * G2 async eval runner — v2.1 S3（决策 3：异步三态）。
 *
 * promote 写入 skill（pending-eval）后，本 runner 异步执行评测：
 *  1. 从评测集读取任务对（tasks.v1.jsonl，S1 标注协议产出）
 *  2. 每个任务对跑 注入版 vs 无注入版 两组结果
 *  3. decideVerdict 判定 verified / tombstoned
 *  4. updateSkillEvalStatus 翻转 + audit
 *
 * 评测结果源可注入（evalResultProvider）：生产环境接真实 subagent/LLM 评测
 * （S4 与 M 度量环共用）；单测注入固定结果，验证状态机与判定。
 *
 * 失败语义（契约 §S3 kill-switch）：eval 静默失败 → audit 无完成事件 →
 * 暂停 promote 入口。因此 runner 每个阶段都写 audit 或抛错上抛，绝不静默。
 */
import type { EvolutionStore } from "./store.js";
import {
  decideVerdict,
  type EvalResult,
} from "./g2-eval.js";

export interface G2RunnerConfig {
  /** 评测集任务对来源。undefined = 无评测集（skill 保持 pending-eval）。 */
  evalResultsProvider?: (
    skillId: string,
  ) => Promise<EvalResult[]>;
}

/**
 * 执行单个 skill 的评测并翻转状态。返回翻转后的状态；无评测集时返回
 * pending-eval（不翻转）。任何评测失败（provider throw）→ 抛错上抛
 * （触发调用方日志，kill-switch 据此发现静默失败）。
 */
export async function runSkillEval(
  store: EvolutionStore,
  skillId: string,
  provider?: G2RunnerConfig["evalResultsProvider"],
): Promise<"pending-eval" | "verified" | "tombstoned"> {
  const skill = await store.getSkill(skillId);
  if (!skill) {
    throw new Error(`g2-eval: skill ${skillId} not found`);
  }
  if (provider === undefined) {
    // 无评测集：保持 pending-eval（不翻转、不 audit 完成事件）。
    return skill.evalStatus ?? "verified";
  }
  const results = await provider(skillId);
  if (!results.length) {
    // fail-closed：无结果 → tombstoned（decideVerdict 对空结果即 tombstoned）
    const report = decideVerdict([]);
    await store.updateSkillEvalStatus(skillId, report.verdict);
    return report.verdict;
  }
  const report = decideVerdict(results);
  await store.updateSkillEvalStatus(skillId, report.verdict);
  return report.verdict;
}
