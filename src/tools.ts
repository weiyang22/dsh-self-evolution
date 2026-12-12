/**
 * Model-facing tools exposed to the agent.
 *
 * Four tools; every write goes through EvolutionStore (audit log included
 * for any state change), and the BM25 index is rebuilt after a write.
 *
 * Tool schemas follow `@deepseek-ai/dsh-tools` `defineTool`:
 *   parameters: { [name]: { type, required?, description } } — implicit
 *     object root
 *   output: { schema, render(args, value) => ContentBlock[] }
 *
 * Registration is two-step: `defineTool({...})` produces a `ToolDefinition`,
 * then `ctx.tools.register(definition)` returns the disposer. We collect
 * disposers so `apply()` can tear them down cleanly.
 */
import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import { defineTool } from "@deepseek-ai/dsh-tools";
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";
import type { Agent } from "@deepseek-ai/dsh-agent";

import type { EvolutionStore } from "./store.js";
import type { EvolutionFact, EvolutionSkill } from "./types.js";
import type { Recall } from "./recall.js";
import { tokenize } from "./recall.js";
import type { VectorIndex } from "./vector-index.js";
import type { StalenessIndex } from "./staleness.js";
import type { SelfModifyGate } from "./selfmodify.js";
import type { SkillRegistry } from "./skill-registry.js";
import type { RSILoop } from "./rsi/loop.js";
import type { SandboxRunner } from "./rsi/sandbox.js";
import { stableStringify } from "./security.js";
import { runtimeSkillName } from "./promoter.js";
import type { SkillDraft } from "./promoter.js";
import { workspaceExperimentId } from "./scope.js";
import {
  EvidenceGateError,
  verifyEvidenceRefs,
} from "./evidence-gate.js";
import { findDuplicate } from "./dedup.js";

function cwdOf(agent: Agent): string {
  const cwd = agent.session.header.cwd;
  if (!cwd) throw new Error("this DSH session has no workspace cwd");
  return cwd;
}

/**
 * 写入后重建 BM25 索引与证据过期索引（P0-2）。过期索引全量复验磁盘
 * sha256，保证下一轮注入看到的是"当前仍然成立"的事实集合。
 */
/**
 * 写入后刷新。v0.3：优先增量更新（O(单文档)，免全库文件 I/O + 分词），
 * 替代原来的全量 reindex。change 缺省时回退全量（自愈/启动路径）。
 */
async function refreshAfterWrite(
  deps: ToolDeps,
  change?:
    | { kind: "fact"; fact: EvolutionFact }
    | { kind: "skill"; skill: EvolutionSkill },
): Promise<void> {
  if (change?.kind === "fact") {
    deps.recall.addFact(change.fact);
    deps.staleness?.markFresh(change.fact.factId);
    // v0.3 混合召回：后台补嵌新文档向量（fire-and-forget，不阻塞响应）。
    if (deps.vectorIndex) {
      void deps.vectorIndex
        .embedDoc(
          change.fact.factId,
          `${change.fact.subject} ${change.fact.statement}`,
          change.fact.contentHash,
        )
        .then(() => {
          // v0.4.2：写入路径也落盘（persist 内部串行 + 原子写），旧实现
          // 只在 boot 落盘——会话内新增的向量重启后全部重嵌（API 成本）。
          if (deps.vectorsDir) return deps.vectorIndex!.persist(deps.vectorsDir);
          return undefined;
        })
        .catch((err: unknown) => {
          // eslint-disable-next-line no-console
          console.warn(
            `[self-evolution] vector embed failed for fact ${change.fact.factId}: ${(err as Error).message}`,
          );
        });
    }
  } else if (change?.kind === "skill") {
    deps.recall.addSkill(change.skill);
    if (deps.vectorIndex) {
      void deps.vectorIndex
        .embedDoc(
          change.skill.skillId,
          `${change.skill.name} ${change.skill.description} ${change.skill.content}`,
          change.skill.contentHash,
        )
        .then(() => {
          if (deps.vectorsDir) return deps.vectorIndex!.persist(deps.vectorsDir);
          return undefined;
        })
        .catch((err: unknown) => {
          // eslint-disable-next-line no-console
          console.warn(
            `[self-evolution] vector embed failed for skill ${change.skill.skillId}: ${(err as Error).message}`,
          );
        });
    }
  } else {
    await reindex(deps.recall, deps.store);
    if (deps.staleness) {
      await deps.staleness.refreshFromStore(deps.store);
    }
  }
}

function renderJson(_args: unknown, value: unknown): ContentBlock[] {
  return [{ type: "text", text: stableStringify(value) }];
}

export interface ToolDeps {
  store: EvolutionStore;
  recall: Recall;
  gate: SelfModifyGate;
  /**
   * v0.4.1 · 是否注册 evolution_self_modify 工具。false 时不注册（guard()
   * 反正恒 deny，工具 schema 每轮白占 ~225 token）。undefined = 注册
   * （库用户向后兼容）；index.ts 按配置传入。
   */
  enableSelfModify?: boolean;
  defaultExperimentId?: string;
  /**
   * v2.1 S3 · SKILL.md 落盘根（E2）。undefined = 不落盘（仅 runtime 通道）。
   * 默认在 index.ts 传 `~/.dsh/skills`。
   */
  skillFilesRoot?: string;
  /**
   * v2.1 S3 · G2 评测入队回调。promote 后异步触发（10 任务对 × 注入/无注入）。
   * undefined = 无后台评测（skill 保持 pending-eval，注入层不可见）。
   */
  enqueueG2Eval?: (skillId: string, agent?: Agent) => void;
  /**
   * v2.1 S3 · P+ 策略模板产出器。给定 facts → SkillDraft。
   * 由 index.ts 注入（默认 draftStrategyTemplate）；undefined 时回退罗列。
   */
  promoterDraft?: (facts: import("./types.js").EvolutionFact[]) => SkillDraft;
  /**
   * Tracks runtime registrations so a G2 tombstone can revoke them
   * (channel 2) together with the persisted SKILL.md (channel 3).
   */
  skillRegistry?: SkillRegistry;
  /**
   * P0-2（v0.2.2）· 证据过期索引。写入后全量重建；evolution_search 前
   * 增量刷新当前工作区并在结果里标注 stale。undefined = 功能关闭。
   */
  staleness?: StalenessIndex;
  /**
   * v0.3 混合召回 · 向量索引。写入后后台补嵌新文档向量（fire-and-forget，
   * 不阻塞工具响应）。undefined = 混合召回关闭（纯 BM25）。
   */
  vectorIndex?: VectorIndex;
  /**
   * v0.4.2 · 向量持久化目录：写入补嵌后防抖落盘（persist 内部已串行化），
   * 重启免重算/重嵌。undefined = 不持久化（仅 boot 时落盘的旧行为）。
   */
  vectorsDir?: string;
  /**
   * v2.2 RSI 进化循环。undefined = RSI 未启用（不注册 rsi 工具，
   * 省每轮 token —— 与 enableSelfModify 同一取舍）。
   */
  rsiLoop?: RSILoop;
  /** v2.2 RSI 沙箱执行器。undefined = 不注册 sandbox 工具。 */
  sandbox?: SandboxRunner;
}

/** The subset of the host skill registry the plugin consumes. */
export interface SkillsSeam {
  register(registration: {
    name: string;
    description: string;
    content: string;
    invocation?: { modelInvocable: boolean; userInvocable: boolean };
    provider?: string;
  }): () => void;
}

export interface ToolRuntimeShape {
  register(definition: ReturnType<typeof defineTool>): () => void;
}

/**
 * Register all four `evolution_*` tools with the host's tool runtime.
 * Returns a disposer that unregisters every tool.
 */
export function registerTools(
  tools: ToolRuntimeShape,
  deps: ToolDeps,
  skillsSeam?: SkillsSeam,
): { dispose(): void } {
  const disposers: Array<() => void> = [];

  // ─── evolution_record ───────────────────────────────────────────────
  disposers.push(
    tools.register(
      defineTool({
        name: "evolution_record",
        description:
          "Record a durable, evidence-backed project fact. Derive evidence_refs and sha256 from inspected workspace files instead of asking the user to provide them. Every write emits an audit event. Near-duplicates of an existing fact are rejected — pass supersedes_fact_id to correct an outdated fact instead.",
        parameters: {
          subject: {
            type: "string",
            required: true,
            description:
              "Short topic label. This is the clustering/dedup key — same subject + reworded statement is treated as a duplicate.",
          },
          statement: {
            type: "string",
            required: true,
            description:
              "One self-contained assertion backed by the cited evidence lines. Keep it under ~200 chars; injection truncates longer statements.",
          },
          tags: { type: "array", items: { type: "string" } },
          source: { type: "string" },
          source_uri: { type: "string" },
          supersedes_fact_id: {
            type: "string",
            description:
              "Optional id of an outdated fact this record corrects. The old fact stops being recalled/injected; dedup is skipped for it. Verify the new statement against fresh evidence first.",
          },
          experiment_id: {
            type: "string",
            description:
              "Optional explicit scope. Omit to share memory across sessions in the current workspace while keeping other workspaces isolated.",
          },
          evidence_refs: {
            type: "array",
            required: true,
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                path: {
                  type: "string",
                  required: true,
                  description:
                    "Workspace-relative path (absolute paths and ../ are rejected).",
                },
                start_line: { type: "integer", required: true },
                end_line: { type: "integer", required: true },
                sha256: {
                  type: "string",
                  required: true,
                  description:
                    "sha256 of the cited line range (lines start..end joined by \\n) or of the whole file; an ≥8-hex prefix of the real value is auto-completed.",
                },
                symbol: { type: "string" },
              },
            },
          },
        },
        output: {
          schema: {
            type: "object",
            additionalProperties: false,
            properties: {
              fact_id: { type: "string", required: true },
              content_hash: { type: "string", required: true },
              schema_version: { type: "string", required: true },
              experiment_id: { type: "string" },
            },
          },
          render: renderJson,
        },
        async execute(args, exec: ToolRunContext) {
          if (!exec.agent)
            throw new Error("evolution_record requires an owning agent");
          const cwd = cwdOf(exec.agent);
          const refList = (args["evidence_refs"] ?? []) as Array<{
            path: string;
            start_line: number;
            end_line: number;
            sha256: string;
            symbol?: string;
          }>;
          const evidenceRefs = refList.map((e) => ({
            path: e.path,
            startLine: e.start_line,
            endLine: e.end_line,
            sha256: e.sha256,
            ...(e.symbol ? { symbol: e.symbol } : {}),
          }));
          if (!evidenceRefs.length)
            throw new Error(
              "evolution_record requires at least one evidence_ref",
            );
          // G1 证据闸门（v2.1 S2）：sha256 重验 + 路径安全。任一失败 →
          // 拒绝入库 + audit（evolution.fact.rejected），不给 agent 造成
          // 已写入的错觉（fail-closed）。
          try {
            // v0.2.1：repair 模式——文件被编辑后的 sha/行号摩擦由工具以
            // 磁盘实况修正，不再拒绝（防幻觉语义不变：信任实际读到的字节）。
            const verifications = await verifyEvidenceRefs(cwd, evidenceRefs, {
              repair: true,
            });
            for (const v of verifications) {
              if (v.repaired) {
                console.warn(
                  `[self-evolution] evidence auto-repaired for ${v.path}: using on-disk sha256/lines`,
                );
              }
            }
          } catch (err) {
            if (err instanceof EvidenceGateError) {
              await deps.store.recordRejectedFact({
                reason: err.message,
                source: String(args["source"] ?? `agent:${cwd}`),
                sourceUri: args["source_uri"] as string | undefined,
                evidenceRefs,
                experimentId: (args["experiment_id"] as string | undefined)
                  ?? workspaceExperimentId(exec.agent),
                subject: String(args["subject"] ?? ""),
              });
              throw new Error(
                `evolution_record rejected by evidence gate: ${err.message}`,
              );
            }
            throw err;
          }
          // v0.3 去重：与同 experiment 的高相似事实比对。重复结论换措辞
          // 反复入库会稀释 BM25 IDF、浪费注入预算——拒绝并指向已有事实，
          // 让 agent 先 search 复核，确属新发现再用新证据重述。
          const experimentId = (args["experiment_id"] as string | undefined)
            ?? workspaceExperimentId(exec.agent);
          const subject = String(args["subject"] ?? "");
          const statement = String(args["statement"] ?? "");
          const tags = (args["tags"] as string[] | undefined) ?? [];
          // v0.4.1 · 修正路径：supersedes_fact_id 显式声明"本条取代某条旧
          // 事实"。旧事实从召回/注入中隐藏（recall 过滤 supersedes 指向的
          // id），dedup 不再拦截——否则 stale 事实永久无法修正（重记撞
          // dedup 墙，forget 是唯一出口且只有人类能调）。
          let supersedesFactId =
            typeof args["supersedes_fact_id"] === "string"
              ? (args["supersedes_fact_id"] as string).trim()
              : undefined;
          const existingFacts = await deps.store.listFacts({
            limit: 0,
            experimentId,
          });
          // 跳过已被 forget 的原事实（墓碑副本的 supersedes 指向它们）——
          // 否则「修正已遗忘结论」的合法重记会被旧错误事实拦住。
          const supersededIds = new Set<string>();
          for (const f of existingFacts) {
            for (const id of f.supersedes ?? []) supersededIds.add(id);
          }
          if (supersedesFactId) {
            const target = existingFacts.find((f) => f.factId === supersedesFactId);
            if (!target) {
              throw new Error(
                `supersedes_fact_id not found in experiment "${experimentId}": ${supersedesFactId}`,
              );
            }
            supersededIds.add(supersedesFactId);
          }
          const dedupCorpus = existingFacts.filter(
            (f) => !supersededIds.has(f.factId),
          );
          const dedup = findDuplicate({ subject, statement }, dedupCorpus);
          if (dedup.duplicate && dedup.existing) {
            if (dedup.polarityConflict && supersedesFactId === undefined) {
              // v0.4.3 · 矛盾结论（词面相似、极性相反）：不拒绝——这是结论
              // 修正。自动带 supersedes 入库，旧事实退出召回/注入。
              supersedesFactId = dedup.existing.factId;
            } else if (!dedup.polarityConflict) {
              throw new Error(
                `evolution_record rejected: near-duplicate of existing fact ` +
                  `${dedup.existing.factId} (similarity ` +
                  `${(dedup.similarity ?? 0).toFixed(2)}). Existing subject: ` +
                  `"${dedup.existing.subject}". Use evolution_search to review ` +
                  `it; only record again with genuinely new evidence.`,
              );
            }
            // polarityConflict 且调用方已显式传 supersedes_fact_id：按显式
            // 修正处理（已在下方 supersedes 字段落库）。
          }
          const fact = await deps.store.putFact({
            subject,
            statement,
            source: String(args["source"] ?? `agent:${cwd}`),
            sourceUri: args["source_uri"] as string | undefined,
            tags,
            evidenceRefs,
            experimentId,
            ...(supersedesFactId ? { supersedes: [supersedesFactId] } : {}),
          });
          await refreshAfterWrite(deps, { kind: "fact", fact });
          return {
            fact_id: fact.factId,
            content_hash: fact.contentHash,
            schema_version: fact.schemaVersion,
            experiment_id: fact.experimentId,
          };
        },
        isConcurrencySafe: () => true,
      }),
    ),
  );

  // ─── evolution_search ───────────────────────────────────────────────
  disposers.push(
    tools.register(
      defineTool({
        name: "evolution_search",
        description:
          "Search evolution memory (facts + skills) by free-text query. BM25-based; no embedder dependency. Each fact carries a `stale` field: fresh | changed | missing | unknown — treat changed/missing as unverified.",
        parameters: {
          query: { type: "string", required: true },
          limit: {
            type: "integer",
            description: "Max hits per kind. Default 8.",
          },
          scope: { type: "string", enum: ["facts", "skills", "all"] },
          experiment_id: {
            type: "string",
            description:
              "Optional explicit scope. Omit to search memory for the current workspace.",
          },
        },
        output: {
          schema: {
            type: "object",
            additionalProperties: false,
            properties: {
              facts: { type: "array" },
              skills: { type: "array" },
            },
          },
          render: renderJson,
        },
        async execute(args, exec: ToolRunContext) {
          // P0-2：搜索前增量刷新当前工作区的过期状态——文件可能在会话中途
          // 被编辑，启动时的全量快照已不可信。失败静默（保持旧结果可用）。
          const cwd = exec?.agent ? exec.agent.session.header.cwd : undefined;
          if (deps.staleness && cwd) {
            await deps.staleness
              .refreshWorkspace(deps.store, cwd)
              .catch(() => undefined);
          }
          const result = deps.recall.search({
            query: String(args["query"] ?? ""),
            // v0.4.3：limit 夹到 1–50（MCP 侧本就 1–20）；旧实现无上限，
            // limit: 10000 会把全语料倒进上下文。
            limit: Math.min(
              50,
              Math.max(1, (args["limit"] as number | undefined) ?? 8),
            ),
            scope: ((args["scope"] as "facts" | "skills" | "all" | undefined) ??
              "all"),
            experimentId: (args["experiment_id"] as string | undefined)
              ?? (exec?.agent ? workspaceExperimentId(exec.agent) : deps.defaultExperimentId),
          });
          return {
            facts: result.facts.map((h) => ({
              fact_id: h.record.factId,
              subject: h.record.subject,
              statement: h.record.statement,
              score: h.score,
              matched_terms: h.matchedTerms,
              ...(deps.staleness
                ? { stale: deps.staleness.statusOf(h.record.factId) }
                : {}),
            })),
            skills: result.skills.map((h) => ({
              skill_id: h.record.skillId,
              name: h.record.name,
              description: h.record.description,
              score: h.score,
              matched_terms: h.matchedTerms,
            })),
          };
        },
        isConcurrencySafe: () => true,
      }),
    ),
  );

  // ─── evolution_promote ─────────────────────────────────────────────
  disposers.push(
    tools.register(
      defineTool({
        name: "evolution_promote",
        description:
          "Promote a cluster of facts into a runtime skill. Persists a new EvolutionSkill record (audit log included). Requires ≥3 facts about the same subject in one experiment; the skill stays invisible to recall until G2 evaluation verifies it (async, check evolution_search later).",
        parameters: {
          fact_ids: {
            type: "array",
            required: true,
            items: { type: "string" },
            description:
              "≥3 fact ids from ONE experiment whose subjects agree (Jaccard ≥ 0.5). Off-topic or missing ids are reported in the error; re-promoting the same cluster returns the existing skill.",
          },
          name: {
            type: "string",
            description:
              "Optional explicit skill name in kebab-case ([a-z0-9-], <=64 chars). Omit to let the plugin derive a name; derived names are neutral (evolution-cluster-*) when the cluster subject is not expressible in ASCII, so pass name whenever a meaningful label is known.",
          },
          experiment_id: {
            type: "string",
            description:
              "Experiment the source facts belong to. When set, only facts of that experiment are considered for promotion.",
          },
        },
        output: {
          schema: {
            type: "object",
            additionalProperties: false,
            properties: {
              skill_id: { type: "string", required: true },
              content_hash: { type: "string", required: true },
              schema_version: { type: "string", required: true },
              registered_with_ctx: { type: "boolean" },
              experiment_id: { type: "string" },
              eval_status: { type: "string" },
              skill_file: { type: "string" },
            },
          },
          render: renderJson,
        },
        async execute(args, exec?: ToolRunContext) {
          const factIds = new Set(((args["fact_ids"] ?? []) as string[]));
          const experimentId = (args["experiment_id"] as string | undefined)
            ?? (exec?.agent ? workspaceExperimentId(exec.agent) : deps.defaultExperimentId);
          // limit: 0（v0.4.1）：默认截断 200 会让旧 fact id 报
          // "need at least 3 facts"（大库下 promote 假失败）。
          const facts = (
            await deps.store.listFacts({ limit: 0, experimentId })
          ).filter((f) => factIds.has(f.factId));
          if (facts.length < 3) {
            // v0.4.1：错误里报告哪些 id 缺失/属于别的 experiment——
            // 旧消息只说 "need at least 3 facts"，agent 无从修起。
            const missing = [...factIds].filter(
              (id) => !facts.some((f) => f.factId === id),
            );
            let otherExperiment: string[] = [];
            if (missing.length > 0) {
              const everything = await deps.store.listFacts({ limit: 0 });
              otherExperiment = missing.filter((id) => {
                const f = everything.find((x) => x.factId === id);
                return f !== undefined;
              });
            }
            throw new Error(
              `need at least 3 facts to promote a skill (found ${facts.length}` +
                (missing.length > 0
                  ? `; not found in experiment "${experimentId}": ${missing.join(", ")}`
                  : "") +
                (otherExperiment.length > 0
                  ? `; these exist in another experiment: ${otherExperiment.join(", ")}`
                  : "") +
                ")",
            );
          }
          // v0.4.1 · 幂等：同一簇（相同 sourceFactIds 集合）重复 promote
          // 返回已有 skill——旧实现会生成第二条记录，两条共享同一
          // SKILL.md 路径，墓碑一个会把另一个的文件删掉。
          const wantedKey = [...factIds].sort().join(",");
          const existingSkills = await deps.store.listSkills({
            limit: 0,
            experimentId,
          });
          const already = existingSkills.find(
            (s) => [...s.sourceFactIds].sort().join(",") === wantedKey,
          );
          if (already) {
            return {
              skill_id: already.skillId,
              content_hash: already.contentHash,
              schema_version: already.schemaVersion,
              registered_with_ctx: false,
              experiment_id: already.experimentId,
              eval_status: already.evalStatus ?? "verified",
              already_promoted: true,
            };
          }
          // v0.4.1 · 真聚类校验："3 条一致事实"不再只是数量——每条 fact 的
          // subject 与锚点（最新一条）的词面 Jaccard 必须达到 promoter 的
          // 聚类阈值（0.5），否则 3 条无关事实也能"蒸馏"出 skill。
          const anchor = facts[0]!;
          const anchorTokens = new Set(tokenize(anchor.subject));
          const outliers: string[] = [];
          for (const f of facts.slice(1)) {
            const tokens = new Set(tokenize(f.subject));
            let inter = 0;
            for (const t of tokens) if (anchorTokens.has(t)) inter += 1;
            const union = anchorTokens.size + tokens.size - inter;
            const j = union === 0 ? 0 : inter / union;
            if (j < 0.5) {
              outliers.push(
                `${f.factId} (subject "${f.subject}", jaccard ${j.toFixed(2)})`,
              );
            }
          }
          if (outliers.length > 0) {
            throw new Error(
              `promotion requires a coherent cluster: off-topic facts relative to ` +
                `subject "${anchor.subject}": ${outliers.join("; ")}. ` +
                `Pick at least 3 facts about the same subject.`,
            );
          }
          // v0.4.1 · 证据复验：promote 产物是最高信任的 artifact（作为策略
          // 注入、重启后可成为 user skill），其 evidenceRefs 必须当场重验。
          // 只对有 agent cwd 的调用强制（编程式调用/迁移路径沿用 store 的
          // 弱校验）；repair 语义与 record 一致（截断哈希/越界 endLine 修正）。
          const cwd = exec?.agent ? exec.agent.session.header.cwd : undefined;
          let verifiedRefs = facts.flatMap((f) => f.evidenceRefs);
          if (cwd) {
            verifiedRefs = facts.flatMap((f) =>
              f.evidenceRefs.map((r) => ({ ...r })),
            );
            try {
              await verifyEvidenceRefs(cwd, verifiedRefs, { repair: true });
            } catch (err) {
              throw new Error(
                `evolution_promote rejected by evidence gate: ${(err as Error).message}`,
              );
            }
          }
          // v2.1 S3 · P+：优先产出策略模板（情境→动作→依据→反例）。
          const baseDraft: SkillDraft = deps.promoterDraft
            ? deps.promoterDraft(facts)
            : {
                name: runtimeSkillName(facts[0]!.subject, facts[0]!.factId),
                description: `Distilled from ${facts.length} facts about "${facts[0]!.subject}".`,
                content: [
                  `# Runtime skill: ${facts[0]!.subject}`,
                  "",
                  `Synthesized from ${facts.length} facts.`,
                  "",
                  ...facts.map((f) => `- ${f.statement}`),
                ].join("\n"),
                invocation: { modelInvocable: true, userInvocable: false } as const,
                sourceFactIds: facts.map((f) => f.factId),
                evidenceRefs: facts.flatMap((f) => f.evidenceRefs),
              };
          const requestedName = ((args["name"] as string | undefined) ?? "").trim().toLowerCase();
          if (
            requestedName !== ""
            && (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(requestedName) || requestedName.length > 64)
          )
            throw new Error(
              "name must be kebab-case ([a-z0-9-], <=64 chars)",
            );
          const draft: SkillDraft = requestedName === ""
            ? baseDraft
            : { ...baseDraft, name: requestedName };
          // v2.1 S3 · G2 异步化（决策 3）：promote 即写入 pending-eval，
          // 后台评测完成后翻 verified/tombstoned；召回/注入只读 verified。
          const skill = await deps.store.putSkill({
            name: draft.name,
            description: draft.description,
            content: draft.content,
            invocation: { modelInvocable: true, userInvocable: false },
            sourceFactIds: facts.map((f) => f.factId),
            evidenceRefs: verifiedRefs,
            experimentId,
            source: exec?.agent ? `agent:${String(exec.agent.id)}` : "promoter:v1alpha1",
            evalStatus: "pending-eval",
          });
          // L2 · 注册 runtime skill（模型可调用；pending-eval 期间模型不
          // 会从注入层看到，但直接 invoke 是允许的——评测正是用它对比）。
          let registered = false;
          let disposeRuntime: (() => void) | undefined;
          const scopedSkills = exec?.agent?.ctx.get("skills") as SkillsSeam | undefined;
          const targetSkills = scopedSkills ?? skillsSeam;
          if (targetSkills) {
            disposeRuntime = targetSkills.register({
              name: draft.name,
              description: draft.description,
              content: draft.content,
              invocation: { modelInvocable: true, userInvocable: false },
            });
            registered = true;
          }
          // Track the registration so a later G2 tombstone can revoke it
          // (and remove the persisted SKILL.md below).
          deps.skillRegistry?.track(skill.skillId, {
            name: draft.name,
            ...(disposeRuntime ? { dispose: disposeRuntime } : {}),
          });
          // v2.1 S3 · E2 持久化增强通道（v0.4.1 变更）：SKILL.md **不再在
          // promote 时落盘**。旧实现在 pending-eval 状态就写文件，而 DSH
          // 重启会把 ~/.dsh/skills/<name>/SKILL.md 当普通 user skill 加载
          // ——从未通过 G2 评测的 skill 就此绕过准入变成持久策略。现在
          // 只在 G2 翻 verified 后由 index.ts 落盘（见 enqueueG2Eval）。
          // v2.1 S3 · G2 入队（异步后台评测）；v0.3 传 agent 作为 LLM 判分父会话。
          if (deps.enqueueG2Eval) {
            deps.enqueueG2Eval(skill.skillId, exec?.agent);
          }
          await refreshAfterWrite(deps, { kind: "skill", skill });
          return {
            skill_id: skill.skillId,
            content_hash: skill.contentHash,
            schema_version: skill.schemaVersion,
            registered_with_ctx: registered,
            experiment_id: skill.experimentId,
            eval_status: skill.evalStatus,
          };
        },
        isConcurrencySafe: () => true,
      }),
    ),
  );

  // ─── evolution_self_modify（默认不注册）────────────────────────────
  // enableSelfModify=false 时 guard() 恒 deny，但工具 schema 仍占每轮
  // ~225 token 且名字易被读成"修改自己的记忆"。未启用就不注册；直接
  // 调 registerTools 的库用户不传该字段时保持旧行为（注册）。
  if (deps.enableSelfModify !== false) {
    // ─── evolution_self_modify ─────────────────────────────────────────
    disposers.push(
      tools.register(
        defineTool({
          name: "evolution_self_modify",
          description:
            "Audit a code-modification proposal against protected paths and evidence requirements. This tool records the decision but never edits files or invokes another tool.",
          parameters: {
            target_path: { type: "string", required: true },
            proposed_change: { type: "string", required: true },
            source: { type: "string" },
            experiment_id: {
              type: "string",
              description: "Experiment receiving the proposal and audit event.",
            },
            evidence_refs: {
              type: "array",
              required: true,
              items: {
                type: "object",
                additionalProperties: false,
                properties: {
                  path: { type: "string", required: true },
                  start_line: { type: "integer", required: true },
                  end_line: { type: "integer", required: true },
                  sha256: { type: "string", required: true },
                },
              },
            },
          },
          output: {
            schema: {
              type: "object",
              additionalProperties: false,
              properties: {
                decision: { type: "string", required: true },
                reason: { type: "string", required: true },
                matched_globs: { type: "array" },
                modification_id: { type: "string" },
                content_hash: { type: "string" },
              },
            },
            render: renderJson,
          },
          async execute(args, exec: ToolRunContext) {
            if (!exec.agent)
              throw new Error("evolution_self_modify requires an owning agent");
            const cwd = cwdOf(exec.agent);
            const refList = (args["evidence_refs"] ?? []) as Array<{
              path: string;
              start_line: number;
              end_line: number;
              sha256: string;
            }>;
            const evidence = refList.map((e) => ({
              path: e.path,
              startLine: e.start_line,
              endLine: e.end_line,
              sha256: e.sha256,
            }));
            // G1 对称化（修复）：evolution_record 重验 sha256，self_modify
            // 此前只数条目不验哈希——伪造 evidence 可直接过闸。现在同一闸门。
            try {
              const verifications = await verifyEvidenceRefs(cwd, evidence, {
                repair: true,
              });
              for (const v of verifications) {
                if (v.repaired) {
                  console.warn(
                    `[self-evolution] evidence auto-repaired for ${v.path}: using on-disk sha256/lines`,
                  );
                }
              }
            } catch (err) {
              if (err instanceof EvidenceGateError) {
                await deps.store.putModification({
                  targetPath: String(args["target_path"] ?? ""),
                  proposedChange: String(args["proposed_change"] ?? ""),
                  source: String(args["source"] ?? `agent:${cwd}`),
                  evidenceRefs: evidence,
                  status: "rejected",
                  protectedPathCheck: {
                    allowed: false,
                    matchedGlobs: [],
                    reason: `evidence gate: ${err.message}`,
                  },
                  experimentId: (args["experiment_id"] as string | undefined)
                    ?? workspaceExperimentId(exec.agent),
                });
                throw new Error(
                  `evolution_self_modify rejected by evidence gate: ${err.message}`,
                );
              }
              throw err;
            }
            const result = await deps.gate.guard({
              targetPath: String(args["target_path"] ?? ""),
              proposedChange: String(args["proposed_change"] ?? ""),
              source: String(args["source"] ?? `agent:${cwd}`),
              sourceUri: undefined,
              evidenceRefs: evidence,
              experimentId: (args["experiment_id"] as string | undefined)
                ?? workspaceExperimentId(exec.agent),
            });
            return {
              decision: result.decision,
              reason: result.reason,
              matched_globs: result.matchedGlobs,
              modification_id: result.modification?.modificationId,
              content_hash: result.modification?.contentHash,
            };
          },
          isConcurrencySafe: () => true,
        }),
      ),
    );
  }

  // ─── v2.2 RSI ────────────────────────────────────────────────────────
  if (deps.rsiLoop) {
    const loop = deps.rsiLoop;
    disposers.push(
      tools.register(
        defineTool({
          name: "evolution_rsi_tick",
          description:
            "Run one RSI (recursive self-improvement) tick: propose candidate mutations of skills/prompts, evaluate them in the cascade evaluator, archive accepted/rejected variants with their eval reports, and apply skill mutations back to the live skill registry (skill-only mode). Fails safe: errors are recorded in the run record, never thrown unless the store itself is broken.",
          parameters: {},
          output: {
            schema: {
              type: "object",
              additionalProperties: false,
              properties: {
                run_id: { type: "string", required: true },
                tick_index: { type: "integer", required: true },
                proposals: { type: "integer", required: true },
                accepted: { type: "integer", required: true },
                applied: { type: "array" },
                rejected: { type: "integer", required: true },
                errors: { type: "array" },
                stagnated: { type: "boolean", required: true },
              },
            },
            render: (_args, value: unknown) => {
              const r = value as {
                run_id: string;
                tick_index: number;
                proposals: number;
                accepted: number;
                applied: string[];
                rejected: number;
                errors: string[];
                stagnated: boolean;
              };
              const lines = [
                `RSI tick #${r.tick_index} — run ${r.run_id}`,
                `proposals=${r.proposals} accepted=${r.accepted} rejected=${r.rejected} applied=${r.applied.length}`,
                r.stagnated
                  ? "WARNING: evolution has stagnated (5 consecutive fruitless ticks)"
                  : "",
                r.errors.length ? `errors:\n  - ${r.errors.join("\n  - ")}` : "",
              ].filter(Boolean);
              return [{ type: "text", text: lines.join("\n") }];
            },
          },
          async execute(_args, exec: ToolRunContext) {
            const agent = exec.agent;
            const result = await loop.tick(undefined, {
              ...(agent
                ? {
                    agent,
                    experimentId: workspaceExperimentId(agent),
                    ...(agent.session.header.cwd
                      ? { workspaceRoot: agent.session.header.cwd }
                      : {}),
                  }
                : {}),
            });
            return {
              run_id: result.run.runId,
              tick_index: result.run.tickIndex,
              proposals: result.run.proposals,
              accepted: result.run.accepted,
              applied: result.run.applied,
              rejected: result.run.rejected,
              errors: result.run.errors,
              stagnated: result.stagnated,
            };
          },
          isConcurrencySafe: () => false,
        }),
      ),
    );

    disposers.push(
      tools.register(
        defineTool({
          name: "evolution_archive_query",
          description:
            "Query the variant archive of the RSI loop: the Pareto front of accepted variants (quality/novelty/cost), the lineage chain of one variant (child → parent), or all archived variants. Read-only.",
          parameters: {
            query: {
              type: "string",
              required: true,
              description: "One of: pareto | lineage | all",
            },
            variant_id: {
              type: "string",
              description: "Required for query=lineage: the child variant id.",
            },
            limit: {
              type: "integer",
              description: "Max rows for query=all (default 50, max 500).",
            },
          },
          output: {
            schema: {
              type: "object",
              additionalProperties: false,
              properties: {
                result: {
                  type: "string",
                  required: true,
                  description: "JSON payload of the query result.",
                },
              },
            },
            render: (_args, value: unknown) => [
              { type: "text", text: (value as { result: string }).result },
            ],
          },
          async execute(args) {
            const q = String(args["query"] ?? "pareto");
            let payload: unknown;
            if (q === "pareto") {
              payload = { front: await loop.pareto() };
            } else if (q === "lineage") {
              const vid = args["variant_id"] as string | undefined;
              if (!vid) throw new Error("query=lineage requires variant_id");
              payload = { chain: await loop.lineage(vid) };
            } else if (q === "all") {
              const n = Math.min(
                Math.max(parseInt(String(args["limit"] ?? "50"), 10) || 50, 1),
                500,
              );
              payload = {
                variants: await deps.store.listVariants({ limit: n }),
              };
            } else {
              throw new Error(`unknown query: ${q} (use pareto|lineage|all)`);
            }
            return { result: stableStringify(payload) };
          },
          isConcurrencySafe: () => true,
        }),
      ),
    );
  }

  if (deps.sandbox) {
    const sandbox = deps.sandbox;
    disposers.push(
      tools.register(
        defineTool({
          name: "evolution_sandbox_test",
          description:
            "Run a whitelisted command inside an isolated RSI sandbox directory: `node --check <file.js>` (JS syntax), `node <script.js>` (smoke-run a JS candidate), `tsc --noEmit <file.ts>` (TypeScript check, when tsc is installed), or `git <subcommand>`. Options starting with '-' are rejected outside the fixed `--check` / `--noEmit` forms; sensitive paths (.env*, *.pem, *.key, id_rsa*, .git/, secrets/) are denied. The sandbox is always torn down afterwards.",
          parameters: {
            command: {
              type: "string",
              required: true,
              description: "Executable base name (whitelisted: node, git, tsc).",
            },
            args: {
              type: "array",
              items: { type: "string" },
              description:
                "Argument list. Path arguments must be relative (no .. or absolute paths).",
            },
            files: {
              type: "array",
              items: {
                type: "object",
                additionalProperties: false,
                properties: {
                  path: {
                    type: "string",
                    required: true,
                    description: "Sandbox-relative path, e.g. candidate.js.",
                  },
                  content: { type: "string", required: true },
                },
              },
              description:
                "Optional candidate files to materialize in the sandbox before the command runs.",
            },
          },
          output: {
            schema: {
              type: "object",
              additionalProperties: false,
              properties: {
                exit_code: { type: "integer", required: true },
                stdout: { type: "string", required: true },
                stderr: { type: "string", required: true },
                duration_ms: { type: "integer", required: true },
              },
            },
            render: (_args, value: unknown) => {
              const r = value as {
                exit_code: number;
                stdout: string;
                stderr: string;
                duration_ms: number;
              };
              return [
                {
                  type: "text",
                  text: `exit=${r.exit_code} (${r.duration_ms}ms)\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`,
                },
              ];
            },
          },
          async execute(args) {
            const command = String(args["command"] ?? "");
            const argv = (args["args"] ?? []).map(String);
            const files = (args["files"] ?? []) as Array<{
              path: string;
              content: string;
            }>;
            if (!command) throw new Error("command is required");
            const r = await sandbox.withSandbox(async (dir) => {
              for (const f of files) {
                await sandbox.writeCandidate(dir, f.path, f.content);
              }
              return sandbox.runCommand(dir, command, argv);
            });
            return {
              exit_code: r.blocked ? -1 : (r.exitCode ?? -1),
              stdout: r.stdout,
              stderr: r.blocked ? `blocked: ${r.blocked}` : r.stderr,
              duration_ms: r.durationMs,
            };
          },
          isConcurrencySafe: () => false,
        }),
      ),
    );
  }

  return {
    dispose() {
      for (const d of disposers) {
        try {
          d();
        } catch {
          // ignore disposer failures
        }
      }
    },
  };
}


async function reindex(recall: Recall, store: EvolutionStore): Promise<void> {
  // limit: 0 — the BM25 index must cover the whole store; the list* default
  // limits (200/100) silently dropped older records from recall.
  const [facts, skills] = await Promise.all([
    store.listFacts({ limit: 0 }),
    store.listSkills({ limit: 0 }),
  ]);
  recall.index(facts, skills);
}
