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
import type { RSILoop, RsiSessionContext } from "./rsi/loop.js";

export interface CommandDeps {
  store: EvolutionStore;
  promoter: Promoter;
  defaultExperimentId?: string;
  /** v2.2 RSI 循环。undefined = RSI 未启用（rsi 子命令报错）。 */
  rsiLoop?: RSILoop;
  /** 当前命令会话上下文（供 RSI 子代理提案/判分与按工作区隔离）。 */
  rsiSession?: RsiSessionContext;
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
        "/evolution rsi <status|tick [n]|approve <id>|rollback <id>|pareto|lineage <id>> — RSI 进化循环",
        "/evolution archive <variants|runs> [N] — 变异档案 / tick 运行记录",
        "/evolution help               — this message",
      ].join("\n"),
    );
  },

  // ─── v2.2 RSI ────────────────────────────────────────────────────────
  async rsi([action, arg]) {
    const deps = (this as unknown as { deps: CommandDeps }).deps;
    if (!deps.rsiLoop) {
      return err("rsi loop is not enabled (set rsiEnabled: true)");
    }
    const a = action ?? "status";
    if (a === "status") {
      const state = await deps.store.getRsiState();
      const runs = await deps.store.listRsiRuns({ limit: 5 });
      return ok(stableStringify({ state, recentRuns: runs }));
    }
    if (a === "tick") {
      const n = Math.max(1, Math.min(parseInt(arg ?? "1", 10) || 1, 20));
      const results = [];
      for (let i = 0; i < n; i++) {
        results.push(await deps.rsiLoop.tick(undefined, deps.rsiSession));
      }
      return ok(stableStringify(n === 1 ? results[0] : { ticks: results }));
    }
    if (a === "approve") {
      if (!arg) return err("usage: /evolution rsi approve <variant_id>");
      try {
        const updated = await deps.rsiLoop.approve(arg, deps.rsiSession?.agent);
        return ok(stableStringify(updated));
      } catch (e) {
        return err((e as Error).message);
      }
    }
    if (a === "rollback") {
      if (!arg) return err("usage: /evolution rsi rollback <variant_id>");
      try {
        const updated = await deps.rsiLoop.rollback(arg, deps.rsiSession?.agent);
        return ok(stableStringify(updated));
      } catch (e) {
        return err((e as Error).message);
      }
    }
    if (a === "pareto") {
      return ok(stableStringify(await deps.rsiLoop.pareto()));
    }
    if (a === "lineage") {
      if (!arg) return err("usage: /evolution rsi lineage <variant_id>");
      return ok(stableStringify(await deps.rsiLoop.lineage(arg)));
    }
    return err("usage: /evolution rsi <status|tick [n]|approve <id>|rollback <id>|pareto|lineage <id>>");
  },

  async archive([kind, nStr]) {
    const deps = (this as unknown as { deps: CommandDeps }).deps;
    const k = kind ?? "variants";
    const n = Math.max(1, Math.min(parseInt(nStr ?? "20", 10) || 20, 500));
    if (k === "variants") {
      return ok(stableStringify(await deps.store.listVariants({ limit: n })));
    }
    if (k === "runs") {
      return ok(stableStringify(await deps.store.listRsiRuns({ limit: n })));
    }
    return err("usage: /evolution archive <variants|runs> [N]");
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
  "/evolution rsi <status|tick [n]|approve <id>|rollback <id>|pareto|lineage <id>> — RSI 进化循环",
  "/evolution archive <variants|runs> [N] — 变异档案 / tick 运行记录",
  "/evolution help               — this message",
].join("\n");
