/**
 * Evolution file telemetry backend — v2.1 S1 组件 T。
 *
 * 实现 `@deepseek-ai/dsh-session-telemetry` 的 backend 契约（emit/shutdown
 * + sharing 披露），把 capture 侧投出的 SessionTelemetryRecord 落盘为
 * `<storageRoot>/traces/<date>/<session_id>.jsonl`，供评测集生长（S1 任务对
 * 标注）与事后复盘消费。record.attributes 携带 `session.cwd`，traces 天然
 * 可按 workspace 隔离。
 *
 * 决策 2b（复合模式）：轨迹全量落本地；`feedback/record` 事件在落盘的同时
 * 通过内嵌 OTLP exporter 转发官方端点（保持替换前 FEEDBACK_ONLY 的数据流向
 * 不变）。转发器动态加载共享 anchor 的 OTel 栈，加载或发送失败一律降级为
 * 仅本地（logger warn），绝不阻塞落盘。本模块（连同转发器）不注册任何
 * cordis service —— `sessionTelemetry` service 只由本 backend 注册一次
 * （duplicate-throw 由 cordis Service 保证）。
 *
 * 契约要点（session-telemetry/src/index.ts）：
 *  - emit() 必须非阻塞入队（coordinator 在 session/event 热路径同步调用）。
 *  - flush() 刻意不实现（与官方 otel backend 同理由：并发 flush/shutdown
 *    交错的尾部丢行风险；本 backend 由批量阈值+定时器刷盘）。
 *  - shutdown() 必须排水：串行化写链排空 + 转发器 flush。
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import type { Context } from "@deepseek-ai/cordis";
import {
  SessionTelemetryBackend,
  SessionTelemetryCoordinator,
  type SessionTelemetryRecord,
} from "@deepseek-ai/dsh-session-telemetry";

/** 决策 2b：feedback 转发配置（官方 FEEDBACK_ONLY 语义的延续）。 */
export interface FeedbackForwardConfig {
  /** OTLP logs 端点。留空则禁用转发（退化为纯本地模式，即决策 2a）。 */
  otlpUrl: string;
}

export interface FileBackendConfig {
  /** traces 根目录。默认 `<storageRoot>/traces`（由 apply() 拼接）。 */
  tracesRoot: string;
  /** 落盘节流：队列达到该值即批量写。默认 200。 */
  flushBatchSize: number;
  /** 定时刷盘间隔 ms。默认 2000。 */
  flushIntervalMs: number;
  /** 单条记录序列化上限（字符）。超出截断打标。默认 64_000。 */
  maxRecordChars: number;
  /** 决策 2b 转发器配置。undefined = 纯本地（决策 2a）。 */
  feedbackForward?: FeedbackForwardConfig;
}

export const DEFAULT_FILE_BACKEND_CONFIG: Omit<
  FileBackendConfig,
  "tracesRoot" | "feedbackForward"
> = {
  flushBatchSize: 200,
  flushIntervalMs: 2000,
  maxRecordChars: 64_000,
};

interface QueuedRecord {
  sessionId: string;
  line: string;
  record: SessionTelemetryRecord;
}

/** 按日期分目录：traces/<YYYY-MM-DD>/<session_id>.jsonl（UTC）。 */
function dayDirName(time: number): string {
  const d = new Date(time);
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  return `${d.getUTCFullYear()}-${mm}-${dd}`;
}

function sessionIdOf(record: SessionTelemetryRecord): string {
  const sid = record.attributes["session.id"];
  return typeof sid === "string"
    ? sid.replace(/[^A-Za-z0-9._-]/g, "_")
    : "unknown";
}

function serializeRecord(
  record: SessionTelemetryRecord,
  maxChars: number,
): string {
  const raw = JSON.stringify(record);
  if (raw.length <= maxChars) return raw;
  return JSON.stringify({
    ...record,
    body: undefined,
    truncated: true,
    originalChars: raw.length,
  });
}

type MinimalLogger = { warn: (msg: string) => void };

/**
 * OTLP feedback 转发器：动态加载共享 anchor 的 OTel 栈（宿主 DSH 安装自带），
 * 只借用 OTLPLogExporter + BatchLogRecordProcessor 的导出能力，不注册任何
 * service。官方 FEEDBACK_ONLY 语义 = 只发 feedback/record 通道事件。
 * 加载失败（例如宿主未安装 OTel 包）降级为丢弃 + 一次性 warn。
 */
export class OtlpFeedbackForwarder {
  private pending: SessionTelemetryRecord[] = [];
  private processor: {
    emitLog: (record: SessionTelemetryRecord) => void;
    shutdown: () => Promise<void>;
    forceFlush: () => Promise<void>;
  } | undefined;
  private loadAttempted = false;
  private readonly logger: MinimalLogger;
  private readonly url: string;

  constructor(logger: MinimalLogger, config: FeedbackForwardConfig) {
    this.logger = logger;
    this.url = config.otlpUrl;
  }

  /** 懒加载（一次性）。动态 import 的模块解析依赖宿主共享 anchor。 */
  private async ensureLoaded(): Promise<void> {
    if (this.loadAttempted) return;
    this.loadAttempted = true;
    try {
      const [{ OTLPLogExporter }, { BatchLogRecordProcessor, LoggerProvider }, { resourceFromAttributes }, { SeverityNumber }] =
        await Promise.all([
          import("@opentelemetry/exporter-logs-otlp-http"),
          import("@opentelemetry/sdk-logs"),
          import("@opentelemetry/resources"),
          import("@opentelemetry/api-logs"),
        ]);
      // 0.220.0 契约：processor 在 LoggerProviderOptions.processors 传入。
      const provider = new LoggerProvider({
        resource: resourceFromAttributes({
          "service.name": "deepseek-harness",
        }),
        processors: [
          new BatchLogRecordProcessor({
            exporter: new OTLPLogExporter({ url: this.url }),
          }),
        ],
      });
      const logger = provider.getLogger("evolution-feedback-forwarder");
      const sev = (s: string) =>
        s === "error"
          ? SeverityNumber.ERROR
          : s === "warn"
            ? SeverityNumber.WARN
            : SeverityNumber.INFO;
      this.processor = {
        emitLog: (record) => {
          logger.emit({
            severityNumber: sev(record.severity),
            severityText: record.severity.toUpperCase(),
            body: JSON.stringify(record.body ?? {}),
            attributes: record.attributes as Record<string, never>,
          });
        },
        shutdown: () => provider.shutdown(),
        forceFlush: () => provider.forceFlush(),
      };
    } catch (err) {
      this.logger.warn(
        `evolution telemetry: OTLP forwarder unavailable (${(err as Error).message}); feedback stays local-only`,
      );
    }
  }

  /** 非阻塞：入队 + 触发懒加载。 */
  accept(record: SessionTelemetryRecord): void {
    void this.ensureLoaded();
    this.pending.push(record);
  }

  async flush(): Promise<void> {
    const p = this.processor;
    if (p === undefined) {
      // OTel 不可用：官方通道本就 best-effort，丢弃并清空。
      this.pending.length = 0;
      return;
    }
    for (const rec of this.pending) {
      try {
        p.emitLog(rec);
      } catch {
        // 单条失败不中断批量
      }
    }
    this.pending.length = 0;
    await p.forceFlush().catch(() => { });
  }

  async shutdown(): Promise<void> {
    await this.flush();
    await this.processor?.shutdown().catch(() => { });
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

  /**
   * Sink-only constructor。coordinator 组装由调用方（plugin `apply()`）负责，
   * 这样单测能绕过真实 sessions service（coordinator 需要 ctx.sessions）。
   * 单测场景只需 mock `ctx.reflect.provide` 与 `ctx.logger.warn`。
   */
  constructor(ctx: Context, config: FileBackendConfig) {
    super(ctx);
    this.ctxRef = ctx;
    this.config = config;
    if (config.feedbackForward?.otlpUrl) {
      this.forwarder = new OtlpFeedbackForwarder(
        { warn: (msg) => ctx.logger.warn(msg) },
        config.feedbackForward,
      );
    }
    this.timer = setInterval(() => {
      void this.flushQueued();
    }, config.flushIntervalMs);
    // 永不让定时器阻塞进程退出（shutdown 负责最终排水）。
    this.timer.unref?.();
  }

  /**
   * 在已挂载的 ctx 上安装 capture 侧（live 模式全量采集）。
   * 必须由 plugin 的 apply() 在 backend 注册后调用；单测可跳过。
   */
  installCapture(): void {
    // 0.2.2-rc.5：第三参从字符串改为 { capture, includeHistory } 选项对象。
    new SessionTelemetryCoordinator(this.ctxRef, this, { capture: "live" });
  }

  /** 轨迹全量落本地；feedback 通道额外转发官方（sharing 披露按最宽口径）。 */
  override readonly sharing = "full" as const;

  emit(record: SessionTelemetryRecord): void {
    if (this.disposed) return;
    // 决策 2b：feedback 事件转发官方（accept 非阻塞；OTel 自身批量导出）。
    if (
      this.forwarder &&
      record.channel === "ledger" &&
      record.attributes["event.type"] === "feedback/record"
    ) {
      this.forwarder.accept(record);
    }
    this.queue.push({
      sessionId: sessionIdOf(record),
      line: serializeRecord(record, this.config.maxRecordChars),
      record,
    });
    if (this.queue.length >= this.config.flushBatchSize) {
      void this.flushQueued();
    }
  }

  // flush() 刻意不实现——见文件头注释（与官方 otel backend 同一理由）。

  async shutdown(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer !== undefined) clearInterval(this.timer);
    // 串行化排水，保证 emit-then-shutdown 的全量投递语义。
    await this.writeChain;
    await this.flushQueued();
    await this.forwarder?.shutdown();
  }

  private async flushQueued(): Promise<void> {
    if (this.writing || this.queue.length === 0) return;
    this.writing = true;
    const batch = this.queue;
    this.queue = [];
    this.writeChain = this.writeChain
      .then(async () => {
        await this.appendBatch(batch);
        // 落盘完成后顺带尝试排空 feedback 转发队列（batch processor 会有自己的节奏，
        // 这里只做机会性 flush，避免小流量 feedback 长期滞留内存）。
        await this.forwarder?.flush();
      })
      .catch((err: unknown) => {
        this.ctxRef.logger.warn(
          `evolution telemetry: trace write failed: ${(err as Error).message}`,
        );
      });
    try {
      await this.writeChain;
    } finally {
      this.writing = false;
    }
  }

  private async appendBatch(batch: QueuedRecord[]): Promise<void> {
    if (batch.length === 0) return;
    // 按文件分组（session 维度），同文件追加合并。
    const byFile = new Map<string, string[]>();
    const now = Date.now();
    for (const item of batch) {
      const file = path.join(
        this.config.tracesRoot,
        dayDirName(now),
        `${item.sessionId}.jsonl`,
      );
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
      // 受控 append：失败仅损失该批本地轨迹（无状态损坏），logger 已 warn。
      await writeFile(file, lines.join("\n") + "\n", { flag: "a" });
    }
  }
}
