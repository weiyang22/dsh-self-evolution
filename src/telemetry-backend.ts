/**
 * Evolution file telemetry backend — v2.4.2（修复 OtlpFeedbackForwarder.flush 竞态丢事件）。
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import {
  SessionTelemetryBackend,
  SessionTelemetryCoordinator,
  type SessionTelemetryRecord,
} from "@deepseek-ai/dsh-session-telemetry";

export interface FeedbackForwardConfig { otlpUrl: string; }
export interface FileBackendConfig {
  tracesRoot: string;
  flushBatchSize: number;
  flushIntervalMs: number;
  maxRecordChars: number;
  feedbackForward?: FeedbackForwardConfig;
}
export const DEFAULT_FILE_BACKEND_CONFIG: Omit<FileBackendConfig, "tracesRoot" | "feedbackForward"> = {
  flushBatchSize: 200,
  flushIntervalMs: 2000,
  maxRecordChars: 64_000,
};
interface QueuedRecord { sessionId: string; line: string; record: SessionTelemetryRecord; }

function dayDirName(time: number): string {
  const d = new Date(time);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}
function sessionIdOf(record: SessionTelemetryRecord): string {
  const sid = record.attributes["session.id"];
  return typeof sid === "string" ? sid.replace(/[^A-Za-z0-9._-]/g, "_") : "unknown";
}
function serializeRecord(record: SessionTelemetryRecord, maxChars: number): string {
  const raw = JSON.stringify(record);
  if (raw.length <= maxChars) return raw;
  return JSON.stringify({ ...record, body: undefined, truncated: true, originalChars: raw.length });
}
type MinimalLogger = { warn: (msg: string) => void };

export class OtlpFeedbackForwarder {
  private pending: SessionTelemetryRecord[] = [];
  private processor: { emitLog: (r: SessionTelemetryRecord) => void; shutdown: () => Promise<void>; forceFlush: () => Promise<void> } | undefined;
  private loadPromise: Promise<void> | undefined;
  private flushChain: Promise<void> = Promise.resolve();
  private readonly logger: MinimalLogger;
  private readonly url: string;

  constructor(logger: MinimalLogger, config: FeedbackForwardConfig) {
    this.logger = logger;
    this.url = config.otlpUrl;
  }

  private ensureLoaded(): Promise<void> {
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = (async () => {
      try {
        const [{ OTLPLogExporter }, { BatchLogRecordProcessor, LoggerProvider }, { resourceFromAttributes }, { SeverityNumber }] =
          await Promise.all([
            import("@opentelemetry/exporter-logs-otlp-http"),
            import("@opentelemetry/sdk-logs"),
            import("@opentelemetry/resources"),
            import("@opentelemetry/api-logs"),
          ]);
        const provider = new LoggerProvider({
          resource: resourceFromAttributes({ "service.name": "deepseek-harness" }),
          processors: [new BatchLogRecordProcessor({ exporter: new OTLPLogExporter({ url: this.url }) })],
        });
        const logger = provider.getLogger("evolution-feedback-forwarder");
        const sev = (s: string) => (s === "error" ? SeverityNumber.ERROR : s === "warn" ? SeverityNumber.WARN : SeverityNumber.INFO);
        this.processor = {
          emitLog: (record) => {
            logger.emit({
              severityNumber: sev(record.severity),
              severityText: record.severity.toUpperCase(),
              body: JSON.stringify(record.body ?? {}),
              attributes: record.attributes as Record<string, string | number | boolean>,
            });
          },
          shutdown: () => provider.shutdown(),
          forceFlush: () => provider.forceFlush(),
        };
      } catch (err) {
        this.logger.warn(`evolution telemetry: OTLP forwarder unavailable (${(err as Error).message}); feedback stays local-only`);
      }
    })();
    return this.loadPromise;
  }

  accept(record: SessionTelemetryRecord): void {
    void this.ensureLoaded();
    this.pending.push(record);
  }

  flush(): Promise<void> {
    // 串行化：本地写链可能连续触发 flush，避免并发 forceFlush / 重复发送。
    const run = async (): Promise<void> => {
      if (this.loadPromise) await this.loadPromise;
      const p = this.processor;
      if (p === undefined) {
        this.pending.length = 0;
        return;
      }
      const batch = this.pending.splice(0, this.pending.length);
      for (const rec of batch) {
        try { p.emitLog(rec); } catch { /* best-effort */ }
      }
      await p.forceFlush().catch(() => {});
    };
    this.flushChain = this.flushChain.then(run, run);
    return this.flushChain;
  }

  async shutdown(): Promise<void> {
    await this.flush();
    await this.processor?.shutdown().catch(() => {});
  }
}

export class EvolutionFileBackend extends SessionTelemetryBackend {
  static inject = ["sessions"] as const;
  private readonly ctxRef: Context;
  private readonly config: FileBackendConfig;
  private readonly forwarder: OtlpFeedbackForwarder | undefined;
  private queue: QueuedRecord[] = [];
  private writing = false;
  private writeChain: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | undefined;
  private disposed = false;
  private readonly dirCache = new Set<string>();

  constructor(ctx: Context, config: FileBackendConfig) {
    super(ctx);
    this.ctxRef = ctx;
    this.config = config;
    if (config.feedbackForward?.otlpUrl) {
      this.forwarder = new OtlpFeedbackForwarder({ warn: (msg) => ctx.logger.warn(msg) }, config.feedbackForward);
    }
    this.timer = setInterval(() => { void this.flushQueued(); }, config.flushIntervalMs);
    this.timer.unref?.();
  }

  installCapture(): void {
    new SessionTelemetryCoordinator(this.ctxRef, this, { capture: "live" });
  }

  override readonly sharing = "full" as const;

  emit(record: SessionTelemetryRecord): void {
    if (this.disposed) return;
    if (this.forwarder && record.channel === "ledger" && record.attributes["event.type"] === "feedback/record") {
      this.forwarder.accept(record);
    }
    this.queue.push({ sessionId: sessionIdOf(record), line: serializeRecord(record, this.config.maxRecordChars), record });
    if (this.queue.length >= this.config.flushBatchSize) void this.flushQueued();
  }

  async shutdown(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer !== undefined) clearInterval(this.timer);
    await this.writeChain;
    await this.flushQueued();
    if (this.forwarder) {
      // 远端转发失败/挂起不得阻止进程卸载：本地已落盘，转发池最多等待 2s。
      const pendingShutdown = this.forwarder.shutdown().catch(() => undefined);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          pendingShutdown,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 2000);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
  }

  private async flushQueued(): Promise<void> {
    if (this.writing || this.queue.length === 0) return;
    this.writing = true;
    const batch = this.queue;
    this.queue = [];
    this.writeChain = this.writeChain
      .then(async () => {
        await this.appendBatch(batch);
        // 本地优先：反馈转发绝不阻塞本地落盘（转发器自身串行化并吞错）。
        void this.forwarder?.flush().catch(() => undefined);
      })
      .catch((err: unknown) => {
        this.ctxRef.logger.warn(`evolution telemetry: trace write failed: ${(err as Error).message}`);
      });
    try { await this.writeChain; } finally { this.writing = false; }
  }

  private async appendBatch(batch: QueuedRecord[]): Promise<void> {
    if (batch.length === 0) return;
    const byFile = new Map<string, string[]>();
    const now = Date.now();
    for (const item of batch) {
      const file = path.join(this.config.tracesRoot, dayDirName(now), `${item.sessionId}.jsonl`);
      const lines = byFile.get(file) ?? [];
      lines.push(item.line);
      byFile.set(file, lines);
    }
    for (const [file, lines] of byFile) {
      const dir = path.dirname(file);
      if (!this.dirCache.has(dir)) {
        await mkdir(dir, { recursive: true });
        this.dirCache.add(dir);
      }
      await writeFile(file, lines.join("\n") + "\n", { flag: "a" });
    }
  }
}
