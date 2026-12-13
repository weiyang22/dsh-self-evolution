# dsh-self-evolution v0.5.0 升级设计：从"蒸馏器"到闭环 RSI 系统

> 状态：草案（待三份分析报告修正）
> 日期：2026-12-12

## 1. 现状诊断：为什么当前项目更像"蒸馏器"

dsh-self-evolution v0.4.4 的四层结构：

| 层 | 现有实现 | 本质 |
|---|---|---|
| L1 Memory | evidence-gated facts + BM25/混合召回 + 注入 | 被动记忆 |
| L2 Skill | ≥3 facts → promote → G2 判分 → verified/tombstoned | 蒸馏管道 |
| L3 Reflect | 每 N 轮子代理反思生成事实 | 事实生产 |
| L4 SelfModify | SelfModifyGate 只审计提案、**从不执行** | 守门员 |

**核心缺陷：没有闭环。** RSI（Recursive Self-Improvement）的定义性特征是
"系统对自身（harness：提示词/工具/skill/代码）提出修改 → 实证验证 → 应用 →
以改进后的自身继续改进"。当前系统：

1. **只进不出**：facts 只被蒸馏为 skill，skill 只被注入或淘汰；没有任何
   机制把"改进"写回系统自身。
2. **无实证验证**：修改提案（L4）只做路径/证据检查，从不运行评测验证
   提案是否真的更好——连"提案是否可编译/可执行"都不知道。
3. **无变异种群**：系统只有一个"当前版本"，没有变体档案（archive）、
   没有父代选择、没有多样性维护——而这正是 DGM/OpenEvolve/ShinkaEvolve
   共同验证有效的核心机制。
4. **改进机制本身不可进化**：反思间隔、晋升阈值、评测任务都是固定配置，
   系统不能改写自己的改进流程（DGM 的 self-referential 特征）。

## 2. 借鉴来源与对应机制

### 2.1 DGM（Darwin Gödel Machine，jennyzzt/dgm，ICLR 2026）

DGM 的 self-improve 循环（`dgm/self_improve_step.py`）：

1. 取 parent_commit → 收集 parent 补丁链 → 在 Docker 容器中重建父版本
2. LLM 诊断问题（diagnose_problem）→ 问题陈述
3. 编码 agent 在容器内自修改（30min 超时）→ model_patch.diff
4. 补丁非空/可编译检查
5. 在 SWE-bench/Polyglot 上实证评测 → overall_performance
6. LLM 事后诊断改进（diagnose_improvement）
7. 元数据（parent、entry、performance、diagnosis、is_compiled）存档

**可借鉴**：补丁链（lineage）、实证评测门禁、archive 元数据 schema、
失败也入档（诊断信息反哺后续提议）。

### 2.2 OpenEvolve（codelion/openevolve，~7.7k stars）

- **MAP-Elites 特征网格 + 岛屿模型**（database.py）：程序映射到多维特征
  网格，多岛独立进化 + 周期迁移防收敛；单独追踪绝对最优。
- **级联评估**（evaluator.py）：Stage1 快速验证 → Stage2 基础性能 →
  Stage3 综合评估，逐级阈值淘汰。
- **Program 表示**：id/code/parent_id/generation/metrics{多目标}/
  complexity/diversity/artifacts/embedding。
- **双选择**：给 LLM 看的灵感样本 ≠ 参与选择的样本。
- **Artifact 系统**：失败/调试信息作为侧信道存储，供后续提议参考。

### 2.3 ShinkaEvolve（SakanaAI）

- novelty search（多样性维护）、parent sampling、inspiration sampling、
  进化盲区检测——样本高效：用更少评测找到改进。

### 2.4 clowder-ai（zts212653/clowder-ai）

- **沙箱隔离**：symlink-safe 路径校验（fs.realpath 二次校验物理路径在
  boundary 内）、worktree 隔离、review-sandbox 生命周期管理、权限分级。
- **Memory 管理**：见 clowder-analysis.md（待报告补充）。

## 3. 目标架构（v0.5.0 "Darwin Loop"）

```
                    ┌─────────────────────────────────────────┐
                    │            EvolutionArchive              │
                    │  variants / islands / pareto / lineage   │
                    └───────▲──────────────────────┬──────────┘
                            │ archive(variant)     │ select parents
                            │                      ▼
   ┌────────────┐   ┌───────┴────────┐   ┌─────────────────┐
   │ L1/L2/L3   │   │  RSILoop.tick() │   │ ParentSelector  │
   │ (现有蒸馏层)│──▶│  propose →      │◀──│ pareto + MAP-   │
   │ facts/skills│   │  evaluate →     │   │ Elites + novelty│
   └────────────┘   │  archive →      │   └─────────────────┘
                    │  apply?         │
                    └───┬─────────┬───┘
                        │         │
              ┌─────────▼──┐  ┌───▼──────────────┐
              │ Proposer   │  │ CascadeEvaluator │
              │ (LLM 子代理)│  │ L0 静态 → L1 冒烟 │
              │ 证据门禁    │  │ → L2 基准 → L3 回归│
              └─────────┬──┘  └───┬──────────────┘
                        │         │
                        └────┬────┘
                             ▼
                      ┌─────────────┐
                      │ SandboxRunner│  隔离副本 + 边界校验
                      │ (clowder 式) │  + 超时 + 清理 + 审计
                      └─────────────┘
```

### 3.1 新增模块（src/rsi/）

#### `archive.ts` — 进化档案库
- `EvolutionVariant` 记录：
  ```ts
  {
    variantId, parentId, generation, kind: "skill"|"prompt"|"code",
    targetPath, payload (diff 或全文), changesDescription,
    metrics: Record<string, number>,   // 多目标：utility/novelty/cost...
    status: "evaluated"|"accepted"|"rejected"|"applied",
    islandId, featureCell,             // MAP-Elites 桶
    createdAt, source, evidenceRefs, contentHash, schemaVersion,
    evalReport: EvalReport,            // 级联评估明细
  }
  ```
- Pareto 前沿计算（多目标支配）；绝对最优追踪；谱系查询（parent 链）。
- 存储：`<storageRoot>/archive/variants/*.json`（复用 store 的原子写 +
  contentHash 审计模式）。

#### `sandbox.ts` — 沙箱执行器（借鉴 clowder-ai 隔离 + DGM 容器思想）
- 每次验证在**隔离临时目录**进行：把候选 payload 写入副本，绝不触碰原
  工作区；结束后清理。
- **双重路径校验**：`safeRelativePath` + `fs.realpath()` 物理路径确认在
  边界内（clowder-ai 的 symlink-safe 模式）。
- 执行超时（默认 30s）、输出截断（64KB）、exit code 捕获。
- 无 Docker 依赖（插件形态限制），用 temp dir + 权限约束实现轻量隔离；
  Docker 可作为可选增强（后续版本）。

#### `evaluator.ts` — 级联评估器（OpenEvolve cascade）
- L0 静态检查（纯函数，零成本）：payload 语法/结构/受保护路径。
- L1 沙箱冒烟：候选在沙箱中可解析/可执行（skill: 渲染 SKILL.md 结构；
  code: 语法检查）。
- L2 基准任务：复用 g2-provider 的 EvalTask 格式，注入版 vs 基线，
  多指标产出（命中率、效用 z 分代理、novelty）。
- L3 回归检查：held-out 任务集不回归（decideVerdict 复用/扩展）。
- 产出 `EvalReport { level, results[], metrics, verdict, reason }`。

#### `selector.ts` — 父代选择器
- 帕累托前沿采样（多目标：quality ↑、novelty ↑、cost ↓）。
- MAP-Elites 特征网格：kind × 目标区域分桶，每桶保最优。
- novelty：token Jaccard 距离（零 embedder 依赖；与 recall.tokenize 共用）。
- 灵感采样：为 Proposer 组装上下文（最优 + 多样 + 近期失败 artifact）。

#### `proposer.ts` — 改进提议生成器
- 构建 LLM 提议 prompt（DGM diagnose→improve 两段式）：
  父代变体 + 灵感样本 + 失败 artifact + 评测任务 + 改进目标。
- 产出结构化 JSON 提案：`{ kind, target, change, rationale, expectedEffect }`。
- 提案必须通过**证据门禁**（引用 workspace 证据 + sha256），否则拒绝。

#### `loop.ts` — RSI 主循环（DGM self_improve 的 TS 版）
- `tick()`：select → propose（子代理）→ cascade evaluate → archive 决定 →
  （按模式）apply → audit。
- 应用模式分级：
  - `observe`（默认）：只归档 + 审计，不应用任何变更；
  - `skill-only`：验证通过的 skill 变体自动注册为新版本（旧版本 tombstone，
    走既有三通道闭环）；
  - `supervised`：生成提案记录，等待 `/evolution rsi approve <id>`。
- 预算：每 tick 提案数上限、LLM 调用上限、档案容量上限（淘汰弱者）。

### 3.2 新增模型工具

- `evolution_rsi_tick` — 触发一轮 RSI 迭代（propose→evaluate→archive）。
- `evolution_archive_query` — 查询档案（Pareto 前沿/谱系/统计）。
- `evolution_sandbox_test` — 显式在沙箱中测试一个候选变体。

### 3.3 /evolution 命令扩展

`rsi status` / `rsi tick [n]` / `archive list` / `archive show <id>` /
`archive pareto` / `rsi approve <variantId>`（supervised 模式）。

### 3.4 配置新增（默认全部关闭，向后兼容）

```yaml
rsiEnabled: false
rsiMode: observe            # observe | skill-only | supervised
rsiMaxVariants: 200
rsiIslands: 3
rsiProposalsPerTick: 2
rsiEvalTasksPath: ""        # 默认复用 eval/tasks.v1.jsonl
rsiSandboxTimeoutMs: 30000
rsiRequireImprovement: true
```

### 3.5 存储布局新增

```
evolution/
  archive/
    variants/<variant_id>.json
    islands.json
  rsi/
    state.json              # 循环状态（generation、上次 tick、预算）
    runs/<run_id>.json      # 每次 tick 的运行记录
```

## 4. 与现有系统的集成点

| 现有模块 | 复用方式 |
|---|---|
| store.ts | 审计链、contentHash、原子写、assertSafeId |
| recall.ts | tokenize（novelty 距离）、BM25 索引（评测） |
| g2-provider.ts | EvalTask 格式与任务文件加载 |
| g2-eval.ts | decideVerdict（L3 回归判定扩展） |
| outcomes.ts | 效用 z 分作为 archive 的 quality 指标 |
| security.ts | safeRelativePath / matchGlob / checkProtectedPath |
| evidence-gate.ts | 提案的证据门禁 |
| subagents 接缝 | 提议 LLM 子代理（与 reflector 同模式） |

## 5. 安全红线（继承项目原有哲学）

1. 沙箱验证永不触碰原工作区与受保护路径（realpath 双重校验）。
2. 默认 `observe` 模式——只归档不应用；`skill-only` 仅限 skill 通道且
   必须通过级联评估；代码变更永远停在提案层（本版本）。
3. 一切写操作过审计链（audit event）。
4. 证据门禁适用于提案：无证据的提案拒绝入库。
5. 人类可通过 `/evolution rsi` 审查、否决；`supervised` 模式下应用前必须
   人工批准。

## 6. 实施顺序

1. types + archive（纯数据层 + 单测）
2. sandbox（隔离执行 + 单测）
3. evaluator（级联 + 单测，复用 EvalTask）
4. selector（纯函数 + 单测）
5. proposer + loop（子代理编排 + 单测）
6. tools + commands + config 接线
7. README/CHANGELOG 更新 + 全量 `pnpm check`
