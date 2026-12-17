/**
 * VectorIndex（v2.4.2 跨进程文件锁加固）。
 */
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { cosineSimilarity, type Embedder } from "./embedder.js";
import { withFileLock } from "./file-lock.js";

export interface VectorSearchHit { id: string; score: number; }
interface PersistedShape { vectors: Record<string, number[]>; hashes: Record<string, string>; }

export class VectorIndex {
  private vectors = new Map<string, number[]>();
  private hashes = new Map<string, string>();
  private embedder: Embedder | undefined;
  private persistChain: Promise<void> = Promise.resolve();

  setEmbedder(embedder: Embedder | undefined): void { this.embedder = embedder; }
  get ready(): boolean { return this.embedder !== undefined && this.vectors.size > 0; }
  has(id: string): boolean { return this.vectors.has(id); }

  async embedDoc(id: string, text: string, contentSha256: string): Promise<void> {
    if (!this.embedder) return;
    if (this.hashes.get(id) === contentSha256 && this.vectors.has(id)) return;
    const vec = await this.embedder.embed(text);
    this.vectors.set(id, vec);
    this.hashes.set(id, contentSha256);
  }

  remove(id: string): void {
    this.vectors.delete(id);
    this.hashes.delete(id);
  }

  searchWithVector(queryVector: number[], limit = 20): VectorSearchHit[] {
    const hits: VectorSearchHit[] = [];
    for (const [id, vec] of this.vectors) hits.push({ id, score: cosineSimilarity(queryVector, vec) });
    return hits.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  async search(query: string, limit = 20): Promise<VectorSearchHit[] | null> {
    if (!this.embedder) return null;
    return this.searchWithVector(await this.embedder.embed(query), limit);
  }

  persist(dir: string): Promise<void> {
    const next = this.persistChain.then(() => this.persistNow(dir));
    this.persistChain = next.catch(() => undefined);
    return next;
  }

  private async persistNow(dir: string): Promise<void> {
    if (!this.embedder) return;
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, "vectors.json");
    await withFileLock(`${file}.lock`, async () => {
      const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
      try {
        const shape: PersistedShape = { vectors: Object.fromEntries(this.vectors), hashes: Object.fromEntries(this.hashes) };
        await writeFile(tmp, JSON.stringify(shape), "utf8");
        await rename(tmp, file);
      } catch (err) {
        await rm(tmp, { force: true }).catch(() => undefined);
        throw err;
      }
    });
  }

  async load(dir: string): Promise<void> {
    const file = path.join(dir, "vectors.json");
    let raw: string;
    try { raw = await readFile(file, "utf8"); } catch { return; }
    try {
      const parsed = JSON.parse(raw) as PersistedShape;
      if (typeof parsed !== "object" || parsed === null || typeof parsed.vectors !== "object" || parsed.vectors === null) {
        throw new Error("unexpected shape");
      }
      this.vectors = new Map(Object.entries(parsed.vectors));
      this.hashes = new Map(Object.entries(parsed.hashes ?? {}));
    } catch (err) {
      const backup = `${file}.corrupt-${Date.now()}`;
      await rename(file, backup).catch(() => undefined);
      // eslint-disable-next-line no-console
      console.warn(`[self-evolution] vectors.json corrupted (backed up to ${backup}); re-embedding: ${(err as Error).message}`);
    }
  }
}
