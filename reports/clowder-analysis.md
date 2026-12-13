# Clowder AI 核心实现技术分析报告 — Memory 管理与沙箱隔离

> 面向工程借鉴的分析。目标读者：dsh-self-evolution（DSH 自演化插件）的设计者。
> 仓库：zts212653/clowder-ai（cat-cafe），多 agent 协作系统 monorepo。
> 所有行号相对于仓库根，基于本次只读分析时的工作区副本。

---

## 0. 方法论与文档分层

clowder-ai 的一个显著特点是**文档即架构资产**：`docs/decisions/`（ADR）、`docs/architecture/`（架构视图）、`docs/features/`（feature spec）三层文档与 `packages/api/src/domains/memory/`（约 300 个文件）的代码并行演化。但文档有明确的"真相层级"声明：

- `docs/architecture/memory-system-overview.md:6` 标注 `truth_mode: mixed`，并在 :33-35 明确"运行数字是 as_of 快照，不能从本文的旧快照推断现状"。
- `docs/architecture/retrieval-pipeline-deep-dive.md:20` 声明"代码与 feature truth 优先于本文快照"。

本报告严格区分**设计文档中的描述**（标 📄）与**代码中的实际实现**（标 💻），并在第 4 节集中列出两者的偏差。

---

## 1. Memory 管理

### 1.1 持久化结构：SQLite 单文件索引 + git 文档真相源

📄 ADR-020（`docs/decisions/020-f102-memory-system-architecture.md:79-96`）定义了存储分层：

- `evidence_docs`（结构化元数据 + FTS5 全文索引）、`evidence_fts`（FTS5 虚拟表）、`evidence_vectors`（vec0 虚拟表，dim=768）、`evidence_passages`（消息级粒度）、`edges`（实体关系图）、`summary_segments`（append-only ledger）、`summary_state`（水位线 + carry_over）、`embedding_meta`（模型版本锚）、`schema_version`（迁移版本）。
- **真相源三层**：索引（evidence.sqlite）= 编译产物，gitignore + 可重建；工作流状态（docs/markers/*.yaml）= git-tracked durable store；知识真相源 = docs/*.md 文件。

💻 代码验证（`packages/api/src/domains/memory/schema.ts:15-27`）：

```sql
CREATE VIRTUAL TABLE IF NOT EXISTS evidence_fts USING fts5(
  title, summary, keywords,
  content=evidence_docs, content_rowid=rowid
);
-- PRAGMA_SETUP:
PRAGMA journal_mode = WAL;
PRAGMA journal_size_limit = 67108864;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
```

要点：FTS5 用 **external-content 表**（`content=evidence_docs`），全文索引不复制正文，靠触发器同步（`schema.ts:69-80` 的 `evidence_docs_ai/ad/au` 三个触发器）。当前 schema 版本 V74（`schema.ts:84`），有完整的版本化迁移机制。

**借鉴点**：把"可重建的索引"与"git 管理的真相源"严格分离，索引丢了可以 rebuild，真相永远在 git 里。dsh-self-evolution 的 evidence-gated fact 如果落在 SQLite，应明确它是索引还是真相。

### 1.2 召回算法：14 层管线（三路召回 → RRF 融合 → 多信号重排）

📄 `docs/architecture/retrieval-pipeline-deep-dive.md:54-108` 完整描述了 14 层：Entity Registry 别名解析 → BM25(FTS5) → Progressive Relaxation → Lexical Backfill → Vector NN → RRF(k=60) → CJK NN 加权 → Authority Boost → Consumption Rerank → Recency Decay → Constitutional Immunity → MMR 去重 → Semantic Ordering → Entity Match + DrillDown。

💻 核心代码验证：

**(a) 统一入口与候选池预算**（`SqliteEvidenceStore.ts:527-529`）：

```typescript
const limit = options?.limit ?? 10;
// P2 fix (砚砚): hybrid needs a wider BM25 candidate pool for meaningful RRF
const bm25Pool = options?.mode === 'hybrid' ? Math.min(Math.max(limit * 4, 20), 100) : limit;
```

**(b) 精确锚点快速路径**（`SqliteEvidenceStore.ts:554-560`）——FTS5 unicode61 分词器会把 `F042` 切成 `F`+`042`，所以锚点形状的查询先做精确查找：

```typescript
// ── Exact-anchor bypass ──────────────────────────────────────────
// FTS5 unicode61 tokenizer splits "F042" → "F"+"042" and "ADR-005" → "ADR"+"005".
// For anchor-shaped queries, do a direct lookup so precision isn't lost.
let anchorSql = 'SELECT * FROM evidence_docs WHERE anchor = ? COLLATE NOCASE';
```

**(c) 渐进式放松**（`fts-query-builder.ts:30-40` + `:62-86`）——针对"长查询在 AND-all 下 75% 空结果"的硬修。强 token（实体标识 F042/ADR-005、CJK token、≥4 字符）必须匹配，弱 token 可选：

```typescript
function isStrongToken(token: string): boolean {
  if (/^(?:F|ADR|LL|KD|TD|AC|HW)-?\d+[a-zA-Z]?$/i.test(token)) return true;
  if (/^Phase[A-Z]$/i.test(token)) return true;
  if (/[一-鿿㐀-䶿]/.test(token)) return true;   // CJK
  if (token.length >= 4) return true;
  return false;
}
// L1: AND-all → L2: strong AND (weak1 OR weak2) → L3: OR-all
```

调用侧逐级尝试，第一个非空结果即停（`SqliteEvidenceStore.ts:689-690`：`if (rows.length > 0) break;`）。

**(d) Hybrid RRF 融合 + CJK 加权**（`SqliteEvidenceStore.ts:1646-1662`）：

```typescript
// RRF fusion: score = Σ 1/(k + rank_i), k=60
const RRF_K = 60;
const scores = new Map<string, number>();
// DF-8: boost NN weight for CJK queries (BM25 has poor CJK recall)
const nnWeight = hasCJKCharacters(query) ? CJK_NN_WEIGHT : 1.0;
for (let i = 0; i < lexicalResults.length; i++) {
  scores.set(anchor, (scores.get(anchor) ?? 0) + 1 / (RRF_K + i));
}
for (let i = 0; i < nnResults.length; i++) {
  scores.set(anchor, (scores.get(anchor) ?? 0) + nnWeight / (RRF_K + i));
}
```

CJK 检测用 Unicode script 正则（`SqliteEvidenceStore.ts:54-56`：`/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u`），中文查询时 NN 路投票权 ×1.5，弥补 FTS5 中文分词短板。

**(e) 三模式独立 + fail-open 降级**（`SqliteEvidenceStore.ts:835-848`）：

```typescript
if (searchMode === 'semantic') {
  const embeddingAvailable = await this.isEmbeddingAvailable(options);
  if (!embeddingAvailable) {
    return {
      items: ...lexicalResults...,
      meta: { degraded: true, degradeReason: 'passage_embedding_unavailable', effectiveMode: 'lexical' },
    };
  }
```

semantic/hybrid 在 embedding 不可用时**显式降级**到 lexical 并在 meta 里标记 `degraded/effectiveMode`——不静默假装语义搜索成功。这是"消费合同诚实"原则的体现（📄 retrieval-pipeline-deep-dive.md:597-608）。

**(f) 权威度提升（F163）**（`SqliteEvidenceStore.ts:2377-2411`）：

```typescript
const AUTHORITY_WEIGHTS: Record<F163Authority, number> = {
  constitutional: 1.3, validated: 1.2, candidate: 1.1, observed: 1.0,
};
function applyAuthorityBoost(results: EvidenceItem[], query = ''): void {
  const flags = freezeFlags();
  if (flags.authorityBoost === 'off' || results.length < 2) return;
  if (findExactLexicalProtectedAnchors(results, query).size > 0) return; // 精确命中不重排
  const K = 60;
  const scored = results.map((item, i) => ({
    item, score: (1 / (i + K)) * AUTHORITY_WEIGHTS[...],
  }));
  // shadow 模式：计算但不重排，用于 A/B 对比
}
```

设计亮点：`off/shadow/on` 三态 flag，shadow 模式先观测不生效；精确锚点命中豁免重排（用户搜 F042 精确命中时权威度不能把它挤掉）。

**(g) 贝叶斯消费先验 + 四分支免疫**（`consumption-prior.ts:23-77`）——用猫的真实阅读行为（搜到后是否真的 Read）学习排序：

```typescript
const ALPHA_0 = 2;   // 先验"被消费"次数
const BETA_0 = 8;    // 先验"未被消费"次数
const GRACE_PERIOD_MS = 14 * 86_400_000;  // 冷启动保护 14 天
const KIND_HALF_LIVES = { adr: null, lesson: null, canon: null,  // null = 永不衰减
  feature: 90, decision: 90, plan: 45, discussion: 21, thread: 14, ... };

const shrunkCtr = (input.consumedCount30d + ALPHA_0) / (input.exposureCount30d + ALPHA_0 + BETA_0);
// 四分支：constitutional 只升不降 / cold-start 不参与 / low-sample 只升不降 / full 可升可降
if (isConstitutional) return { ..., prior: Math.max(0, rawLift), branch: 'constitutional' };
if (!isColdStartExempt && Date.now() - input.firstIndexedAt < GRACE_PERIOD_MS)
  return { ..., prior: 0, branch: 'cold-start' };
if (input.exposureCount30d < 20) return { ..., prior: Math.max(0, rawLift), branch: 'low-sample' };
```

**(h) MMR 去重**（`mmr.ts:10-32`）：`MMR(d) = λ×relevance - (1-λ)×max_sim(d, selected)`，λ=0.7，相似度用关键词 Jaccard；候选 < 3×limit 时不去重。

### 1.3 写入路径：三道门禁

写入不是直接 INSERT，而是**三道门禁串行**：

**门禁 1：单写者队列**（`evidence-write-queue.ts:8-24`）——所有 evidence.sqlite 变更经一个 FIFO promise 链串行化（evidence.sqlite 是单写者 WAL 库）：

```typescript
export class EvidenceWriteQueue {
  private tail: Promise<void> = Promise.resolve();
  enqueue<T>(fn: () => T | Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.tail = this.tail.then(async () => {
        try { await yieldToIo(); resolve(await fn()); }
        catch (e) { reject(e); }
      });
    });
  }
}
```

**门禁 2：写时校验**（`SqliteEvidenceStore.ts:1699-1758`）——进队后依次做：写时矛盾检测（TF-IDF 词法重叠 > 0.3 即标 `contradicts`，`f163-contradiction-detector.ts:52-77`）→ 级联压缩防护（摘要的 sourceIds 若本身是摘要则抛错，`:1733-1747`）→ `canWrite()` 在队列内二次复查（异步检测期间权限可能已变化）：

```typescript
// Recheck projections after asynchronous detection, inside the writer queue.
if (canWrite && !canWrite()) return;
writeEvidenceItems(db, items);
```

**门禁 3：upsert 保留用户标注**（`write-evidence-items.ts:17-51`）——F152 Phase C 修复：`ON CONFLICT(anchor) DO UPDATE` 而非 DELETE+INSERT，保留 `first_indexed_at`（`:49`：`first_indexed_at = evidence_docs.first_indexed_at`）和 `generalizable`（`:37`：`COALESCE(excluded.generalizable, evidence_docs.generalizable)`），thread 摘要还有人审目录状态保护（`:21-30` 检查 `thread_curation_state`）。

**候选→真相的晋升门禁**（MarkerQueue + MaterializationService）：

- `MarkerQueue.ts:9-15`：marker id 白名单正则 `SAFE_ID_RE = /^[a-z0-9-]+$/i`，防路径穿越；`:61-63` transition 时"Always use the input id, not the YAML-parsed id"——防止被篡改的 YAML 内容构造穿越路径。
- `MaterializationService.ts:61-67`：只有 `status === 'approved'` 的 marker 才能物化成 docs/*.md；`:102-102` git commit 是 **opt-in**（默认不自动提交，注释说明"Auto-committing onto the current branch silently diverges it"）；`:107-114` 物化后触发增量 reindex，失败 fail-open。

### 1.4 生命周期管理：LSM 式摘要压实

📄 ADR-020:98-131 描述 LSM Compaction：L0 实时拼接层（消息写入 → markThreadDirty → 30s debounce → 拼接文本，零成本）；L1 定时摘要层（30min tick → eligibility rule → Opus 生成自然语言摘要）；L2 Rollup deferred。Eligibility Rule：

```
quietWindow ≥ 10min AND (msgs ≥ 20 OR tokens ≥ 1500 OR high-signal)
AND (cooldown ≥ 2h OR carry_over)
```

💻 代码验证：

**阈值集中配置**（`summary-config.ts:5-28`）：`pendingMessageThreshold: 20, pendingTokenThreshold: 1500, cooldownHours: 2, quietWindowMinutes: 10, perTickBudget: 5, schedulerIntervalMs: 30*60*1000, driftAlertTokenThreshold: 800`（摘要漂移告警）。信号位bitfield：`SIGNAL_FLAGS = { DECISION: 1, CODE: 2, ERROR_FIX: 4 }`。

**资格判定**（`summary-eligibility.ts:33-56`）：quiet window + (count OR tokens OR 高价值信号) + (cooldown OR carry_over bypass)，每日巡检 `dailyCurationDue` 在凌晨 4 点后捞小对话。

**压实任务的核心防护**（`SummaryCompactionTask.ts:110-231`）——这是全仓库工程质量最高的文件之一，四重防护：

```typescript
// 1. 抑制栅栏：有 prepared true-recall lease 时不得把可能已撤回的正文发给摘要模型
const suppressionFence = readRecallSuppressionFence(deps.db, state.thread_id);
if (suppressionFence.preparedCount > 0) return false;
// 2. 覆盖校验：有界 provider 请求不能确认未读的批尾
const coveredCount = countCoveredSummaryMessages(messages, result);
if (coveredCount === null) { /* 水位线不动 */ }
// 3. CAS 提交：expectedSummary 与读取时不一致则放弃
committed = deps.runExclusive ? await deps.runExclusive(commit) : commit();
// 4. 提交后副作用有序落地：re-embed → submitCandidates → refreshBacklog
await reEmbedSummary(deps, state.thread_id, mergedSummary);
```

水位线（`last_summarized_message_id`）+ `carry_over`（上批有积压则绕过冷却）+ append-only `summary_segments` ledger（可审计、可 rebuild、坏段可丢弃）构成完整闭环。

**去重与矛盾**（建议制，不自动执行）：
- `f163-duplicate-scanner.ts:128-173`：TF-IDF 余弦相似度（阈值 0.6）+ single-linkage 聚类，输出 `DuplicateSuggestion[]` 给审核队列——**只建议，不合并**。
- `f163-contradiction-detector.ts:52-77`：写时检测，阈值 0.3，命中则在新条目上标 `contradicts` 锚点列表——**只标注，不裁决**。

### 1.5 上下文注入与预算控制

**SessionBootstrap 硬上限**（`SessionBootstrap.ts:61`）：`export const MAX_SESSION_BOOTSTRAP_TOKENS = 2000;`

三重预算机制：

1. **提示注入消毒**（`SessionBootstrap.ts:33-41`）——LLM 生成的交接正文一律当数据不当指令：

```typescript
export function sanitizeHandoffBody(text: string): string {
  return text
    .replace(/[\x00-\x09\x0b-\x1f]/g, '')                    // 控制字符
    .replace(/\[\/Previous Session Summary\]/g, '')          // 关闭标记伪造
    .replace(/^.*\b(IMPORTANT|INSTRUCTION|SYSTEM|NOTE)[:：]\s*.*/gim, '') // 整行指令
    .trim();
}
```

2. **分层丢弃**（`:378-421`）：先算 always-keep（identity + tools + 交接便签）的 token，剩余预算按优先级丢弃变量段——**丢弃顺序：recall → task → digest → threadMemory**（自动生成的最低优先级先丢）。

3. **内容无关指针**（`:285-302`）——F296 AC-A1：标题自动召回是启发式的，模型只拿到"有 N 条候选"的指针，**标题和 snippet 永不进 prompt**：

```typescript
// F296 AC-A1: title-based auto recall is heuristic. The model gets a
// content-free pointer; titles and snippets never enter the prompt.
const candidateCount = data.results.slice(0, 5).length;
recallSection = `\n${formatRecallPointer({ label: 'Project Knowledge Recall', candidateCount })}`;
```

**Cue Plane 工作预算**（`cue/ContextSourceWorkBudget.ts:8-38`）：invocation-local 1500ms I/O 预算，"waiting/model time never consumes this budget"，超时抛 `ContextSourceTimeout` 并 abort。

**噪声控制**（`EntityNudgeCooldown.ts:16-33`）：同一 (entity, thread, consumer) 三元组 24 小时冷却，进程内 Map + 重启后从 durable delivery rows 重新水化。

### 1.6 跨会话/跨 agent 的隔离与共享

- **Thread vs Session Chain 两层不混**（📄 ADR-020:36-63）：Thread 是共享语义单元（摘要/搜索/消息归 thread，一份摘要所有猫共享）；Session Chain 是 per-cat × per-thread 运行时单元（恢复/审计/事件下钻）。KD-41 明确"多猫 session 有重合，不重复摘要"。
- **Collection 联邦检索**（`KnowledgeResolver.ts:58-124`）：N 个 collection 并行搜索（`Promise.allSettled`，单 store 失败不拖垮整体），按 `manifest.sensitivity` 逐组 `redactForTranscript` 脱敏后再融合，collection 级 RRF 融合。
- **写侧 typed lanes**（📄 memory-system-overview.md:353-362）：F152 外部项目/F221 品味/F227 事件/F231 用户画像/F260 实体/F276 人物关系各有独立 typed owner，"Producer 不等于 truth owner"（十条硬边界 :289-300 第 3 条）。
- **隐私脱敏**：`privacy-redactor.ts` + `RecallPersistenceRedactor.ts` 在转录与持久化两个边界分别脱敏。

### 1.7 写侧尸检：对借鉴者最有价值的一份文档

📄 `docs/architecture/memory-write-side-autopsy-2026-07.md:39-49` 用 12 条写入路径的六问矩阵归纳出**五类病**：

| 病 | 断点 | 患处 |
|---|---|---|
| 一、触发缺失 | 写入从未发起 | A1/A3/A4（A4 event memory 写工具从未实现——"猫无罪，是没有门"） |
| 二、拓扑分裂 | 写到分裂的 store | A2/A9（truth ≠ runtime ≠ index，无 sync 无 freshness） |
| 三、索引盲区 | 写了检索面看不见 | A2/A7/A9（private/ 域在记忆视界外） |
| 四、易失写入 | 写"成功"但活不过重建 | A5（候选进进程内 Map；approve 写生成索引，rebuild 又删掉） |
| 五、失败无观测 | 没写成但没人知道 | A8/A10（`catch{continue}` 静默、fail-open） |

这份尸检的元教训：**写侧的病不在"存什么"而在"断在哪"**——五个断点正好对应一次写入从发起到可检索的旅程。dsh-self-evolution 的 evidence-gated fact 记录应逐条对照这五类病自查。

---

## 2. 沙箱隔离

### 2.1 权限分级：三层沙箱模式 + 工具执行策略

📄 ADR-001（`docs/decisions/001-agent-invocation-approach.md:64-70`）定义六条安全硬 gate（准入门槛非 backlog）：account-binding fail-closed、**Symlink-safe sandbox（fs.realpath() 二次校验）**、注入防护（`--` separator）、F050 Safety Contract、F149 failure taxonomy、governance fail-closed。

💻 权限模式定义（`config/codex-cli.ts:6-16`）：

```typescript
export const CODEX_SANDBOX_MODES = ['read-only', 'workspace-write', 'danger-full-access'] as const;
export const CODEX_APPROVAL_POLICIES = ['untrusted', 'on-failure', 'on-request', 'never'] as const;
export const DEFAULT_CODEX_SANDBOX_MODE: CodexSandboxMode = 'danger-full-access';
```

**按只读语义强制降档**（`CodexAgentService.ts:1713-1714`）：

```typescript
const sandboxMode = readOnly || live || native ? 'read-only' : getCodexSandboxMode();
const approvalPolicy = readOnly || live || native ? 'never' : getCodexApprovalPolicy();
```

Claude 侧同理（`ClaudeAgentService.ts:484`、`claude-sdk-launch.ts:186`）：`permissionMode: readOnly ? 'plan' : 'bypassPermissions'`。

**工具执行策略层**（`tool-execution-policy.ts:94-132`）——在沙箱之上还有一层与 carrier 无关的策略：`read_only` 模式拒绝所有工具，`replayDeniedToolNames` 只保留更强的审计理由（哪些工具因先前执行过而重放不安全）；`callback_allowlist` 只放行白名单回调路由；`plugin_native` 只放行指定插件动作。且 `:142-152` 所有持久化模式对 MCP 网关面一律 fail-closed（返回空允许列表）。

### 2.2 路径边界校验：双重 realpath + 拒绝列表

核心函数 `resolveWorkspacePathValue`（`domains/workspace/workspace-security.ts:45-60`）——四步校验，任何一步失败即抛 `WorkspaceSecurityError`：

```typescript
async function resolveWorkspacePathValue(root: string, pathValue: string): Promise<string> {
  const resolved = resolve(root, pathValue);
  const relFromRoot = relative(root, resolved);
  // ① 词法遍历检查（纯路径计算，不碰 fs）
  if (relFromRoot === '..' || relFromRoot.startsWith(`..${sep}`) || resolve(root, relFromRoot) !== resolved)
    throw new WorkspaceSecurityError('Path outside workspace root', 'TRAVERSAL');
  // ② 拒绝列表（.env*/*.pem/*/.key/id_rsa/.git/secrets）
  assertWorkspacePathAllowed(relFromRoot);
  // ③ 双重 realpath：物理路径必须在物理 root 内
  const [real, realRoot] = await Promise.all([canonicalWorkspacePath(resolved), realpath(root)]);
  if (!real.startsWith(realRoot + sep) && real !== realRoot)
    throw new WorkspaceSecurityError('Symlink escapes workspace root', 'TRAVERSAL');
  // ④ 对物理路径再查一遍拒绝列表（防止 symlink 指向 root 内的 .git 等）
  assertWorkspacePathAllowed(relative(realRoot, real));
  return resolved;
}
```

拒绝列表（`workspace-security.ts:20-22`）：

```typescript
const DENYLIST_PATTERNS = [/^\.env/, /\.pem$/, /\.key$/, /^id_rsa/];
const DENYLIST_DIRS = new Set(['.git', 'secrets']);
```

平台特定的规范化（`utils/project-path.ts`）：`validateProjectPathDetailed`（`:133-153`）先 `resolve` → `realpath` → 拒绝列表（或 legacy 允许列表）→ `stat` 确认是目录；Windows 上路径比较大小写不敏感（`:211-213` `pathsEqual` 用 `localeCompare sensitivity: 'accent'`）；`isPathUnderRoots`（`:165-176`）在 Windows 用 `win32.relative` 并排除绝对路径结果。

**单一实现原则**：`catagent-tools.ts:35-37` 明确"Thin delegation to shared resolveWorkspacePath… Ensures a single path-validation implementation across all providers"——所有 provider 共享同一个路径校验实现，不允许各写各的。

### 2.3 工具注入防护

`catagent-tool-guard.ts:83-94`——`buildSafeCommand` 强制三件事：

```typescript
export function buildSafeCommand(binary, fixedArgs, userArgs): [bin, args] {
  for (const arg of userArgs) {
    if (arg.startsWith('-')) {
      throw new ToolInputValidationError(binary, `user argument "${arg}" looks like a flag — potential injection`);
    }
  }
  return [binary, [...fixedArgs, '--', ...userArgs]];
}
```

即：拒绝以 `-` 开头的用户参数（flag 注入）、始终插 `--` 分隔符、所有参数走数组（永不拼接 shell 字符串）。配套 `validateToolInput`（`:68-73`）拒绝未声明字段、缺必备字段、类型不匹配——"Intentionally strict: unknown fields are rejected, not silently dropped"。

只读工具的资源预算（`catagent-read-tools.ts:24-29`）：`READ_BUDGET_BYTES = 1MiB`（**在按行切分之前**强制，防 OOM）、`HARD_MAX_LINES = 500`、`HARD_MAX_BYTES = 32_768`、`MAX_SEARCH_RESULTS = 50`；rg 搜索预过滤 `RG_DENYLIST_GLOBS = ['!.env*', '!*.pem', '!*.key', '!id_rsa*', '!.git', '!secrets']`（`:32`），结果再过一遍 `isDenylisted`（`:193-201`）。

### 2.4 插件 native launch 沙箱：临时 HOME + 最小权限 + 每次重验

`codex-plugin-native-launch.ts` 是最严格的沙箱实现，三个层次：

**(a) 工作区身份重验**（`:83-104`）——不仅启动时校验，**每次使用前都重验**：

```typescript
const canonicalWorkspace = realpathSync(workspace);
const workspaceStat = statSync(canonicalWorkspace);
if (!workspaceStat.isDirectory() || (workspaceStat.mode & 0o077) !== 0)
  throw new Error('plugin_native_workspace_not_private');   // 工作区不能对 group/other 开放
const checkCurrent = async () => {
  const currentWorkspace = statSync(canonicalWorkspace);
  if (realpathSync(workspace) !== canonicalWorkspace ||
      currentWorkspace.dev !== workspaceStat.dev ||
      currentWorkspace.ino !== workspaceStat.ino ||
      (currentWorkspace.mode & 0o077) !== 0) {
    throw new Error('plugin_native_workspace_changed');     // dev/ino 变了 = 目录被换过
  }
};
```

**(b) 一次性临时控制根**（`:133-143`）——每个调用一个 mkdtemp 目录，HOME/CODEX_HOME/TMPDIR 全部指向其中，权限 0o700，PATH 收窄到最小集：

```typescript
const controlRoot = realpathSync(mkdtempSync(join(tmpdir(), 'codex-plugin-native-')));
const dispose = () => rmSync(controlRoot, { recursive: true, force: true });
mkdirSync(codexHome, { recursive: true, mode: 0o700 });
mkdirSync(scratch, { mode: 0o700 });
const env = { HOME: home, CODEX_HOME: codexHome, TMPDIR: scratch, PATH: MINIMAL_PATH };
```

**(c) 文件系统与网络全禁**（`:200-209`）——Codex 权限配置直接写死：

```
permissions.plugin_native_public.filesystem={"/"="deny",":minimal"="read",":tmpdir"="deny",":slash_tmp"="deny"}
permissions.plugin_native_public.network={enabled=false}
approval_policy="never"  /  web_search="disabled"
```

凭证投影而非复制：OAuth 场景只 symlink `auth.json` 到私有 CODEX_HOME（`:152-157`），"Project only the existing account's auth file, never user config/rules/plugins"；Windows 无法建 symlink 时 fail-closed 并给出可诊断错误（`linkCodexPluginAuth`，`:22-42`）。

**只读命令计划**（`infrastructure/managed-readonly-plan.ts:44-58`）：

```typescript
return Object.freeze({
  command: Object.freeze(['/bin/bash', '--noprofile', '--norc', '-c', command]),
  cwd: directory,                                    // realpathSync 过的
  env: Object.freeze(readonlyEnvironment(home, directory)),
  sandboxPolicy: Object.freeze({ type: 'readOnly', networkAccess: false }),
  timeoutMs,                                          // 上限 60s（:6）
  outputBytesCap: READONLY_OUTPUT_BYTES,             // 64KB（:7）
});
```

### 2.5 Worktree 隔离：声明制生命周期 + 隔离区 + 写前账本

`scripts/worktree-reaper.mjs` 解决"130+ worktree 无系统回收路径"的问题，其合约（`scripts/lib/worktree-reaper-core.mjs:9-17`）值得整段引用：

```
- Ownership is declared at birth (catcafe.lifecycle.* in the worktree/clone-local git config,
  written by scripts/worktree-new.mjs). Undeclared directories are only ever reported.
- The automatic action is QUARANTINE (move aside, restorable), not deletion. Only --purge
  deletes, and only quarantine entries older than quarantineDays.
- No exceptions: an undeclared directory — even a hollow one — is only reported.
- A fact that could not be determined is a third state → review, never folded into a pass.
```

**分类规则**（`worktree-reaper-core.mjs:102-117`）：main repo / 白名单 / locked / busy → keep；orphan（无声明）→ 只报告；声明不完整 → review；`merged` 策略需 in-main 且 idle ≥ 7 天；`ttl` 过期才隔离。**脏守卫**（`:56-61`）：有未提交改动的工作区**永不自动移动**，状态未知也是第三态 review。

**隔离区的写前账本**（`worktree-quarantine.mjs:92-142`）——移动前先写 `pending`（含恢复命令），成功后写 `done`，失败写 `aborted`；如果 `done` 写失败，条目保持 pending（含恢复命令）且**永不被 purge**：

```typescript
appendLedger(root, { ...base, state: 'pending' }, startedAt);   // 先记账
try {
  if (entry.registered) git(repo, ['worktree', 'move', entry.path, dest]); // 无 --force
  else renameSync(entry.path, dest);
} catch (err) {
  appendLedger(root, { ...base, state: 'aborted', error: err.message }, clock());
  throw err;
}
appendLedger(root, { ...base, state: 'done' }, clock());        // 后确认
```

账本状态机（`:50-80`）：purge 只信任"目的地最新记录是 txn 匹配的 done"；伪造的、乱序的、损坏的 done 一律不授权。隔离目的地含事务 id（`:86-90`），"a destination is never reused and no historical ledger record can ever match a later move"。

**行动前重查**（`worktree-reaper.mjs:154-166`）：计划可能已过时几分钟，每个待行动条目在执行前重新 probe，verdict 变了就 skip 并记录 `changed`。

**隔离期内再评估**（`worktree-reaper-core.mjs:124-149`）：隔离期间有人在里面干过活（git status 变脏或活动时间晚于隔离时间）→ review 而非 purge；owner 在隔离后重新声明 `never` → 永久保留——"the old quarantine record never overrides newer or damaged owner intent"。

**唯一删除路径**（`worktree-quarantine.mjs:145-159`）：`purgeQuarantined` 先用 `relative(root, path)` 校验目标确实在隔离根内且至少两层深，否则拒绝。

### 2.6 Review 沙箱：物理路径强制 + 环境中和

`scripts/review-start.sh:120-138`——review 实例只允许跑在 `/tmp/cat-cafe-review/{review-target-id}/{reviewer-handle}` 下，且用 `pwd -P`（物理路径）校验，防止 symlink 绕过：

```bash
enforce_review_sandbox() {
    local pwd_real
    pwd_real="$(pwd -P)"
    case "$pwd_real" in
        /tmp/cat-cafe-review/*|/private/tmp/cat-cafe-review/*) return 0 ;;
    esac
    if [ "${CAT_CAFE_ALLOW_NON_SANDBOX_REVIEW:-0}" = "1" ]; then
        echo "⚠ 非 review 沙盒路径运行，因 CAT_CAFE_ALLOW_NON_SANDBOX_REVIEW=1 放行: $pwd_real"
        return 0
    fi
    echo "✗ review:start 只允许在 review 沙盒运行" >&2
    exit 1
}
```

保留端口拒绝（`:33-39`：3003/3004/3011/3012/4111 是 runtime/alpha 专用），启动时环境中和（`:236-250`）：`EMBED_ENABLED=0, ASR_ENABLED=0, TTS_ENABLED=0, ANTHROPIC_PROXY_ENABLED=0, CAT_CAFE_SIDECAR_LIFECYCLE_DISABLED=1` + `--memory` 存储——review 沙盒不继承本地 sidecar/proxy 开关，不碰持久存储。

---

## 3. 设计文档 vs 代码实现的偏差

| # | 文档说法 | 代码实际 | 判定 |
|---|---|---|---|
| 1 | 📄 ADR-020:139 SQL `bm25(evidence_fts, 5.0, 1.0)`（title/body 两权重） | 💻 `SqliteEvidenceStore.ts:618` `bm25(evidence_fts, 5.0, 1.0, 2.0)`（title/summary/keywords 三权重） | 文档滞后于代码 |
| 2 | 📄 ADR-020:103 "markThreadDirty → 30s debounce" | 💻 `IndexBuilder.ts:1042-1044` 只做 dirty 标记入 Set；30s 节奏在 `MemoryEmbeddingLifecycle.ts:191`（`30_000` 定时器） | 文档把两个组件的职责合并描述了 |
| 3 | 📄 retrieval-pipeline-deep-dive 第 13 层"SemanticReranker 向量距离精排" | 💻 KD-44 后 `mode=semantic` 是独立 NN 召回路径（`semanticNNSearch`，`SqliteEvidenceStore.ts:1587`），SemanticReranker 仅 legacy helper | 文档自己已标注（:553-575），属诚实的历史分层 |
| 4 | 📄 memory-system-overview 多处"runtime 尚未实现"（F296 handshake/epoch、Standing Reflex 迁移、通用 derived view 传播） | 💻 确实未见对应 runtime（如 `ContextEpochOwner.ts` 只有注释级存在） | 文档诚实地标注了合同与实现的差距，`truth_mode: mixed` 名副其实 |
| 5 | 📄 ADR-020:120 "冷启动 >20 pending threads → 去掉 budget 限制" | 💻 未见对应代码路径（`perTickBudget: 5` 固定） | 未验证到，可能已回退或在别的调度层 |

总体判断：**该仓库的文档-代码偏差是"文档滞后"而非"文档虚构"**，且架构文档主动用 `truth_mode`、`as_of`、`view_state` 元数据声明自己的时效边界——这本身就是值得借鉴的文档工程实践。

---

## 4. 对 dsh-self-evolution 最有价值的 8 条可借鉴机制

> dsh-self-evolution 现状：TypeScript DSH 插件，有 evidence-gated fact 记录、BM25 召回、skill 提升、只审计不执行的修改提案。以下按移植价值排序。

### 4.1 写入门禁：approved-only 物化 + ON CONFLICT 保留字段

- **clowder-ai 的做法**：候选（marker）与真相（docs/*.md + evidence_docs）分离，只有 `status === 'approved'` 才能物化（`MaterializationService.ts:61-67`）；upsert 用 `ON CONFLICT(anchor) DO UPDATE` 保留 `first_indexed_at` 和用户标注 `generalizable`（`write-evidence-items.ts:17-51`），重建索引不丢历史。
- **移植建议**：`evolution_record` 已有 evidence_refs + sha256 门禁，下一步补两个语义：(a) fact 的修正走 `supersedes_fact_id` 时，新 fact 应像 clowder 的 marker 一样有 pending→approved 状态（或至少保留旧 fact 的 created_at/证据链，即"first_indexed_at 保留"语义）；(b) skill 提升产物（skill 文件）与 fact 索引分层——fact 是可重建索引，skill 是 git 管理真相。

### 4.2 单写者队列（EvidenceWriteQueue）

- **clowder-ai 的做法**：所有 SQLite 变更经一条 FIFO promise 链串行（`evidence-write-queue.ts:8-24`），队列内先做异步矛盾检测再 `canWrite()` 二次复查（`SqliteEvidenceStore.ts:1749-1751`）——"Recheck projections after asynchronous detection, inside the writer queue"。
- **移植建议**：evolution_record 的写入目前若直接 `db.run`，并发 session 下会出现 SQLITE_BUSY。移植一个 ~20 行的 `WriteQueue`，并把"证据哈希校验"放进队列内执行（校验时文件可能已被并发修改，进队后重算 sha256 再比对）。

### 4.3 渐进式 FTS 放松 + 精确锚点快速路径

- **clowder-ai 的做法**：长查询在 FTS5 AND-all 下 75% 空结果，修法是三级放松 AND-all → strong-AND+weak-OR → OR-all（`fts-query-builder.ts:48-87`），强 token = 实体标识/CJK/≥4 字符；锚点形状查询（`F042`、`ADR-005`）先走精确查找绕过分词缺陷（`SqliteEvidenceStore.ts:554-608`）；FTS 漏召回时再用 title/summary/keywords LIKE 子串回捞（`lexical-backfill.ts`）。
- **移植建议**：这是对现有 BM25 召回**零架构成本**的直接升级——把 dsh-self-evolution 的 BM25 查询构造换成 `buildProgressiveFtsQueries` 的三级版本（代码仅 87 行，可直接移植），并对 fact id / skill 名这类锚点形状的查询加精确快速路径。中文 fact 内容尤其受益。

### 4.4 四分支贝叶斯消费先验 + 宪法级免疫

- **clowder-ai 的做法**：排序信号用收缩 CTR `(consumed+2)/(exposed+2+8)`，四分支防护（`consumption-prior.ts:62-77`）：宪法级（decision/lesson/ADR）只升不降；入库 <14 天冷启动不参与排序；exposed <20 小样本只升不降；之后才可升可降。配 docKind 半衰期表（thread 14 天、feature 90 天、ADR 永不衰减）。
- **移植建议**：dsh-self-evolution 的 skill 提升正缺一个"该信谁"的排序机制。把 fact 的"被 recall 命中后真正被引用"作为 consumed 信号、出现在候选里作为 exposed，用同一套四分支公式给 fact/skill 排序——**宪法级免疫对应你的"项目规则类 fact"**（用户明确要求记住的规则永远不该被行为信号沉底），14 天冷启动对应新记录的保护期。α₀=2/β₀=8/14 天这些常数可直接复用。

### 4.5 写时矛盾检测 + 去重聚类（建议制，不自动执行）

- **clowder-ai 的做法**：写入时对同类文档做 TF-IDF 余弦检测，>0.3 标 `contradicts` 锚点（`f163-contradiction-detector.ts:52-77`）；离线扫描 >0.6 的聚类输出 DuplicateSuggestion 给审核队列（`f163-duplicate-scanner.ts:128-173`）。两者都**只标注/只建议，不裁决不合并**——"未来机制只能检测与标注，不自动裁决"（📄 memory-system-overview.md:431）。
- **移植建议**：与"只审计不执行的修改提案"哲学完全同构。在 `evolution_record` 写入路径加矛盾检测（近重复 fact → 标记 supersedes 候选而非直接拒绝），离线跑重复聚类输出合并建议。注意 clowder 的教训：检测用的 tokenizer 要支持 CJK（`[^a-z0-9\u4e00-\u9fff]+`）。

### 4.6 注入预算的分层丢弃 + 提示注入消毒

- **clowder-ai 的做法**：SessionBootstrap 硬上限 2000 token（`SessionBootstrap.ts:61`），always-keep 段（identity+tools+交接便签）先扣，变量段按固定优先级丢弃：recall → task → digest → threadMemory（`:398-421`）；所有 LLM 生成的注入内容先过 `sanitizeHandoffBody`（剥控制字符、关闭标记伪造、整行指令，`:33-41`）；自动召回只给内容无关指针，"titles and snippets never enter the prompt"（`:285-302`）。
- **移植建议**：dsh-self-evolution 向模型注入召回 fact 时，应设硬 token 上限 + 确定性丢弃顺序（低置信/自动生成的先丢），并对 fact 内容做同样的"数据非指令"消毒——clowder 的三正则是现成的。内容无关指针模式（"有 N 条相关 fact，用工具下钻"）特别适合防止召回内容污染当前决策。

### 4.7 摘要压实的四重防护（水位线 + 覆盖校验 + 抑制栅栏 + CAS）

- **clowder-ai 的做法**：`SummaryCompactionTask.ts:110-231` 的压实流程：① 有 prepared recall lease 时不得把可能已撤回的正文发给摘要模型（抑制栅栏）；② 模型返回后校验它确实覆盖了送入批次的连续前缀（`countCoveredSummaryMessages`），未覆盖则水位线不动；③ 提交用 `expectedSummary` CAS（读到后被人改过则放弃）；④ 提交后副作用（re-embed、候选提交、积压刷新）有序落地。配 append-only segment ledger，坏段可丢弃可重建。
- **移植建议**：如果 dsh-self-evolution 未来做历史 fact 的摘要/压缩（context 压力下很可能），直接照搬这四重防护。核心不变量：**水位线只能按"模型实际覆盖的确切输入"推进**，且压缩产物必须是 append-only ledger 的投影而非覆盖式更新。

### 4.8 沙箱基线：双重 realpath + `--` 分隔符 + 声明制生命周期

- **clowder-ai 的做法**：路径校验四步（词法遍历 → 拒绝列表 → 双重 realpath → 物理路径再查拒绝列表，`workspace-security.ts:45-60`）；命令构造强制 `--` 分隔符 + 拒绝 `-` 开头用户参数（`catagent-tool-guard.ts:83-94`）；worktree 回收"声明制 + 隔离区 + 写前账本 + 行动前重查"（`worktree-reaper-core.mjs:9-17` 合约）。
- **移植建议**：dsh-self-evolution 若有文件触达（读 workspace 证据文件算 sha256），至少移植双重 realpath 校验——`realpath(候选路径)` 必须落在 `realpath(根)` 之内，且对物理相对路径再查一次拒绝列表。如果未来做 skill 文件的自动整理/归档，照搬 worktree-reaper 合约：**自动动作只做可恢复的移动（隔离），删除永远是显式人工命令且只信任事务匹配的账本记录**。

---

## 5. 总结

clowder-ai 的 memory 系统本质是**"证据 substrate + 可重建索引 + 门禁写入 + 有界注入"**四件事，其工程上最值得学的不是任何一个具体算法，而是三个原则：

1. **权力分离**：detector 不判重要性、producer 不拥有 truth、索引不等于真相、cue 不等于结论（memory-system-overview.md:289-300 十条硬边界）。每一层只做自己权力内的事，越界即 fail-closed。
2. **诚实降级**：embedding 挂了显式标 `degraded/effectiveMode`，摘要失败留 counter，写入失败留 dead-letter——失败必须可观测（写侧尸检第五类病）。
3. **有界性无处不在**：候选池 cap 100、注入 cap 2000 token、工作预算 1500ms、隔离期 14 天、冷却 24h——所有自动行为都有显式上限，且上限是代码常量不是口头约定。

沙箱侧的核心是**纵深防御的每一层都独立成立**：词法检查（不碰 fs）→ 拒绝列表 → 双重 realpath → 物理路径复查 → 工具策略层 → 沙箱模式层 → 临时环境层 → 写前账本审计层。任何一层被绕过，下一层仍然有效。
