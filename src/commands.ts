/**
 * Slash commands — human-facing entry points.
 *
 *   /evolution show <id>     — render a fact / skill / modification / audit entry
 *   /evolution list <kind>    — list facts | skills | modifications | audit
 *   /evolution review [N]    — re-read the most recent N audit events and suggest
 *                                clusters worth promoting
 *   /evolution forget <id>    — tombstone a fact (writes a supersedes record)
 *
 * Each command runs as a synchronous fetch + render. We deliberately
 * avoid spawning subagents here — `/evolution` is for the human, not the
 * model, so latency matters more than depth.
 *
 * The actual `ctx.commands.register` call lives in `src/index.ts#apply` so
 * that the plugin can defer to the host's exact command contract. This
 * module is just the dispatch + render logic, easy to unit test.
 */
import { stableStringify } from "./security.js";
import type { EvolutionStore } from "./store.js";
import type { Promoter } from "./promoter.js";

export interface CommandDeps {
  store: EvolutionStore;
  promoter: Promoter;
  defaultExperimentId?: string;
}

export interface CommandResult {
  kind: "success" | "error";
  text: string;
}

type Handler = (args: string[]) => Promise<CommandResult> | CommandResult;

function ok(text: string): CommandResult {
  return { kind: "success", text };
}

function err(text: string): CommandResult {
  return { kind: "error", text };
}

const handlers: Record<string, Handler> = {
  async show([id]) {
    if (!id) return err("usage: /evolution show <fact_id|skill_id|mod_id>");
    const deps = (this as unknown as { deps: CommandDeps }).deps;
    const fact = await deps.store.getFact(id);
    if (fact) return ok(stableStringify(fact));
    const skill = await deps.store.getSkill(id);
    if (skill) return ok(stableStringify(skill));
    // v0.4.3：help 文本一直承诺支持 modification，但处理器从没实现
    //（store 没有 getModification，只能列表里找）。
    const mods = await deps.store.listModifications({ limit: 0 });
    const mod = mods.find((m) => m.modificationId === id);
    if (mod) return ok(stableStringify(mod));
    return err(`not found: ${id}`);
  },

  async list([kind, experimentId]) {
    const deps = (this as unknown as { deps: CommandDeps }).deps;
    const k = kind ?? "facts";
    // limit: 0：人类显式要"列出"，全量输出；否则大库下静默只见最新 200 条。
    const filter = {
      limit: 0,
      experimentId: experimentId ?? deps.defaultExperimentId,
    };
    if (k === "facts") {
      return ok(stableStringify(await deps.store.listFacts(filter)));
    }
    if (k === "skills") {
      return ok(stableStringify(await deps.store.listSkills(filter)));
    }
    if (k === "modifications") {
      return ok(stableStringify(await deps.store.listModifications(filter)));
    }
    if (k === "audit") {
      return ok(stableStringify(await deps.store.listAudit(filter)));
    }
    return err(
      `usage: /evolution list <facts|skills|modifications|audit> [experiment_id]`,
    );
  },

  async review([nStr, experimentId]) {
    const deps = (this as unknown as { deps: CommandDeps }).deps;
    const n = Math.max(1, Math.min(parseInt(nStr ?? "20", 10) || 20, 200));
    const audit = await deps.store.listAudit({
      limit: n,
      experimentId: experimentId ?? deps.defaultExperimentId,
    });
    const facts = await deps.store.listFacts({
      limit: 0,
      experimentId: experimentId ?? deps.defaultExperimentId,
    });
    const clusters = deps.promoter.findClusters(facts);
    const lines: string[] = [];
    lines.push(`# /evolution review — last ${audit.length} audit events`);
    lines.push("");
    lines.push(
      `**${clusters.length} cluster(s) currently meet the promotion threshold.**`,
    );
    lines.push("");
    for (let i = 0; i < clusters.length; i++) {
      const c = clusters[i]!;
      const subject = c[0]?.subject ?? "(unknown)";
      lines.push(`## Cluster ${i + 1}: "${subject}" (${c.length} facts)`);
      for (const f of c) {
        lines.push(
          `  - ${f.factId} | ${f.contentHash.slice(7, 15)} | ${f.statement}`,
        );
      }
      lines.push("");
    }
    return ok(lines.join("\n"));
  },

  async forget([id]) {
    const deps = (this as unknown as { deps: CommandDeps }).deps;
    if (!id) return err("usage: /evolution forget <fact_id>");
    const original = await deps.store.getFact(id);
    if (!original) return err(`not found: ${id}`);
    await deps.store.putFact({
      subject: original.subject,
      statement: `[tombstoned] ${original.statement}`,
      source: "user:local",
      tags: [...(original.tags ?? []), "tombstoned"],
      evidenceRefs: original.evidenceRefs,
      supersedes: [original.factId],
      experimentId: original.experimentId,
    });
    return ok(`tombstoned ${id}`);
  },

  async help() {
    return ok(
      [
        "/evolution show <id>          — render a fact / skill / modification",
        "/evolution list <kind>       — facts | skills | modifications | audit",
        "/evolution review [N]        — suggest promotion clusters",
        "/evolution forget <fact_id>   — tombstone a fact",
        "/evolution help               — this message",
      ].join("\n"),
    );
  },
};

/**
 * Dispatch a single `/evolution …` payload string against the handler table.
 * Exposed for direct testing and for the host plugin's `apply()` wrapper.
 */
export async function dispatchCommand(
  deps: CommandDeps,
  payload: string,
): Promise<CommandResult> {
  const tokens = payload.trim().split(/\s+/);
  const [sub, ...rest] = tokens;
  const fn: Handler = handlers[sub ?? "help"] ?? handlers.help!;
  // Bind `this.deps` so handlers can read it via `this`.
  return (await fn.call({ deps }, rest)) ?? { kind: "success", text: "" };
}

export const commandHelpText = [
  "/evolution show <id>          — render a fact / skill / modification",
  "/evolution list <kind>       — facts | skills | modifications | audit",
  "/evolution review [N]        — suggest promotion clusters",
  "/evolution forget <fact_id>   — tombstone a fact",
  "/evolution help               — this message",
].join("\n");
