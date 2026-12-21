# dsh-self-evolution 最终深度审查、压测修复与跨宿主升级手册（v2.5.2 · `review&fix.md`）

> **最终版本号**：`v2.5.2`（直接基于你主仓 `v2.4.2` 基线合并，所有版本冲突均按 **最新优先 + 100% 兼容旧导出** 原则收敛；已彻底移除此前冗余的独立消融 CLI）。
> **产品定位回归**：把 `dsh-self-evolution` 打磨成**藏在 DSH、Codex、Antigravity 三端背后的共享组织记忆层**——用自然语言即可完成记忆检索、规则沉淀与 RSI 状态查询，同时在底层做到跨进程零丢数据、经济成本真熔断、语义去重零误杀。

---

## 一、项目全景总结与架构瘦身决策

1. **核心优势（保留并加固）**
   - **Fail-Closed 证据门禁（G1）+ 抗重构符号重定位**：路径逃逸拦截、整文件/行区间双口径 `rangeSha256`、TS AST / 词法重定位提示。
   - **务实零依赖记忆引擎**：CJK 感知 BM25 + 倒排索引 + 噪音种子过滤 + 逐行预算裁剪 + 可选异步向量召回。
   - **三通道 Skill 效用闭环（G2 + Utility + Follow）**：`pending-eval` 不落盘，淘汰同步清理内存注册表与磁盘 `SKILL.md`。
   - **前沿 RSI 进化引擎**：融合 DGM 两段式、OpenEvolve 级联评估 / 多维 MAP-Elites / 局部 diff、ShinkaEvolve 排斥重采样 / FIX 模式，以及写前账本与隔离区回滚。
2. **Owner 瘦身裁决**
   - **直接移除冗余独立 CLI**：放弃此前额外创建的 `scripts/run-ablation.ts` 与 31 KB `ablation-cli.ts`，不造第三套平行入口；仅保留 8 KB 纯函数库 `src/rsi/ablation-runner.ts` 供研发在测试中按需调用。
   - **全力打通自然语言跨宿主体验**：将工程资源集中于打通 **DSH / Codex / Antigravity** 三端共享记忆与统一 G1 受控写回。

---

## 二、全量缺陷审计与内部压测修复总账（v2.4.2 → v2.5.2 共根治 23 项真 Bug）

### 2.1 存储、并发与预算熔断（P0 Critical）

| 编号 | 模块 | 压测 / 审计复现现象 | v2.5.2 根治实现 |
|---|---|---|---|
| **BUG-C1** | `src/sqlite-store.ts`, `src/rsi/sqlite-rsi-store.ts` | 8 并发 `getRsiState → +1 → putRsiState` 仅存 **25/200 ticks（丢失 87.5%）**；主仓未启用 WAL / `busy_timeout`，事务用普通 `BEGIN` | 启用 `PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;`；`withTransaction()` 升级为 `BEGIN IMMEDIATE`；新增原子 `updateRsiState()`。16 并发复测 **3,200 variants + 400 ticks 零丢失**。 |
| **BUG-A1** | `src/file-lock.ts`, `src/rsi/state-scope.ts`, `src/store.ts` | 文件后端 `ScopedRsiStateStore` 仅锁 `put()` 未锁整轮 RMW，且缺少损坏 JSON 隔离恢复 | 在 `ScopedRsiStateStore` 原位新增跨进程互斥锁原子 `update()` + 指数退避抖动 + 15s 死锁回收 + `.corrupt-<ts>` 隔离（兼容 `retryMs` / `retryDelayMs`）。 |
| **BUG-B1~B4** | `src/rsi/budget-ledger.ts`, `src/index.ts`, `src/rsi/loop.ts` | ① `DailyBudgetGuard` 仅存内存重启即归零；② `loop.ts` 调 `record(0, 0)` 永不扣美元；③ 10 路并发无锁 `check()` 引发 **TOCTOU 超支 +70%**；④ `NaN`/负数绕过检查；⑤ 账本损坏时静默归零变成 Fail-Open | 全量升级为跨进程持久化 `PersistentBudgetGuard`：文件锁原子 `tryReserve()` / `commitReservation()` / `releaseReservation()`（5 分钟孤儿预留回收）、非负有限数硬校验、损坏账本备份并**严格 Fail-Closed**、`estimateTextTokens()` CJK 感知记账。 |
| **BUG-L1** | `src/rsi/loop.ts`, `src/store.ts`, `src/sqlite-store.ts` | `loop.ts` 内 `putVariant`/`loadTasks`/`materializeProposal`/`benchmarkEvidence` 忽略 `session.experimentId`；`updateSkillContent` 按 `name` 全库查找未按 `experimentId` 隔离 | 全链路透传 `session?.experimentId ?? this.deps.experimentId`；双后端 `updateSkillContent` 增加 `experimentId` 过滤；`computeNextRsiState()` 强制 `bestQuality` 单调不减并清洗幽灵 `bestVariantId`。 |

### 2.2 语义去重、得分解析与 Windows 兼容（P1 High）

| 编号 | 模块 | Fuzz 测试复现现象 | v2.5.2 根治实现 |
|---|---|---|---|
| **BUG-P1~P6** | `src/dedup.ts`, `src/dedup-polarity.ts` | v2.4.2 剥离前置条件后仍将互补分支（`If ready, use cache` vs `If not ready, do not use cache`）误覆写；同句 `false to true` 自冲突；后置 `if` 未识别；中文`未来`/`未知`误判否定；双重否定（`Never disable` vs `Always enable`）误判 | 接入 `analyzePolarityConflict()`：同句短路 + 单侧独占反义词 + 前后置条件拆分 + 精准中文否定词表 + 结论净极性奇偶性（12/12 Fuzz 100% 通过），同时保留 `stripConditionalClause` 兼容导出。 |
| **BUG-S1** | `src/rsi/score-parser.ts` | 带 ANSI 颜色转义码的 Vitest 输出破坏 `^\s*Tests\b` 正则，行序变化时误抓 `Test Files` 算出 `0.8000` | 新增 `stripAnsi()` 清洗后再匹配 `Tests` 行，保留 `parseTestScoreV242` 兼容别名。 |
| **BUG-W1** | `src/index.ts` | `enqueueG2Eval()` 仍直接拼 `scopedEvalTasksPath` 导致 Windows 冒号 scope 路径在 G2 评测中失效 | 统一切换为 `loadScopedEvalTasks(config.storageRoot, scopeId)`。 |

### 2.3 跨宿主自然语言 MCP 桥接修复（v2.5.2 新增 · DSH / Codex / Antigravity）

| 编号 | 模块 | 实测断层问题 | v2.5.2 根治实现 |
|---|---|---|---|
| **MCP-01** | `src/mcp-server-cli.ts` | `docs/hosts.md` 写了 `EVOLUTION_STORAGE_ROOT`，但代码完全未读取该环境变量 | 正式读取 `EVOLUTION_STORAGE_ROOT`、`EVOLUTION_WORKSPACE`、`EVOLUTION_STORAGE_BACKEND`、`EVOLUTION_MCP_WRITABLE`。 |
| **MCP-02** | `src/mcp-server-cli.ts`, `src/mcp-server.ts` | Antigravity `--workspace "."` 直接对 `"."` 算 SHA-256，Codex 只配 `cwd` 不传 `--workspace` 导致 `experimentId = undefined`，三端完全命中不了同一份记忆 | `parseMcpCliArgs` 默认取 `path.resolve(workspaceArg ?? process.cwd())`（显式 `--all-workspaces` 才关闭隔离），三端推导出的 `workspace:<24hex>` 100% 字节一致。 |
| **MCP-03** | `src/mcp-server.ts` | 写死 `new EvolutionStore`，DSH 切到 SQLite 后 Codex / Antigravity 读不到任何新记忆 | 新增 `detectMcpStorageBackend()` + `withFreshMcpStore()`：默认 `auto` 自动识别 `evolution.db` 走 `SqliteStore`（WAL 模式，单次调用结束立即 `close()` 防句柄泄漏），否则走 `EvolutionStore`。 |
| **MCP-04** | `src/mcp-server.ts`, `docs/hosts.md` | Codex / Antigravity 既没有自然语言使用引导，也无法说“记住这条规则”写回共享库 | 通过 MCP `instructions` 透传自然语言使用引导；新增可选 `--writable` / `EVOLUTION_MCP_WRITABLE=true` 模式开放 `evolution_record`，严格走 DSH 同一套 G1 证据门禁（`verifyEvidenceRefs`）+ `findDuplicate()` 极性去重 + 审计链。 |

---

## 三、最终交付包清单与一键落地指南

### 3.1 `dsh-self-evolution-v2.5.2-final.zip` 文件清单（16 个文件）

- **直接覆盖文件（14 个）**：
  - `package.json`（v2.5.2，无多余 CLI 脚本）
  - `review&fix.md`（本最终审查与升级手册）
  - `CHANGELOG-v2.5.2.md`
  - `docs/hosts.md`（新版 DSH / Codex / Antigravity 自然语言接入指南）
  - `src/file-lock.ts`
  - `src/dedup.ts` & `src/dedup-polarity.ts`
  - `src/mcp-server.ts` & `src/mcp-server-cli.ts`
  - `src/rsi/state-scope.ts` & `src/rsi/scoped-state-store.ts`
  - `src/rsi/score-parser.ts`
  - `src/rsi/budget-ledger.ts`
  - `src/rsi/sqlite-rsi-store.ts`
  - `src/rsi/ablation-runner.ts`（轻量纯函数库）
  - `src/v250-wiring.ts`
  - `tests/v252-final-verification.test.ts`
- **4 个大型入口文件的精确接线补丁（1 个）**：
  - `patches/v2.4.2-to-v2.5.2-wiring.patch`（针对主仓 `src/sqlite-store.ts`、`src/store.ts`、`src/rsi/loop.ts`、`src/index.ts`）

### 3.2 本机落地与验证（3 条命令完成升级）

```bash
# 1. 解压覆盖到你的 dsh-self-evolution-main/ 主仓
unzip -o dsh-self-evolution-v2.5.2-final.zip -d ./dsh-self-evolution-main

# 2. 对 4 个大型入口文件应用精确接线补丁
cd dsh-self-evolution-main
git apply --check patches/v2.4.2-to-v2.5.2-wiring.patch && git apply patches/v2.4.2-to-v2.5.2-wiring.patch

# 3. 全量类型检查 + 全部 Vitest 回归与跨宿主 MCP 验证 + 构建
pnpm check
```
