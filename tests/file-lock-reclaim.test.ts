/**
 * v2.6.0 收敛补丁回归：文件锁陈旧回收的 TOCTOU 防护（R04）。
 *
 * 原实现「判定陈旧 → unlink」在 20 路并发下约 25% 概率把另一个等待者刚创建
 * 并已进入临界区的锁删掉，导致 RSI tick 丢失（实测 19/20）。修复后：
 *  - 回收前以 `{ ino, mtimeMs }` 复核身份，被重建/被心跳续租一律放弃回收；
 *  - 获取成功后立即复核 token，被并发删除则重试而非进入临界区；
 *  - 存活持有者（同主机 pid 存活）的锁永不被抢占。
 */
import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { withFileLock } from "../src/file-lock.js";

async function freshRoot(): Promise<string> {
  return await mkdtemp(path.join(tmpdir(), "evo-lock-"));
}

describe("file lock stale reclamation", () => {
  it("40-way concurrent updates against a pre-existing stale lock lose nothing", async () => {
    const root = await freshRoot();
    const lockPath = path.join(root, "counter.lock");
    const counterPath = path.join(root, "counter.json");
    // 模拟崩溃残留：无 JSON 所有者元数据的陈旧锁
    await writeFile(lockPath, "stale", "utf8");
    const past = new Date(Date.now() - 60_000);
    await utimes(lockPath, past, past);
    await writeFile(counterPath, JSON.stringify({ n: 0 }), "utf8");

    await Promise.all(
      Array.from({ length: 40 }, () =>
        withFileLock(
          lockPath,
          async () => {
            const cur = JSON.parse(await readFile(counterPath, "utf8")) as { n: number };
            // 拉开临界区宽度，放大任何互斥失效
            await new Promise((r) => setTimeout(r, 1));
            await writeFile(counterPath, JSON.stringify({ n: cur.n + 1 }), "utf8");
          },
          { staleMs: 1_000, retryMs: 5, timeoutMs: 20_000 },
        ),
      ),
    );

    expect((JSON.parse(await readFile(counterPath, "utf8")) as { n: number }).n).toBe(40);
    await rm(root, { recursive: true, force: true });
  });

  it("reclaims a stale lock whose owner pid is dead", async () => {
    const root = await freshRoot();
    const lockPath = path.join(root, "dead.lock");
    // pid 不存在 + 元数据陈旧 → 可回收
    await writeFile(
      lockPath,
      JSON.stringify({ pid: 2_147_483_647, token: "dead", acquiredAt: "2026-01-01T00:00:00.000Z" }),
      "utf8",
    );
    const past = new Date(Date.now() - 60_000);
    await utimes(lockPath, past, past);

    let ran = false;
    await withFileLock(
      lockPath,
      async () => {
        ran = true;
      },
      { staleMs: 1_000, retryMs: 5, timeoutMs: 2_000 },
    );
    expect(ran).toBe(true);
    await rm(root, { recursive: true, force: true });
  });

  it("never steals a lock held by a live process, even when it looks old", async () => {
    const root = await freshRoot();
    const lockPath = path.join(root, "live.lock");
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let acquired!: () => void;
    const held = new Promise<void>((r) => (acquired = r));

    // 持有者（本进程，pid 存活）
    const holder = withFileLock(
      lockPath,
      async () => {
        // 故意把 mtime 拨老，模拟心跳未覆盖到的「看似陈旧」活锁
        const past = new Date(Date.now() - 60_000);
        await utimes(lockPath, past, past);
        acquired();
        await released;
      },
      { staleMs: 50, retryMs: 5, timeoutMs: 5_000 },
    );

    // 必须等持有者真正入锁后再放等待者，否则等待者可能先抢到锁（测试自身竞态）
    await held;

    // 等待者：staleMs 极小，必须因「持有者存活」而超时，绝不允许抢锁
    const waiter = withFileLock(lockPath, async () => undefined, {
      staleMs: 50,
      retryMs: 5,
      timeoutMs: 400,
    });
    await expect(waiter).rejects.toThrow(/file lock timeout/);

    release();
    await holder;
    const st = await stat(lockPath).catch(() => null);
    expect(st).toBeNull();
    await rm(root, { recursive: true, force: true });
  });
});
