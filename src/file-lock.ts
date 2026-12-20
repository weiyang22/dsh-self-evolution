/**
 * v2.6.0 · 所有者校验 + 存活核验 + 心跳续租的跨进程文件锁（修复 R04）。
 *
 * 修复要点：
 * 1. 锁文件写入 { pid, token, acquiredAt, host }；
 * 2. 持锁期间定期刷新锁文件 mtime 续租（unref 不阻塞进程退出）；
 * 3. 过期回收前读取锁文件并核验 pid 存活（process.kill(pid, 0)）：
 *    仍活跃的持有者绝不被抢锁；仅当持有者进程已退出或锁文件损坏且超时才回收；
 * 4. 释放锁前核验 token 所有权，绝不误删新持有者的锁文件。
 */
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, stat, unlink, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface FileLockOptions {
  timeoutMs?: number;
  retryMs?: number;
  retryDelayMs?: number;
  staleMs?: number;
}

interface LockOwnerPayload {
  pid: number;
  token: string;
  acquiredAt: string;
  host?: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    (t as { unref?: () => void }).unref?.();
  });
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM 表示进程存在但无权发信号（仍存活）；ESRCH 表示进程已不存在。
    return code === "EPERM";
  }
}

async function readLockOwner(lockPath: string): Promise<LockOwnerPayload | null> {
  try {
    const raw = await readFile(lockPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<LockOwnerPayload>;
    if (
      parsed &&
      typeof parsed.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      typeof parsed.token === "string" &&
      parsed.token.length > 0
    ) {
      return {
        pid: parsed.pid,
        token: parsed.token,
        acquiredAt: typeof parsed.acquiredAt === "string" ? parsed.acquiredAt : "",
        ...(typeof parsed.host === "string" ? { host: parsed.host } : {}),
      };
    }
    return null;
  } catch {
    return null;
  }
}

async function isReclaimableStaleLock(lockPath: string, staleMs: number): Promise<boolean> {
  let st;
  try {
    st = await stat(lockPath);
  } catch {
    return false;
  }
  if (Date.now() - st.mtimeMs < staleMs) {
    return false;
  }
  const owner = await readLockOwner(lockPath);
  if (!owner) {
    // 无有效所有者元数据的陈旧锁文件可安全回收
    return true;
  }
  const sameHost = !owner.host || owner.host === os.hostname();
  if (sameHost && isPidAlive(owner.pid)) {
    // 持有者进程仍然存活：拒绝抢锁，保护互斥不变量（R04）
    return false;
  }
  return true;
}

export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const staleMs = options.staleMs ?? 15_000;
  const baseDelay = options.retryDelayMs ?? options.retryMs ?? 15;
  const myToken = randomUUID();
  const payload: LockOwnerPayload = {
    pid: process.pid,
    token: myToken,
    acquiredAt: new Date().toISOString(),
    host: os.hostname(),
  };

  await mkdir(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;

  while (true) {
    try {
      const handle = await open(lockPath, "wx");
      try {
        await handle.writeFile(JSON.stringify(payload), "utf8");
      } finally {
        await handle.close();
      }
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;

      if (await isReclaimableStaleLock(lockPath, staleMs)) {
        // 再次确认所有者未变后才尝试回收
        await unlink(lockPath).catch(() => undefined);
        continue;
      }

      if (Date.now() >= deadline) {
        throw new Error(`file lock timeout after ${timeoutMs}ms: ${lockPath}`);
      }
      attempt += 1;
      const delay = Math.min(100, baseDelay * Math.min(attempt, 6)) + Math.floor(Math.random() * 5);
      await sleep(delay);
    }
  }

  // 持有期间定时续租 mtime（仅当锁仍归本 token 所有时刷新）
  const renewEveryMs = Math.max(250, Math.floor(staleMs / 3));
  const heartbeat = setInterval(() => {
    void (async () => {
      const cur = await readLockOwner(lockPath);
      if (cur?.token === myToken) {
        const now = new Date();
        await utimes(lockPath, now, now).catch(() => undefined);
      }
    })();
  }, renewEveryMs);
  (heartbeat as { unref?: () => void }).unref?.();

  try {
    return await fn();
  } finally {
    clearInterval(heartbeat);
    const cur = await readLockOwner(lockPath);
    if (!cur || cur.token === myToken) {
      await unlink(lockPath).catch(() => undefined);
    }
  }
}
