# Changelog

本项目的所有重要变更记录在此文件中。

## 2.7.1 (2026-12-20) · Clean Code 深度重构与仓库瘦身

### 存储层去重（DRY）
- 新增 `src/store-records.ts`，将 `EvolutionStore` 与 `SqliteStore` 共享的记录构造、输入校验、ID 安全检查、不可变 `contentHash` 口径及审计事件组装收敛到单一真源。
- `src/store.ts`（1466 行 → ~630 行）与 `src/sqlite-store.ts`（1331 行 → ~590 行）均改为纯持久化适配器，净消减约 1087 行重复样板代码；`SqliteStore` 全面统一 `prepareCached()` 语句缓存。

### 入口解耦与公共工具收敛
- 新增 `src/g2-queue.ts`（实例级 `G2EvalQueue` + `makeBudgetedJudge`），从 `src/index.ts` 抽离 G2 后台评测队列与发布逻辑，消除原模块级全局可变状态 `g2Controllers` / `g2Operations`，并补齐 G2 判分器复用 `JudgeScoreCache`。
- 收敛重复工具函数：`utcDayKey`（`src/cost.ts` → `src/rsi/budget-ledger.ts`）、`truncate`（`src/recall.ts` → `src/inject.ts`）、`reindexRecall`（`src/recall.ts` → `src/index.ts` / `src/tools.ts`）；顺带补齐 `src/tools.ts` 写后增量向量化透传 `experimentId`。
- 消除 `src/symbols.ts` 中 `src/` 目录下仅有的 2 处 `as any` 强转；`src/g2-runner.ts` 切换为接收 `IEvolutionStore` 最小接口。

### 死代码清理与根目录整理
- 删除零引用冗余文件 `src/rsi/scoped-state-store.ts`。
- 将根目录零散的历史审查记录、分版本变更日志与旧补丁无损归档至 `docs/archive/`，统一维护根目录 `CHANGELOG.md`。

## 2.7.0 (2026-12-20) · 评测去偏、作用域二进制向量、MCP 全闭环与非平稳搜索

- **评测与判分可信度**：`judgePairwiseSkillUsefulness()` 位置互换去偏、`JudgeScoreCache` LRU 缓存、`decideVerdict({ minEffectSize })` 效应量容差，以及 L1 ESM（`.mjs`）与 JSX（`tsc --noEmit --jsx=preserve`）冒烟加固。
- **作用域向量检索与跨宿主 MCP**：`VectorIndex` 支持 `experimentId` 隔离与 `vectors.f32.bin` + `vectors.json` v2 紧凑二进制持久化（兼容 v1 加载）；MCP 新增 revision 感知 BM25 缓存、陈旧度标注、`evolution_metrics` 实时预算账本、`evolution_audit` 及 `--writable` 门禁下的 `evolution_forget` / `evolution_promote`。
- **非平稳搜索与真实 Token 结算**：`ucb1Update` 支持指数折扣因子，新增 `(targetKind, failureClass)` Contextual Bandit；`extractSubagentTokenUsage()` 贯通判分与反思预算结算。
- **架构与 CI 基建**：新增 `src/store-interface.ts`（`IEvolutionStore`）、`SqliteStore.listSkillsByStatus()` SQL 下推、`.github/workflows/ci.yml`（Ubuntu + macOS, Node 22）及 `tests/v270-release.test.ts`（历史细目已归档至 `docs/archive/CHANGELOG-v2.7.0.md`）。

## 2.6.0 (2026-12-20) · Astra 全量 30 项检视意见收敛

依据 `dsh-self-evolution-v2.6.0-upgrade.zip` 升级包完成落地（逐项修复说明见
`CHANGELOG-v2.6.0.md` 与 `REVIEW_AND_FIX_v2.6.0.md`）：

### 安全与所有权（P0）
- 彻底移除 `~/.dsh/skills/<name>/` 的目录递归删除（R17）；新增
  `.dsh-self-evolution-managed.json` 归属清单，仅按 `skillId + experimentId +
  contentSha256` 精确匹配删除单个托管 `SKILL.md`，用户手写技能与同级文件零误删。
- pending-eval 候选只落私有候选区 `<storageRoot>/rsi/candidates/`，G2 `verified`
  或回滚恢复 `verified` 时才原子发布（R15）；`onAfterApply` 按 `skillId` 精确复评（R24）。

### 并发、预算与工作区隔离（P1/P2）
- 文件锁升级为 `{ pid, token, host }` + 心跳续租 + `process.kill(pid, 0)` 存活核验 +
  释放前 token 校验（R04）；两阶段可恢复提交 `.staging/ → appendAudit → rename`（R26）。
- 预算账本严格 Schema 校验 + 同日持久故障锁 `budget-ledger.corrupt-lock.json`（R02），
  预留 ID 幂等结算下沉到每次 `runSubagent()` / `judge` 激活（R03）。
- File（`.revision` + 目录 mtime）与 SQLite（`store_meta.revision`）跨进程变更序号统一（R06）；
  `approve/rollback/pareto/lineage`、`archive`、`evolution_archive_query` 强校验会话工作区（R12）。
- RSI 回滚绑定「当前最新 applied + 内容一致」（R14）；应用失败自动回滚存储字段（R13）。

### 评测可信度（P1/P2/P3）
- 整文件 / diff 载荷形态由 L0 裁决（含非法 diff 拒绝），语法检查交给 L1 按扩展名分派
  （`.py` 走 `python3 -m py_compile`），执行模式强校验 `exec.ok === true`（R21）。
- held-out 题单次切分后再进提案上下文，绝不泄漏（R19）；`skipL3` 分支强制 Fail-Closed（R20）。
- 评测结果绑定不可变内容指纹（R18）：`contentHash` 收敛为 `skillContentForHash()`，
  不再覆盖 `utility` / `evalStatus` / `evaluatedAt` / `followMisses` 等运行时遥测，
  双后端同口径并自动迁移历史落盘记录。
- `loadScopedEvalTasks` 新增 `allowGlobalFallback`，G2 非默认工作区不回退全局题（R16）。

### 跨宿主与工程基建（P2/P3）
- `scope.ts` 统一 `path.resolve(cwd.trim())`，DSH / Codex / Antigravity 同口径（R09）；
  MCP 帮助与 `docs/hosts.md` 切换为构建产物 `lib/types/mcp-server-cli.js`（R05）。
- MCP 写入门禁拒绝未知/跨工作区 `supersedes`，召回默认只返回可见活动事实（R07/R08）。
- `/evolution forget` 即时刷新 `Recall` / `VectorIndex`（R11）；`blend()` 融合后重排（R28）；
  去重键绑定工作区与规则标识（R22）；`ingestChains` 消除 `unhandledRejection`（R29）。
- `tsconfig.test.json` 修正 `rootDir`/`exclude`，测试类型检查纳入 `pnpm check`，
  清零全部 30 条测试 TS 诊断（R30）。

### 落地说明
- 本机验收：`pnpm check` 通过（45 个测试文件 / 400 项用例 0 失败；测试类型检查覆盖
  45 个 `tests/*.test.ts`），并修复升级包内 3 项缺陷（L0 短整文件误判、
  contentHash 含遥测、文件锁陈旧回收 TOCTOU），详见 `CHANGELOG-v2.6.0.md` 末节与
  `tests/content-hash-invariant.test.ts`。升级 zip 落地后已删除。

## 2.5.2 (2026-12-20) · Final Consolidated Release：跨宿主 MCP 桥接 + 并发/预算/极性加固

依据 `dsh-self-evolution-v2.5.2-final.zip` 升级包完成落地（详见 `CHANGELOG-v2.5.2.md`
与 `review&fix.md`）：

### 跨宿主自然语言 MCP 桥接（DSH / Codex / Antigravity）
- `src/mcp-server-cli.ts` 正式读取 `EVOLUTION_STORAGE_ROOT` / `EVOLUTION_WORKSPACE` /
  `EVOLUTION_STORAGE_BACKEND` / `EVOLUTION_MCP_WRITABLE`；`--workspace "."` 与宿主
  `cwd` 统一 `path.resolve()` 归一，三端推导出完全一致的 `workspace:<24hex>` 作用域。
- `src/mcp-server.ts` 自动探测 `<storageRoot>/evolution.db`（`--backend auto|file|sqlite`），
  每次工具调用结束即关闭 SQLite 句柄；透传自然语言使用引导（MCP `instructions`）。
- 可选 `--writable` 开放 `evolution_record`，复用 DSH 同一套 G1 证据门禁、极性去重与审计链。

### 存储与并发加固（v2.5.1 合并）
- SQLite 启用 `WAL + busy_timeout=5000`，事务升级为 `BEGIN IMMEDIATE`，新增原子
  `updateRsiState()`（消除多进程丢 tick）。
- 文件后端 `ScopedRsiStateStore.update()` 原子读改写 + 抖动退避 + 死锁回收 + 损坏隔离。
- `PersistentBudgetGuard` 跨进程持久化每日预算熔断：原子 `tryReserve` /
  `commitReservation` / `releaseReservation`、CJK 感知 token 估算、损坏账本 Fail-Closed。
- 条件感知极性冲突引擎 `src/dedup-polarity.ts`；ANSI 安全得分解析器与单调 RSI
  best-quality（`computeNextRsiState`）。

### 落地说明
- 升级包内的 `patches/v2.4.2-to-v2.5.2-wiring.patch` 无法直接套用（非 git 仓库且
  hunk 上下文/行号与本仓 v2.4.2 基线存在偏差），已按补丁语义手工完成
  `src/sqlite-store.ts` / `src/store.ts` / `src/rsi/loop.ts` / `src/index.ts` 的接线。
- 修正三处升级包与既有回归预期的偏差：`assertRsiStoreSupported` 错误信息保留
  `SqliteRsiStore` 关键字、`findDuplicate` 对互补条件分支显式返回
  `polarityConflict: false`、`parseMcpCliArgs` 以 `currentCwd` 解析相对工作区。
- 验证：`pnpm check` 全绿（42 个测试文件 / 385 个用例通过，tsc + build 通过）。

## 2.4.2 (2026-12-18) · 深度审查修复落地：RSI/SQLite 接线、跨进程隔离、成本熔断与 MCP 修复

依据 `dsh-self-evolution-2.4.2-release.zip` 的 `fix_review.md`（F-01～F-18）
完成全部修复在原主仓的落地与接线：

### RSI 与持久化（F-01/F-02/F-08/F-13）
- `SqliteStore` 补齐 RSI 方法（variants / rsi_runs / rsi_state / 账本 / 隔离区）；
  `assertRsiStoreSupported()` 在 `rsiEnabled` 启动期快速失败并给出可操作提示。
- RSI 状态改为 `ScopedRsiStateStore` 按 `experimentId` 分文件隔离，
  `put/getRsiState` 接收作用域参数；写入走 `withFileLock` 跨进程锁。
- FIX 模式不再写入幽灵 bandit 臂（`updateBanditSafe` 仅更新合法策略）。

### 入口接线（F-10/F-11/F-18）
- `loadRsiTasks` 统一走 `loadScopedEvalTasks`（Windows 冒号 scope 路径消毒 +
  新/旧/全局三级回退）。
- `DailyBudgetGuard` 接入反射与 `RSILoop.tick`：调用前 `check()` 硬熔断，
  完成后记账；新增配置 `dailyBudgetUsd`（默认 0.5）与 `dailyMaxCalls`（默认 100）。
- `parseTestScore` 委托 `parseTestScoreV242`，优先读取 Vitest `Tests` 汇总行。

### 安全与数据正确性（F-03/F-04/F-06/F-07/F-12/F-14/F-15/F-16/F-17）
- Schema 全量对齐 7 类持久化记录与 15 类审计事件；证据审计支持行区间哈希与
  全量扫描；G1 repair 原子提交；泄漏守卫双侧归一化；budget 错误分类修正；
  去重器剥离条件从句；反射告警 5 分钟节流；M4 运行时跨工作区泄漏实测。

### MCP 与遥测（F-05/F-09）
- MCP 每次调用读取新鲜磁盘视图，对齐 `defaultExpId` 作用域隔离与 M4 实测，
  默认存储根改用 `os.homedir()`，版本号升至 2.4.2。
- `OtlpFeedbackForwarder` 修复异步加载竞态；本地落盘不再等待远端转发，
  shutdown 转发最多等待 2s，避免网络挂起拖死卸载。

### 测试
- 新增 `tests/revisions-v242.test.ts` 覆盖 F-01～F-18；
- 修复 Windows 路径断言（`tests/mcp-server.test.ts`）与遥测转发阻塞用例；
- `tests/rsi-loop.test.ts` 新增每日预算熔断接线用例。

## 2.4.0 (2026-12-13) · 外部 Review 修复：真实执行 · 泄漏守卫 · 跨宿主移植

依据外部 review 对 v2.3.0 的实证缺陷逐条修复，测试规模从 38 文件 / 327 用例
扩展到 **40 文件 / 363 用例**（`pnpm check` 全绿）。

### 隔离与正确性（review 缺陷 ①②）

- **per-scope 评测集接线修复**：`index.ts` 的 `loadRsiTasks` 改为按
  `experimentId` 分键缓存，作用域集优先、全局集回退——此前硬编码只读全局
  `defaultEvalTasksPath`，导致 `scopedEvalTasksPath` 成为死配置。
- **跨工作区污染修复**：`buildIndex` 与 `onlineSkills` 现在传入
  `experimentId` 过滤 facts 与在线 skill；`applySkillVariant` 按变体自身
  `experimentId` 定位 skill，写回不再串味。

### 真实执行评估（review 能力缺口 1）

- 新增 `src/rsi/executor.ts`：`WorkspaceExecutor` 在工作区影子副本中运行候选
  与父代，按测试计数（vitest/jest/pytest/go/cargo 风格）或退出码给分；
  沙箱拷贝后丢弃，**原工作区文件零污染**。
- `CascadeEvaluator` 增 `codeEval` 通道：`kind === "code"` 时优先真实执行，
  `scoringMode: "execution"`，执行成本计入 `metrics.cost`；未配置或命令缺失
  时自动回退 LLM 判分。
- 默认关闭：需显式配置 `rsiExecEnabled` + `rsiExecCommand`（可选 `rsiExecArgs` / `rsiExecExtensions` /
  `rsiExecTimeoutMs`）。

### 进化搜索质变（review 缺陷 ④）

- **多维 MAP-Elites 网格**：cell 键从退化的 `kind:qualityBucket` 升级为
  `kind:target:q:c:n`（目标粗粒度分组 + 质量/成本/新颖度分桶）。
- **Top-k 择优**：新增 `selectTopK`，统计与淘汰一律在 passed 变体内按
  质量→成本→创建时间排序。
- **Crossover 提案**：新增 `buildCrossoverPrompt`（提取机制重写，非文本拼接），
  要求至少两个 passed 变体才启用。
- **多策略 UCB1 bandit**：`src/rsi/bandit.ts` 在 diagnose/direct/crossover
  之间按历史奖励选择策略，奖励与统计落盘在 `RsiLoopState.bandit`。

### 反思与归因（review 缺陷 ⑤）

- 新增 `src/rsi/taxonomy.ts`：失败分类（empty/budget/protected-path/structure/
  syntax/leakage/regression/no-improvement/heldout-regression/novelty/evidence/
  tooling/unknown），每类带修复提示；FIX 模式提示回灌近期失败类型摘要。
- 归因升级为三通道：显式使用、词面 token 重叠、**结构回响**（规范化代码行
  交集 ≥2）。代码/算法场景不再因「用对了但没用原词」而误撤 skill。

### 泄漏守卫与抗重构（review 缺陷③能力补齐）

- 新增 `src/rsi/contamination.ts`：held-out 文本前置于 L2 评测之前检测
  （40 字符 verbatim 命中或 8-gram shingle 覆盖率 ≥0.35 → 判泄漏失败）。
- 新增 `src/symbols.ts`：TypeScript AST 优先、词法回退的符号区间重定位；
  `staleness.ts` 在 `sha256 mismatch` 且带 symbol 时追加「原在 a-b 行，现移至
  c-d 行」，把合理重构与真实破坏区分开。

### 沙箱与跨宿主（review 缺陷 ③⑥）

- 沙箱命令策略分层：全局拒绝 `-c/-e/-p/-i/--config` 等 → 每命令拒绝表 →
  每命令选项允许表 → 子命令 allow/deny；允许 python/pytest/uv/cargo/go/
  dotnet/java/npx/pnpm 的**只读或验证类**子命令（git 仍禁 push/pull/fetch 等）。
- `mcp-server.ts` 不再强依赖 DSH 主仓：SDK/zod 解析顺序改为「插件自身 →
  尽力尝试 DSH 主仓」，两者皆无时给出安装指引；新增 3 个只读工具
  `evolution_recall_facts` / `evolution_archive_query` / `evolution_rsi_status`。
- 新增 `docs/hosts.md`：DSH 原生、独立 MCP 桥接、Codex、Antigravity 的接入
  方式与最小验证步骤。

## 2.3.0 (2026-12-13) · Owner Review 全量修复与进化搜索质变

依据 `reports/owner-review-v2.2.0.md` 一次性完成 P0（评估效度与写回安全）、
P1（闭环契约）与 P2（进化搜索质变）修复，不拆分小版本。测试规模从
35 文件 / 305 用例扩展到 **38 文件 / 327 用例**（`pnpm check` 全绿）。

### P0 · 评估效度与写回安全修复

- **L2/L3 数据泄漏修复**：新增 `splitTasksDeterministic`（FNV-1a 按任务 id
  确定性切分，默认 30% 独立 held-out，0/1 任务不伪造回归）；任务集改为
  首次评估时惰性加载（per-scope 优先），消除启动异步 push 竞态。
- **评估从「名字检索」升级为「内容效用」**：接入 G2 `judgeSkillUsefulness`
  （LLM 阅读候选与父代全文逐题对比，种子对比无候选基线）；判分不可用时
  整体回退检索评分，且 `buildIndex` 现在索引**全量 facts + 在线 skills**
  （同名替换），修复旧版只索引单个 override 导致 `baselineScore` 恒 0。
- **父代基线漂移修复**：父代 skill 快照直接由 `parent.payload` 构造，
  不再错用已被覆盖的在线版本。
- **TypeScript 冒烟修复**：`SandboxRunner.typecheckCandidate` 用 Node 内置
  `stripTypeScriptTypes`（strip → transform 兜底）进程内擦除类型后跑
  `node --check`；unified diff 走结构校验；`tsc --noEmit` 固定形式纳入
  白名单，工具描述与实际能力对齐。
- **写回安全（clowder 写前账本 + 隔离区）**：
  - 写回前快照旧版 `content`/`description` 到 `rsi/quarantine/`，写前落
    `rsi/ledger/`（`pending → done / aborted / rolled-back`）；
  - 同步 frontmatter `description`，并重置 `evalStatus: "pending-eval"`，
    通过 `onAfterApply` 自动刷新召回索引并入队 **G2 复评**；
  - `onApplySkill` 返回 `false` 或 frontmatter `name` 与 target 不符时
    **不标 applied**（保持 `accepted`，账本落 `aborted`）；
  - 新增 `/evolution rsi rollback <id>` 一键还原写回前版本；
  - 修复 `atomicWrite` 不自动创建父目录导致新子目录写入 `ENOENT` 的问题。

### P1 · 闭环契约补齐

- **supervised 模式落地**：`/evolution rsi approve <id>` 人工批准后写回；
  `/evolution rsi tick [n]` 支持连续跑 1–20 代。
- **真实 cost 轴**：由 LLM 判分调用次数、处理字符量、沙箱执行次数与耗时
  归一化到 0–1，替代旧版恒为 1 的 `level / 3`。
- **并发与幂等**：`tick()` 串行互斥锁（并发不丢代数）+ UUID 后缀唯一 runId。
- **修剪死锁修复**：`selectPruneVictims` 硬保护 `applied` 与 `bestVariantId`，
  软保护 cell 精英与谱系父代，保证档案不超硬上限；清理 `void byId` 死代码。
- **停滞接入策略**：`isStagnated` 为真时切换 `objectiveFor` 为强制结构性
  探索 / 跨灵感组合，不再空转。

### P2 · 进化搜索质变（DGM / OpenEvolve / ShinkaEvolve）

- **DGM 两段式提案**：`buildDiagnosisPrompt`（诊断失败任务与根因）→
  `buildProposalPrompt`（生成修改）；动态全量评测门槛（第二高分，下限 0.4）
  未达时跳过昂贵 L3 判分。
- **OpenEvolve 算子与侧信道**：SEARCH/REPLACE 局部 diff 变异（唯一精确匹配、
  顺序应用、`EVOLVE-BLOCK` 外只读强制回滚）；artifacts 记录失败任务与
  `redactSecrets` 脱敏错误摘要并回灌下轮 prompt；public/private 指标分离
  （不向 LLM 暴露 held-out 细节与精确私有分）。
- **真 MAP-Elites 与岛迁移**：`computeCellElites` 同格竞争（passed 变体按
  quality/cost/时间占位）、`bestPassedVariant` 绝对最优追踪、`planIslandMigration`
  每 10 代环状复制精英到相邻岛（`migrant` 标记）；岛分配改为 `kind|target`
  稳定哈希，修复跨代跳岛。
- **ShinkaEvolve 样本效率**：novelty 门禁拒绝后**排斥父代重采样**（≤3 次，
  父代耗尽回退种子提案）；语义灰区（默认余弦 ≥0.92）交 LLM `noveltyJudge`
  仲裁（解析失败宁放勿杀）；档案全失败或停滞时进入 **FIX 模式**（携带失败
  变体 + 错误输出 + 祖先链定向修复）；灵感按质量**升序**注入（利用近因偏好）。

### 附带修复

- **`g2-llm-judge.ts`**：真实 DSH `SubagentRuntime` 只有 `startActivation`，
  旧版调用不存在的 `subagents.start` 导致生产环境 G2 LLM 判分**永远静默
  回退检索评分**。现同时支持 `startActivation` 与 `start`，G2 与 RSI 的
  LLM 内容判分在生产环境真正生效。
- 新增 `src/rsi/types.ts` 统一契约出口，消除文档结构漂移。

## 2.2.0 (2026-12-12) · RSI 进化循环

从「蒸馏器」到「RSI 系统」：在既有证据驱动记忆 + skill 晋升 + G2 评测之上，
增加受控的**变异-评估-归档循环**。设计文档见 `docs/rsi-design.md`。

### 新增

- **`src/rsi/` 模块**（6 个文件，约 1500 行）：
  - `types.ts` — `RsiProposal` / `RsiConfig` / `TickResult` 循环契约。
  - `archive.ts` — 变异档案算法：Pareto 支配/前沿、MAP-Elites feature grid
    （`kind:qualityBucket`）、FNV-1a 确定性岛屿分配、token-Jaccard novelty
    门禁（默认 0.05）、父代采样（前沿 ×5 + 1/(1+children)）、灵感样本采样、
    停滞检测（连续 5 个无果 tick）、谱系查询（环防护）。
  - `sandbox.ts` — `SandboxRunner`：一次性临时目录 + `realpath` 物理边界
    复验（symlink-safe）+ 命令白名单（`node`/`git`）+ argv 穿越/绝对路径
    拒绝 + 最小环境变量。
  - `proposer.ts` — `RsiProposer`：档案现状 + 父代 + 灵感样本 + 硬约束
    （`DEFAULT_HARD_CONSTRAINTS`）装配提示，子代理产出结构化变异提案。
  - `evaluator.ts` — `CascadeEvaluator`：L0 静态 → L1 沙箱冒烟
    （`node --check`）→ L2 基准任务（复用 G2 `EvalTask`，候选/父代双索引
    对比）→ L3 held-out 回归；短路式，cost = 到达层级/3。
  - `loop.ts` — `RSILoop` tick 状态机：propose → gate → evaluate →
    archive → apply；运行记录 `evolution.rsi-run.v1alpha1`；错误入档
    （失败即数据）。
- **变异档案存储**（`EvolutionStore` 扩展）：`variants/` 目录 +
  `putVariant` / `getVariant` / `listVariants` / `updateVariantStatus` /
  `deleteVariant`；`updateSkillContent`；RSI 状态 `rsi/state.json` 与运行
  记录 `rsi/runs/`；variant 全量字段 contentHash（篡改可检测）。
- **3 个新模型工具**（`rsiEnabled: true` 时注册）：
  `evolution_rsi_tick` / `evolution_archive_query` / `evolution_sandbox_test`。
- **2 个新 `/evolution` 子命令**：`rsi status|tick|pareto|lineage`、
  `archive variants|runs`。
- **6 个新配置项**：`rsiEnabled`（默认 false）、`rsiMode`（observe /
  skill-only）、`rsiProposalsPerTick`、`rsiMaxVariants`、
  `rsiNoveltyThreshold`、`rsiProvider`。
- **测试**：`tests/rsi-archive.test.ts`（22 用例）、`tests/rsi-sandbox.test.ts`
  （7 用例）、`tests/rsi-loop.test.ts`（10 用例）。全套 35 文件 / 303 用例
  全过。

### 安全

- RSI 默认关闭、默认 observe 模式（变异只入档不写回）；写回需显式
  `rsiMode: "skill-only"`，且走 store（权威 + 审计）→ runtime 注册 →
  SKILL.md 三通道。
- 候选代码只在一次性沙箱目录中执行；`code` 类变异永不自动写回工作区。
- **沙箱硬化（依据 clowder-ai 分析报告）**：敏感路径拒绝列表
  （`.env*`/`*.pem`/`*.key`/`id_rsa*`/`.git`/`secrets`，词法层+物理层
  realpath 后各查一次）+ 选项注入防护（除固定 `node --check` 外拒绝
  `-` 开头参数，堵 `git -c core.hooksPath=…`、`node -e …` 类注入）。
  对应报告 `reports/clowder-analysis.md` §2.2/§2.3。

### 修复

- `tests/mcp-server.test.ts`：默认存储根断言由 POSIX `startsWith("/")`
  改为 `path.isAbsolute`（Windows 兼容）。

## 0.4.4 (2026-11-27) · v0.4.3 深度 review 的回归修复

对 v0.4.1–v0.4.3 三轮修复引入的新代码做专项审计，发现并修复一个
**会造成真实数据丢失的 P0** 和三个 P1/P2：

### P0 · 防篡改校验误杀全部存量 skill（含迁移）

- **问题**：v0.4.3 的加载时 contentHash 复验按"记录当前完整状态"重建
  payload，但旧代码的 skill 变更路径（`updateSkillEvalStatus` /
  `updateSkillUtility` / `recordSkillFollow` / `retireSkill` /
  `reopenSkillEval`）**从不重算哈希**——存量记录的哈希停留在 putSkill
  时代。实测本机真实库：21 个 skill 全部被判"篡改"跳过，重启后 skill
  记忆清零（facts 不受影响，532 条全部正常——facts 写入后不可变）。
- **修复（双管齐下）**：
  1. **变更即重算**：新增 `touchSkill()`（sqlite 侧为 `updateSkillRow`
     内联同逻辑），所有 skill 变更路径统一经它落盘，contentHash 覆盖
     当前完整状态（含 evalStatus/evaluatedAt/utility/followMisses）。
  2. **存量自愈迁移**：加载时依次尝试 4 种 payload 形态（当前 / 旧-
     evalStatus 按存储值 / 旧-写入时 pending-eval / 最老-无 evalStatus
     键），命中旧形态 → 接受并重写为新哈希（一次性迁移，之后走严格
     校验）；全部不匹配才判篡改。实测本机 21 个存量 skill：19 个命中
     pending-eval 形态、2 个命中无 evalStatus 形态、0 个真篡改；
     迁移后二次加载零告警。
- **回归测试**：`v043-audit.test.ts` 新增"变更后跨重启存活"与"旧形态
  迁移"两个用例。

### P1 · compactAudit 删除未合并的损坏文件

- **问题**：合并循环里解析失败的旧 audit 文件被跳过，但结尾的删除循环
  按**全量 legacy 清单**删除——不可读文件被丢弃且从未进入归档，违反
  "只追加审计链"承诺。
- **修复**：只删除**成功合并**的文件；解析失败的原样保留，留待人工检查。

### P2 · dedup 极性正则误报

- **问题**：「要不要加缓存」中的「不要」被 NEGATION_RE 判为否定标记，
  疑问句被误当否定结论，可能触发错误的 polarityConflict 自动取代。
- **修复**：负向后行断言 `(?<!要)不要` 排除「要不要」。

### P2 · 被取代事实的 BM25 统计残留

- **问题**：`addFact` 的 visibleFacts 过滤把被取代事实移出 `facts` 数组，
  但其 tokenFreq/docLen/postings 未清理——文档长度继续计入 avgLen，
  长度归一化随 supersede 次数漂移，倒排里留幽灵条目。
- **修复**：过滤后同步清理不可见事实的全部索引统计。

### 审计确认无问题的项（记录在案）

- `putCapped` 容量淘汰：插入序淘汰最旧，活跃会话持续 set 刷新不会被误汰。
- staleness 记忆化的删除文件路径：stat 抛错落入外层 catch → missing，正确。
- `matchGlob` v0.4.3 语义：16 个用例实测通过；`*.dsl` 匹配 `.dsl` 属
  deny 侧过度保护（安全方向），保留。
- 自动 supersedes 路径：目标 id 来自 dedup.existing（必在 existingFacts
  中），无需二次校验；显式 supersedes_fact_id 的验证在 dedup 之前完成，
  顺序正确。

## 0.4.3 (2026-11-27) · 检视意见第三批：审计维护 + 修正闭环 + 防篡改 + 保护加固

### 审计（audit）

- **按天 jsonl 追加**：新事件写入 `audit/YYYY-MM-DD.jsonl`（单行一次
  append），替代一事件一文件（本机已 767 个且只增不减，listAudit 全目录读）。
- **启动合并**：`compactAudit()` 把旧布局（`ev_*.jsonl`）追加进月度归档
  `archive-YYYY-MM.jsonl` 后删除原文件；追加先于删除，崩溃窗口只可能产生
  eventId 双份（listAudit 按 eventId 去重），不丢事件。
- **保留期**：新增 `auditRetentionDays` 配置（默认 **0 = 永久保留**，维持
  "只追加审计链"承诺；合规/磁盘约束下显式开启）。SQLite 后端同接口
  （`DELETE ... WHERE occurred_at < cutoff`）。
- `listAudit` 双布局读取 + 去重；SQLite `listAudit` 的 LIMIT 下推 SQL。

### 修正闭环（dedup 极性检测）

- 词面高度相似但**否定标记相反**的结论对（如「必须附完整调用链证据」vs
  「不需要有…」，相似度 0.815——正好落在 0.85 判重阈值之下）旧实现直接
  放行 → 矛盾共存且都注入。现在极性冲突走独立门槛（相似度 ≥ 0.7），
  **不拒绝、自动带 `supersedes` 入库**，旧事实退出召回/注入（可恢复，
  仍在 store 与审计链）。已知局限：工具名级矛盾（pnpm vs npm）检测不到，
  属语义软规则范畴。

### 防篡改

- 文件后端加载时**重算 contentHash**（按写入时同构 payload 重建），
  不匹配 → 跳过并大声警告。旧实现哈希只写不验，手改
  `.dsh/evolution/facts/*.json` 可注入任意"记忆"。

### 保护路径加固（self_modify deny 列表）

- **任意深度匹配**（gitignore 语义）：含 `/` 且不以 `/` 开头的模式不再
  根锚定——旧实现 `docs/**` 盖不住 `pkg/docs/x.md`；前导 `/` = 显式根锚定。
- **大小写不敏感**：macOS/Win 文件系统不区分大小写，`Package.json` 与
  `package.json` 是同一个文件；Linux 上宁可过保护。
- 新增默认保护项：`.git/**`、`.github/**`、`.gitlab/**`、`.env*`、
  `pnpm-lock.yaml`、`package-lock.json`、`yarn.lock`。

### 其他

- 会话级 Map（注入窗口/节流/反思器等 8 个）加 **256 容量上限**（插入序
  淘汰最旧），长驻宿主慢泄漏收口。
- `evolution_search.limit` 夹到 1–50（旧实现无上限，`limit: 10000` 会把
  全语料倒进上下文；MCP 侧本就 1–20）。
- `/evolution show <mod_id>` 现在真的能显示修改提案（help 文本一直承诺
  但处理器从未实现）。

## 0.4.2 (2026-11-27) · 检视意见第二批：性能收尾 + DSH 0.2.2-rc.5 对齐

### 性能

- **BM25 倒排候选集**（`recall.ts`）：维护 `term → docIds` postings，search 只对
  「至少命中一个查询词」的候选文档打分（未命中文档得分恒 0，本就被过滤）；
  idf 与文档长度归一化分母提升到每词/每文档一次（旧实现每文档×词重算
  `Math.log`）；打分与 matchedTerms 改用唯一查询词（长 CJK 种子里重复词占
  95%+，重复计权本就是查询构造伪影）。实测每轮 `buildMemorySection`：
  **524 条 238ms → 1.2ms（198×）**，3200 条约 55s → 4.7ms。
- **SQLite LIMIT 下推 + 语句缓存**（`sqlite-store.ts`）：`selectPayloads`
  把 `LIMIT` 推进 SQL（旧实现全表取回 + 全量 `JSON.parse` 后 JS slice）；
  新增 `idx_facts_created` / `idx_skills_created` 单列索引（无 experiment
  过滤的全量查询不再退化成临时 B-tree 排序）；预编译语句按 SQL 文本缓存。
  实测 `listFacts(limit=200)` @4000 行：约 10.5ms → **0.31ms（34×）**。
- **dedup token 记忆化**（`dedup.ts`）：按 contentHash 缓存已分词集合
  （facts 写入后不可变），`evolution_record` 每次写入不再重分词全语料
  （3200 条 ≈ 21ms/次 → 命中缓存近 0）。
- **惰性 transcript**（`reflector.ts` / `index.ts`）：`transcript` 接受
  thunk，只在反思真正触发的轮次构建（旧实现每轮构建完整字符串，9/10 轮
  被丢弃）。
- **avgLen 增量维护**：写入/移除单文档时用运行长度和更新平均文档长度，
  不再 O(N) 重算。
- **向量按写落盘**：写入补嵌后即 persist（内部串行 + 原子写），旧实现
  只在 boot 落盘——会话内新增向量重启后全部重嵌（API 成本）。

### DSH 0.2.2-rc.5 对齐（devDependencies 0.1.2-rc.1 → 0.2.2-rc.5，cordis 4.1.0）

本机 harness 已是 0.2.2-rc.5，旧 devDeps 让 `pnpm check` 验证的是两年前
的 API 表面。升级暴露并修复三处真实漂移：

- `subagents.start(provider, spec)` → **`startActivation(spec)`**（
  `reflector.ts`；spec.provider 携带 backend，delivery: "caller"，返回
  `{ result, dispose }` 语义不变）。0.2.2 移除了 per-call `toolFilter`
  （限制下沉到 provider descriptor 层），反思子代理的工具约束退回
  prompt 级。
- `SessionTelemetryCoordinator(ctx, backend, "live")` → 选项对象
  `{ capture: "live" }`（`telemetry-backend.ts`）。
- `ToolRuntime` 的 `mode` 配置项已移除（z.never）——smoke 测试不再传。

### 修复

- `Recall.index()` 现在只为可见文档建 token 索引（旧实现把被过滤的
  墓碑/被取代事实也建了 tokenFreq，白占内存）。

## 0.4.1 (2026-11-26) · dsv4.1 检视意见修复

### P0 · 性能与正确性

- **BM25 `df` 预计算**（`recall.ts`）：`df` 原先在 `bm25()` 内对每篇文档 ×
  每个查询词做全语料扫描，单次 `search` 为 O(查询词数 × N²)。现在每个唯一
  词只算一次，实测 524 条（本机真实规模）每轮注入 238ms → 8ms（约 30×），
  1600 条 2.68s → 24ms（约 110×）。打分语义不变。
- **召回索引不再被静默截断**：`store.listFacts/listSkills` 的 `limit` 改为
  **必填**（编译器强制每个调用点声明意图）。此前 reflector 的
  `reindexRecall` 用默认 200/100 截断——本机 524 条事实在第 10 轮反思后
  62% 召不回，直到重启。同步修复 `evolution_promote`、MCP 桥（5 处）、
  `/evolution list|review`（4 处）的同类漏点。
- **证据哈希锚定行区间**（新增 `evidence-hash.ts`）：此前 sha256 只覆盖整
  份文件，`startLine/endLine` 不参与哈希——无关编辑误标 STALE（假阳性），
  任意行区间都可断言文件内容（假阴性）。现在声明值命中「整文件」（旧记录
  兼容）或「行区间」任一口径即通过；staleness 按区间判定，引用行未变的
  编辑不再误伤。
- **过期快照周期刷新**：此前只在启动时重建，会话中途编辑被引用文件后，
  只要 agent 不调 `evolution_search`，注入里永远没有 `[STALE]` 标注。
  现在 turn/end 以 30s 节流刷新，配合 `(path, mtimeMs, size)` 记忆化，
  未变文件只花 stat 代价。
- **promote 证据复验 + 磁盘通道准入**：promote 产物（会作为策略注入、
  重启后成为 user skill）的 evidenceRefs 现在当场重验；SKILL.md 只在 G2
  翻 **verified** 后落盘（旧实现在 pending-eval 就写，DSH 重启会把从未
  通过评测的 skill 当 user skill 复活，G2 准入被绕过）；启动 reconcile
  同时清理 tombstoned 与 pending-eval 残留。
- **gating 默认关闭 self_modify 工具**：`enableSelfModify=false`（默认）时
  不再注册 `evolution_self_modify`——guard 恒 deny，工具 schema 每轮白占
  约 225 token。

### P1 · 有效性

- **promote 真聚类**：只查数量改为要求 subject 词面 Jaccard ≥ 0.5（与
  promoter 聚类阈值一致）；错误消息报告缺失/跨 experiment 的 fact id；
  同一簇重复晋升幂等返回已有 skill（旧实现生成第二条记录、共享同一
  SKILL.md 路径，墓碑一个会删掉另一个的文件）。
- **修正路径**：`evolution_record` 新增 `supersedes_fact_id`——被取代的旧
  事实从召回/注入隐藏，dedup 放行。此前 stale 事实唯一出口是人类专属的
  `/evolution forget`。
- **forget 真正生效**：墓碑副本与被取代事实不再进 BM25 索引（旧实现照常
  注入，等于把错误结论复制一份继续用）；审计链仍保留原文。
- **可用性**：evidence gate 一次收集全部失败 ref（旧实现遇首个即抛，agent
  要多轮往返）；行区间校验先于哈希（坏区间不被哈希不匹配掩盖）；错误消息
  直接给出实际整文件与区间两个哈希；`./` 前缀与 `src//x.ts` 归一化放行
  （此前被判"路径穿越"）；`lineCount` 修正 off-by-one（换行结尾的文件
  多算一行，幻影行曾被判有效）；guidance 补 `[STALE: …]` 语义说明。

### 文档

- README：证据保鲜 / Skill 提升 / 数据边界（补 `~/.dsh/skills`）描述与
  代码对齐；测试计数更新。
- `docs/DEPLOY.md`：构建产物路径 `lib/index.js` → `lib/types/index.js`
  （`outDir` 为 `lib/types`，旧验证步骤必然失败）。

## 0.4.0 (2026-11-26)

### 新增 · 弱 skill / 偏离 skill 自动淘汰

此前 skill 一旦通过晋升评测就终身有效——判分误差、当时有用后来失效、
或工作区演进导致指导过时的 skill 没有任何退出机制（效用闭环只在配置
了 `outcomeWatch` 时工作）。v0.4 补齐三条互补的淘汰通路：

- **证据传导（内容偏离）**：skill 的过期状态 = 其源事实中最坏的状态
  （`skillStalenessStatus`）。源事实被编辑/删除后，skill 注入行尾标注
  `[STALE: …]` 或按 `staleSkillPolicy` 直接排除（默认 annotate）——
  把 facts 已有的 staleness 机制传导到 skill 层，skill 不再"看起来和
  新鲜策略一模一样"。
- **周期性重评（弱 skill）**：`reevalIntervalDays`（默认 7，0 = 关闭）
  到期的 verified skill 由 24h 节流的 sweep 重开为 pending-eval（
  `reopenSkillEval`，写审计），走既有 G2 LLM 判分全链路重新翻转；
  `reevalMaxPerSweep`（默认 3）限制每轮 LLM 开销。无判分接缝时跳过
  （检索评分回退是自证循环，对重评不可靠）。`evaluatedAt` 记录翻转
  时间，旧数据以 createdAt 兜底（升级后首轮逐步全量重评一遍）。
- **跟随率（弱 skill，零配置）**：每轮注入窗与 agent 输出做词面比对
  （≥2 内容词 = 遵循），注入后连续 `followRetireMisses`（默认 8，
  0 = 关闭）个窗口未被遵循 → 淘汰。不依赖 outcomeWatch，纯文本比对。
  计数持久化在 skill 记录（`followMisses`），值不变不写盘。

三条通路淘汰时走与效用闭环相同的 tombstone 三通道闭环（撤销 runtime
注册 + 删除 SKILL.md + 清向量）并写审计；重评期间 skill 对注入层
不可见（pending-eval），直到判分重新翻转。

### 新增配置

| 配置 | 默认值 | 说明 |
|---|---:|---|
| `staleSkillPolicy` | `annotate` | 源事实过期 skill 的注入策略：annotate / exclude / keep。 |
| `reevalIntervalDays` | `7` | verified skill 周期性重评间隔（天），0 = 关闭。 |
| `reevalMaxPerSweep` | `3` | 每 24h sweep 最多重评的 skill 数。 |
| `followRetireMisses` | `8` | 连续未遵循窗口数淘汰阈值，0 = 关闭。 |

## 0.3.0 (2026-11-26)

### 效度修复（P0）

- **G2 评测接入 LLM 判分**：原评测用 BM25 检索排名作为 skill 分数，测的是
  「能否被检索到」而非「是否有用」——措辞匹配但内容空洞的 skill 能通过，
  且探针任务（query 取自 skill 自己的源事实）是自证循环。现新增
  `g2-llm-judge.ts`：有 subagent 接缝时，LLM 阅读 skill 内容对任务的真实
  效用（0-1），与「最相关替代 skill」的分数对比；判分不可用（无接缝 /
  subagent 失败）自动回退原检索评分。判定入口 `decideVerdict` 不变。

### 新增

- **事实去重**：`evolution_record` 写入前与同 experiment 的高相似事实做
  Jaccard 比对（默认阈值 0.85），拒绝重复入库并指向已有事实——避免重复
  结论稀释 BM25 IDF、浪费注入预算。
- **效用闭环接线**：`ingestWorkspaceOutcomes` 此前已实现但从未接入运行时
  （死代码）。现于 turn/end 触发（60s/会话节流），outcome 记功给本会话
  实际注入过的 skill，EWMA 更新后自动淘汰低效用 skill（tombstone + 三通
  道清理）。新增 `outcomeWatch` / `outcomeAlpha` / `outcomeRetireThreshold` /
  `outcomeMinSamples` / `outcomeMaxScanFiles` 配置。
- **细粒度归因**：outcome 记功不再「会话注入全量」，而是按 skill 内容词
  是否出现在 agent 输出中（`selectCreditedSkills`，非虚词 token 比对）——
  剔除明确无关的 skill，EWMA 不再被搭便车项稀释。
- **混合召回（可选）**：新增 `embedder.ts`（OpenAI 兼容客户端，原生
  fetch）+ `vector-index.ts`（向量持久化 + 余弦检索）。配置 embeddings
  端点后，BM25 词面候选与向量语义候选按权重融合排序；未配置时纯 BM25
  （零网络依赖不变）。向量在 turn/end 后台预计算，规避注入层同步约束。
- **SQLite 存储后端（可选）**：`storageBackend: "sqlite"` 切换到
  `sqlite-store.ts`（Node 22 内置 `node:sqlite`，零 native 依赖）——事务
  写入 + 单文件存储，适合大记忆库。默认 file 后端不变；惰性加载 node:sqlite
  （file 用户不触发 ExperimentalWarning）。

### 性能

- **索引增量更新**：`Recall` 新增 `addFact` / `removeFact` / `addSkill` /
  `removeSkill`（O(单文档)），写入后不再全量重建（O(全语料) 文件 I/O +
  分词）；`StalenessIndex.markFresh` 单条登记（写入时证据刚过闸门）。
- **写入缓存**：`EvolutionStore` 启动时全量加载 facts/skills 进内存，
  写入同步维护——`listFacts` / `listSkills` 不再每次 readdir + 逐文件读
  （reindex / staleness 复验的 O(N) I/O 热路径瓶颈）。

### 深度审查修复（review）

三路并行深度审查（判分/去重、运行时接线、存储）发现问题的修复：

- **G2 判分**：子代理 dispose 泄漏与未捕获异常、prompt 模板字符串替换的
  `$&` 注入、判分无超时（挂起永久阻塞评测队列，现 60s）、分数解析取
  首个匹配可能命中分母（"0.5 in 10.5"）、失败告警刷屏（warnOnce）。
- **provider**：无可见替代时 baseline 硬编码 0 偏袒被测 skill → 真实判分
  空 guidance；probe 吃满 maxTasks 预算饿死文件任务 → 探针/文件任务交错。
- **运行时接线**：outcome 并发摄取写坏 seen.json（per-stateFile 串行化锁
  + 随机 tmp + 损坏读取告警）；G2 评测 dispose 无 abort 路径（注册表统一
  drain，5s 宽限防挂死）；topic-switch 检测用 boost 指纹（跨话题残留）→
  种子指纹；blend 归一化除 0 破坏不变量；效用归因窗口化（摄取后清窗 +
  `minOverlapTerms=2`）；摄取失败回滚 60s 节流槽位、cwd 缺失不占槽位。
- **存储**：向量只在启动落盘（运行期写入崩溃即丢）→ 写入路径补嵌 +
  `persist` 串行化；补嵌有界并发（4）+ 单文档隔离；retire 同步清向量；
  损坏向量文件备份 `.corrupt-*` + 告警 + 形状校验；移除 sqlite 从未被
  任何查询读取的 `eval_status` 投影列与索引（老库残留列不再写入）。
- **去重**：纯 Jaccard 漏包含关系 → `max(Jaccard, containment)`；tags
  参与相似度可绕过去重 → 只算 subject+statement；跳过墓碑副本。
- **outcomes**：提取失败的文件也按内容 sha 记 seen（否则每轮重复读盘
  重提取；内容变更后自然重处理）。

### 修复

- `inject.ts` 头部注释 `maxContextTokens` 默认值 600 → 实际 1000。

## 0.2.2 (2026-11-24)

### 修复（P0）

- **召回种子鲁棒性**：注入查询不再只取最近一条用户消息。现收集最近最多
  3 条非琐碎用户消息（附和/推进/纯标点/纯数字选项被过滤）+ 最近一条
  非琐碎 assistant 陈述；短指令（"继续"）不会让 BM25 退化为按目录名猜测。
- **证据过期检测**：新增 `staleness.ts`。启动与每次写入后全量复验证据
  sha256，`evolution_search` 前增量刷新当前工作区；文件已被编辑/删除的
  事实按 `staleFactPolicy` 标注（默认行尾 `[STALE: …]`）或过滤，不再
  "看起来和新鲜事实一模一样"。
- 补齐效用闭环（P2）在 store 层缺失的 `putOutcome` / `retireSkill` /
  `updateSkillUtility` 三个方法。

### 打包

- 开发依赖全部改为 npm 版本范围（`@deepseek-ai/*` 已发布到 npm），移除
  本地 `link:` 布局依赖——插件可在任意目录独立安装与构建。

## 0.2.1

### 修复

- G2 评测器三处结构性缺陷：基线死代码（无注入基线两分支同为常数）、
  被测 skill 不可见（pending-eval/tombstoned 的目标永远召不回，注入版
  恒为空）、评测任务跨域（全局元问题对域 skill 是噪声）。判定规则收紧
  为"无回归且至少一对严格改进"。
- 注入加固：预算逐行裁剪（不再截断半条事实）；token 估算 CJK 感知；
  relativeFloor 语言无关噪声过滤；条目字符上限 120 → 220。
- 证据门禁 repair 模式：截断哈希（≥8 hex 前缀）刷新为完整值、endLine
  越界 clamp；全长哈希不匹配仍硬拒绝。

## 0.2.0

- SKILL.md 落盘通道（`~/.dsh/skills/<name>/SKILL.md`），重启后由
  skill-filesystem 恢复为用户技能；G2 tombstone 时三通道闭环（撤销
  runtime 注册 + 删除落盘文件）。
- skill 提升产出策略模板（情境→动作→依据→反例）。
- telemetry 复合 file backend：轨迹全量落本地 `traces/`，feedback 可选
  转发 OTLP 端点（默认关闭）。

## 0.1.0

- 首个可用版本：证据门禁事实记录、BM25 召回（CJK bigram 分词）、系统
  提示注入、skill 提升、周期反思、只追加审计链、自修改提案审计、
  `/evolution` 命令、按工作区路径哈希隔离记忆。
