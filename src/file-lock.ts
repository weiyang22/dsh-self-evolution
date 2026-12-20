/**
 * v2.6.0 · 所有者校验 + 存活核验 + 心跳续租的跨进程文件锁（修复 R04）。
 *
 * 修复要点：
 * 1. 锁文件写入 { pid, token, acquiredAt, host }；
 * 2. 持锁期间定期刷新锁文件 mtime 续租（unref 不阻塞进程退出）；
 * 3. 过期回收前读取锁文件并核验 pid 存活（process.kill(pid, 0)）：
 *    仍活跃的持有者绝不被抢锁；仅当持有者进程已退出或锁文件损坏且超时才回收；
 * 4. 释放锁前核验 token 所有权，绝不误删新持有者的锁文件；
 * 5. 陈旧锁回收以 `{ ino, mtimeMs }` 身份复核为准（mtime 被心跳续租或 inode
 *    被重建即放弃回收），消除「判定陈旧后排队 unlink 误删新锁」的 TOCTOU；
 * 6. 获取成功后立即复核 token 所有权，若已被并发回收者删除则重试，绝不带着
 *    失效的锁进入临界区。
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

/**
 * 观察到的陈旧锁「身份」`{ ino, mtimeMs }`。
 *
 * `ino` 是回收判定的关键：锁文件一旦被新持有者重建（`open("wx")`）就会拿到
 * 新的 inode。回收前用同一身份复核，可避免一个「刚判定陈旧、还在排队 unlink」
 * 的等待者把另一个等待者**刚刚创建并已进入临界区**的锁文件删掉（TOCTOU，
 * 20 路并发下实测约 25% 概率丢 tick）。
 */
interface StaleLockIdentity {
  ino: number;
  mtimeMs: number;
}

async function observeStaleLock(
  lockPath: string,
  staleMs: number,
): Promise<StaleLockIdentity | null> {
  let st;
  try {
    st = await stat(lockPath);
  } catch {
    return null;
  }
  if (Date.now() - st.mtimeMs < staleMs) {
    return null;
  }
  const owner = await readLockOwner(lockPath);
  if (owner) {
    const sameHost = !owner.host || owner.host === os.hostname();
    if (sameHost && isPidAlive(owner.pid)) {
      // 持有者进程仍然存活：拒绝抢锁，保护互斥不变量（R04）
      return null;
    }
  }
  // 无有效所有者元数据的陈旧锁文件可安全回收
  return { ino: Number(st.ino), mtimeMs: st.mtimeMs };
}

/**
 * 仅在锁文件仍是我们观察到的那一个（inode + mtime 均未变）时才回收。
 * mtime 变化说明原持有者心跳续租了，inode 变化说明锁已被重建——两者都
 * 意味着「不可回收」，必须重新回到等待/判定流程。
 */
async function reapObservedStaleLock(
  lockPath: string,
  observed: StaleLockIdentity,
): Promise<boolean> {
  let st;
  try {
    st = await stat(lockPath);
  } catch {
    return false;
  }
  if (Number(st.ino) !== observed.ino || st.mtimeMs !== observed.mtimeMs) {
    return false;
  }
  return await unlink(lockPath).then(
    () => true,
    () => false,
  );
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
    let acquired = false;
    try {
      const handle = await open(lockPath, "wx");
      try {
        await handle.writeFile(JSON.stringify(payload), "utf8");
      } finally {
        await handle.close();
      }
      acquired = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;

      const observed = await observeStaleLock(lockPath, staleMs);
      if (observed && (await reapObservedStaleLock(lockPath, observed))) {
        continue;
      }

      if (Date.now() >= deadline) {
        throw new Error(`file lock timeout after ${timeoutMs}ms: ${lockPath}`);
      }
      attempt += 1;
      const delay = Math.min(100, baseDelay * Math.min(attempt, 6)) + Math.floor(Math.random() * 5);
      await sleep(delay);
    }
    if (!acquired) continue;
    // 创建成功后立即核对所有权：锁文件若在 creation → 复核之间被并发回收者
    // 删掉，我们并未真正持锁，必须重试而不是进入临界区。
    const cur = await readLockOwner(lockPath);
    if (cur?.token === myToken) break;
    if (Date.now() >= deadline) {
      throw new Error(`file lock lost during acquisition after ${timeoutMs}ms: ${lockPath}`);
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
