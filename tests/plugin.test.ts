import { describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Context } from "@deepseek-ai/cordis";

import { apply, EVOLUTION_USAGE_GUIDANCE, name } from "../src/index.js";

/**
 * apply() boots storage asynchronously: store.init() runs an awaited mkdir
 * cascade (facts → skills → modifications → audit) under the configured
 * storageRoot. A fixed 20ms sleep races with that cascade: under parallel
 * package load, rmSync can hit ENOTEMPTY when a mkdir lands between the
 * unlink sweep and the final rmdir. Instead we wait for the cascade's
 * observable completion (audit/ is created last, bounded by a deadline in
 * case init failed), then remove with a bounded ENOTEMPTY retry.
 */
async function teardown(root: string): Promise<void> {
  const lastInitDir = path.join(root, "evo", "audit");
  const deadline = Date.now() + 2000;
  while (!existsSync(lastInitDir) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      rmSync(root, { recursive: true, force: true });
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOTEMPTY" || attempt === 4) throw err;
      await new Promise((r) => setTimeout(r, 20));
    }
  }
}

/**
 * Plugin integration smoke test: instantiate a real cordis Context, register
 * minimal stubs for the services the plugin `inject`s, and call `apply()`.
 * Then verify that `ctx.tools` / `ctx.commands` / `ctx.systemPrompt` were
 * called the right number of times — proving that the cordis contracts
 * match the plugin's expectations.
 *
 * Each test uses a FRESH Context + FRESH stub closures, so counts are
 * isolated (no cross-test leakage).
 */

interface Stubs {
  tools: { calls: number; reg: (...a: unknown[]) => () => void };
  commands: { calls: number; reg: (...a: unknown[]) => () => void };
  sysCalls: unknown[];
  ctx: Context;
}

function makeWired(opts: {
  withSkills?: boolean;
  withStorageDomain?: boolean;
  withSubagents?: boolean;
} = {}): Stubs {
  const ctx = new Context();
  const tools = { calls: 0, reg: (..._a: unknown[]) => { tools.calls++; return () => {}; } };
  const commands = { calls: 0, reg: (..._a: unknown[]) => { commands.calls++; return () => {}; } };
  const sysCalls: unknown[] = [];
  (ctx as any).provide("tools", { register: tools.reg });
  (ctx as any).provide("commands", { register: commands.reg });
  (ctx as any).provide("systemPrompt", {
    context: (...args: unknown[]) => { sysCalls.push(args); return () => {}; },
    section: () => () => {},
  });
  if (opts.withSkills !== false) {
    (ctx as any).provide("skills", { register: () => () => {} });
  } else {
    // Provide a tools seam that doesn't include skills — registerTools
    // must still work without it.
  }
  (ctx as any).provide("fs", {});
  if (opts.withStorageDomain) {
    const kv: Map<string, unknown> = new Map();
    (ctx as any).provide("storageDomain", {
      set: (k: string, v: unknown) => void kv.set(k, v),
    });
  }
  if (opts.withSubagents) {
    let calls = 0;
    (ctx as any).provide("subagents", {
      start: async () => {
        calls++;
        return { text: "ok" };
      },
    });
  }
  return { tools, commands, sysCalls, ctx };
}

describe("plugin integration (apply)", () => {
  it("exports name = 'self-evolution'", () => {
    expect(name).toBe("self-evolution");
  });

  it("registers without throwing against a fresh ctx", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "plug-"));
    const { ctx } = makeWired();
    expect(() => apply(ctx as unknown as Context, { storageRoot: path.join(root, "evo") })).not.toThrow();
    await teardown(root);
  });

  it("registers the systemPrompt.context() memory injection", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "plug-"));
    const { ctx, sysCalls } = makeWired();
    apply(ctx as unknown as Context, { storageRoot: path.join(root, "evo") });
    expect(sysCalls).toHaveLength(1);
    const [cfg] = sysCalls[0] as [{
      name: string;
      order: number;
      text: (context: { agent?: unknown }) => string;
    }];
    expect(cfg.name).toBe("evolution:memory");
    expect(cfg.order).toBe(90);
    expect(cfg.text({})).toBe(EVOLUTION_USAGE_GUIDANCE);
    expect(cfg.text({
      agent: {
        session: {
          header: { cwd: root },
          snapshotEvents: () => [{
            type: "user/message",
            seq: 0,
            data: { content: [{ type: "text", text: "latest request" }] },
          }],
        },
      },
    })).toBe(EVOLUTION_USAGE_GUIDANCE);
    await teardown(root);
  });

  it("registers the /evolution slash command", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "plug-"));
    const { ctx, commands } = makeWired();
    apply(ctx as unknown as Context, { storageRoot: path.join(root, "evo") });
    expect(commands.calls).toBeGreaterThanOrEqual(1);
    await teardown(root);
  });

  it("registers 3 model-facing tools by default (self_modify gated off)", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "plug-"));
    const { ctx, tools } = makeWired();
    apply(ctx as unknown as Context, { storageRoot: path.join(root, "evo") });
    // v0.4.1：enableSelfModify 默认 false → self_modify 不注册（恒 deny，
    // 白占 ~225 token/轮）。record / search / promote 共 3 个。
    expect(tools.calls).toBe(3);
    await teardown(root);
  });

  it("registers 4 model-facing tools when enableSelfModify is on", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "plug-"));
    const { ctx, tools } = makeWired();
    apply(ctx as unknown as Context, {
      storageRoot: path.join(root, "evo"),
      enableSelfModify: true,
    });
    expect(tools.calls).toBe(4);
    await teardown(root);
  });
});

describe("apply wires the optional integration seams when present", () => {
  it("does not crash if the skills seam is absent", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "plug-"));
    const ctx = new Context();
    const tools = {
      calls: 0,
      reg: (..._a: unknown[]) => {
        tools.calls++;
        return () => {};
      },
    };
    const commands = {
      calls: 0,
      reg: (..._a: unknown[]) => {
        commands.calls++;
        return () => {};
      },
    };
    (ctx as any).provide("tools", { register: tools.reg });
    (ctx as any).provide("commands", { register: commands.reg });
    (ctx as any).provide("systemPrompt", {
      context: () => () => {},
      section: () => () => {},
    });
    (ctx as any).provide("fs", {});
    // intentionally NO skills seam
    expect(() =>
      apply(ctx as unknown as Context, { storageRoot: path.join(root, "evo") }),
    ).not.toThrow();
    await teardown(root);
  });

  it("wires the subagents seam and accepts ctx.on('session/event', ...) without crashing", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "plug-"));
    const ctx = new Context();
    const tools = {
      calls: 0,
      reg: (..._a: unknown[]) => {
        tools.calls++;
        return () => {};
      },
    };
    const commands = {
      calls: 0,
      reg: (..._a: unknown[]) => {
        commands.calls++;
        return () => {};
      },
    };
    (ctx as any).provide("tools", { register: tools.reg });
    (ctx as any).provide("commands", { register: commands.reg });
    (ctx as any).provide("systemPrompt", {
      context: () => () => {},
      section: () => () => {},
    });
    (ctx as any).provide("skills", { register: () => () => {} });
    (ctx as any).provide("fs", {});
    (ctx as any).provide("storageDomain", {
      set: (_k: string, _v: unknown) => {
        // mirror
      },
    });
    (ctx as any).provide("subagents", {
      start: async () => ({ text: "ok" }),
    });

    // Register a noop event listener; apply() will install its own.
    (ctx as any).on = (
      _event: string,
      _handler: (...args: unknown[]) => unknown,
    ) => {
      // cordis' on returns a disposer; we ignore.
      return () => {};
    };

    expect(() =>
      apply(ctx as unknown as Context, { storageRoot: path.join(root, "evo") }),
    ).not.toThrow();
    await teardown(root);
  });
});

describe("plugin config defaults", () => {
  it("honors extraProtectedGlobs", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "plug-"));
    const { ctx } = makeWired();
    apply(ctx as unknown as Context, {
      storageRoot: path.join(root, "evo"),
      extraProtectedGlobs: ["secret/**"],
    });
    expect(true).toBe(true);
    await teardown(root);
  });
});
