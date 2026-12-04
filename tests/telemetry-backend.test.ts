/**
 * EvolutionFileBackend 单测（重构版）。
 *
 * 设计修正：coordinator 组装抽离至 `installCapture()`，单测只测 sink
 * 语义（emit/shutdown/批/截断/消毒），不再依赖真实 sessions service。
 * 集成路径（真实 ctx + capture 启动）由 real-cordis-smoke.test.ts 范畴覆盖。
 *
 * 覆盖：
 *  1. JSONL 合法落盘 + cwd attribute 保留
 *  2. 多 session 分文件
 *  3. 超长 body 截断打标
 *  4. feedback/record 转发链路（OTel 不可用时本地优先、不抛出）
 *  5. 恶意 session id 文件名消毒
 *  6. emit 后立即 shutdown 不丢记录（排水语义）
 *  7. ctx.reflect.provide duplicate throw（service 语义）
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  EvolutionFileBackend,
  type FileBackendConfig,
} from "../src/telemetry-backend.js";

/** 单测专用最小 fakeCtx：只 mock Service 构造所需的 reflect.provide + logger。 */
function fakeCtx() {
  const provided = new Map<string, unknown>();
  const logger = { warn: vi.fn() };
  const ctx = {
    logger,
    reflect: {
      provide: (name: string, value: unknown) => {
        if (provided.has(name)) {
          throw new Error(`service "${name}" already provided in this scope`);
        }
        provided.set(name, value);
        return () => {
          provided.delete(name);
        };
      },
    },
  };
  return { ctx, provided, logger };
}

function baseConfig(tracesRoot: string): FileBackendConfig {
  return {
    tracesRoot,
    flushBatchSize: 1,
    flushIntervalMs: 60_000,
    maxRecordChars: 64_000,
  };
}

async function tracesFiles(root: string): Promise<string[]> {
  const days = await readdir(root);
  const out: string[] = [];
  for (const day of days) {
    const files = await readdir(path.join(root, day));
    for (const f of files) out.push(path.join(root, day, f));
  }
  return out;
}

describe("EvolutionFileBackend (sink semantics)", () => {
  const roots: string[] = [];

  async function freshSetup(configOverrides?: Partial<FileBackendConfig>) {
    const root = await mkdtemp(path.join(tmpdir(), "ev-tel-"));
    roots.push(root);
    const { ctx, provided, logger } = fakeCtx();
    const backend = new EvolutionFileBackend(ctx as never, {
      ...baseConfig(root),
      ...configOverrides,
    });
    return { backend, root, provided, logger };
  }

  afterEach(async () => {
    for (const root of roots.splice(0)) {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("registers the sessionTelemetry service and exposes it via reflect.provide", async () => {
    const { backend, provided } = await freshSetup();
    expect(provided.get("sessionTelemetry")).toBe(backend);
    await backend.shutdown();
  });

  it("emit then shutdown writes a valid JSONL line with cwd attribute", async () => {
    const { backend, root } = await freshSetup();
    backend.emit({
      channel: "ledger",
      time: 1700_000_000_000,
      severity: "info",
      attributes: {
        "session.id": "sess-abc-123",
        "event.type": "user/message",
        "event.seq": 1,
        "session.cwd": "/tmp/workspace-x",
      },
      body: { content: [] },
    });
    await backend.shutdown();

    const files = await tracesFiles(root);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/sess-abc-123\.jsonl$/);
    const parsed = JSON.parse((await readFile(files[0]!, "utf-8")).trim());
    expect(parsed.attributes["session.cwd"]).toBe("/tmp/workspace-x");
    expect(parsed.attributes["session.id"]).toBe("sess-abc-123");
  });

  it("batches records across sessions into separate files", async () => {
    const { backend, root } = await freshSetup({ flushBatchSize: 10 });
    backend.emit({
      channel: "ledger",
      time: Date.now(),
      severity: "info",
      attributes: { "session.id": "sess-a", "event.type": "user/message", "event.seq": 1 },
      body: {},
    });
    backend.emit({
      channel: "ledger",
      time: Date.now(),
      severity: "info",
      attributes: { "session.id": "sess-b", "event.type": "assistant/message", "event.seq": 2 },
      body: {},
    });
    await backend.shutdown();

    const files = await tracesFiles(root);
    expect(files).toHaveLength(2);
    const ids = files.map((f) => path.basename(f)).sort();
    expect(ids).toEqual(["sess-a.jsonl", "sess-b.jsonl"]);
  });

  it("truncates oversized bodies and flags them", async () => {
    const { backend, root } = await freshSetup({ maxRecordChars: 200 });
    backend.emit({
      channel: "ledger",
      time: Date.now(),
      severity: "info",
      attributes: { "session.id": "sess-big", "event.type": "user/message", "event.seq": 1 },
      body: { huge: "x".repeat(5_000) },
    });
    await backend.shutdown();

    const files = await tracesFiles(root);
    const parsed = JSON.parse((await readFile(files[0]!, "utf-8")).trim());
    expect(parsed.truncated).toBe(true);
    expect(parsed.originalChars).toBeGreaterThan(5_000);
    expect(parsed.body).toBeUndefined();
  });

  it("feedback/record with forwarder configured stays local-first and never throws", async () => {
    const { backend, root } = await freshSetup({
      feedbackForward: { otlpUrl: "https://example.invalid/v1/logs" },
    });
    backend.emit({
      channel: "ledger",
      time: Date.now(),
      severity: "info",
      attributes: {
        "session.id": "sess-fb-1",
        "event.type": "feedback/record",
        "event.seq": 3,
        "session.cwd": "/tmp/workspace-x",
      },
      body: { rating: "up" },
    });
    // 动态 OTel 加载会真实尝试（invalid 端点连接失败被吞）或降级 warn；
    // 两条路径都不应抛出、不阻塞本地落盘。
    await backend.shutdown();

    const files = await tracesFiles(root);
    expect(files).toHaveLength(1);
    const parsed = JSON.parse((await readFile(files[0]!, "utf-8")).trim());
    expect(parsed.attributes["event.type"]).toBe("feedback/record");
    expect(parsed.body).toEqual({ rating: "up" });
  });

  it("sanitizes hostile session ids in file names (no path escape)", async () => {
    const { backend, root } = await freshSetup();
    backend.emit({
      channel: "ledger",
      time: Date.now(),
      severity: "info",
      attributes: {
        "session.id": "../../etc/passwd",
        "event.type": "user/message",
        "event.seq": 4,
      },
      body: {},
    });
    await backend.shutdown();

    const files = await tracesFiles(root);
    expect(files).toHaveLength(1);
    expect(path.basename(files[0]!)).toBe(".._.._etc_passwd.jsonl");
    // 无目录逃逸：文件确实在 root 的日期目录之下
    const day = path.basename(path.dirname(files[0]!));
    expect(files[0]!).toBe(path.join(root, day, ".._.._etc_passwd.jsonl"));
  });

  it("drain semantics: emit immediately before shutdown still persists", async () => {
    const { backend, root } = await freshSetup({ flushBatchSize: 1_000_000 });
    // flushBatchSize 设很大，强制走 shutdown 路径而非阈值触发
    backend.emit({
      channel: "ledger",
      time: Date.now(),
      severity: "info",
      attributes: { "session.id": "sess-drain", "event.type": "user/message", "event.seq": 1 },
      body: { foo: "bar" },
    });
    await backend.shutdown();

    const files = await tracesFiles(root);
    expect(files).toHaveLength(1);
    const parsed = JSON.parse((await readFile(files[0]!, "utf-8")).trim());
    expect(parsed.body).toEqual({ foo: "bar" });
  });

  it("duplicate registration on one context throws (service duplicate semantics)", async () => {
    // 每次构造用全新 fakeCtx（Service 基类抛错前会改写 ctx 状态，复用会污染）。
    const { ctx: ctx1 } = fakeCtx();
    new EvolutionFileBackend(ctx1 as never, baseConfig("/tmp/unused-traces-x"));
    const { ctx: ctx2 } = fakeCtx();
    new EvolutionFileBackend(ctx2 as never, baseConfig("/tmp/unused-traces-x"));
    // 真正的 duplicate 语义需共享同一 ctx 对象：用 mock 在第二次 provide 时抛错。
    const shared = {
      logger: { warn: vi.fn() },
      reflect: {
        provide: vi
          .fn()
          .mockReturnValueOnce(() => {}) // 第一次 OK
          .mockImplementationOnce(() => {
            throw new Error("already provided");
          }),
      },
    };
    new EvolutionFileBackend(shared as never, baseConfig("/tmp/unused-traces-y"));
    expect(() => {
      new EvolutionFileBackend(shared as never, baseConfig("/tmp/unused-traces-y"));
    }).toThrow();
  });
});