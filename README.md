# dsh-self-evolution

面向 DeepSeek Harness（DSH）的**证据驱动自进化插件**：把项目事实、可复用
skill、修改提案和审计事件持久化到本地，并在后续对话中按需召回——让 agent
随项目累积"组织记忆"，而不是每次会话从零开始。

## 核心特性

- **证据门禁**：每条事实必须引用工作区文件 + SHA-256 内容哈希，写入时硬
  校验。没有证据的闲聊、猜测和幻觉引用不会进入长期记忆。
- **跨会话召回**：BM25 检索（本地词面匹配，零网络、零 embedder 依赖），
  每轮按当前话题自动注入最多一个受限记忆块（默认约 1000 token）。
- **召回种子鲁棒**：收集最近多条非琐碎用户消息 + 最近一条 assistant 陈述
  构建查询，短指令（"继续"）不会让召回退化。
- **混合召回（可选）**：配置 OpenAI 兼容 embeddings 端点后，BM25 词面候选
  与向量语义候选融合排序；未配置时纯 BM25（零网络依赖不变）。
- **写入缓存 + 增量索引**：facts/skills 启动时加载进内存、写入同步维护，
  索引增量更新（O(单文档)），写入后不再全量重建。
- **证据保鲜**：证据哈希锚定到**被引用的行区间**（旧整文件口径兼容），
  启动全量复验 + turn/end 周期刷新（30s 节流 + (path,mtime,size) 记忆化）
  + `evolution_search` 前增量刷新当前工作区；文件已被编辑/删除的事实按
  策略标注（默认行尾 `[STALE: …]`）或过滤，不会"看起来和新鲜事实一模
  一样"；引用行未变的无关编辑不会误标。
- **Skill 提升**：至少 3 条**同主题**事实（subject 词面 Jaccard ≥ 0.5）
  可提升为 skill（情境→动作→依据→反例的策略模板）；G2 评测 verified 后
  才落盘 SKILL.md，重启后仍可召回；重复晋升同一簇直接返回已有 skill。
- **效用闭环**：工作区结果（指标名 + 数值 + 方向）→ 按内容词出现在 agent
  输出中做**细粒度记功** → z 分 EWMA → 持续低于基线的 skill 自动淘汰。
- **弱 / 偏离 skill 自动淘汰**：三条互补通路——①源事实过期传导到 skill
  （注入标注 `[STALE: …]` 或排除）；②verified skill 每 N 天重走 G2 LLM
  判分（判分误差/后来失效的 skill 不会靠一次晋升评测混一辈子）；③跟随率
  （注入后连续 N 窗未被 agent 输出体现 → 淘汰，零配置）。淘汰统一走
  tombstone 三通道闭环 + 审计，可回溯。
- **RSI 进化循环（默认关闭）**：变异-评估-归档-应用的受控闭环——DGM 两段式
  诊断与实现 + OpenEvolve SEARCH/REPLACE diff 算子与 artifacts 错误回灌
  （密钥脱敏）+ ShinkaEvolve novelty 排斥重采样与 FIX 模式；级联评估
  （L0 静态 → L1 TS/JS 沙箱冒烟 → L2 LLM 内容判分 → L3 独立 held-out 回归）
  判定，**成功与失败都连同评测报告入档**（Pareto 前沿 + 真 MAP-Elites 同格
  精英竞争 + 周期岛间迁移）；三种应用模式：`observe`（只入档）、`skill-only`
  （快照 + 隔离区 + 写前账本写回，自动触发 G2 复评）、`supervised`（人工
  `/evolution rsi approve`），支持一键 `/evolution rsi rollback`。
  详见 **[docs/rsi-design.md](./docs/rsi-design.md)**。
- **可追溯的设计记录**：`reports/` 收录 v2.2 → v2.4 的研究简报、三个参考项目
  机制拆解、clowder 沙箱分析、升级设计与 owner review —— CHANGELOG 与设计文档
  中引用的每一份报告都在仓库内，可直接核对结论来源。
- **可选 SQLite 后端**：`storageBackend: "sqlite"` 切换到 node:sqlite
  （零 native 依赖），事务写入 + 单文件存储，适合大记忆库。
- **G2 LLM 判分**：skill 评测用 LLM 阅读 skill 内容对任务的真实效用（而非
  检索排名），措辞匹配但空洞的 skill 无法通过评测；无 subagent 时自动回退
  检索评分。
- **只追加审计链**：每次写入产生审计事件（按天 jsonl 存储，启动自动把
  旧布局合并为月度归档；`auditRetentionDays` 默认 0 = 永久保留）；
  `forget` 写墓碑记录而非删除，原文永远留在审计链中，可追责、可回溯。
- **人类可控的自修改**：只审计修改提案和受保护路径，从不直接改代码，也
  不代替 DSH 的审批与沙箱。

## 数据边界（隐私）

插件是**本地单机**组件：

- 读写仅限 `storageRoot`（默认 `.dsh/evolution`，**相对 DSH 进程 cwd 解析**，
  建议显式配绝对路径）下的自有数据，以及 `~/.dsh/skills/<name>/SKILL.md`
  （仅 G2 verified 的 skill 落盘 / tombstone 时删除）；
- **只读**工作区中它自己引用过的文件（算哈希验证），从不写项目目录；
- 不读取其他会话历史，默认配置下源码零网络调用。

两个可选的网络出口（默认均关闭，显式配置后才生效）：

- `embeddingEnabled`：开启混合召回后，fact/skill 的 subject + statement
  **明文**会发送到你配置的 OpenAI 兼容 embeddings 端点用于计算向量。
  若记忆包含敏感内容，请使用本地 embeddings 服务（如 Ollama /
  llama.cpp server）或确认端点可信；关闭时纯 BM25，数据不出本机。
- `telemetryFeedbackUrl`：向指定 OTLP 端点转发 feedback 事件。

## 安装

前置条件：Node.js ≥ 22.19、pnpm、一份可运行的 DeepSeek Harness（DSH）。

完整的分步部署教程（profile 注册、配置、验证清单和故障排查）见
**[docs/DEPLOY.md](./docs/DEPLOY.md)**——按"可直接交给 LLM agent 执行"的
runbook 风格编写。

```bash
# 1. 获取插件（任意目录，无本地布局要求）
git clone <本仓库URL> dsh-self-evolution && cd dsh-self-evolution

# 2. 安装依赖并自验（开发依赖全部来自 npm）
pnpm install && pnpm check

# 3. 注册进 DSH profile
dsh plugin --profile <profile名> add "$(pwd)"

# 4. 在 profile 的 cordis.patch.yml 中加入配置后重启 DSH
```

## 配置

```yaml
- id: self-evolution
  config:
    storageRoot: /absolute/path/to/evolution-data
    reflectEvery: 10
    enableSelfModify: false
```

| 配置 | 默认值 | 说明 |
|---|---:|---|
| `storageRoot` | `.dsh/evolution` | 事实/skill/审计的存储根目录。 |
| `storageBackend` | `file` | 存储后端：`file`（JSON + 写入缓存）或 `sqlite`（node:sqlite）。 |
| `reflectEvery` | `10` | 每 N 个顶层轮次触发一次反思。 |
| `enableSelfModify` | `false` | 允许记录通过策略检查的修改提案（仍不执行）。 |
| `maxContextTokens` | `1000` | 注入记忆块的近似 token 上限。 |
| `maxFactsInjected` | `4` | 每次注入的事实数量上限。 |
| `maxSkillsInjected` | `2` | 每次注入的 skill 数量上限。 |
| `recallRelativeFloor` | `0.35` | 相对分数下限：低于最高分 35% 的召回被丢弃。 |
| `recallMinScore` | `0` | 绝对 BM25 分数下限（建议按工作区校准）。 |
| `staleFactPolicy` | `annotate` | 过期事实策略：`annotate` 行尾标注 / `exclude` 不注入 / `keep` 旧行为。 |
| `extraProtectedGlobs` | `[]` | 追加到内置受保护路径的 glob。 |
| `defaultExperimentId` | `default` | 无执行 Agent 的程序化调用回退值。 |
| `reflectionProvider` | `spawn` | 反思子 Agent provider。 |
| `telemetry` | `false` | 启用本地 trace 落盘后端（与 otel 后端互斥）。 |
| `telemetryTracesRoot` | `<storageRoot>/traces` | trace 落盘目录。 |
| `telemetryFeedbackUrl` | `""` | OTLP 转发端点；留空 = 纯本地。 |
| `outcomeWatch` | `[]` | 效用闭环的 outcome 提取规则（glob + 正则捕获组）。空 = 关闭。 |
| `outcomeAlpha` | `0.3` | 效用 EWMA 平滑系数（越大越重视新样本）。 |
| `outcomeRetireThreshold` | `-2` | 效用 EWMA 低于该阈值 → 淘汰。 |
| `outcomeMinSamples` | `3` | 淘汰前累积的最少 outcome 样本数。 |
| `outcomeMaxScanFiles` | `500` | 每次摄取最多扫描的工作区文件数。 |
| `staleSkillPolicy` | `annotate` | 源事实过期 skill 的注入策略：`annotate` 行尾标注 / `exclude` 不注入 / `keep` 旧行为。 |
| `reevalIntervalDays` | `7` | verified skill 周期性重评间隔（天），0 = 关闭。 |
| `reevalMaxPerSweep` | `3` | 每 24h sweep 最多重评的 skill 数（限 LLM 开销）。 |
| `followRetireMisses` | `8` | 连续未遵循窗口数淘汰阈值（跟随率），0 = 关闭。 |
| `embeddingEnabled` | `false` | 混合召回开关（需同时配 embeddingBaseUrl/Model）。 |
| `embeddingBaseUrl` | `""` | OpenAI 兼容 embeddings 端点根。 |
| `embeddingApiKey` | `""` | Bearer token（本地服务可留空）。 |
| `embeddingModel` | `text-embedding-3-small` | embedding 模型名。 |
| `embeddingWeight` | `0.3` | 向量分数在混合排序中的权重（0-1）。 |
| `rsiEnabled` | `false` | RSI 进化循环总开关（显式 opt-in）。 |
| `rsiMode` | `observe` | `observe` 只入档；`skill-only` 自动写回 skill；`supervised` 等待 `/evolution rsi approve`。 |
| `rsiProposalsPerTick` | `2` | 每 tick 最多提案数。 |
| `rsiMaxVariants` | `200` | 变异档案容量硬上限（applied 与历史最优豁免）。 |
| `rsiNoveltyThreshold` | `0.05` | novelty 门禁：与档案最小 token-Jaccard 距离低于该值触发重采样。 |
| `rsiProvider` | `spawn` | RSI 提案子代理 provider。 |
| `rsiIslands` | `3` | 进化岛数量（按 `kind\|target` 稳定散列，谱系不跨代跳岛）。 |
| `rsiRequireImprovement` | `true` | 是否必须严格优于父代（含种子 vs 无候选基线）。 |
| `rsiHeldoutRatio` | `0.3` | 未提供独立 held-out 文件时，从评测集确定性切出的回归集比例。 |
| `rsiMigrationInterval` | `10` | 岛间迁移间隔（每 N 代复制各岛精英到相邻岛；0 = 关闭）。 |
| `rsiExecEnabled` | `false` | 真实执行评估开关：在影子工作区跑测试命令给 code 变体打分（关闭则只走 LLM 判分）。 |
| `rsiExecCommand` | `""` | 执行命令（如 `python` / `node` / `pnpm`）；空则即使开启也不执行。 |
| `rsiExecArgs` | `[]` | 命令参数（如 `["-m","pytest","-q"]`）。 |
| `rsiExecExtensions` | `[]` | 触发执行的扩展名列表（如 `[".py",".ts"]`）；留空则对全部 code 变体使用默认命令。 |
| `rsiExecTimeoutMs` | `120000` | 单次执行超时（毫秒）。 |
| `dailyBudgetUsd` | `0.5` | 每日 LLM 预算（USD，0 = 不限制），反射与 RSI tick 共用硬熔断。 |
| `dailyMaxCalls` | `100` | 每日最大 LLM 调用次数（0 = 不限制），反射与 RSI tick 共用硬熔断。 |

记忆按工作区路径哈希自动隔离：同一项目的新对话复用记忆，其他项目不可见。

## 模型工具

插件注册 4 个基础模型工具：

- `evolution_record` — 记录带证据的事实（自动校验 evidence_refs 与哈希）
- `evolution_search` — BM25 检索事实与 skill（返回 stale 状态）
- `evolution_promote` — 把 ≥3 条一致事实提升为 skill
- `evolution_self_modify` — 审计代码修改提案（不执行）

启用 RSI（`rsiEnabled: true`）后追加 3 个工具：

- `evolution_rsi_tick` — 跑一个 RSI tick（提案 → 门禁 → 评估 → 归档 → 写回）
- `evolution_archive_query` — 查询变异档案（Pareto 前沿 / 谱系 / 全量）
- `evolution_sandbox_test` — 在一次性沙箱里语法检查/冒烟测试候选代码

独立 MCP 桥接（不依赖 DSH 主仓）额外提供 3 个只读工具：
`evolution_recall_facts` / `evolution_archive_query` / `evolution_rsi_status`，
接入方式见 **[docs/hosts.md](./docs/hosts.md)**（DSH / Codex / Antigravity / 任意 MCP 客户端）。

`/evolution` 命令用于高级检查：`help` / `list facts` / `list skills` /
`review` / `show <id>` / `forget <id>` /
`rsi status|tick [n]|approve <id>|rollback <id>|pareto|lineage <id>` /
`archive variants|runs`。

## 目录结构

```
src/
  index.ts          # 插件入口：配置、注入、工具注册、生命周期
  store.ts          # 文件后端（写入缓存 + 原子写 + 审计链）
  recall.ts         # BM25 召回（CJK bigram 分词）+ 增量更新
  recall-seed.ts    # 召回种子：多轮非琐碎上下文
  inject.ts         # 系统提示注入（预算控制、过期标注、混合排序）
  staleness.ts      # 证据过期检测（sha256 复验）
  evidence-gate.ts  # 证据门禁（写入时硬校验）
  dedup.ts          # 事实去重（写入前 Jaccard 相似度比对）
  promoter.ts       # skill 提升（策略模板）
  reflector.ts      # 周期反思（子代理）
  outcomes.ts       # 效用闭环（细粒度归因、z 分 EWMA、淘汰）
  g2-eval.ts        # G2 判定（verified/tombstoned 纯函数）
  g2-provider.ts    # G2 评测任务装配（检索评分 + LLM 判分路径）
  g2-llm-judge.ts   # G2 LLM 判分（subagent 评估 skill 真实效用）
  g2-runner.ts      # G2 异步评测 runner
  embedder.ts       # embeddings 客户端（OpenAI 兼容，可选）
  vector-index.ts   # 向量索引（持久化 + 余弦检索）
  tools.ts          # 模型工具（4 基础 + 3 RSI，RSI 按配置注册）
  symbols.ts        # 符号区间重定位（TS AST 优先、词法回退，抗重构）
  selfmodify.ts     # 修改提案审计与受保护路径
  security.ts       # 哈希、稳定序列化、路径安全
  mcp-server.ts     # MCP 桥接（跨 agent 复用记忆库；SDK 解析不依赖 DSH 主仓）
  sqlite-store.ts   # SQLite 存储后端（可选，node:sqlite）
  rsi/              # RSI 进化循环
    types.ts        #   循环契约统一出口（RsiProposal / RsiConfig / TickResult）
    archive.ts      #   变异档案算法（Pareto / 多维 MAP-Elites / 岛迁移 / novelty / Top-k / 修剪）
    sandbox.ts      #   沙箱执行器（realpath 边界 + 命令策略分层 + TS 类型擦除冒烟）
    executor.ts     #   真实执行评估（影子工作区跑测试命令，原工作区零污染）
    contamination.ts#   held-out 泄漏守卫（verbatim + 8-gram shingle 覆盖率）
    taxonomy.ts     #   失败分类与修复提示（FIX 模式回灌）
    bandit.ts       #   多策略 UCB1 选择（diagnose / direct / crossover）
    proposer.ts     #   两段式诊断与实现 + Crossover + SEARCH/REPLACE diff + 密钥脱敏
    evaluator.ts    #   级联评估（L0 静态 → 泄漏守卫 → L1 冒烟 → L2 真实执行/LLM 判分 → L3 held-out）
    loop.ts         #   tick 状态机（互斥锁 + 策略 bandit + 账本写回 + approve/rollback）
  symbols.ts        # 符号区间重定位（TS AST 优先、词法回退，抗重构）
tests/              # vitest（40 个文件、363 个用例）
schemas/            # 记录格式 JSON Schema（v1alpha1）
docs/DEPLOY.md      # LLM 可直接执行的部署教程
docs/DEVELOPMENT.md # 开发指南（含 DSH 文档对照清单）
docs/rsi-design.md  # RSI 进化循环设计（架构 / 数据模型 / 安全模型）
docs/hosts.md       # 跨宿主接入（DSH / Codex / Antigravity / 任意 MCP 客户端）
CHANGELOG.md        # 版本变更记录
```

## 限制

- 召回为 BM25 词面匹配，无语义向量；专有名词按原文书写最易召回。
- 证据门禁验证"引用真实性"（路径 + 哈希），不验证 statement 是否正确
  解读了证据（语义软规则在规划中）。
- 过期检测发生在启动、写入与搜索时机，会话中途的文件编辑要等下一次
  上述时机才被标记。
- 反思是尽力执行；缺少 subagent 服务或 provider 失败不中断父任务。
- 当前为单用户本地配置，不提供组织级权限模型与多机同步。

## 开发

```bash
pnpm check    # typecheck + vitest + build
pnpm test     # 仅测试
```

## License

MIT
