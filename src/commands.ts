/**
 * Slash commands — human-facing entry points
 * (v2.6.0 · 修复 R11 forget 立即失效当前会话索引 + R12 archive/approve/rollback 强绑定工作区).
 */
import { stableStringify } from "./security.js";
import type { EvolutionStore } from "./store.js";
import type { Promoter } from "./promoter.js";
import type { Recall } from "./recall.js";
import type { VectorIndex } from "./vector-index.js";
import type { RSILoop, RsiSessionContext } from "./rsi/loop.js";
import { describeBandit } from "./rsi/bandit.js";

export interface CommandDeps {
  store: EvolutionStore;
  promoter?: Promoter;
  /** R11：注入运行中 Recall，forget 成功后立即可见性同步。 */
  recall?: Recall;
  /** R11：可选向量索引，forget 时同步移除原事实向量。 */
  vectorIndex?: VectorIndex;
  defaultExperimentId?: string;
  rsiLoop?: RSILoop;
  rsiSession?: RsiSessionContext;
}

export interface CommandResult {
  kind: "success" | "error";
  text: string;
}

type Handler = (deps: CommandDeps, args: string[], asJson: boolean) => Promise<CommandResult> | CommandResult;
const ok = (text: string): CommandResult => ({ kind: "success", text });
const err = (text: string): CommandResult => ({ kind: "error", text });
const trunc = (text: string, max = 72): string => {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : clean.slice(0, max - 1) + "…";
};

function currentScope(deps: CommandDeps): string | undefined {
  return deps.rsiSession?.experimentId ?? deps.defaultExperimentId;
}

export const commandHelpText = [
  "/evolution show <id> — render a fact / skill / modification",
  "/evolution list <kind> [experiment_id] [--json] — facts | skills | modifications | audit",
  "/evolution review [N] [experiment_id] — suggest promotion clusters",
  "/evolution forget <fact_id> — tombstone a fact",
  "/evolution rsi <status|tick [N]|approve <id>|rollback <id>|pareto|lineage <id>> [--json] — RSI 进化循环",
  "/evolution archive <variants|runs> [N] [--json] — 变异档案 / tick 运行记录",
  "/evolution help — this message",
].join("\n");

const handlers: Record<string, Handler> = {
  async show(deps, [id]) {
    if (!id) return err("usage: /evolution show <id>");
    const fact = await deps.store.getFact(id);
    if (fact) return ok(stableStringify(fact));
    const skill = await deps.store.getSkill(id);
    if (skill) return ok(stableStringify(skill));
    const mods = await deps.store.listModifications({ limit: 0 });
    const mod = mods.find((m) => m.modificationId === id);
    if (mod) return ok(stableStringify(mod));
    return err(`not found: ${id}`);
  },

  async list(deps, [kind, experimentId], asJson) {
    const k = kind ?? "facts";
    const filter = { limit: 0, experimentId: experimentId ?? currentScope(deps) };
    if (k === "facts") {
      const items = await deps.store.listFacts(filter);
      if (asJson) return ok(stableStringify(items));
      if (!items.length) return ok("_No facts recorded._");
      const lines = [
        `# Facts (${items.length})`,
        "",
        "| ID | Subject | Statement | Refs |",
        "|---|---|---|---|",
        ...items.slice(0, 50).map((f) => `| \`${f.factId}\` | ${trunc(f.subject, 36)} | ${trunc(f.statement, 64)} | ${f.evidenceRefs.length} |`),
      ];
      if (items.length > 50) lines.push("", `_…and ${items.length - 50} more (pass \`--json\` for full output)_`);
      return ok(lines.join("\n"));
    }
    if (k === "skills") {
      const items = await deps.store.listSkills(filter);
      if (asJson) return ok(stableStringify(items));
      if (!items.length) return ok("_No skills promoted._");
      return ok(
        [
          `# Skills (${items.length})`,
          "",
          "| ID | Name | Status | Utility | Misses | Description |",
          "|---|---|---|---|---|---|",
          ...items.map((s) => `| \`${s.skillId}\` | ${s.name} | ${s.evalStatus ?? "verified"} | ${s.utility ? s.utility.ewma.toFixed(2) : "—"} | ${s.followMisses ?? 0} | ${trunc(s.description, 48)} |`),
        ].join("\n"),
      );
    }
    if (k === "modifications") {
      const items = await deps.store.listModifications(filter);
      if (asJson) return ok(stableStringify(items));
      if (!items.length) return ok("_No modifications logged._");
      return ok(
        [
          `# Modifications (${items.length})`,
          "",
          "| ID | Target | Status | Protected Check |",
          "|---|---|---|---|",
          ...items.slice(0, 50).map((m) => `| \`${m.modificationId}\` | ${m.targetPath} | ${m.status} | ${m.protectedPathCheck.allowed ? "allowed" : `denied (${m.protectedPathCheck.reason ?? "protected"})`} |`),
        ].join("\n"),
      );
    }
    if (k === "audit") {
      const items = await deps.store.listAudit(filter);
      if (asJson) return ok(stableStringify(items));
      if (!items.length) return ok("_No audit events._");
      const lines = [
        `# Audit Events (${items.length})`,
        "",
        "| Time | Event | Aggregate | Source |",
        "|---|---|---|---|",
        ...items.slice(0, 50).map((a) => `| ${a.occurredAt} | ${a.eventType} | \`${a.aggregateId}\` | ${trunc(a.source, 32)} |`),
      ];
      if (items.length > 50) lines.push("", `_…and ${items.length - 50} more (pass \`--json\` for full output)_`);
      return ok(lines.join("\n"));
    }
    return err("usage: /evolution list <facts|skills|modifications|audit> [experiment_id] [--json]");
  },

  async review(deps, [nStr, experimentId]) {
    if (!deps.promoter) return err("promoter is not configured");
    const n = Math.max(1, Math.min(parseInt(nStr ?? "20", 10) || 20, 200));
    const scope = experimentId ?? currentScope(deps);
    const audit = await deps.store.listAudit({ limit: n, experimentId: scope });
    const facts = await deps.store.listFacts({ limit: 0, experimentId: scope });
    const clusters = deps.promoter.findClusters(facts);
    const lines = [
      `# /evolution review — last ${audit.length} audit events`,
      "",
      `**${clusters.length} cluster(s) currently meet the promotion threshold.**`,
      "",
    ];
    for (let i = 0; i < clusters.length; i++) {
      const c = clusters[i]!;
      lines.push(`## Cluster ${i + 1}: "${c[0]?.subject ?? "(unknown)"}" (${c.length} facts)`);
      for (const f of c) lines.push(`  - ${f.factId} | ${f.contentHash.slice(7, 15)} | ${f.statement}`);
      lines.push("");
    }
    return ok(lines.join("\n"));
  },

  async forget(deps, [id]) {
    if (!id) return err("usage: /evolution forget <fact_id>");
    const original = await deps.store.getFact(id);
    if (!original) return err(`not found: ${id}`);
    const tombstone = await deps.store.putFact({
      subject: original.subject,
      statement: `[tombstoned] ${original.statement}`,
      source: "user:local",
      tags: [...(original.tags ?? []), "tombstoned"],
      evidenceRefs: original.evidenceRefs,
      supersedes: [original.factId],
      experimentId: original.experimentId,
    });
    // R11 修复：立即同步内存召回索引与向量索引，本会话搜索立即可见失效
    deps.recall?.addFact(tombstone);
    deps.recall?.removeFact(original.factId);
    deps.vectorIndex?.remove(original.factId);
    if (typeof deps.store.getRevision === "function" && deps.recall) {
      deps.recall.setSyncedRevision(await deps.store.getRevision());
    }
    return ok(`tombstoned ${id}`);
  },

  help() {
    return ok(commandHelpText);
  },

  async rsi(deps, [action, arg], asJson) {
    if (!deps.rsiLoop) return err("rsi loop is not enabled (set rsiEnabled: true)");
    const a = action ?? "status";
    const experimentId = currentScope(deps);
    if (a === "status") {
      const state = await deps.store.getRsiState(experimentId);
      const runs = await deps.store.listRsiRuns({
        limit: 5,
        ...(experimentId ? { experimentId } : {}),
      });
      if (asJson) return ok(stableStringify({ state, recentRuns: runs }));
      return ok(
        [
          "# RSI Loop Status",
          `- **Generation**: ${state.generation} | **Total ticks**: ${state.totalTicks}`,
          `- **Best variant**: \`${state.bestVariantId ?? "none"}\` (quality=${state.bestQuality?.toFixed(3) ?? "n/a"})`,
          `- **MAP-Elites cells**: ${Object.keys(state.elites ?? {}).length}`,
          `- **Strategy bandit**: ${describeBandit(state.bandit ?? {})}`,
          "",
          `## Recent Runs (${runs.length})`,
          ...runs.map((r) => `- tick #${r.tickIndex} (\`${r.runId}\`): proposals=${r.proposals} accepted=${r.accepted} rejected=${r.rejected} applied=${r.applied.length}${r.fixMode ? " [FIX]" : ""}`),
        ].join("\n"),
      );
    }
    if (a === "tick") {
      const n = Math.max(1, Math.min(parseInt(arg ?? "1", 10) || 1, 20));
      const results = [];
      for (let i = 0; i < n; i++) results.push(await deps.rsiLoop.tick(undefined, deps.rsiSession));
      return ok(stableStringify(n === 1 ? results[0] : { ticks: results }));
    }
    if (a === "approve") {
      if (!arg) return err("usage: /evolution rsi approve <variant_id>");
      try {
        // R12：传入当前会话工作区，拒绝跨项目批准
        return ok(stableStringify(await deps.rsiLoop.approve(arg, deps.rsiSession?.agent, experimentId)));
      } catch (e) {
        return err((e as Error).message);
      }
    }
    if (a === "rollback") {
      if (!arg) return err("usage: /evolution rsi rollback <variant_id>");
      try {
        // R12：传入当前会话工作区，拒绝跨项目回滚
        return ok(stableStringify(await deps.rsiLoop.rollback(arg, deps.rsiSession?.agent, experimentId)));
      } catch (e) {
        return err((e as Error).message);
      }
    }
    if (a === "pareto") {
      const front = await deps.rsiLoop.pareto(undefined, experimentId);
      if (asJson) return ok(stableStringify(front));
      if (!front.length) return ok("_Pareto front is empty._");
      return ok(
        [
          `# Pareto Front (${front.length})`,
          "",
          "| Variant | Kind | Target | Quality | Novelty | Cost | Status |",
          "|---|---|---|---|---|---|---|",
          ...front.map((v) => `| \`${v.variantId}\` | ${v.kind} | ${v.target} | ${v.metrics.quality.toFixed(3)} | ${v.metrics.novelty.toFixed(3)} | ${v.metrics.cost.toFixed(3)} | ${v.status} |`),
        ].join("\n"),
      );
    }
    if (a === "lineage") {
      if (!arg) return err("usage: /evolution rsi lineage <variant_id>");
      const chain = await deps.rsiLoop.lineage(arg, experimentId);
      if (asJson) return ok(stableStringify(chain));
      if (!chain.length) return ok(`_No lineage found for ${arg}._`);
      return ok(
        [
          `# Lineage for \`${arg}\` (${chain.length})`,
          ...chain.map((v, idx) => `${idx + 1}. \`${v.variantId}\` (gen ${v.generation}, ${v.status}, q=${v.metrics.quality.toFixed(3)}) — ${trunc(v.changesDescription || v.target, 60)}`),
        ].join("\n"),
      );
    }
    return err("usage: /evolution rsi <status|tick [N]|approve <id>|rollback <id>|pareto|lineage <id>> [--json]");
  },

  async archive(deps, [kind, nStr], asJson) {
    const k = kind ?? "variants";
    const n = Math.max(1, Math.min(parseInt(nStr ?? "20", 10) || 20, 500));
    // R12：archive 查询强绑定当前会话工作区
    const experimentId = currentScope(deps);
    if (k === "variants") {
      const items = await deps.store.listVariants({
        limit: n,
        ...(experimentId ? { experimentId } : {}),
      });
      if (asJson) return ok(stableStringify(items));
      if (!items.length) return ok("_Archive has no variants._");
      return ok(
        [
          `# Archive Variants (${items.length})`,
          "",
          "| Variant | Gen | Kind | Target | Quality | Status | Cell |",
          "|---|---|---|---|---|---|---|",
          ...items.map((v) => `| \`${v.variantId}\` | ${v.generation} | ${v.kind} | ${v.target} | ${v.metrics.quality.toFixed(3)} | ${v.status} | ${v.featureCell} |`),
        ].join("\n"),
      );
    }
    if (k === "runs") {
      const items = await deps.store.listRsiRuns({
        limit: n,
        ...(experimentId ? { experimentId } : {}),
      });
      if (asJson) return ok(stableStringify(items));
      if (!items.length) return ok("_No RSI runs recorded._");
      return ok(
        [
          `# RSI Runs (${items.length})`,
          "",
          "| Run | Tick | Proposals | Accepted | Rejected | Applied | Duration |",
          "|---|---|---|---|---|---|---|",
          ...items.map((r) => `| \`${r.runId}\` | ${r.tickIndex} | ${r.proposals} | ${r.accepted} | ${r.rejected} | ${r.applied.length} | ${r.durationMs ?? 0}ms |`),
        ].join("\n"),
      );
    }
    return err("usage: /evolution archive <variants|runs> [N] [--json]");
  },
};

export async function dispatchCommand(deps: CommandDeps, payload: string): Promise<CommandResult> {
  const rawTokens = payload.trim().split(/\s+/).filter(Boolean);
  const asJson = rawTokens.includes("--json");
  const tokens = rawTokens.filter((t) => t !== "--json");
  const [sub, ...rest] = tokens;
  const fn: Handler = handlers[sub ?? "help"] ?? handlers.help!;
  return (await fn(deps, rest, asJson)) ?? { kind: "success", text: "" };
}
