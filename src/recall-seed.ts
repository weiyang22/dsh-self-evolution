/**
 * Recall seed — P0-1 修复（v0.2.2）。
 *
 * 旧实现只取最近一条 user 消息 + 最近一条 assistant 文本。当用户发短指令
 * （「继续」「好的」「再跑一次」）时，种子没有任何领域词，BM25 只能退化
 * 为按 cwd 目录名猜测，注入块基本失效。
 *
 * 修复策略：
 *  1. 收集最近最多 3 条「非琐碎」user 消息，每条取末尾 500 字符；
 *  2. 仍然附带最近一条 assistant 文本（末尾 500 字符）稳定主题；
 *  3. 整体裁剪到 1500 字符，避免长粘贴淹没种子。
 *
 * 琐碎判定见 {@link isTrivialUserSeed}：纯附和、纯推进、纯标点/表情、
 * 纯数字选项（如单独回复「1」）都不携带可检索的领域信息。
 * 注意：过滤只影响召回种子，消息本身仍完整保留在会话历史里。
 */

export interface SeedTextBlock {
  type: string;
  text?: string;
}

export interface SeedUserEvent {
  type: "user/message";
  data: { content: SeedTextBlock[] };
}

export interface SeedAssistantEvent {
  type: "assistant/message";
  data: { message: { content: SeedTextBlock[] } };
}

export type SeedEvent =
  | SeedUserEvent
  | SeedAssistantEvent
  | { type: string };

/** Structural stand-in for the DSH Session (avoids importing the harness). */
export interface SeedSessionLike {
  snapshotEvents(): readonly SeedEvent[];
}

const USER_SEED_MESSAGES = 3;
const USER_SEED_CHARS = 500;
const ASSISTANT_SEED_CHARS = 500;
const SEED_TOTAL_CHARS = 1500;

/** 纯附和/推进类短语（小写）。单独出现时不携带可检索的领域词。 */
const TRIVIAL_USER_SEED = new Set([
  // English
  "continue", "next", "ok", "okay", "yes", "no", "y", "n", "go", "go on",
  "go ahead", "done", "fine", "good", "great", "sure", "thanks", "thank you",
  "ty", "hmm", "wait", "stop", "skip", "retry", "again", "more", "keep going",
  "carry on", "proceed", "confirm", "confirmed", "approved", "lgtm", "sgtm",
  "ack", "roger", "will do", "later", "todo", "tbd", "n/a", "na",
  // Chinese
  "继续", "接着来", "接着干", "继续吧", "继续干", "好的", "好吧", "好",
  "好滴", "嗯", "嗯嗯", "哦", "哦哦", "噢", "是", "是的", "对", "对的",
  "行", "行吧", "可以", "可以呀", "收到", "明白", "明白了", "了解",
  "知道了", "懂了", "谢谢", "谢了", "辛苦了", "麻烦了", "再看看", "看看",
  "试试", "试一下", "开始吧", "开始", "干吧", "做吧", "就这么办", "同意",
  "没问题", "搞起", "冲", "来吧", "别停", "接着来吧", "一样", "同样",
]);

/**
 * 该 user 消息是否不适合作为召回种子：空文本、纯标点/表情、纯数字选项、
 * 或命中附和/推进短语表。只做词面判断，不做语义判断。
 */
export function isTrivialUserSeed(text: string): boolean {
  const t = text.trim().toLowerCase().replace(/[!!。.,，、~～?？\s]+$/g, "");
  if (t.length === 0) return true;
  // 纯标点 / 纯 emoji：没有任何字母数字
  if (!/[\p{L}\p{N}]/u.test(t)) return true;
  // 单独回复的选项序号（「1」「23」）
  if (/^\d{1,3}$/.test(t)) return true;
  return TRIVIAL_USER_SEED.has(t);
}

function textOf(blocks: SeedTextBlock[] | undefined): string {
  return (blocks ?? [])
    .filter((block): block is { type: "text"; text: string } =>
      block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

/**
 * 收集召回种子：最近最多 {@link USER_SEED_MESSAGES} 条非琐碎 user 消息
 * （旧的在前、新的在后）+ 最近一条 assistant 文本。全部为空时返回
 * undefined，由调用方回退到 cwd 目录名。
 */
export function recentContextSeed(session: SeedSessionLike): string | undefined {
  const events = session.snapshotEvents();
  const userTexts: string[] = [];
  let assistantText = "";
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!event) continue;
    if (event.type === "user/message" && userTexts.length < USER_SEED_MESSAGES) {
      const text = textOf((event as SeedUserEvent).data?.content);
      if (text.length > 0 && !isTrivialUserSeed(text)) {
        userTexts.push(text.slice(-USER_SEED_CHARS));
      }
    } else if (event.type === "assistant/message" && assistantText === "") {
      const text = textOf((event as SeedAssistantEvent).data?.message?.content)
        .slice(-ASSISTANT_SEED_CHARS);
      // assistant 侧同样过滤琐碎文本（「好的。」），否则全琐碎会话的种子
      // 只剩噪声词；真正有内容的短陈述（如「已修复，改动在 x.py:120」）保留。
      if (text.length > 0 && !isTrivialUserSeed(text)) assistantText = text;
    }
    if (userTexts.length >= USER_SEED_MESSAGES && assistantText !== "") break;
  }
  const seed = [...userTexts.reverse(), assistantText]
    .filter((s) => s.length > 0)
    .join("\n");
  const trimmed = seed.slice(-SEED_TOTAL_CHARS).trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
