/**
 * v2.6.0 · 持久化每日预算硬熔断账本（修复 R02 损坏仅拦截首次 + R03 重复结算双计）。
 *
 * 加固要点：
 * 1. R02：严格校验账本结构（含 `{}` 拒绝），隔离损坏文件同时写入当日持久故障标记
 *    `budget-ledger.corrupt-lock.json`，同日后续请求与进程重启均严格 Fail-Closed；
 * 2. R03：记录已结算 reservationId（`committedReservationIds`），同 ID 重复调用
 *    `commitReservation()` 幂等返回、绝不重复扣费与计数。
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { withFileLock, type FileLockOptions } from "../file-lock.js";

export interface BudgetPolicy {
  dailyBudgetUsd: number;
  dailyMaxCalls: number;
  inputUsdPerMillion?: number;
  outputUsdPerMillion?: number;
  reservationTtlMs?: number;
}

export interface PendingReservation {
  id: string;
  source: string;
  reservedUsd: number;
  createdAtMs: number;
}

export interface DailyLedgerDay {
  utcDate: string;
  spentUsd: number;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  bySource: Record<string, { calls: number; spentUsd: number }>;
  reservations: Record<string, PendingReservation>;
  committedReservationIds?: string[];
  lastUpdatedAt: string;
}

export interface BudgetCheckResult {
  allowed: boolean;
  reservationId?: string;
  reason?: string;
  degradeTo?: "observe" | "skip";
  snapshot: DailyLedgerDay;
  remainingUsd: number;
  remainingCalls: number;
}

export const DEFAULT_BUDGET_POLICY: Required<BudgetPolicy> = {
  dailyBudgetUsd: 0.5,
  dailyMaxCalls: 100,
  inputUsdPerMillion: 0.15,
  outputUsdPerMillion: 0.6,
  reservationTtlMs: 300_000,
};

const CJK_RE = /[\u3400-\u9FFF\uF900-\uFAFF]/g;
const UTC_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_COMMITTED_IDS = 2_000;

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  const cjkMatches = text.match(CJK_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const otherCount = Math.max(0, text.length - cjkCount);
  return Math.ceil(cjkCount / 1.5 + otherCount / 4);
}

export function utcDayKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function emptyDay(utcDate: string): DailyLedgerDay {
  return {
    utcDate,
    spentUsd: 0,
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    bySource: {},
    reservations: {},
    committedReservationIds: [],
    lastUpdatedAt: new Date().toISOString(),
  };
}

class CorruptLedgerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CorruptLedgerError";
  }
}

interface CorruptLockMarker {
  utcDate: string;
  detectedAt: string;
  quarantinedPath?: string;
  reason: string;
}

function isValidLedgerShape(parsed: unknown): parsed is DailyLedgerDay {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.utcDate !== "string" || !UTC_DATE_RE.test(obj.utcDate)) return false;
  if (typeof obj.spentUsd !== "number" || !Number.isFinite(obj.spentUsd) || obj.spentUsd < 0) return false;
  if (typeof obj.calls !== "number" || !Number.isInteger(obj.calls) || obj.calls < 0) return false;
  if (typeof obj.inputTokens !== "number" || !Number.isInteger(obj.inputTokens) || obj.inputTokens < 0) return false;
  if (typeof obj.outputTokens !== "number" || !Number.isInteger(obj.outputTokens) || obj.outputTokens < 0) return false;
  if (typeof obj.reservations !== "object" || obj.reservations === null || Array.isArray(obj.reservations)) return false;
  if (typeof obj.bySource !== "object" || obj.bySource === null || Array.isArray(obj.bySource)) return false;
  for (const r of Object.values(obj.reservations as Record<string, unknown>)) {
    if (typeof r !== "object" || r === null || Array.isArray(r)) return false;
    const item = r as Record<string, unknown>;
    if (
      typeof item.id !== "string" ||
      typeof item.source !== "string" ||
      typeof item.reservedUsd !== "number" ||
      !Number.isFinite(item.reservedUsd) ||
      item.reservedUsd < 0 ||
      typeof item.createdAtMs !== "number" ||
      !Number.isFinite(item.createdAtMs)
    ) {
      return false;
    }
  }
  return true;
}

export class PersistentBudgetGuard {
  private readonly policy: Required<BudgetPolicy>;
  private readonly ledgerPath: string;
  private readonly corruptMarkerPath: string;
  private readonly lockOptions?: FileLockOptions;

  constructor(
    storageRoot: string,
    policy: Partial<BudgetPolicy> = {},
    lockOptions?: FileLockOptions,
  ) {
    this.policy = { ...DEFAULT_BUDGET_POLICY, ...policy };
    this.ledgerPath = path.join(storageRoot, "rsi", "budget-ledger.json");
    this.corruptMarkerPath = path.join(storageRoot, "rsi", "budget-ledger.corrupt-lock.json");
    this.lockOptions = lockOptions;
  }

  private pruneExpiredReservations(day: DailyLedgerDay, nowMs: number): void {
    for (const [id, r] of Object.entries(day.reservations)) {
      if (nowMs - r.createdAtMs > this.policy.reservationTtlMs) {
        delete day.reservations[id];
      }
    }
  }

  private pendingTotals(day: DailyLedgerDay): { reservedUsd: number; reservedCalls: number } {
    let reservedUsd = 0;
    let reservedCalls = 0;
    for (const r of Object.values(day.reservations)) {
      reservedUsd += r.reservedUsd;
      reservedCalls += 1;
    }
    return { reservedUsd: Number(reservedUsd.toFixed(6)), reservedCalls };
  }

  private async writeCorruptMarkerUnlocked(
    today: string,
    reason: string,
    quarantinedPath?: string,
  ): Promise<void> {
    await mkdir(path.dirname(this.corruptMarkerPath), { recursive: true });
    const marker: CorruptLockMarker = {
      utcDate: today,
      detectedAt: new Date().toISOString(),
      ...(quarantinedPath ? { quarantinedPath } : {}),
      reason,
    };
    const tmp = `${this.corruptMarkerPath}.tmp-${process.pid}-${randomUUID()}`;
    try {
      await writeFile(tmp, `${JSON.stringify(marker, null, 2)}\n`, "utf8");
      await rename(tmp, this.corruptMarkerPath);
    } catch {
      await rm(tmp, { force: true }).catch(() => undefined);
    }
  }

  private async checkCorruptMarkerUnlocked(today: string): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.corruptMarkerPath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new CorruptLedgerError(`cannot read budget corrupt marker: ${(err as Error).message}`);
    }
    let marker: Partial<CorruptLockMarker>;
    try {
      marker = JSON.parse(raw) as Partial<CorruptLockMarker>;
    } catch {
      throw new CorruptLedgerError("corrupted budget fault marker (fail-closed)");
    }
    if (!marker.utcDate || marker.utcDate >= today) {
      throw new CorruptLedgerError(
        `budget ledger locked fail-closed for ${marker.utcDate ?? today}: ${marker.reason ?? "previous corruption detected"}`,
      );
    }
    // 跨日后（严格新的一天）自动清除旧日故障锁
    await rm(this.corruptMarkerPath, { force: true }).catch(() => undefined);
  }

  /** 运维显式解除当日损坏锁（需人工核验账本后调用）。 */
  async resetCorruptLock(): Promise<void> {
    await withFileLock(
      `${this.ledgerPath}.lock`,
      async () => {
        await rm(this.corruptMarkerPath, { force: true }).catch(() => undefined);
      },
      this.lockOptions,
    );
  }

  private async readDayUnlocked(today: string, nowMs: number, writeFaultMarker: boolean): Promise<DailyLedgerDay> {
    // R02：先检查同日持久化损坏标记（即使原文件已被改名隔离，同日后续请求与重启仍拒绝）
    await this.checkCorruptMarkerUnlocked(today);

    let raw: string;
    try {
      raw = await readFile(this.ledgerPath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return emptyDay(today);
      }
      throw err;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      const quarantined = `${this.ledgerPath}.corrupt-${nowMs}`;
      if (writeFaultMarker) {
        await rename(this.ledgerPath, quarantined).catch(() => undefined);
        await this.writeCorruptMarkerUnlocked(today, "malformed JSON in budget ledger", quarantined);
      }
      throw new CorruptLedgerError(`corrupted budget ledger quarantined: ${this.ledgerPath}`);
    }

    if (!isValidLedgerShape(parsed)) {
      const quarantined = `${this.ledgerPath}.corrupt-${nowMs}`;
      if (writeFaultMarker) {
        await rename(this.ledgerPath, quarantined).catch(() => undefined);
        await this.writeCorruptMarkerUnlocked(today, "invalid schema in budget ledger", quarantined);
      }
      throw new CorruptLedgerError(`invalid budget ledger schema: ${this.ledgerPath}`);
    }

    if (parsed.utcDate === today) {
      const day: DailyLedgerDay = {
        utcDate: today,
        spentUsd: parsed.spentUsd,
        calls: parsed.calls,
        inputTokens: parsed.inputTokens,
        outputTokens: parsed.outputTokens,
        bySource: { ...parsed.bySource },
        reservations: { ...parsed.reservations },
        committedReservationIds: Array.isArray(parsed.committedReservationIds)
          ? parsed.committedReservationIds.filter((x): x is string => typeof x === "string")
          : [],
        lastUpdatedAt: parsed.lastUpdatedAt ?? new Date(nowMs).toISOString(),
      };
      this.pruneExpiredReservations(day, nowMs);
      return day;
    }
    return emptyDay(today);
  }

  private async writeDayUnlocked(day: DailyLedgerDay): Promise<void> {
    await mkdir(path.dirname(this.ledgerPath), { recursive: true });
    const tmp = `${this.ledgerPath}.tmp-${process.pid}-${randomUUID()}`;
    try {
      await writeFile(tmp, `${JSON.stringify(day, null, 2)}\n`, "utf8");
      await rename(tmp, this.ledgerPath);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  estimateCostUsd(inputTokens: number, outputTokens: number): number {
    const safeIn = Number.isFinite(inputTokens) ? Math.max(0, inputTokens) : 0;
    const safeOut = Number.isFinite(outputTokens) ? Math.max(0, outputTokens) : 0;
    const inCost = (safeIn / 1_000_000) * this.policy.inputUsdPerMillion;
    const outCost = (safeOut / 1_000_000) * this.policy.outputUsdPerMillion;
    return Number((inCost + outCost).toFixed(6));
  }

  private evaluateBudget(
    day: DailyLedgerDay,
    estimatedNextUsd: number,
  ): BudgetCheckResult {
    const { reservedUsd, reservedCalls } = this.pendingTotals(day);
    const effectiveUsd = Number((day.spentUsd + reservedUsd).toFixed(6));
    const effectiveCalls = day.calls + reservedCalls;

    const remainingUsd =
      this.policy.dailyBudgetUsd > 0
        ? Math.max(0, Number((this.policy.dailyBudgetUsd - effectiveUsd).toFixed(6)))
        : Number.POSITIVE_INFINITY;
    const remainingCalls =
      this.policy.dailyMaxCalls > 0
        ? Math.max(0, this.policy.dailyMaxCalls - effectiveCalls)
        : Number.POSITIVE_INFINITY;

    if (!Number.isFinite(estimatedNextUsd) || estimatedNextUsd < 0) {
      return {
        allowed: false,
        reason: `invalid estimatedNextUsd: ${String(estimatedNextUsd)}`,
        degradeTo: "observe",
        snapshot: day,
        remainingUsd,
        remainingCalls,
      };
    }

    if (this.policy.dailyMaxCalls > 0 && effectiveCalls >= this.policy.dailyMaxCalls) {
      return {
        allowed: false,
        reason: `daily call limit reached (${effectiveCalls}/${this.policy.dailyMaxCalls} on ${day.utcDate})`,
        degradeTo: "skip",
        snapshot: day,
        remainingUsd,
        remainingCalls: 0,
      };
    }

    if (
      this.policy.dailyBudgetUsd > 0 &&
      effectiveUsd + estimatedNextUsd > this.policy.dailyBudgetUsd + 1e-9
    ) {
      return {
        allowed: false,
        reason:
          `daily USD budget exceeded ($${(effectiveUsd + estimatedNextUsd).toFixed(4)} > ` +
          `$${this.policy.dailyBudgetUsd.toFixed(4)} on ${day.utcDate})`,
        degradeTo: "observe",
        snapshot: day,
        remainingUsd,
        remainingCalls,
      };
    }

    return { allowed: true, snapshot: day, remainingUsd, remainingCalls };
  }

  async check(
    estimatedNextUsd = 0,
    now: Date = new Date(),
  ): Promise<BudgetCheckResult> {
    const today = utcDayKey(now);
    try {
      const snapshot = await this.readDayUnlocked(today, now.getTime(), false);
      return this.evaluateBudget(snapshot, estimatedNextUsd);
    } catch (err) {
      return {
        allowed: false,
        reason: `budget guard fail-closed: ${(err as Error).message}`,
        degradeTo: "observe",
        snapshot: emptyDay(today),
        remainingUsd: 0,
        remainingCalls: 0,
      };
    }
  }

  async tryReserve(
    source: string,
    estimatedNextUsd = 0.005,
    now: Date = new Date(),
  ): Promise<BudgetCheckResult> {
    const today = utcDayKey(now);
    const nowMs = now.getTime();
    return withFileLock(
      `${this.ledgerPath}.lock`,
      async () => {
        let day: DailyLedgerDay;
        try {
          day = await this.readDayUnlocked(today, nowMs, true);
        } catch (err) {
          return {
            allowed: false,
            reason: `budget guard fail-closed: ${(err as Error).message}`,
            degradeTo: "observe",
            snapshot: emptyDay(today),
            remainingUsd: 0,
            remainingCalls: 0,
          };
        }

        const verdict = this.evaluateBudget(day, estimatedNextUsd);
        if (!verdict.allowed) return verdict;

        const reservationId = `res_${randomUUID().slice(0, 12)}`;
        day.reservations[reservationId] = {
          id: reservationId,
          source,
          reservedUsd: Number(estimatedNextUsd.toFixed(6)),
          createdAtMs: nowMs,
        };
        day.lastUpdatedAt = now.toISOString();
        await this.writeDayUnlocked(day);

        const after = this.evaluateBudget(day, 0);
        return {
          allowed: true,
          reservationId,
          snapshot: day,
          remainingUsd: after.remainingUsd,
          remainingCalls: after.remainingCalls,
        };
      },
      this.lockOptions,
    );
  }

  async commitReservation(
    reservationId: string,
    input: {
      source: string;
      inputTokens?: number;
      outputTokens?: number;
      inputText?: string;
      outputText?: string;
      actualCostUsd?: number;
    },
    now: Date = new Date(),
  ): Promise<DailyLedgerDay> {
    const today = utcDayKey(now);
    const nowMs = now.getTime();
    const inTok = input.inputTokens ?? estimateTextTokens(input.inputText ?? "");
    const outTok = input.outputTokens ?? estimateTextTokens(input.outputText ?? "");
    const costUsd =
      typeof input.actualCostUsd === "number" && Number.isFinite(input.actualCostUsd)
        ? Math.max(0, input.actualCostUsd)
        : this.estimateCostUsd(inTok, outTok);

    return withFileLock(
      `${this.ledgerPath}.lock`,
      async () => {
        const day = await this.readDayUnlocked(today, nowMs, true);
        const committed = day.committedReservationIds ?? [];
        const isDirect = reservationId === "__direct__";

        // R03：按 reservationId 幂等结算，重复提交不二次扣费
        if (!isDirect && committed.includes(reservationId)) {
          return day;
        }
        if (!isDirect && !day.reservations[reservationId]) {
          // 预留已释放或不存在：拒绝重复/幽灵记账
          return day;
        }

        delete day.reservations[reservationId];
        if (!isDirect) {
          committed.push(reservationId);
          day.committedReservationIds =
            committed.length > MAX_COMMITTED_IDS
              ? committed.slice(-MAX_COMMITTED_IDS)
              : committed;
        }

        day.calls += 1;
        day.inputTokens += inTok;
        day.outputTokens += outTok;
        day.spentUsd = Number((day.spentUsd + costUsd).toFixed(6));
        const prev = day.bySource[input.source] ?? { calls: 0, spentUsd: 0 };
        day.bySource[input.source] = {
          calls: prev.calls + 1,
          spentUsd: Number((prev.spentUsd + costUsd).toFixed(6)),
        };
        day.lastUpdatedAt = now.toISOString();
        await this.writeDayUnlocked(day);
        return day;
      },
      this.lockOptions,
    );
  }

  async releaseReservation(
    reservationId: string,
    now: Date = new Date(),
  ): Promise<void> {
    const today = utcDayKey(now);
    const nowMs = now.getTime();
    await withFileLock(
      `${this.ledgerPath}.lock`,
      async () => {
        const day = await this.readDayUnlocked(today, nowMs, true);
        if (day.reservations[reservationId]) {
          delete day.reservations[reservationId];
          day.lastUpdatedAt = now.toISOString();
          await this.writeDayUnlocked(day);
        }
      },
      this.lockOptions,
    );
  }

  async recordUsage(
    input: {
      source: string;
      inputTokens?: number;
      outputTokens?: number;
      inputText?: string;
      outputText?: string;
      actualCostUsd?: number;
    },
    now: Date = new Date(),
  ): Promise<DailyLedgerDay> {
    return this.commitReservation("__direct__", input, now);
  }
}
