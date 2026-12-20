/**
 * Model-facing tools exposed to the agent
 * (v2.6.0 · R06 搜索前自动同步外部跨进程写入 + R12 archive_query 绑定当前会话工作区).
 */
import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import { defineTool } from "@deepseek-ai/dsh-tools";
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";
import type { Agent } from "@deepseek-ai/dsh-agent";

import type { EvolutionStore } from "./store.js";
import type { EvolutionFact, EvolutionSkill } from "./types.js";
import type { Recall } from "./recall.js";
import { syncRecallWithStore, tokenize } from "./recall.js";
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
import { EvidenceGateError, verifyEvidenceRefs } from "./evidence-gate.js";
import { findDuplicate } from "./dedup.js";

function cwdOf(agent: Agent): string {
  const cwd = agent.session.header.cwd;
  if (!cwd) throw new Error("this DSH session has no workspace cwd");
  return cwd;
}

async function refreshAfterWrite(
  deps: ToolDeps,
  change?:
    | { kind: "fact"; fact: EvolutionFact }
    | { kind: "skill"; skill: EvolutionSkill },
): Promise<void> {
  if (change?.kind === "fact") {
    deps.recall.addFact(change.fact);
    if (typeof deps.store.getRevision === "function") {
      deps.recall.setSyncedRevision(await deps.store.getRevision());
    }
    deps.staleness?.markFresh(change.fact.factId);
    if (deps.vectorIndex) {
      void deps.vectorIndex
        .embedDoc(
          change.fact.factId,
          `${change.fact.subject} ${change.fact.statement}`,
          change.fact.contentHash,
        )
        .then(() => {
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
    if (typeof deps.store.getRevision === "function") {
      deps.recall.setSyncedRevision(await deps.store.getRevision());
    }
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
  enableSelfModify?: boolean;
  defaultExperimentId?: string;
  skillFilesRoot?: string;
  enqueueG2Eval?: (skillId: string, agent?: Agent) => void;
  promoterDraft?: (facts: import("./types.js").EvolutionFact[]) => SkillDraft;
  skillRegistry?: SkillRegistry;
  staleness?: StalenessIndex;
  vectorIndex?: VectorIndex;
  vectorsDir?: string;
  rsiLoop?: RSILoop;
  sandbox?: SandboxRunner;
}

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
                  description: "Workspace-relative path (absolute paths and ../ are rejected).",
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
          if (!exec.agent) throw new Error("evolution_record requires an owning agent");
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
          if (!evidenceRefs.length) {
            throw new Error("evolution_record requires at least one evidence_ref");
          }
          try {
            const verifications = await verifyEvidenceRefs(cwd, evidenceRefs, { repair: true });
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
                experimentId:
                  (args["experiment_id"] as string | undefined) ?? workspaceExperimentId(exec.agent),
                subject: String(args["subject"] ?? ""),
              });
              throw new Error(`evolution_record rejected by evidence gate: ${err.message}`);
            }
            throw err;
          }

          const experimentId =
            (args["experiment_id"] as string | undefined) ?? workspaceExperimentId(exec.agent);
          const subject = String(args["subject"] ?? "");
          const statement = String(args["statement"] ?? "");
          const tags = (args["tags"] as string[] | undefined) ?? [];

          let supersedesFactId =
            typeof args["supersedes_fact_id"] === "string"
              ? (args["supersedes_fact_id"] as string).trim()
              : undefined;
          const existingFacts = await deps.store.listFacts({ limit: 0, experimentId });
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
          const dedupCorpus = existingFacts.filter((f) => !supersededIds.has(f.factId));
          const dedup = findDuplicate({ subject, statement }, dedupCorpus);
          if (dedup.duplicate && dedup.existing) {
            if (dedup.polarityConflict && supersedesFactId === undefined) {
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
          limit: { type: "integer", description: "Max hits per kind. Default 8." },
          scope: { type: "string", enum: ["facts", "skills", "all"] },
          experiment_id: {
            type: "string",
            description: "Optional explicit scope. Omit to search memory for the current workspace.",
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
          // R06 修复：检索前同步外部跨进程写入（如 Codex/Antigravity 经 MCP 写入）
          await syncRecallWithStore(deps.recall, deps.store).catch(() => false);
          const cwd = exec?.agent ? exec.agent.session.header.cwd : undefined;
          if (deps.staleness && cwd) {
            await deps.staleness.refreshWorkspace(deps.store, cwd).catch(() => undefined);
          }
          const result = deps.recall.search({
            query: String(args["query"] ?? ""),
            limit: Math.min(50, Math.max(1, (args["limit"] as number | undefined) ?? 8)),
            scope: (args["scope"] as "facts" | "skills" | "all" | undefined) ?? "all",
            experimentId:
              (args["experiment_id"] as string | undefined) ??
              (exec?.agent ? workspaceExperimentId(exec.agent) : deps.defaultExperimentId),
          });
          return {
            facts: result.facts.map((h) => ({
              fact_id: h.record.factId,
              subject: h.record.subject,
              statement: h.record.statement,
              score: h.score,
              matched_terms: h.matchedTerms,
              ...(deps.staleness ? { stale: deps.staleness.statusOf(h.record.factId) } : {}),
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
              "Optional explicit skill name in kebab-case ([a-z0-9-], <=64 chars). Omit to let the plugin derive a name.",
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
          const factIds = new Set((args["fact_ids"] ?? []) as string[]);
          const experimentId =
            (args["experiment_id"] as string | undefined) ??
            (exec?.agent ? workspaceExperimentId(exec.agent) : deps.defaultExperimentId);
          const facts = (await deps.store.listFacts({ limit: 0, experimentId })).filter((f) =>
            factIds.has(f.factId),
          );
          if (facts.length < 3) {
            const missing = [...factIds].filter((id) => !facts.some((f) => f.factId === id));
            let otherExperiment: string[] = [];
            if (missing.length > 0) {
              const everything = await deps.store.listFacts({ limit: 0 });
              otherExperiment = missing.filter((id) => everything.some((x) => x.factId === id));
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

          const wantedKey = [...factIds].sort().join(",");
          const existingSkills = await deps.store.listSkills({ limit: 0, experimentId });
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
              outliers.push(`${f.factId} (subject "${f.subject}", jaccard ${j.toFixed(2)})`);
            }
          }
          if (outliers.length > 0) {
            throw new Error(
              `promotion requires a coherent cluster: off-topic facts relative to ` +
                `subject "${anchor.subject}": ${outliers.join("; ")}. ` +
                `Pick at least 3 facts about the same subject.`,
            );
          }

          const cwd = exec?.agent ? exec.agent.session.header.cwd : undefined;
          let verifiedRefs = facts.flatMap((f) => f.evidenceRefs);
          if (cwd) {
            verifiedRefs = facts.flatMap((f) => f.evidenceRefs.map((r) => ({ ...r })));
            try {
              await verifyEvidenceRefs(cwd, verifiedRefs, { repair: true });
            } catch (err) {
              throw new Error(`evolution_promote rejected by evidence gate: ${(err as Error).message}`);
            }
          }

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
            requestedName !== "" &&
            (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(requestedName) || requestedName.length > 64)
          ) {
            throw new Error("name must be kebab-case ([a-z0-9-], <=64 chars)");
          }
          const draft: SkillDraft =
            requestedName === "" ? baseDraft : { ...baseDraft, name: requestedName };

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
          deps.skillRegistry?.track(skill.skillId, {
            name: draft.name,
            ...(skill.experimentId ? { experimentId: skill.experimentId } : {}),
            ...(disposeRuntime ? { dispose: disposeRuntime } : {}),
          });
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

  // ─── evolution_self_modify ─────────────────────────────────────────
  if (deps.enableSelfModify !== false) {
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
            if (!exec.agent) throw new Error("evolution_self_modify requires an owning agent");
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
            try {
              const verifications = await verifyEvidenceRefs(cwd, evidence, { repair: true });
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
                  experimentId:
                    (args["experiment_id"] as string | undefined) ?? workspaceExperimentId(exec.agent),
                });
                throw new Error(`evolution_self_modify rejected by evidence gate: ${err.message}`);
              }
              throw err;
            }
            const result = await deps.gate.guard({
              targetPath: String(args["target_path"] ?? ""),
              proposedChange: String(args["proposed_change"] ?? ""),
              source: String(args["source"] ?? `agent:${cwd}`),
              sourceUri: undefined,
              evidenceRefs: evidence,
              experimentId:
                (args["experiment_id"] as string | undefined) ?? workspaceExperimentId(exec.agent),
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

  // ─── RSI tools ──────────────────────────────────────────────────────
  if (deps.rsiLoop) {
    const loop = deps.rsiLoop;
    disposers.push(
      tools.register(
        defineTool({
          name: "evolution_rsi_tick",
          description:
            "Run one RSI (recursive self-improvement) tick: propose candidate mutations of skills/prompts, evaluate them in the cascade evaluator, archive accepted/rejected variants with their eval reports, and apply skill mutations back to the live skill registry (skill-only mode).",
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
                r.stagnated ? "WARNING: evolution has stagnated (5 consecutive fruitless ticks)" : "",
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
            "Query the variant archive of the RSI loop for the current workspace: pareto, lineage, or all. Read-only.",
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
                result: { type: "string", required: true, description: "JSON payload of the query result." },
              },
            },
            render: (_args, value: unknown) => [
              { type: "text", text: (value as { result: string }).result },
            ],
          },
          async execute(args, exec?: ToolRunContext) {
            // R12：按当前会话工作区隔离档案查询
            const expId = exec?.agent ? workspaceExperimentId(exec.agent) : deps.defaultExperimentId;
            const q = String(args["query"] ?? "pareto");
            let payload: unknown;
            if (q === "pareto") {
              payload = { front: await loop.pareto(undefined, expId) };
            } else if (q === "lineage") {
              const vid = args["variant_id"] as string | undefined;
              if (!vid) throw new Error("query=lineage requires variant_id");
              payload = { chain: await loop.lineage(vid, expId) };
            } else if (q === "all") {
              const n = Math.min(Math.max(parseInt(String(args["limit"] ?? "50"), 10) || 50, 1), 500);
              payload = {
                variants: await deps.store.listVariants({
                  limit: n,
                  ...(expId ? { experimentId: expId } : {}),
                }),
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
            "Run a whitelisted command inside an isolated RSI sandbox directory. The sandbox is always torn down afterwards.",
          parameters: {
            command: { type: "string", required: true, description: "Executable base name." },
            args: { type: "array", items: { type: "string" }, description: "Argument list." },
            files: {
              type: "array",
              items: {
                type: "object",
                additionalProperties: false,
                properties: {
                  path: { type: "string", required: true },
                  content: { type: "string", required: true },
                },
              },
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
            const files = (args["files"] ?? []) as Array<{ path: string; content: string }>;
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
  const [facts, skills] = await Promise.all([
    store.listFacts({ limit: 0 }),
    store.listSkills({ limit: 0 }),
  ]);
  recall.index(facts, skills);
  if (typeof store.getRevision === "function") {
    recall.setSyncedRevision(await store.getRevision());
  }
}
