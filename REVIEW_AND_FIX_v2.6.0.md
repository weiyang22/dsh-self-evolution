# dsh-self-evolution v2.6.0 逐文件深度分析与修复迭代手册（对应 GPT 6.3 Astra 全量检视）

> **基线提交**：`51fe3f8edd103dd5985c8dc6e041a91348aa36ca`（v2.5.2）  
> **目标版本**：`v2.6.0`  
> **覆盖范围**：GPT 6.3 Astra 审查报告（`REVIEW.md` / `REPRODUCE.md` / `probes.mjs` / `contention.mjs` / `tests-tsc.log`）全部 **30 项实证发现（R01–R30）**，全部提供完整可覆盖源码、回归测试与本地验证命令。

---

## 一、四条收敛主线与优先级排序

1. **主线一 · 用户文件与工作区所有权（P0 + P1）**：`R17`、`R08`、`R12`、`R13`、`R14`、`R15`、`R24`
2. **主线二 · 并发计数、文件锁与预算硬闭环（P1 + P2）**：`R01`、`R02`、`R03`、`R26`、`R04`
3. **主线三 · 评测可信度、防泄漏与执行准确度（P1 + P2 + P3）**：`R16`、`R18`、`R19`、`R20`、`R21`、`R25`、`R27`
4. **主线四 · 跨宿主自然语言一致性与工程基建（P1 + P2 + P3）**：`R05`、`R06`、`R07`、`R09`、`R10`、`R11`、`R22`、`R23`、`R28`、`R29`、`R30`

---

## 二、逐文件修复分析清单（共 42 个交付文件）

### 2.1 核心源码（23 个文件）

| 文件 | 解决编号 | 原版缺陷根因 | v2.6.0 具体修复与不变量 |
| :--- | :--- | :--- | :--- |
| `src/skill-files.ts` | **R17 (P0)** | 无归属元数据，直接覆写或配合外部按目录名删除 | 写入伴随 `.dsh-self-evolution-managed.json`（含 `skillId`/`experimentId`/`contentSha256`）；新增 `removeManagedSkillMarkdown()` 仅删除归属与内容哈希均匹配的单个 `SKILL.md`，绝不递归删除目录 |
| `src/skill-registry.ts` | **R17 (P0)** | `retire()` 对 `~/.dsh/skills/<name>/` 执行 `rm(dir, { recursive: true })` | 改为委托 `removeManagedSkillMarkdown()` 并传递 `{ skillId, experimentId }`，彻底保护用户手写技能与同级文件 |
| `src/file-lock.ts` | **R04 (P2)** | 仅按锁文件 mtime 年龄抢锁且 `finally` 无条件 `unlink` | 锁文件记录 `{ pid, token, acquiredAt, host }`；持锁期心跳续租；回收前通过 `process.kill(pid, 0)` 校验进程存活；释放前核验 `token` 所有权 |
| `src/scope.ts` | **R09 (P2)** | 对 `cwd` 原样做 SHA-256，尾部斜杠导致与 MCP 哈希不一致 | 导出统一 `normalizeWorkspacePath()` / `workspaceExperimentIdFromPath()`（`path.resolve(cwd.trim())`），DSH 与 MCP 100% 同口径 |
| `src/dedup-polarity.ts` | **R10 (P2)** | 1) 不同环境条件（prod vs dev）无否定词被误覆写；2) 并列双禁止分句整句奇偶性互相抵消 | 1) 增加 `areConditionsEquivalent()` 比较条件关键词重合度；2) 按并列连词拆分子句逐句判极性 |
| `src/dedup.ts` | **R10 (P2)** | 配合新版 `analyzePolarityConflict` | 保持完整导出兼容（含 `stripConditionalClause`）与互补条件保留语义 |
| `src/inject.ts` | **R28 (P2)** | `blend()` 计算向量融合分后未重新排序，阈值与截取仍沿用旧 BM25 顺序 | 融合后按新分数稳定降序重排，再执行 `applyRelativeFloor` 与 `slice(0, max)` |
| `src/g2-provider.ts` | **R16, R25** | `loadScopedEvalTasks` 无条件回退全局题且不返回实际命中的源文件路径 | 新增 `allowGlobalFallback` 开关（G2 非默认工作区传 `false`）与 `loadScopedEvalTasksWithSource()` 返回实际路径、SHA-256 与行数 |
| `src/g2-runner.ts` | **R18 (P1)** | 提交评测结果时未校验技能是否在中途被改写 | 评测入口锁定 `expectedContentHash`，提交时二次比对并传入 `store.updateSkillEvalStatus(..., expectedContentHash)`，版本漂移则丢弃旧结果 |
| `src/recall.ts` | **R08, R06** | `visibleFacts()` 全库跨工作区计算 `supersedes`；无跨进程版本同步原语 | `visibleFacts()` 按 `experimentId` 分组计算替代集；新增 `getSyncedRevision`/`setSyncedRevision` 与 `syncRecallWithStore()` |
| `src/store.ts` | **R06, R18, R26** | 1) 内存缓存不感知外部写入；2) 先写正式文件再追加审计导致失败留脏数据；3) 缺版本乐观锁 | 1) 引入 `.revision` + 目录 mtime 签名自动重载缓存；2) `writeWithAudit()` 两阶段暂存（`.staging/` → `appendAudit` → 原子 `rename`）；3) `updateSkillEvalStatus` 支持 `expectedContentHash` |
| `src/sqlite-store.ts` | **R06, R18** | 缺少跨进程写入版本号表；`updateSkillEvalStatus` 未校验不可变内容哈希 | 新增 `store_meta (key, value)` 维护单调 `revision` 并导出 `getRevision()`；`updateSkillEvalStatus` 事务内校验 `expectedContentHash` |
| `src/outcomes.ts` | **R22, R29** | `seen.json` 去重键不含工作区与规则标识；忽略 `next.finally` 返回的拒绝 Promise 触发 `unhandledRejection` | 去重键绑定 `${experimentId}#${rel}#${metric}#${glob}#${pattern}`；`ingestChains` 存永不拒绝的 `settled` Promise 并用同一引用清理 |
| `src/commands.ts` | **R11, R12** | `forget` 不更新当前会话 `Recall`；`archive` 与 `rsi approve/rollback/pareto/lineage` 未传当前工作区 | `CommandDeps` 注入 `recall`/`vectorIndex` 立即移除已遗忘事实；所有 RSI/archive 命令透传 `currentScope(deps)` |
| `src/tools.ts` | **R06, R12** | `evolution_search` 未同步外部写入；`evolution_archive_query` 未按当前会话工作区隔离 | `evolution_search` 入口调用 `syncRecallWithStore()`；`evolution_archive_query` 传入当前会话 `experimentId` |
| `src/mcp-server.ts` | **R07, R08, R09** | 1) 未校验 `supersedes` 归属；2) 去重/召回未过滤已遗忘与显式替代事实；3) 绑定工作区仍允许工具入参越权查其他项目 | 1) 拒绝未知/跨工作区 `supersedes`；2) 共用 `visibleFacts()` 活动事实集；3) 绑定模式严格锁定 `defaultExpId`，版本号升级 `2.6.0` |
| `src/mcp-server-cli.ts` | **R05 (P2)** | 帮助命令推荐 `node --import tsx src/mcp-server-cli.ts` | 切换为构建产物 `node /绝对路径/lib/types/mcp-server-cli.js` |
| `src/v250-wiring.ts` | **R01, R03** | `AutonomousCallGate` 重复调用 `commitUsage` 可能重复结算 | 增加单门禁实例 `settled` 幂等保护，配合 `PersistentBudgetGuard` 双重防重 |
| `src/rsi/budget-ledger.ts` | **R02, R03** | 1) 损坏改名后第二次请求遇 `ENOENT` 重新放行，`{}` 被当新一天放行；2) 同预留 ID 重复结算双倍扣费 | 1) 严格 Schema 校验 + 同日持久故障锁 `budget-ledger.corrupt-lock.json`；2) `committedReservationIds` 按预留 ID 幂等结算 |
| `src/rsi/ablation-runner.ts` | **R27 (P3)** | 阈值比较前先对 `heldoutDelta` 执行 `.toFixed(4)` 四舍五入 | 阈值判定与 ROI 比值使用原始浮点差值，仅展示时舍入 |
| `src/rsi/evaluator.ts` | **R19, R20, R21** | 1) 无法接收预切分任务快照；2) `skipL3` 省成本分支仍判通过；3) L1 把 `.py` 送进 `node --check`，执行模式未校验 `exec.ok` | 1) 支持 `overrideTasks: { bench, heldout }`；2) `skipL3ByThreshold` 强制 `passed = false`；3) L1 按扩展名分派（`.py` 走 `python3 -m py_compile`）且执行模式强校验 `exec.ok === true` |
| `src/rsi/loop.ts` | **R01, R03, R12, R13, R14, R19, R24, R25** | 1) L505 重复 `putRsiState` 覆写并发计数；2) 预算未下沉到每次激活；3) 缺工作区校验；4) 中止不恢复原技能且覆写快照；5) 允许旧变体回滚覆写新版；6) 留出题泄漏到提案提示且证据不共享快照；7) `onAfterApply` 缺 `skillId` | 1) 删 L505 写回、迁移用 `state2.generation`；2) `runSubagent` 每次激活独立预留结算；3) `approve`/`rollback`/`pareto`/`lineage` 校验工作区；4) 中止即恢复原技能 + 独立不可覆盖隔离区 ID；5) `rollback` 校验最新 `applied` 与内容一致；6) 单次加载任务快照并先切分 `bench`/`heldout`；7) `onAfterApply` 透传 `{ skillId, experimentId, contentHash }` |
| `src/index.ts` | **R03, R06, R11, R15, R16, R17, R23, R24** | 1) `onApplySkill` 在 `pending-eval` 时提前写 `~/.dsh/skills/`；2) 启动按名称递归删目录；3) G2 混入全局题；4) `onAfterApply` 全库按名找错技能；5) `recentTranscript` 未跳过尾部 `turn/end`；6) `judge` 未接预算；7) `forget`/淘汰未同步 `recall` | 全部 7 处接线在 `index.ts` 一次性收口（含私有候选区 `<storageRoot>/rsi/candidates/`、托管对账、G2 默认域回退开关、`sliceRecentTurns()`、`makeBudgetedJudge()`、`skillId` 精确复评） |

### 2.2 配置、文档与测试（19 个文件，含本文件与 CHANGELOG）
- `package.json`：版本升级 `2.6.0`，`typecheck` 串入 `tsc -p tsconfig.test.json --noEmit`（**R30**）。
- `tsconfig.test.json`：设置 `rootDir: "."` 与 `exclude: ["node_modules", "lib"]`，真正覆盖全部测试文件（**R30**）。
- `docs/hosts.md`：更新 Codex / Antigravity 启动命令为构建产物 `lib/types/mcp-server-cli.js`（**R05**）。
- 13 个既有测试文件（`tests/dedup.test.ts`、`tests/fix-regression.test.ts`、`tests/g2-llm-judge.test.ts`、`tests/inject-staleness.test.ts`、`tests/metrics.test.ts`、`tests/promoter.test.ts`、`tests/recall.test.ts`、`tests/reflector.test.ts`、`tests/rsi-sandbox.test.ts`、`tests/rsi-v24-core.test.ts`、`tests/store.test.ts`、`tests/tools-promote.test.ts`、`tests/v041-regressions.test.ts`）：清零全部 30 条 TS 编译诊断（**R30**），并同步 `fix-regression.test.ts` 适配 **R17** 托管所有权契约。
- `tests/v260-astra-regressions.test.ts` *(新增)*：端到端 Vitest 回归套件，覆盖 R01–R30 全部核心不变量。

---

## 三、本机应用与全量验收步骤

```bash
# 1. 解压覆盖到 dsh-self-evolution 仓库根目录
unzip -o dsh-self-evolution-v2.6.0-upgrade.zip -d ./dsh-self-evolution
cd dsh-self-evolution

# 2. 源码 + 测试双 TS 类型检查 + 全量 Vitest（含 v260-astra-regressions.test.ts）+ 构建
pnpm check

# 3. 确认 tsconfig.test.json 实际覆盖测试文件（R30 验收，应 > 40 且 0 error）
pnpm exec tsc -p tsconfig.test.json --listFilesOnly | grep -c '/tests/.*\.test\.ts$'

# 4. 运行 GPT 6.3 Astra 定向探针（要求 0 DIFF）
node /path/to/dsh-self-evolution-51fe3f8/probes.mjs "$PWD"

# 5. 运行 GPT 6.3 Astra 4×12 多进程并发压测（要求 file / sqlite 三轮均稳定 48 / 48）
for i in 1 2 3; do
  node /path/to/dsh-self-evolution-51fe3f8/contention.mjs "$PWD"
done
```
