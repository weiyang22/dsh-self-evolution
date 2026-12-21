# Changelog — v2.6.0 (GPT 6.3 Astra 全量 30 项检视意见收敛版)

> **基线**：`dsh-self-evolution` v2.5.2（`51fe3f8edd103dd5985c8dc6e041a91348aa36ca`）  
> **主题**：安全不变量与跨宿主一致性全量收敛——不新增冗余功能，逐条根治 GPT 6.3 Astra 实证审查报告中的全部 30 项发现（1 项 P0、14 项 P1、13 项 P2、2 项 P3）。

## P0 · 用户文件安全保护
- **R17**：全面移除 `~/.dsh/skills/<name>/` 的目录递归删除；新增 `.dsh-self-evolution-managed.json` 归属清单（记录 `skillId`、`experimentId`、`contentSha256`），启动对账与 `SkillRegistry.retire()` 仅清理归属与哈希严格匹配的单个托管 `SKILL.md`，绝不误删用户手写技能或同级文件（如 `notes.txt`）。

## P1 · 运行时并发、预算、工作区隔离与评测可信度
- **R01**：移除 `src/rsi/loop.ts` 末尾冗余 `putRsiState(state2)` 覆写；岛间迁移统一使用原子提交返回的 `state2.generation`，双后端 4×12 多进程并发恢复 48/48 零丢计数。
- **R02**：`PersistentBudgetGuard` 增加严格账本 Schema 校验（拒收 `{}`），隔离损坏文件的同时落盘当日持久故障锁 `budget-ledger.corrupt-lock.json`，同日后续请求与重启均持续 Fail-Closed。
- **R03**：预算原子预留与输入/输出分项结算下沉到每次 `runSubagent()` 与 `judge` 模型激活边界；`commitReservation()` 新增 `committedReservationIds` 按预留 ID 幂等结算。
- **R06**：File（`.revision` + 目录 mtime）与 SQLite（`store_meta.revision`）双后端统一维护跨进程变更序号，常驻 DSH 在搜索、列表与轮次边界自动同步外部 MCP 写入。
- **R08**：MCP 写入门禁拒绝未知或跨工作区 `supersedes`；`Recall.visibleFacts()` 改为按 `experimentId` 分组计算替代关系。
- **R12**：`RSILoop.approve/rollback/pareto/lineage`、`commands.ts`（`archive`/`rsi`）与 `tools.ts`（`evolution_archive_query`）全面绑定并强校验当前会话工作区。
- **R13**：`applySkillVariant()` 在 `onApplySkill` 失败/异常时自动回滚存储内的 `content`/`description`/`evalStatus`/`source`，隔离区改用独立不可覆盖操作 ID。
- **R14**：`RSILoop.rollback()` 强校验目标变体为当前最新生效的 `applied` 版本且内容匹配，拒绝过期回滚覆写更新版本。
- **R15**：`pending-eval` 候选仅落私有候选区 `<storageRoot>/rsi/candidates/`，绝不写入 `~/.dsh/skills/`；仅在 G2 `verified` 或回滚恢复 `verified` 时才原子发布托管 `SKILL.md`。
- **R16**：`loadScopedEvalTasks` 增加 `allowGlobalFallback` 开关，G2 评测仅对默认工作区回退全局题。
- **R18**：`runSkillEval` 与双后端 `updateSkillEvalStatus` 绑定不可变 `contentHash` 乐观并发校验，防止旧评测结果误标中途更新的新内容。
- **R19**：`RSILoop.tickInner` 先单次切分 `bench`/`heldout` 再构建提案上下文，留出题绝不进入任何提案/诊断/修复提示。
- **R24**：`onAfterApply` 透传 `{ skillId, experimentId, contentHash }`，按精确 `skillId` 触发 G2 复评。
- **R26**：文件后端 `EvolutionStore` 升级为两阶段可恢复提交（写 `.staging/` → `appendAudit()` → 原子 `rename` 入正式目录并更新缓存），审计失败零无审计记录残留。

## P2 · 跨宿主契约、去重、召回与生命周期修复
- **R04**：`src/file-lock.ts` 引入 `{ pid, token, host }` 所有者元数据、持锁心跳续租、`process.kill(pid, 0)` 存活核验与释放前 `token` 校验。
- **R05**：`docs/hosts.md` 与 `src/mcp-server-cli.ts` 帮助文本统一切换为构建产物 `node /绝对路径/lib/types/mcp-server-cli.js`（零 `tsx` 依赖）。
- **R07**：MCP `evolution_record` 与 DSH 共用 `visibleFacts` 活动事实集与显式更正跳过逻辑；`evolution_recall_facts` / `evolution_list` 默认仅返回可见活动事实。
- **R09**：`src/scope.ts` 统一 `path.resolve(cwd.trim())` 消除末尾斜杠哈希偏差；MCP 绑定工作区模式下严格锁定当前工作区。
- **R10**：`src/dedup-polarity.ts` 增加条件场景等价性校验（不同环境规则共存）与并列分句级极性比较（消除双否定分句抵消）。
- **R11**：`/evolution forget` 立即更新运行中 `Recall` 与 `VectorIndex`；follow/utility 淘汰分支同步刷新 `Recall`。
- **R20**：`CascadeEvaluator` 触发 `skipL3` 省成本分支时严格禁止直接通过（`passed = false`）。
- **R21**：`CascadeEvaluator` L1 按扩展名分派（Python 走 `python3 -m py_compile` 或显式降级），执行模式强校验 `exec.ok === true`。
- **R22**：`src/outcomes.ts` 去重键升级为 `${experimentId}#${rel}#${metric}#${glob}#${pattern}`。
- **R23**：`src/index.ts` 新增 `sliceRecentTurns()` 跳过尾部 `turn/end` 再向前数足轮次，修复 `reflectEvery=1` 提示为空。
- **R25**：`RSILoop` 提案、评分与 `benchmarkEvidence` 共享单次任务快照（含实际命中文件路径与 SHA-256）。
- **R28**：`src/inject.ts` `blend()` 计算向量融合分后稳定降序重排，再计算相对阈值与截取。
- **R29**：`src/outcomes.ts` 在 `ingestChains` 保存永不拒绝的 `settled` Promise 并以同一引用清理，消除 `unhandledRejection`。

## P3 · 消融精度与测试类型门禁
- **R27**：`src/rsi/ablation-runner.ts` 门槛与 ROI 判定改用未舍入原始浮点精度。
- **R30**：修正 `tsconfig.test.json`（`rootDir: "."`、`exclude: ["node_modules", "lib"]`），清理 13 个测试文件全部 30 条 TS 诊断，并将测试类型检查正式纳入 `pnpm check`。

## 落地验证与补丁（2026-12-20，本机）

`pnpm check`（源码 + 测试双 TS 类型检查、全量 Vitest、构建）与 R30 覆盖验收命令全部通过：
**45 个测试文件 / 400 项用例 0 失败**，`tsc -p tsconfig.test.json --listFilesOnly` 覆盖
**45 个 `tests/*.test.ts`（0 error）**。

落地过程中定位并修复 3 项缺陷（其中 2 项为升级包内部自相矛盾，1 项为并发互斥失效）：

- **L0 整文件载荷误判（阻断 R21 可达性）**：`staticCheck` 用 `payload.length > 40`
  猜测「是不是整文件补丁」，把 39 字符的合法 Python 整文件判为
  `code payload has no change markers`，使 R21 的 `.py` 分支永远到不了 L1。现改为
  「带统一 diff 标记则校验 diff，否则视为整文件替换」，语法正确性完整交给 L1 按语言分派。
  回归：`tests/content-hash-invariant.test.ts`（L0 payload shape）。
- **contentHash 覆盖运行时遥测（违背 R18/utility 契约）**：`skillPayloadForHash` 把
  `utility` / `evalStatus` / `evaluatedAt` / `followMisses` 计入指纹，`putSkill` 又把
  `evalStatus` 计入初始指纹，导致 `updateSkillUtility` 与 `pending-eval → verified`
  都会改写 `contentHash`；"指纹只覆盖内容" 的契约被破坏，R18 的版本校验也会把遥测写入
  误判为内容漂移。现拆出不可变内容指纹 `skillContentForHash()`（双后端同口径，含
  `putSkill` 初始指纹），历史落盘记录经 legacy 候选指纹校验并在读取时自动迁移。
  回归：`tests/content-hash-invariant.test.ts`（文件后端 utility / evalStatus / 迁移）。
- **文件锁陈旧回收竞态（R04 互斥失效）**：`withFileLock` 判定「锁已陈旧」后直接
  `unlink`，但 20 路并发下等待者会在 `stat/readLockOwner → unlink` 的窗口里把另一个
  等待者**刚创建并已进入临界区**的锁删掉，实测约 25%（12 次跑 3 次失败）出现 RSI
  tick 丢失（19/20）。现改为：① 回收前以 `{ ino, mtimeMs }` 复核身份（inode 被重建
  或 mtime 被心跳续租即放弃回收）；② 获取成功后立即复核 token，锁若已被并发删除则重试
  而绝不进入临界区；③ 同主机存活 pid 的锁永不被抢占。压测 20/20、40 路并发临界区
  40/40 零丢失。回归：`tests/file-lock-reclaim.test.ts`。
