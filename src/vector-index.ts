/**
 * VectorIndex（v2.7.0：工作区作用域隔离 + Float32 二进制紧凑持久化 + 跨进程文件锁）。
 *
 * 相比 v2.6.0：
 * 1. 按 `experimentId` 记录向量归属，检索时支持按工作区过滤，防止多项目共用
 *    storageRoot 时跨项目高相似向量挤占当前工作区 top-K 召回槽位；
 * 2. 持久化升级为 `vectors.f32.bin`（Float32Array 连续二进制缓冲）+ `vectors.json`
 *    v2 元数据清单（仅存 id/hash/experimentId/offset/dim），体积缩减 ~4x，消除大 JSON 序列化瓶颈；
 * 3. `load()` 保持对历史 v1 `vectors.json`（float64 数组格式）的无缝读取与自动迁移。
 */
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { cosineSimilarity, type Embedder } from "./embedder.js";
import { withFileLock } from "./file-lock.js";

export interface VectorSearchHit {
  id: string;
  score: number;
}

interface LegacyPersistedShape {
  vectors: Record<string, number[]>;
  hashes: Record<string, string>;
  scopes?: Record<string, string>;
}

interface BinaryMetaEntry {
  id: string;
  hash: string;
  scope?: string;
  offset: number;
  dim: number;
}

interface BinaryMetaShape {
  version: 2;
  binaryFile: string;
  entries: BinaryMetaEntry[];
}

export class VectorIndex {
  private vectors = new Map<string, Float32Array>();
  private hashes = new Map<string, string>();
  private scopes = new Map<string, string>();
  private embedder: Embedder | undefined;
  private persistChain: Promise<void> = Promise.resolve();

  setEmbedder(embedder: Embedder | undefined): void {
    this.embedder = embedder;
  }

  get ready(): boolean {
    return this.embedder !== undefined && this.vectors.size > 0;
  }

  has(id: string): boolean {
    return this.vectors.has(id);
  }

  get size(): number {
    return this.vectors.size;
  }

  async embedDoc(
    id: string,
    text: string,
    contentSha256: string,
    experimentId?: string,
  ): Promise<void> {
    if (!this.embedder) return;
    if (this.hashes.get(id) === contentSha256 && this.vectors.has(id)) {
      if (experimentId && !this.scopes.has(id)) {
        this.scopes.set(id, experimentId);
      }
      return;
    }
    const vec = await this.embedder.embed(text);
    this.vectors.set(id, Float32Array.from(vec));
    this.hashes.set(id, contentSha256);
    if (experimentId) {
      this.scopes.set(id, experimentId);
    }
  }

  remove(id: string): void {
    this.vectors.delete(id);
    this.hashes.delete(id);
    this.scopes.delete(id);
  }

  /**
   * 向量余弦召回：当指定 `experimentId` 时，仅匹配同工作区或未标注作用域的历史条目，
   * 防止多工作区共享存储时跨项目向量挤占当前工作区的 top-K 召回槽位。
   */
  searchWithVector(
    queryVector: number[] | Float32Array,
    limit = 20,
    experimentId?: string,
  ): VectorSearchHit[] {
    const q = Array.isArray(queryVector) ? queryVector : Array.from(queryVector);
    const hits: VectorSearchHit[] = [];
    for (const [id, vec] of this.vectors) {
      if (experimentId) {
        const docScope = this.scopes.get(id);
        if (docScope && docScope !== experimentId) continue;
      }
      hits.push({ id, score: cosineSimilarity(q, Array.from(vec)) });
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  async search(
    query: string,
    limit = 20,
    experimentId?: string,
  ): Promise<VectorSearchHit[] | null> {
    if (!this.embedder) return null;
    return this.searchWithVector(await this.embedder.embed(query), limit, experimentId);
  }

  persist(dir: string): Promise<void> {
    const next = this.persistChain.then(() => this.persistNow(dir));
    this.persistChain = next.catch(() => undefined);
    return next;
  }

  private async persistNow(dir: string): Promise<void> {
    if (!this.embedder) return;
    await mkdir(dir, { recursive: true });
    const manifestFile = path.join(dir, "vectors.json");
    const binName = "vectors.f32.bin";
    const binFile = path.join(dir, binName);
    const lockFile = path.join(dir, "vectors.json.lock");
    await withFileLock(lockFile, async () => {
      const entries: BinaryMetaEntry[] = [];
      let totalFloats = 0;
      for (const [id, vec] of this.vectors) {
        entries.push({
          id,
          hash: this.hashes.get(id) ?? "",
          ...(this.scopes.has(id) ? { scope: this.scopes.get(id) } : {}),
          offset: totalFloats,
          dim: vec.length,
        });
        totalFloats += vec.length;
      }
      const packed = new Float32Array(totalFloats);
      for (const e of entries) {
        const vec = this.vectors.get(e.id);
        if (vec) packed.set(vec, e.offset);
      }
      const suffix = `.tmp-${process.pid}-${randomUUID()}`;
      const tmpBin = `${binFile}${suffix}`;
      const tmpManifest = `${manifestFile}${suffix}`;
      try {
        await writeFile(tmpBin, Buffer.from(packed.buffer, packed.byteOffset, packed.byteLength));
        const meta: BinaryMetaShape = { version: 2, binaryFile: binName, entries };
        await writeFile(tmpManifest, JSON.stringify(meta), "utf8");
        await rename(tmpBin, binFile);
        await rename(tmpManifest, manifestFile);
      } catch (err) {
        await rm(tmpBin, { force: true }).catch(() => undefined);
        await rm(tmpManifest, { force: true }).catch(() => undefined);
        throw err;
      }
    });
  }

  async load(dir: string): Promise<void> {
    const manifestFile = path.join(dir, "vectors.json");
    let raw: string;
    try {
      raw = await readFile(manifestFile, "utf8");
    } catch {
      return;
    }
    try {
      const parsed = JSON.parse(raw) as Partial<BinaryMetaShape & LegacyPersistedShape>;
      if (typeof parsed !== "object" || parsed === null) {
        throw new Error("unexpected shape");
      }

      // v2.7.0 紧凑二进制格式：vectors.json 清单 + vectors.f32.bin
      if (
        parsed.version === 2 &&
        typeof parsed.binaryFile === "string" &&
        Array.isArray(parsed.entries)
      ) {
        const binFile = path.join(dir, path.basename(parsed.binaryFile));
        const rawBin = await readFile(binFile);
        const floatView = new Float32Array(
          rawBin.buffer,
          rawBin.byteOffset,
          Math.floor(rawBin.byteLength / 4),
        );
        const nextVecs = new Map<string, Float32Array>();
        const nextHashes = new Map<string, string>();
        const nextScopes = new Map<string, string>();
        for (const e of parsed.entries) {
          if (e.offset < 0 || e.dim <= 0 || e.offset + e.dim > floatView.length) continue;
          nextVecs.set(e.id, floatView.slice(e.offset, e.offset + e.dim));
          if (e.hash) nextHashes.set(e.id, e.hash);
          if (e.scope) nextScopes.set(e.id, e.scope);
        }
        this.vectors = nextVecs;
        this.hashes = nextHashes;
        this.scopes = nextScopes;
        return;
      }

      // 兼容历史 v1 vectors.json（float64 数组格式）
      if (typeof parsed.vectors !== "object" || parsed.vectors === null) {
        throw new Error("unexpected shape");
      }
      this.vectors = new Map(
        Object.entries(parsed.vectors).map(([k, v]) => [k, Float32Array.from(v)]),
      );
      this.hashes = new Map(Object.entries(parsed.hashes ?? {}));
      this.scopes = new Map(Object.entries(parsed.scopes ?? {}));
    } catch (err) {
      const backup = `${manifestFile}.corrupt-${Date.now()}`;
      await rename(manifestFile, backup).catch(() => undefined);
      // eslint-disable-next-line no-console
      console.warn(
        `[self-evolution] vectors.json corrupted (backed up to ${backup}); re-embedding: ${(err as Error).message}`,
      );
    }
  }
}
