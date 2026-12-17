# dsh-self-evolution v2.4.2 深度审查与修复总结 (`fix_review.md`)

> **版本**：`v2.4.2`（基于 `v2.4.0` 主仓全面代码审计与多轮迭代修复）
>
> **日期**：2026-12-17
>
> **定位**：本文件汇总对 `dsh-self-evolution` 全仓的系统性审查结论、所有已定位并修复的缺陷清单、对应的代码落地文件与回归测试，以及剩余的宿主接线清单与后续演进路线。

---

## 一、项目总体评估

### 核心优势（值得保留的设计哲学）
1. **Fail-Closed 安全与防幻觉防线扎实**：G1 证据门禁（路径消毒 + `realpath` 符号链接边界 + 整文件/行区间双口径 `rangeSha256`）、抗重构 AST 符号重定位（`symbols.ts`）、三通道 Skill 生命周期闭环（`pending-eval` 不落盘，淘汰同步撤销 runtime 与 `SKILL.md`）、`SandboxRunner` 敏感路径拒绝列表与选项注入防护。
2. **零网络依赖优先的工程务实性**：默认 BM25 + CJK（unigram + bigram）+ 倒排索引；向量召回采用 `turn/end` 后台预计算缓存规避注入层同步约束；`recall-seed.ts` 过滤琐碎推进词；`inject.ts` 逐行 CJK 预算裁剪。
3. **前沿 RSI 闭环与防 Gaming 意识**：融合 DGM 两段式 + OpenEvolve 级联评估 / 多维 MAP-Elites / `EVOLVE-BLOCK` diff + ShinkaEvolve 排斥重采样与 FIX 模式，具备 `publicMetrics/privateMetrics` 分离、凭据脱敏与写前账本/隔离区回滚。

---

## 二、全量已发现缺陷与 v2.4.2 修复矩阵

| 编号 | 严重级别 | 涉及模块 | 缺陷根因与影响 | v2.4.2 修复方案 | 对应文件 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **F-01** | **Critical** | `src/index.ts`, `src/sqlite-store.ts` | `storageBackend: "sqlite"` 与 `rsiEnabled: true` 组合时，`SqliteStore` 未实现任何 RSI 方法却被强转 `as unknown as EvolutionStore`，运行时直接抛 `TypeError`。 | 1) 新增 `SqliteRsiStore` 实现完整 `variants` / `rsi_runs` / `rsi_state` 表（零 native 依赖）；2) 新增 `assertRsiStoreSupported()` 在启动期快速失败校验。 | `src/rsi/sqlite-rsi-store.ts`<br>`src/rsi/state-scope.ts` |
| **F-02** | **Critical** | `src/rsi/loop.ts`, `src/store.ts` | `RsiLoopState`（`elites`、`bestVariantId`、`bandit`）全局共享单文件 `rsi/state.json`，多工作区交替跑 tick 时相互覆盖并跨项目泄漏 `bestVariantId`。 | 1) `ScopedRsiStateStore` + `rsiStateFilename(experimentId)` 按工作区隔离状态文件；2) `SqliteRsiStore` 的 `rsi_state` 表以 `experiment_id` 为主键。 | `src/rsi/state-scope.ts`<br>`src/rsi/sqlite-rsi-store.ts` |
| **F-03** | **High** | `schemas/self-evolution-v1alpha1.json` | 导出 Schema 严重滞后且启用 `additionalProperties: false`：缺失 `skill` 的 G2/utility/followMisses 字段、`outcome`、`variant`、`rsiRun` 以及 9 个审计事件枚举，真实落盘记录校验必败。 | 全量对齐 `src/types.ts`，补全全部 **7 类持久化记录** 与 **15 类审计事件枚举**，并在 `tests/schema.test.ts` 中覆盖全生命周期校验。 | `schemas/self-evolution-v1alpha1.json`<br>`tests/schema.test.ts` |
| **F-04** | **High** | `src/evidence-audit.ts` | `auditRef()` 仍只校验整文件 `sha256` 且未查行越界，导致 v0.4.1 行区间哈希写入的新 fact 全部被误判 `stale`；`auditAllFacts()` 硬编码 `limit: 10_000` 存在静默截断。 | 统一复用 `evidence-hash.ts` 的 `readEvidenceFile` + `matchDeclaredHash`，改为 `limit: 0` 全量扫描，并在失配时附加 `describeSymbolRelocation()` 提示。 | `src/evidence-audit.ts` |
| **F-05** | **High** | `src/telemetry-backend.ts` | `OtlpFeedbackForwarder.accept()` 异步触发 `ensureLoaded()` 未保留 Promise；短会话快速 `flush()/shutdown()` 时 `processor` 尚未加载完成，直接清空 `pending` 导致 `feedback/record` 静默丢失。 | 缓存 `loadPromise`，在 `flush()` 入口 `await this.loadPromise` 后再排空队列。 | `src/telemetry-backend.ts` |
| **F-06** | **High** | `src/rsi/contamination.ts` | 泄漏守卫步骤 ① 将**已归一化去标点**的 `normalizedTask` 与**未归一化**的 `rawCandidate` 比对，含标点或换行的 held-out 任务原文几乎必然漏检。 | 统一使用双侧归一化后的 `haystack.includes(\` ${normalizedTask} \`)` 进行字面泄漏判定。 | `src/rsi/contamination.ts` |
| **F-07** | **High** | `src/rsi/taxonomy.ts` | `RULES` 首条 `"empty"` 正则包含 `\|payload exceeds 128KiB`，抢先截胡了第二条 `"budget"` 规则，导致超长候选被误判为空并向 FIX 模式回灌错误修复提示。 | 从 `"empty"` 规则移除 `\|payload exceeds 128KiB`，确保超限候选准确归类为 `"budget"`。 | `src/rsi/taxonomy.ts` |
| **F-08** | **High** | `src/rsi/loop.ts`, `src/rsi/bandit.ts` | FIX 模式强制设 `strategy = "fix"`，tick 结束仍无条件调用 `ucb1Update`，向 `state.bandit` 写入幽灵 `"fix"` 臂。 | 新增 `updateBanditSafe()`，仅对合法 `PROPOSAL_STRATEGIES` 更新 bandit，忽略 `"fix"`。 | `src/rsi/state-scope.ts` |
| **F-09** | **High** | `src/mcp-server.ts` | 1) 长驻单 `EvolutionStore` 缓存导致 DSH 插件跨进程写入对 MCP 不可见；2) `evolution_search` 漏掉 `defaultExpId` 回退造成跨工作区检索；3) `evolution_metrics` 在 `expId` 缺省时滤空全部 audit；4) `defaultEvolutionStorageRoot()` 未用 `os.homedir()`；5) 版本号滞留在 `0.1.0`。 | 每次工具调用通过 `openFreshStore()` 读取新鲜磁盘视图；对齐 `defaultExpId` 隔离；修复 audit 过滤并启用 M4 实测；改用 `path.join(os.homedir(), ".dsh", "self-evolution")`；版本号同步 `2.4.2`。 | `src/mcp-server.ts` |
| **F-10** | **High** | `src/g2-provider.ts` | `scopedEvalTasksPath()` 直接将含冒号 `:` 的 `workspace:<hash>` 拼入目录名，在 Windows 上触发非法路径错误。 | 新增 `sanitizeScopeDirName()` 消毒目录名，并新增 `loadScopedEvalTasks()` 支持新路径 → POSIX 旧路径 → 全局默认路径三级兼容回退。 | `src/g2-provider.ts` |
| **F-11** | **Medium** | `src/rsi/executor.ts` | `parseTestScore()` 使用 `firstNumber` 抓取计数，面对 Vitest 先输出 `Test Files` 再输出 `Tests` 的格式时，误将文件通过率当作用例通过率。 | 新增 `parseTestScoreV242()`，优先锁定 `Tests` 汇总行并取末次匹配。 | `src/rsi/score-parser.ts` |
| **F-12** | **Medium** | `src/evidence-gate.ts` | `verifyEvidenceRefs(..., { repair: true })` 在循环中原地修改 `ref.endLine`/`ref.sha256`，若后续 ref 失败抛错，已导致前序入参被部分篡改，违背原子 fail-closed。 | 暂存所有 repair 修改至 `stagedRepairs`，仅在 `failures.length === 0` 时统一提交。 | `src/evidence-gate.ts` |
| **F-13** | **Medium** | `src/vector-index.ts`, `src/store.ts` | `persistChain` / `tickChain` 仅在单进程内串行化，多 DSH 进程共享 `storageRoot` 并发写入存在竞态丢更新。 | 新增零依赖跨进程文件锁 `withFileLock()`（`open(..., "wx")` + `staleMs` 孤儿锁回收），接入 `VectorIndex.persistNow()` 与 `ScopedRsiStateStore`。 | `src/file-lock.ts`<br>`src/vector-index.ts`<br>`src/rsi/state-scope.ts` |
| **F-14** | **Medium** | `src/commands.ts` | 所有命令通过 `(this as unknown as { deps: CommandDeps }).deps` 强转绕过类型检查，且默认输出原始单行 JSON 难以人工阅读。 | 改为显式类型化 `deps` 传参；默认输出人类友好的 Markdown 表格/摘要（含 bandit 状态），保留 `--json` 参数给脚本使用。 | `src/commands.ts` |
| **F-15** | **Medium** | `src/g2-llm-judge.ts` | 模块级布尔开关 `judgeFailureWarned` 导致偶发一次超时后，后续真实配置错误或配额耗尽被永久静默。 | 改为 5 分钟时间窗口节流告警 `warnThrottled()`，并在恢复告警时附带期间抑制次数。 | `src/g2-llm-judge.ts` |
| **F-16** | **Medium** | `src/metrics.ts` | M4（跨 workspace 泄漏）硬编码 `value: 0, pass: true`，无法在运行时发现越界记录。 | 新增可选 `expectedExperimentId`，传入后对 `facts`/`skills`/`audit` 执行真实运行时越界计数与判定。 | `src/metrics.ts` |
| **F-17** | **Medium** | `src/dedup.ts` | 全局正则 `NEGATION_RE` 会把含否定条件从句的互补规则（如「如果缓存未就绪，则回退 DB」）误判为极性冲突并自动 `supersedes`。 | 新增 `stripConditionalClause()` 剥离中英文前置条件从句后再对主结论做极性判断。 | `src/dedup.ts` |
| **F-18** | **P1 增强** | `src/cost.ts`, `src/trace-to-eval.ts` | 缺少运行时每日成本硬熔断，且缺少从 `traces/` 自动构建 `eval/tasks.v1.jsonl` 的冷启动工具。 | 1) `cost.ts` 新增 UTC 按天重置的 `DailyBudgetGuard` 硬熔断器；2) 新增 `trace-to-eval.ts` 自动从轨迹过滤琐碎词、去重并按 cwd 隔离生成评测集。 | `src/cost.ts`<br>`src/trace-to-eval.ts` |

---

## 三、本发布包文件清单（`dsh-self-evolution-v2.4.2-release.zip`）

本压缩包为**单一全量合并包**，已包含此前 `v2.4.1`、`v2.4.2-consolidated`、`v2.4.2-part2` 及本次新增的全部修复，无需再按顺序解压多个旧包：

- `fix_review.md` — 本审查与修复总报告
- `schemas/self-evolution-v1alpha1.json` — 完整 7 类记录 + 15 类审计事件 Schema
- `src/evidence-audit.ts` — 统一行区间哈希 + 全量扫描 + 符号重定位提示
- `src/evidence-gate.ts` — 原子化 `repair` 模式
- `src/g2-provider.ts` — 跨平台路径消毒 + 三级兼容回退加载
- `src/g2-llm-judge.ts` — 5 分钟时间窗口节流告警
- `src/commands.ts` — 类型安全依赖传递 + Markdown 视图 + `--json`
- `src/metrics.ts` — M4 运行时跨工作区泄漏实测
- `src/cost.ts` — 估算模型 + `DailyBudgetGuard` 每日成本熔断器
- `src/trace-to-eval.ts` — 轨迹转评测集冷启动生成器
- `src/telemetry-backend.ts` — `OtlpFeedbackForwarder` 异步加载竞态修复
- `src/file-lock.ts` — 零依赖跨进程文件锁（含过期锁回收）
- `src/vector-index.ts` — 加锁持久化 `vectors.json`
- `src/mcp-server.ts` — 新鲜视图 + 作用域隔离 + M4 实测 + 跨平台路径 + `2.4.2` 版本号
- `src/dedup.ts` — 条件从句感知的极性冲突检测
- `src/rsi/contamination.ts` — 双侧归一化字面泄漏守卫
- `src/rsi/taxonomy.ts` — 修正 `budget` vs `empty` 规则顺序
- `src/rsi/score-parser.ts` — Vitest `Tests` 行优先计分解析器
- `src/rsi/state-scope.ts` — `assertRsiStoreSupported` + `ScopedRsiStateStore` + `updateBanditSafe`
- `src/rsi/sqlite-rsi-store.ts` — SQLite 完整 RSI 持久化适配器
- `tests/schema.test.ts` & `tests/revisions-v242.test.ts` — 覆盖全部修复项的回归测试套件

---

## 四、主仓接线清单（应用后需核对的 4 处入口）

将本包解压覆盖到 `dsh-self-evolution-main/` 后，在以下 4 个宿主/入口文件中接入新原语，然后运行 `pnpm check`：

1. **`src/index.ts`**：
   - 在 `if (config.rsiEnabled)` 中调用 `assertRsiStoreSupported(store as unknown as Record<string, unknown>)`（或在 `SqliteStore` 接入 `SqliteRsiStore` 后自动通过）。
   - 将 `scopedEvalTasksPath` + `loadEvalTasksIfExists` 替换为 `loadScopedEvalTasks(config.storageRoot, experimentId)`。
   - 实例化 `DailyBudgetGuard` 并在触发 `Reflector.onTurn` / `RSILoop.tick` 前调用 `guard.check()`。
2. **`src/sqlite-store.ts`**：
   - 组合 `SqliteRsiStore(this.db)` 并转发 `putVariant` / `getVariant` / `listVariants` / `deleteVariant` / `getRsiState` / `putRsiState` / `putRsiRun` / `listRsiRuns`。
3. **`src/store.ts` 与 `src/rsi/loop.ts`**：
   - `getRsiState(experimentId)` / `putRsiState(state, experimentId)` 委托给 `ScopedRsiStateStore`。
   - `RSILoop.tick()` 结尾将 `ucb1Update(state.bandit ?? {}, strategy, tickReward)` 替换为 `updateBanditSafe(state.bandit ?? {}, strategy, tickReward)`。
4. **`src/rsi/executor.ts`**：
   - 将 `parseTestScore` 委托给 `parseTestScoreV242`（`./score-parser.js`）。

---

## 五、后续 Owner 路线图（v2.5+ 建议）

1. **消融实验与架构瘦身**：利用 `trace-to-eval.ts` 从真实工作区生成 30–50 题固定评测集（70/30 bench/held-out），量化对比「纯 BM25 vs 混合召回」、「固定两段式 vs UCB1 Bandit」、「单池 vs 多岛 MAP-Elites」，裁撤无正向 ROI 的复杂度。
2. **宿主真实 Token 透出**：推动 DSH `SubagentResult` 返回真实 `promptTokens`/`completionTokens`，替换 `DailyBudgetGuard` 与 RSI `cost` 轴的估算口径。
3. **受控跨宿主写入**：在保持 MCP 只读主通道安全的前提下，评估增加 `evolution_propose_fact` 隔离待审队列，供 Codex / Antigravity 提交候选事实并经统一 G1 门禁审核。
