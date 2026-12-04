/**
 * P0-1 修复单测 — recall-seed（v0.2.2）。
 *
 * 旧实现只取最近一条 user 消息：用户发「继续」这类短指令时种子为空，
 * BM25 退化为按 cwd 目录名猜测。覆盖：
 *  1. 琐碎消息过滤（附和 / 推进 / 纯标点 / 纯数字选项）
 *  2. 非琐碎消息的收集（最多 3 条，旧的在前新的在后）
 *  3. assistant 文本附带
 *  4. 全部琐碎时返回 undefined（由调用方回退 cwd 目录名）
 */
import { describe, expect, it } from "vitest";

import {
  isTrivialUserSeed,
  recentContextSeed,
  type SeedEvent,
  type SeedSessionLike,
} from "../src/recall-seed.js";

function user(text: string): SeedEvent {
  return {
    type: "user/message",
    data: { content: [{ type: "text", text }] },
  };
}

function assistant(text: string): SeedEvent {
  return {
    type: "assistant/message",
    data: { message: { content: [{ type: "text", text }] } },
  };
}

function session(events: SeedEvent[]): SeedSessionLike {
  return { snapshotEvents: () => events };
}

describe("isTrivialUserSeed", () => {
  it("flags pure acknowledgements in Chinese and English", () => {
    for (const t of ["继续", "好的", "嗯", "收到", "ok", "OK!", "continue", "go ahead"]) {
      expect(isTrivialUserSeed(t), t).toBe(true);
    }
  });

  it("flags empty, punctuation-only and digit-only messages", () => {
    expect(isTrivialUserSeed("")).toBe(true);
    expect(isTrivialUserSeed("   ")).toBe(true);
    expect(isTrivialUserSeed("!!!???")).toBe(true);
    expect(isTrivialUserSeed("👍")).toBe(true);
    expect(isTrivialUserSeed("1")).toBe(true);
    expect(isTrivialUserSeed("23")).toBe(true);
  });

  it("keeps short but domain-bearing messages", () => {
    expect(isTrivialUserSeed("修复 bug")).toBe(false);
    expect(isTrivialUserSeed("开始下一轮实验")).toBe(false);
    expect(isTrivialUserSeed("继续修 BM25")).toBe(false);
  });
});

describe("recentContextSeed", () => {
  it("collects up to 3 non-trivial user messages, oldest first", () => {
    const seed = recentContextSeed(session([
      user("第一条：这个报错怎么处理"),
      user("继续"),
      user("第二条：接口契约定什么"),
      user("好的"),
      user("第三条：重试次数怎么定"),
      assistant("当前建议用指数退避。"),
    ]));
    expect(seed).toBeDefined();
    expect(seed).toContain("第一条");
    expect(seed).toContain("第二条");
    expect(seed).toContain("第三条");
    // 琐碎消息不进入种子
    expect(seed).not.toMatch(/^继续\n/);
    const lines = seed!.split("\n");
    expect(lines.indexOf(lines.find((l) => l.includes("第一条"))!))
      .toBeLessThan(lines.indexOf(lines.find((l) => l.includes("第三条"))!));
  });

  it("appends the latest assistant text for topic stability", () => {
    const seed = recentContextSeed(session([
      user("看看这个报错的调用链"),
      assistant("最可疑的是重试和超时两处。"),
    ]));
    expect(seed).toContain("报错的调用链");
    expect(seed).toContain("重试和超时");
  });

  it("returns undefined when every recent user message is trivial", () => {
    const seed = recentContextSeed(session([
      user("继续"),
      assistant("好的。"),
      user("ok"),
    ]));
    expect(seed).toBeUndefined();
  });

  it("skips non-text blocks and unknown events", () => {
    const seed = recentContextSeed(session([
      { type: "user/message", data: { content: [{ type: "image" }] } },
      { type: "tool/result" },
      user("正式问题：这个 flaky 用例怎么排除"),
    ]));
    expect(seed).toContain("flaky 用例");
  });
});
