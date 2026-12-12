/**
 * Evidence staleness — P0-2 修复（v0.2.2）。
 *
 * 证据门禁（evidence-gate.ts）只在 fact 入库时重验 sha256；此后工作区文件
 * 一旦被编辑/移动/删除，旧事实仍以「可信记忆」的身份被注入，且看起来和
 * 新鲜事实一模一样。本模块对事实的证据引用做磁盘复验，产出过期状态表；
 * 注入层与 evolution_search 据此标注或过滤。
 *
 * 状态语义：
 *  - fresh    全部 evidence refs 的 sha256 与磁盘一致
 *  - changed  文件可读但内容哈希不匹配（被编辑过）
 *  - missing  文件不可读/不存在/路径逃逸
 *  - unknown  无法定位工作区根（source 不是 `agent:<cwd>` 形式），不判定
 *
 * v0.4.1：
 *  - 区间判定：声明哈希命中「整文件」或「行区间」任一口径即 fresh。引用
 *    lines 1-3 的事实不会因为第 5 行被编辑而误标 STALE（假阳性修复）。
 *  - (path, mtimeMs, size) 记忆化：文件未变时只 stat 不读不哈希，全量
 *    复验从 O(F×R) 次 readFile 降为 O(F×R) 次 stat——这让 turn/end 周期
 *    刷新成为可能（P0-4：此前过期快照只在启动时重建）。
 *  - realpath(root) 提出 ref 循环（旧实现每个 ref 都重新解析一次根）。
 *
 * 工作区根解析：工具写入路径的 fact.source = `agent:${cwd}`（见 tools.ts
 * cwdOf 的使用），据此恢复该事实证据路径的基准目录。模型自定义 source 的
 * 事实保持 unknown（按原行为注入，不误伤）。
 */
import { realpath, stat } from "node:fs/promises";
import path from "node:path";

import { matchDeclaredHash, readEvidenceFile, type EvidenceFile } from "./evidence-hash.js";
import { safeRelativePath } from "./security.js";
import { describeSymbolRelocation } from "./symbols.js";
import type { EvidenceRef, EvolutionFact } from "./types.js";

export type StaleStatus = "fresh" | "changed" | "missing" | "unknown";

export interface StalenessEntry {
  factId: string;
  status: StaleStatus;
  /** 首个失效的 evidence ref（相对路径 + 原因）；fresh/unknown 时缺省。 */
  brokenRef?: { path: string; reason: string };
  checkedAt: string;
}

/** Minimal structural view of the store (avoids an import cycle). */
export interface FactLister {
  listFacts(options: { limit: number }): Promise<EvolutionFact[]>;
}

/** 从 fact.source 提取工作区根（`agent:<cwd>` 形式）。 */
export function workspaceRootOfFact(fact: EvolutionFact): string | undefined {
  const match = /^agent:(.+)$/.exec(fact.source ?? "");
  const root = match?.[1]?.trim();
  return root && root.length > 0 ? root : undefined;
}

interface HashMemoEntry {
  mtimeMs: number;
  size: number;
  fileSha256: string;
  text: string;
  lineCount: number;
}

/** 记忆化上限：超出即整体清空（防御异常膨胀，正常远小于此）。 */
const HASH_MEMO_CAP = 20_000;

/**
 * 单事实复验：任一 evidence ref 失效即返回该状态，全部通过为 fresh。
 * memo 可选（StalenessIndex 持有跨调用缓存）；传入时未变更文件只 stat。
 */
export async function computeFactStaleness(
  fact: EvolutionFact,
  memo?: Map<string, HashMemoEntry>,
  rootRealpathCache?: Map<string, string>,
): Promise<StalenessEntry> {
  const checkedAt = new Date().toISOString();
  const root = workspaceRootOfFact(fact);
  if (!root) return { factId: fact.factId, status: "unknown", checkedAt };

  let realRoot: string | undefined;
  if (rootRealpathCache) {
    realRoot = rootRealpathCache.get(root);
  }
  if (realRoot === undefined) {
    try {
      realRoot = await realpath(root);
    } catch {
      return {
        factId: fact.factId,
        status: "missing",
        brokenRef: { path: ".", reason: `workspace root unreadable: ${root}` },
        checkedAt,
      };
    }
    rootRealpathCache?.set(root, realRoot);
  }

  for (const ref of fact.evidenceRefs ?? []) {
    let safe: string;
    try {
      safe = safeRelativePath(ref.path);
    } catch (err) {
      return {
        factId: fact.factId,
        status: "missing",
        brokenRef: { path: ref.path, reason: (err as Error).message },
        checkedAt,
      };
    }
    const abs = path.join(root, safe);
    try {
      // 记忆化：mtimeMs + size 都没变 → 直接复用上次的文本与哈希。
      if (memo) {
        const cached = memo.get(abs);
        if (cached) {
          const st = await stat(abs);
          if (st.mtimeMs === cached.mtimeMs && st.size === cached.size) {
            const status = await enrichChanged(classify(ref, cached, safe), ref, cached.text, safe);
            if (status) return { factId: fact.factId, ...status, checkedAt };
            continue;
          }
        }
      }
      const file = await readEvidenceFile(root, safe);
      if (!file.absPath.startsWith(realRoot + path.sep)) {
        throw new Error("evidence path escapes workspace root");
      }
      if (memo) {
        const st = await stat(file.absPath);
        memo.set(file.absPath, {
          mtimeMs: st.mtimeMs,
          size: st.size,
          fileSha256: file.fileSha256,
          text: file.text,
          lineCount: file.lineCount,
        });
        if (memo.size > HASH_MEMO_CAP) memo.clear();
      }
      const status = await enrichChanged(classify(ref, file, safe), ref, file.text, safe);
      if (status) return { factId: fact.factId, ...status, checkedAt };
    } catch (err) {
      return {
        factId: fact.factId,
        status: "missing",
        brokenRef: { path: safe, reason: (err as Error).message },
        checkedAt,
      };
    }
  }
  return { factId: fact.factId, status: "fresh", checkedAt };
}

/**
 * 用（可能来自记忆化的）文件内容判定单条 ref。返回 null = 该 ref 仍新鲜，
 * 继续检查下一条；否则返回 changed/missing 状态。
 */
function classify(
  ref: EvidenceRef,
  file: Pick<EvidenceFile, "text" | "fileSha256" | "lineCount">,
  safe: string,
): { status: "changed" | "missing"; brokenRef: { path: string; reason: string } } | null {
  const { startLine, endLine } = ref;
  if (
    !Number.isInteger(startLine) ||
    !Number.isInteger(endLine) ||
    startLine < 1 ||
    startLine > endLine ||
    endLine > file.lineCount
  ) {
    // 区间本身已越界（文件被截短等）——按 changed 处理而不是 missing：
    // 文件还在，只是引用的区间不存在了。
    return {
      status: "changed",
      brokenRef: { path: safe, reason: "line range out of bounds" },
    };
  }
  if (matchDeclaredHash(ref.sha256 ?? "", file, startLine, endLine)) return null;
  return {
    status: "changed",
    brokenRef: { path: safe, reason: "sha256 mismatch" },
  };
}

/**
 * 哈希失配但符号仍可定位时，把「符号挪到哪了」写进 brokenRef.reason。
 * 这样既保留 changed 语义（内容确实变了，不自动放行），又让 reviewer/UI
 * 知道锚点只是被重构移动（v2.4 抗重构）。
 */
async function enrichChanged(
  status: { status: "changed" | "missing"; brokenRef: { path: string; reason: string } } | null,
  ref: EvidenceRef,
  text: string,
  safe: string,
): Promise<{ status: "changed" | "missing"; brokenRef: { path: string; reason: string } } | null> {
  if (!status || status.brokenRef.reason !== "sha256 mismatch" || !ref.symbol) return status;
  const moved = await describeSymbolRelocation(text, ref.symbol, safe, {
    startLine: ref.startLine,
    endLine: ref.endLine,
  });
  if (moved) status.brokenRef.reason = `sha256 mismatch; ${moved}`;
  return status;
}

/** 并发文件读分批执行，避免大库一次性打满文件描述符。 */
const STALENESS_CHUNK = 64;

async function computeAll(
  facts: EvolutionFact[],
  memo?: Map<string, HashMemoEntry>,
): Promise<StalenessEntry[]> {
  const entries: StalenessEntry[] = [];
  const rootCache = new Map<string, string>();
  for (let i = 0; i < facts.length; i += STALENESS_CHUNK) {
    const chunk = facts.slice(i, i + STALENESS_CHUNK);
    entries.push(...await Promise.all(chunk.map((f) => computeFactStaleness(f, memo, rootCache))));
  }
  return entries;
}

/**
 * 过期状态索引。注入 provider 是同步的，因此异步刷新、注入时同步读快照；
 * boot 完成前的第一轮注入按 unknown（= 原行为）处理。
 */
export class StalenessIndex {
  private entries = new Map<string, StalenessEntry>();
  /** (absPath → 内容/哈希) 记忆化：文件未变时刷新只花 stat 的代价。 */
  private hashMemo = new Map<string, HashMemoEntry>();

  get(factId: string): StalenessEntry | undefined {
    return this.entries.get(factId);
  }

  /** 未登记的 factId 返回 unknown（视为未验证，不标注）。 */
  statusOf(factId: string): StaleStatus {
    return this.entries.get(factId)?.status ?? "unknown";
  }

  /** 全量替换（启动/写入后的重建路径）。 */
  setAll(entries: StalenessEntry[]): void {
    this.entries = new Map(entries.map((e) => [e.factId, e]));
  }

  /**
   * 单条登记为 fresh（v0.3 增量路径）：写入时证据刚通过 G1 闸门验证
   * （sha256 与磁盘一致），无需再扫盘。替代写入后的全库 refreshFromStore。
   */
  markFresh(factId: string): void {
    this.entries.set(factId, {
      factId,
      status: "fresh",
      checkedAt: new Date().toISOString(),
    });
  }

  /**
   * 重建全部事实的过期状态（全库扫描）。v0.4.1 起带记忆化 + turn/end
   * 周期调用（见 index.ts）：文件未变时只 stat，长会话里保持快照新鲜
   * 不再是 O(全库) 的读+哈希。
   */
  async refreshFromStore(store: FactLister): Promise<void> {
    const facts = await store.listFacts({ limit: 0 });
    this.setAll(await computeAll(facts, this.hashMemo));
  }

  /**
   * 只刷新工作区根等于 rootDir 的事实（evolution_search 的当前工作区路径）。
   * 增量合并，不动其他工作区的条目；返回刷新的事实数。
   */
  async refreshWorkspace(store: FactLister, rootDir: string): Promise<number> {
    const facts = await store.listFacts({ limit: 0 });
    const scoped = facts.filter((f) => workspaceRootOfFact(f) === rootDir);
    for (const entry of await computeAll(scoped, this.hashMemo)) {
      this.entries.set(entry.factId, entry);
    }
    return scoped.length;
  }
}

/**
 * v0.4 · skill 证据传导：skill 的过期状态 = 其源事实中最坏的状态。
 *
 * facts 有 staleness 复验，但 skill 不走证据门禁——源事实被编辑/删除后
 * skill 仍以「可信策略」的身份注入。本函数把 fact 层状态传导到 skill 层：
 * 任一源事实 changed/missing → 该状态；全部 fresh/unknown → undefined
 * （不标注，与单事实的 unknown 语义一致：不误伤）。
 */
export function skillStalenessStatus(
  sourceFactIds: readonly string[],
  statusOf: (factId: string) => StaleStatus,
): StaleStatus | undefined {
  let worst: StaleStatus | undefined;
  for (const factId of sourceFactIds ?? []) {
    const status = statusOf(factId);
    if (status === "missing") return "missing";
    if (status === "changed") worst = "changed";
  }
  return worst;
}
