# RSI 进化循环设计（v2.4）

> RSI = Recursive Self-Improvement。本插件在既有「证据驱动记忆 + skill 晋升 +
> G2 评测」之上，运行一个**受控的变异-评估-归档-应用闭环**：让 agent 对自己的
> skill / prompt / 代码提出变异，用级联评估器（LLM 内容判分 + 独立 held-out
> 回归）判定优劣，把每次尝试（成功与失败都算）连同评测报告与错误 artifact
> 归档，并以多目标（quality / novelty / cost）+ 真 MAP-Elites + 多岛迁移保留
> 多样性，最后在快照、隔离区与写前账本保护下写回并触发 G2 复评。
>
> v2.3 变更：修复 v2.2 owner review（`reports/owner-review-v2.2.0.md`）中的
> 全部 P0/P1 缺陷，并落地 DGM 两段式、OpenEvolve diff/artifacts/真 MAP-Elites、
> ShinkaEvolve rejection sampling / FIX 模式。

## 动机

升级前的插件更像一个**蒸馏器**：反思 → 提炼事实 → 晋升 skill → 一次性评测。
它只有"产生"没有"迭代"。RSI 循环补上缺失的另一半：**以档案为素材、以实证
评测为选择压的持续变异**。

## 架构

```
                ┌──────────────────────────────────────────────────┐
                │              RSILoop.tick()（互斥串行）           │
                └──────────────────────────────────────────────────┘
  1 select        2 propose           3 gate           4 evaluate
┌───────────┐   ┌────────────────┐   ┌─────────────┐   ┌──────────────────┐
│ Pareto +  │→ │ DGM 两段式：    │→ │ diff 物化 + │→ │ CascadeEvaluator │
│ 子代惩罚  │   │ diagnose→impl  │   │ novelty门禁 │   │ L0→L1→L2→L3      │
│ (FIX 模式)│   │ +排斥重采样≤3  │   │ +语义灰区   │   │ LLM判分/检索回退 │
└───────────┘   └────────────────┘   └─────────────┘   └──────────────────┘
                                                            │
  6 maintain             5 archive / apply                   ▼
┌──────────────────┐   ┌────────────────────────────┐   SandboxRunner
│ 真 MAP-Elites    │← │ accepted/rejected 同权入档  │   (mkdtemp + realpath
│ 同格精英 + best  │   │ skill-only / approve：      │    + 拒绝列表 + TS擦除)
│ + 周期岛间迁移   │   │ 快照→隔离区→账本→写回→G2复评│
└──────────────────┘   └────────────────────────────┘
```

### 模块（`src/rsi/`，10 个文件 + `src/symbols.ts`）

| 文件 | 职责 |
|---|---|
| `types.ts` | 循环契约统一出口（纯类型 re-export：`RsiConfig` / `RsiLoopDeps` / `RsiProposal` / `EvaluateInput` 等）。 |
| `executor.ts` | `WorkspaceExecutor`：把工作区按 manifest 复制进影子目录，替换目标文件后跑测试命令，按 passed/failed 计数或退出码给分；拷贝用完即删，原工作区零污染。代码变体未配置命令时回退 LLM 判分。 |
| `contamination.ts` | held-out 泄漏守卫：`normalizeForShingles` + 8-gram shingle 覆盖率（≥0.35）与 40 字符 verbatim 子串检测，命中即判泄漏失败（防 LLM 背下基准答案）。 |
| `taxonomy.ts` | 失败分类（`classifyFailure`，13 类）与每类修复提示；`summarizeFailures` 输出近期失败类型摘要，回灌 FIX 模式提示。 |
| `bandit.ts` | 多策略 UCB1：`ucb1Select` / `ucb1Update` 在 diagnose / direct / crossover 三臂间按历史奖励选择，状态落盘于 `RsiLoopState.bandit`。 |
| `archive.ts` | 纯函数档案算法：Pareto 支配/前沿；真 MAP-Elites 同格精英（`computeCellElites`，passed 变体按 quality/cost/时间竞争）；绝对最优（`bestPassedVariant`）；稳定岛分配（FNV-1a over `kind\|target`，谱系不跳岛）；环状岛迁移计划（`planIslandMigration`）；token-Jaccard novelty；父代权重与排斥重采样（`sampleParentExcluding`）；灵感采样（最优+近期失败+随机，**按质量升序**输出以利用 LLM 近因偏好）；停滞检测；硬上限修剪（`selectPruneVictims`）。 |
| `sandbox.ts` | `SandboxRunner`：一次性临时目录 + `realpath` 物理边界复验 + 敏感路径拒绝列表（词法层+物理层各查一次）+ 命令白名单（`node`/`git`/`tsc`）+ 选项注入防护（仅放行固定 `node --check` / `tsc --noEmit` 与 `--` 之后参数）+ **TS 类型擦除冒烟**（`stripTypeScriptTypes` → `node --check`）+ unified diff 结构校验。 |
| `proposer.ts` | 两段式提示（`buildDiagnosisPrompt` → `buildProposalPrompt`）、FIX 模式提示（`buildFixPrompt`）、多提案解析（`parseProposals`）、SEARCH/REPLACE diff 解析与顺序应用（`applySearchReplaceDiff`，唯一匹配 + `EVOLVE-BLOCK` 外只读）、密钥脱敏（`redactSecrets`）、public/private 指标分离展示。 |
| `evaluator.ts` | `CascadeEvaluator`：L0 静态 → L1 沙箱冒烟（TS/JS/diff）→ L2 基准（优先 `judgeSkillUsefulness` 读内容判效用，候选 vs 父代全文；`null` 时整体回退全量在线池检索评分）→ L3 独立 held-out 回归（`splitTasksDeterministic` 默认切出 30%；DGM 动态第二高分门槛未达时跳过 L3 判分）。cost 轴 = LLM 调用数 + 字符量 + 沙箱次数 + 耗时归一化（0–1）。 |
| `loop.ts` | `RSILoop`：互斥 tick 状态机（select → 两段式 propose → diff 物化 → 证据/novelty 门禁 → 排斥重采样 → evaluate → archive → apply → maintain）；FIX 模式；写前账本 + 隔离区写回；`approve()` / `rollback()`；`onAfterApply` 钩子（刷新召回 + 触发 G2 复评）。 |

### 数据模型（`src/types.ts`）

- `EvolutionVariant`（`evolution.variant.v1alpha1`）：
  - 基础：`variantId` / `kind` / `target` / `payload`（物化后全文）/ `metrics {quality, novelty, cost}` / `status` / `generation` / `parentId` / `inspirationIds` / `contentHash`。
  - 防 gaming：`publicMetrics`（粗粒度质量与层级，给 LLM 看）与 `privateMetrics`（精确分、held-out 回归率，仅内部排序）。
  - 错误侧信道：`artifact { failedTaskIds, errorSummary }`（脱敏后回灌下轮提案）。
  - 写回安全：`snapshotBefore` / `descriptionBefore` / `appliedAt`；迁移副本 `migrant`。
- `RsiRunRecord`（`evolution.rsi-run.v1alpha1`）：`fixMode`、`migrated`、`durationMs`、`proposals` / `accepted` / `rejected` / `applied` / `errors`。**错误也入档**。
- `RsiLoopState`（`rsi/state.json`）：`generation` / `totalTicks` / `bestVariantId` / `bestQuality` / `elites`（featureCell → variantId）。
- 存储目录：`variants/`、`rsi/state.json`、`rsi/runs/`、`rsi/ledger/`（写前账本）、`rsi/quarantine/`（旧版快照隔离区）。

## 安全模型

1. **默认关闭**：`rsiEnabled: false`；不创建循环、不注册工具（省每轮 token）。
2. **三种应用模式**：
   - `observe`（默认）：只入档不写回；
   - `skill-only`：通过全部级联评估的 skill 变体自动写回；
   - `supervised`：通过后保持 `accepted`，等待人工 `/evolution rsi approve <id>`。
3. **可恢复写回（clowder 账本 + 隔离区）**：写回前把旧版 content/description
   存入 `rsi/quarantine/`，账本先落 `pending`；同步 description 并重置
   `evalStatus: "pending-eval"` 触发 G2 复评；runtime 注册先 dispose 旧句柄再
   注册新版；任一步失败落 `aborted` 且**不标 applied**；`/evolution rsi rollback
   <id>` 一键还原。候选 frontmatter `name` 必须等于 `target`（防 skill 名劫持）。
4. **评估效度与防 gaming**：
   - L2 与 L3 使用**不相交**任务子集（或独立 held-out 文件），杜绝同题泄漏；
   - 优先 LLM 阅读内容判真实效用，而非仅看 skill 名字能否被 BM25 命中；
   - 检索回退使用全量在线索引，候选与父代在同一竞争池比较；
   - 提案提示明确禁止堆砌 benchmark 关键词，且不向 LLM 暴露私有精确指标。
5. **沙箱隔离**：候选代码只在一次性目录中静态解析（TS 类型擦除后 `node --check`，
   不执行候选代码本身）；敏感路径双重拒绝；选项注入防护。
6. **证据门禁**：提案若附带 `evidenceRefs`，写入前经 `verifyEvidenceRefs`
   做路径 + 行区间 sha256 硬校验。
7. **停滞与容量有界**：连续 5 个无果 tick 标记 stagnated 并切换探索目标；
   档案默认上限 200，`applied` 与 `bestVariantId` 硬保护，其余按质量淘汰。
8. **审计链**：variant 的记录/评估/应用、账本状态、每 tick 完成全部产生审计事件。

## 已知边界

- 提案与判分质量取决于子代理与 LLM judge；无 subagent 服务时 tick 记录错误
  并空转（不崩溃），评估回退到检索评分。
- 评测任务集为空时 fail-closed 拒绝所有变体（不凭空虚标 quality）。
- `DSH SubagentResult` 不暴露精确 token usage，cost 轴使用 LLM 调用次数 +
  字符量 + 耗时归一化估算。
- 单进程内循环；档案在单机 `storageRoot` 下按工作区隔离。
- `code` 与 `prompt` 类变异只评估与入档，不自动写回工作区文件（刻意保留的
  人工边界）；但 `code` 变体在开启 `rsiExecEnabled` 后**会在影子工作区
  真实执行**，因此评分不再只是 LLM 猜测。
- 真实执行要求 `rsiExecExtensions` 匹配目标扩展名（留空则全匹配）且语言运行时存在；
  缺失时静默回退 LLM 判分（`scoringMode` 会如实回写 `"retrieval"`/`"llm-judge"`）。
- 泄漏守卫只覆盖 held-out 文本的字面/短窗重合；语义级"看过题目但改写表述"
  仍依赖 LLM judge 中"无候选索引"的种子基线对照。
- 符号重定位依赖 `typescript` 包（可选依赖）：未安装时 TS/JS 走词法回退，
  精度下降但不失败。
- 跨宿主桥接（`docs/hosts.md`）是**只读**的：写入与 tick 仍需 DSH 原生运行
  （`SubagentRuntime`、工具面与 `/evolution` 命令）。

## 后续路线（记忆侧强化，源自 clowder-ai 分析报告）

RSI 闭环本身的 P0/P1/P2 已全部落地。记忆侧候选机制见
`reports/clowder-analysis.md` §4：渐进式 FTS 放松、四分支贝叶斯消费先验 +
宪法级免疫、单写者 FIFO 队列、注入预算分层丢弃与消毒、写时矛盾检测（建议制）、
摘要压实四重防护、worktree 声明制生命周期。
