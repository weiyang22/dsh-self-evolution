/**
 * VectorIndex（v0.3 混合召回）— 文档向量存取 + 余弦检索。
 *
 * 与 `Recall`（BM25，同步）并行使用：Recall 负责词面候选，VectorIndex
 * 负责语义候选；混合分数在注入层合并（见 index.ts 的 vectorBoost）。
 *
 * 关键约束：注入层（buildMemorySection）是**同步**的，而 query 向量化是
 * 异步的。因此 query 的向量在 turn/end 后台预计算并缓存 top-K 命中，
 * 注入层同步读取缓存——向量召回有一轮延迟，对记忆召回可接受。
 *
 * 向量持久化到 `<storageRoot>/vectors.json`，重启免重算（文档内容变化
 * 由调用方按 contentHash 判重后重嵌）。
 */
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";

import { cosineSimilarity, type Embedder } from "./embedder.js";

export interface VectorSearchHit {
  id: string;
  score: number;
}

interface PersistedShape {
  /** id → 向量。 */
  vectors: Record<string, number[]>;
  /** id → 嵌入时的内容 sha256（内容变了才重嵌）。 */
  hashes: Record<string, string>;
}

export class VectorIndex {
  private vectors = new Map<string, number[]>();
  private hashes = new Map<string, string>();
  private embedder: Embedder | undefined;

  setEmbedder(embedder: Embedder | undefined): void {
    this.embedder = embedder;
  }

  get ready(): boolean {
    return this.embedder !== undefined && this.vectors.size > 0;
  }

  /** 是否已有该 id 的向量。 */
  has(id: string): boolean {
    return this.vectors.has(id);
  }

  /**
   * 嵌入并存储（内容 sha256 判重：同内容不重嵌）。embedder 未配置时
   * 静默跳过（混合召回关闭）。
   */
  async embedDoc(id: string, text: string, contentSha256: string): Promise<void> {
    if (!this.embedder) return;
    if (this.hashes.get(id) === contentSha256 && this.vectors.has(id)) return;
    const vec = await this.embedder.embed(text);
    this.vectors.set(id, vec);
    this.hashes.set(id, contentSha256);
  }

  /** 移除单个文档的向量（事实被 forget / skill 被淘汰时）。 */
  remove(id: string): void {
    this.vectors.delete(id);
    this.hashes.delete(id);
  }

  /**
   * 用**预计算**的 query 向量做余弦 top-K。query 向量由调用方在后台嵌入
   * 后传入（本方法纯同步读内存，供注入层调用）。
   */
  searchWithVector(queryVector: number[], limit = 20): VectorSearchHit[] {
    const hits: VectorSearchHit[] = [];
    for (const [id, vec] of this.vectors) {
      hits.push({ id, score: cosineSimilarity(queryVector, vec) });
    }
    return hits
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  /** 异步嵌入 query 并检索（后台路径用）。 */
  async search(query: string, limit = 20): Promise<VectorSearchHit[] | null> {
    if (!this.embedder) return null;
    const qv = await this.embedder.embed(query);
    return this.searchWithVector(qv, limit);
  }

  /**
   * 持久化到 `<dir>/vectors.json`（原子写 + 实例内串行化 + 失败清理 tmp）。
   * 串行化：并发 persist（写入触发 + boot 触发）会用同一 tmp 互相截断。
   */
  persist(dir: string): Promise<void> {
    const next = this.persistChain.then(() => this.persistNow(dir));
    // 链上存「永不 reject」的版本：一次失败不卡后续持久化。
    this.persistChain = next.catch(() => undefined);
    return next;
  }

  private persistChain: Promise<void> = Promise.resolve();

  private async persistNow(dir: string): Promise<void> {
    if (!this.embedder) return;
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, "vectors.json");
    const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
    try {
      const shape: PersistedShape = {
        vectors: Object.fromEntries(this.vectors),
        hashes: Object.fromEntries(this.hashes),
      };
      await writeFile(tmp, JSON.stringify(shape), "utf8");
      await rename(tmp, file);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  /** 从 `<dir>/vectors.json` 加载。损坏 → 备份留证 + 告警（不静默清空）。 */
  async load(dir: string): Promise<void> {
    const file = path.join(dir, "vectors.json");
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch {
      return; // 首次启动：文件不存在是正常路径
    }
    try {
      const parsed = JSON.parse(raw) as PersistedShape;
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        typeof parsed.vectors !== "object" ||
        parsed.vectors === null
      ) {
        throw new Error("unexpected shape");
      }
      this.vectors = new Map(Object.entries(parsed.vectors));
      this.hashes = new Map(Object.entries(parsed.hashes ?? {}));
    } catch (err) {
      // 损坏 → 备份留证 + 告警。静默清空会让全量重嵌的 API 成本与召回
      // 退化完全无人知晓。
      const backup = `${file}.corrupt-${Date.now()}`;
      await rename(file, backup).catch(() => undefined);
      // eslint-disable-next-line no-console
      console.warn(
        `[self-evolution] vectors.json corrupted (backed up to ${backup}); re-embedding: ${(err as Error).message}`,
      );
    }
  }
}
