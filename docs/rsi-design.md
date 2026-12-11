# RSI 进化循环设计（v2.2）

> RSI = Recursive Self-Improvement。本插件在既有「证据驱动记忆 + skill 晋升 +
> G2 评测」之上，增加一个**受控的变异-评估-归档循环**：让 agent 对自己的
> skill / prompt / 代码片段提出变异，用级联评估器判定优劣，把每次尝试（成功
> 与失败都算）连同评测报告归档，并以多目标（quality / novelty / cost）保留
> 多样性。

## 动机

升级前的插件更像一个**蒸馏器**：反思 → 提炼事实 → 晋升 skill → 一次性评测。
它只有"产生"没有"迭代"——一个 skill 晋升后，除非过期/淘汰，不会再被系统性地
改进。RSI 循环补上缺失的另一半：**以档案为素材、以评测为选择压的持续变异**。

## 架构

```
             ┌────────────────────────────────────────────────┐
             │                    RSILoop.tick()               │
             └────────────────────────────────────────────────┘
   1 propose      2 gate        3 evaluate       4 archive      5 apply
┌───────────┐  ┌───────────┐  ┌─────────────┐  ┌───────────┐  ┌──────────┐
│ RsiProposer│→│ novelty + │→ │ CascadeEval │→ │ Evolution │→ │ skill-only│
│ (子代理)   │  │ 容量门禁  │  │ L0→L1→L2→L3 │  │ Store     │  │ 模式写回  │
└───────────┘  └───────────┘  └─────────────┘  └───────────┘  └──────────┘
                                   │ 沙箱                        │
                                   ▼                             ▼
                             SandboxRunner                SkillRegistry +
                             (mkdtemp + 白名单)           SKILL.md 落盘
```

### 模块（`src/rsi/`）

| 文件 | 职责 |
|---|---|
| `types.ts` | `RsiProposal` / `RsiConfig` / `TickResult` 等循环契约。 |
| `archive.ts` | 变异档案算法：Pareto 支配与前沿、MAP-Elites 式 feature cell（`kind:qualityBucket`）、岛屿分配（FNV-1a 确定性哈希）、token-Jaccard novelty 门禁、父代采样（Pareto 前沿 ×5 + 1/(1+children) 权重）、灵感样本采样、停滞检测（连续 5 个无果 tick）、谱系查询。 |
| `sandbox.ts` | `SandboxRunner`：一次性临时目录（`dsh-rsi-` 前缀）+ `realpath` 物理路径边界复验（symlink-safe）+ 敏感路径拒绝列表（`.env*`、`*.pem`、`*.key`、`id_rsa*`、`.git`、`secrets`；词法层+物理层各查一次）+ 命令白名单（`node`/`git`）+ argv 路径穿越/绝对路径拒绝 + 选项注入防护（除固定 `node --check` 外拒绝 `-` 开头参数）+ 最小环境变量。 |
| `proposer.ts` | `RsiProposer`：组装「档案现状 + 父代 + 灵感样本 + 硬约束」提示，经子代理产出结构化变异提案（`kind`/`target`/`change`/`rationale`/`expectedEffect`）。 |
| `evaluator.ts` | `CascadeEvaluator`：L0 静态检查（非空/长度/受保护路径）→ L1 沙箱冒烟（`node --check`）→ L2 基准任务（复用 G2 `EvalTask`，候选/父代双索引对比）→ L3 held-out 回归。任一层失败即短路，cost 轴按到达层级/3 计。 |
| `loop.ts` | `RSILoop`：tick 状态机（propose → gate → evaluate → archive → apply），运行记录（`evolution.rsi-run.v1alpha1`）、状态持久化、`onApplySkill` 写回回调。 |

### 数据模型（`src/types.ts`）

- `EvolutionVariant`（`evolution.variant.v1alpha1`）：`variantId`、`kind`
  (`skill`|`prompt`|`code`)、`target`、`payload`（变异后全文）、`changesDescription`、
  `metrics {quality, novelty, cost}`、`status` (`evaluated`|`accepted`|`rejected`|
  `applied`)、`islandId`、`featureCell`、`evalReport`（层级、通过性、逐任务
  candidate/parent 分数、原因）、`generation`、`parentId`、`evidenceRefs`、
  `contentHash`（全量字段哈希，篡改可检测）。
- `RsiRunRecord`（`evolution.rsi-run.v1alpha1`）：每 tick 一条，含提案数、
  接受/拒绝数、applied 列表、错误列表、起止时间。**错误也入档**——失败是
  数据，不是噪音。
- 状态文件 `rsi/state.json`：tick 计数、代数、停滞计数；运行记录
  `rsi/runs/<runId>.json`；变异 `variants/<variantId>.json`。

## 安全模型

1. **默认关闭**：`rsiEnabled: false`；不创建循环、不注册工具（省每轮 token）。
2. **默认 observe**：变异只入档，不写回在线 skill；写回必须显式
   `rsiMode: "skill-only"`。
3. **写回三通道一致**：store 记录（权威，带审计）→ runtime 注册 → SKILL.md
   覆盖。任何一层失败不阻断入档。
4. **沙箱隔离**（借 clowder-ai 四步路径校验 + buildSafeCommand）：候选代码只在
   一次性目录里存在，执行命令走白名单，argv 拒绝穿越/绝对路径与选项注入，
   敏感路径词法层+物理层双重拒绝，`realpath` 复验物理边界。
5. **审计链**：variant 的记录/评估/应用、每 tick 完成全部产生审计事件，
   只追加，可回溯。
6. **novelty 门禁**：与档案最小 token-Jaccard 距离 < 0.05 的变异拒收，
   防重复变异刷档案。
7. **停滞熔断**：连续 5 个无果 tick 标记 stagnated，提示人工介入。
8. **硬约束注入**：提案提示词中固定注入「不得改动受保护路径、不得引入
   网络调用、必须保持接口兼容」等约束（`DEFAULT_HARD_CONSTRAINTS`）。

## 出发点与致谢

- **OpenEvolve（AlphaEvolve 开源实现）**：MAP-Elites feature grid、岛屿进化、
  级联评估（快速验证→性能→全面）、失败个体保留、checkpoint/恢复思想。
- **clowder-ai**：沙箱路径边界校验（symlink-safe realpath 二次复验）、
  「记忆即档案」的持久化纪律、失败也入档。
- **DSH 自身 G2 评测**：L2/L3 任务集直接复用 `EvalTask` 格式与
  `loadEvalTasksIfExists` 装配，评测口径与 skill 晋升一致。

## 已知边界

- 提案质量取决于子代理；无 subagent 服务时 tick 记录错误并空转（不崩溃）。
- L2/L3 任务集为空时评估退化为 L0+L1（语法/静态），quality 轴区分度下降。
- 单进程内循环；无分布式评估。档案容量默认 200，超限修剪最弱非 applied 变体。
- `code` 类变异目前只做静态/冒烟评估，不自动写回工作区文件（写回永远需要
  人类显式操作或未来的受控通道）。

## 后续路线（v2.3 候选，源自 clowder-ai 分析报告 8 条机制）

完整分析见 `reports/clowder-analysis.md`（含文件路径+行号+代码摘录）。按
价值/成本排序的候选移植：

1. **渐进式 FTS 放松 + 锚点快速路径**（报告 §4.3，约 87 行可直移）——
   召回对中文 fact 的 AND→OR 渐进放松，命中率高且成本低。
2. **四分支贝叶斯消费先验 + 宪法级免疫**（§4.4）——skill 排序加入消费
   信号；"用户要求记住的规则"永不因行为信号沉底。
3. **单写者队列**（§4.2，约 20 行）——store 写入 FIFO 化，哈希校验进队后
   重算，防并发撕裂。
4. **注入预算分层丢弃 + 提示注入消毒**（§6）——固定丢弃顺序 + 控制字符/
   标记伪造消毒三正则，可直接复用。
5. **写时矛盾检测**（§4.5，建议制不自动执行）——与"只审计"哲学同构。
6. **摘要压实四重防护**（§4.7）——若未来做上下文压实，照搬水位线/覆盖
   校验/CAS/抑制栅栏。
7. **worktree 声明制生命周期**（§4.8）——自动动作只做可恢复移动（隔离），
   删除永远显式人工 + 事务账本。

沙箱侧已落地的部分：双重 realpath + 拒绝列表 + `--` 分隔符（见上）。
