/**
 * Embedder 接口（v0.3 混合召回）。
 *
 * 设计原则：插件默认**零网络依赖**（纯 BM25）。混合召回是可选能力——
 * 用户配置一个 OpenAI 兼容的 embeddings 端点后启用，未配置时完全回退
 * BM25，不引入任何强制依赖。
 *
 * 接口刻意最小：只需要 `embed(text) → number[]`。任何能产出向量的服务
 * （OpenAI / 本地推理服务 / 自建网关）都可以适配。
 */

export interface EmbedderConfig {
  /** OpenAI 兼容端点根（如 `https://api.openai.com/v1`）。 */
  baseUrl: string;
  /** Bearer token；本地服务可为空串。 */
  apiKey: string;
  /** embedding 模型名（如 `text-embedding-3-small`）。 */
  model: string;
  /** 单次请求超时（ms）。默认 30_000。 */
  timeoutMs?: number;
}

export interface Embedder {
  embed(text: string): Promise<number[]>;
}

/**
 * OpenAI 兼容 embeddings 客户端（原生 fetch，零 SDK 依赖）。
 * POST {baseUrl}/embeddings  body: { model, input }
 * 响应: { data: [{ embedding: number[] }] }
 */
export class OpenAICompatibleEmbedder implements Embedder {
  private readonly cfg: Required<EmbedderConfig>;

  constructor(cfg: EmbedderConfig) {
    this.cfg = {
      timeoutMs: 30_000,
      ...cfg,
    };
  }

  async embed(text: string): Promise<number[]> {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error(`embedder timeout after ${this.cfg.timeoutMs}ms`)),
      this.cfg.timeoutMs,
    );
    try {
      const res = await fetch(`${this.cfg.baseUrl.replace(/\/$/, "")}/embeddings`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.cfg.apiKey ? { authorization: `Bearer ${this.cfg.apiKey}` } : {}),
        },
        body: JSON.stringify({ model: this.cfg.model, input: text }),
        signal: controller.signal,
      });
      if (!res.ok) {
        // 错误体截断：代理返回大 HTML 会撑爆日志。
        const body = (await res.text()).slice(0, 500);
        throw new Error(`embedder HTTP ${res.status}: ${body}`);
      }
      const json = (await res.json()) as {
        data?: Array<{ embedding?: number[] }>;
      };
      const embedding = json.data?.[0]?.embedding;
      if (!Array.isArray(embedding) || embedding.length === 0) {
        throw new Error("embedder returned no embedding");
      }
      return embedding;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** 余弦相似度（向量长度不一致时按短边截断，返回 0）。 */
export function cosineSimilarity(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i += 1) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}
