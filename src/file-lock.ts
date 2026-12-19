/**
 * v2.5.2 · 跨进程文件锁原语（兼容 v2.4.2 retryMs 与 v2.5.x retryDelayMs）。
 */
import { mkdir, open, stat, unlink } from "node:fs/promises";
import path from "node:path";

export interface FileLockOptions {
  timeoutMs?: number;
  retryMs?: number;
  retryDelayMs?: number;
  staleMs?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    (t as { unref?: () => void }).unref?.();
  });
}

export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const staleMs = options.staleMs ?? 15_000;
  const baseDelay = options.retryDelayMs ?? options.retryMs ?? 15;

  await mkdir(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;

  while (true) {
    try {
      const handle = await open(lockPath, "wx");
      try {
        await handle.writeFile(
          JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }),
          "utf8",
        );
      } finally {
        await handle.close();
      }
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;

      try {
        const st = await stat(lockPath);
        if (Date.now() - st.mtimeMs >= staleMs) {
          await unlink(lockPath).catch(() => undefined);
          continue;
        }
      } catch {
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

  try {
    return await fn();
  } finally {
    await unlink(lockPath).catch(() => undefined);
  }
}
