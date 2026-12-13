# RSI 核心机制工程移植分析报告

> 面向 TypeScript agent 插件（dsh-self-evolution）的移植拆解
>
> 分析对象：
> - `dgm/` — Darwin Gödel Machine（Sakana AI + UBC，arXiv:2505.22954）
> - `openevolve/` — OpenEvolve（codelion，AlphaEvolve 开源实现）
> - `ShinkaEvolve/` — SakanaAI 样本高效程序进化
>
> 移植目标：`dsh-self-evolution/`（DSH 的 TypeScript 自进化插件）
>
> 所有行号均基于本仓库工作区实际文件核对（2026-12-12）。

---

## 目录

1. [Darwin Gödel Machine（dgm）](#1-darwin-gödel-machine-dgm)
2. [OpenEvolve](#2-openevolve)
3. [ShinkaEvolve](#3-shinkaevolve)
4. [三项目机制对照表](#4-三项目机制对照表)
5. [对 dsh-self-evolution 的移植建议（按成本/收益比排序）](#5-对-dsh-self-evolution-的移植建议)

---

## 1. Darwin Gödel Machine（dgm）

dgm 的核心思想：**agent 修改自己的代码库，每次修改必须在 SWE-bench/Polyglot 上实证验证后才能进入 archive**。它维护一个 agent 变体档案库（archive），每一代从 archive 中选父代、诊断失败任务、生成改进补丁、应用补丁、重新评测、按分数决定是否入档。

### 1.1 核心循环

**主循环**：`dgm/DGM_outer.py:270-332`。伪代码：

```python
for gen_num in range(start_gen_num, max_generation):        # L270
    # 1. 从 archive 选 (parent_commit, entry) 对
    selfimprove_entries = choose_selfimproves(               # L272-277
        output_dir, archive, selfimprove_size, method, ...)
    # 2. 并行跑 self-improve（每代默认 2 个尝试）
    with ThreadPoolExecutor(max_workers=selfimprove_workers):  # L282
        futures = [executor.submit(self_improve, parent_commit=..., entry=...)]
        for future in as_completed(futures):
            metadata = future.result(timeout=1.5*60*60)      # L305 单次 1.5h 超时
    # 3. 过滤"编译通过"的变体
    compiled = filter_compiled(selfimprove_ids, ...)          # L317-321
    # 4. 更新 archive（keep_all 或 keep_better）
    archive = update_archive(output_dir, archive, compiled,  # L322
                             method=args.update_archive, noise_leeway=args.eval_noise)
    # 5. 追加运行状态（断点续跑用）
    append dgm_metadata.jsonl {generation, selfimprove_entries,
                               children, children_compiled, archive}  # L325-332
```

**单次自改进步骤**：`dgm/self_improve_step.py:223-420`（`self_improve()`）。伪代码：

```python
def self_improve(parent_commit, entry, ...):
    # 1. 启动 Docker 容器，应用父代补丁链（L293-300）
    for patch_file in get_model_patch_paths(parent_commit):   # 逐祖先回溯
        container.exec_run("patch -p1 < parent_patch.txt")
    # 2. 容器内 git commit，隔离无关改动（L302-309）
    commit_hash = git commit -m 'a nonsense commit message'
    # 3. LLM 诊断失败任务 → 生成"问题陈述"（L316-319）
    problem_statement = diagnose_problem(entry, ...)
    # 4. 容器内跑 coding_agent 自修改（30min 超时，L347-358）
    exec_run(["timeout", "1800", "python", "coding_agent.py",
              "--problem_statement", problem_statement, "--self_improve", ...])
    # 5. 取回 model_patch.diff，校验非空（L361-379）
    # 6. 用打完补丁的 agent 重跑 SWE-bench harness（L386-397）
    run_harness_swe(entry, patch_files, ...)
    # 7. 事后诊断改进（o1 模型，L402-416）
    metadata['improvement_diagnosis'] = diagnose_improvement(...)
    save_metadata(metadata, output_dir)                       # L418-419
```

关键点：**档案库条目即目录**——每个变体是 `output_dgm/<run_id>/<run_id>/` 下的一个目录，含 `model_patch.diff`、`metadata.json`、`predictions/` 评测产物。`get_model_patch_paths`（`utils/evo_utils.py:28-41`）沿 `parent_commit` 链逐级收集补丁，重建完整变体。

### 1.2 变体/候选方案的表示

**`metadata.json`**（每个变体目录一份，`self_improve_step.py:120-123` 写入）：

```json
{
  "run_id": "20250528_...",
  "parent_commit": "initial",            // 父代（'initial' 或上一代 run_id）
  "entry": "django__django-10999",        // 本代要解决的目标任务
  "problem_statement": "...",             // LLM 生成的改进问题陈述
  "model_patch_exists": true,
  "model_patch_notempty": true,
  "overall_performance": {                // 评测结果（evo_utils.py:43-94 汇总）
    "accuracy_score": 0.2,                // resolved/submitted
    "total_resolved_instances": 12,
    "total_submitted_instances": 60,
    "total_unresolved_ids": [...],        // 失败任务 id 列表 → 下一代的诊断素材
    "total_emptypatch_ids": [...],        // 空补丁任务 id
    "total_resolved_ids": [...]
  },
  "is_compiled": true,                    // is_compiled_self_improve 的判定
  "improvement_diagnosis": {...}          // 事后诊断 JSON
}
```

**全局档案**：`dgm_metadata.jsonl`（`DGM_outer.py:325-332`），每行一个 JSON：`{generation, selfimprove_entries, children, children_compiled, archive}`。`load_dgm_metadata(last_only=True)`（`utils/evo_utils.py:7-26`）支持断点续跑。

**archive 语义**：archive 是 commit id 列表（`['initial', run_id1, ...]`），不是分数结构——分数存在各目录的 metadata 里，选择时即时读取（`choose_selfimproves` L57-76）。

### 1.3 评估与验证机制

dgm 的验证是**全量重跑 benchmark**，是最重的验证方案：

- **SWE-bench Verified**：`swe_bench/harness.py` 在 Docker 容器里对每个 issue 跑 agent + 官方私有测试（FAIL_TO_PASS + PASS_TO_PASS）。
- **级联评估（cheap→expensive）**：`run_harness_swe`（`self_improve_step.py:125-178`）先跑 small 子集，**只有当通过率 ≥ 40%**（`test_more_threshold`，L153-155）才追加跑 medium 子集；`--shallow_eval` 模式只跑小集。
- **动态全量评测门槛**：`get_full_eval_threshold`（`DGM_outer.py:192-219`）取 archive 中**完成过全量评测节点的第二高分**（且至少 0.4）作为门槛——只有潜力接近历史第二名的变体才配跑全量，控制评测成本。
- **编译性过滤**：`is_compiled_self_improve`（`utils/evo_utils.py:96-127`）三条件：①metadata 有完整 performance 键；②至少一个非空补丁（resolved+unresolved > 0）；③评测实例数 ≥ 期望数（防部分评测静默失败）。不满足的变体不入 archive。
- **噪声容忍**：`update_archive` 的 `keep_better` 模式（`DGM_outer.py:174-190`）要求新变体分数 ≥ `initial_score - noise_leeway`（默认 0.1）——**允许略差于初始版本**，因为评测有随机性；`keep_all` 模式全保留（默认）。

### 1.4 进化搜索策略

**父代选择**（`choose_selfimproves`，`DGM_outer.py:50-150`），四种方法：

| 方法 | 逻辑 | 行号 |
|---|---|---|
| `random` | 均匀随机 | L107-109 |
| `score_prop` | sigmoid 变换分数后按比例采样：`1/(1+exp(-10*(score-0.5)))` | L83-90 |
| `score_child_prop`（默认） | 分数 × 孩子数惩罚：`sigmoid(score) * 1/(1+children_count)`——高分且少被探索的节点优先 | L91-100 |
| `best` | 直接取最高分（baseline） | L101-106 |

`children_count` 在读取候选时顺带统计（L69-72）——这是**对"已充分开发的父代降权"**，防止 archive 被同一个优势节点的后代刷屏。

**目标 entry 选择**（每代要改进哪个任务，L112-148）：按概率分流到特殊改进模式——空补丁过多（≥10% 且 25% 概率）→ `solve_empty_patches`；25% 概率 → `solve_stochasticity`；出现上下文超长错误（25% 概率）→ `solve_contextlength`；否则随机选一个 unresolved 任务。这是**面向失败模式的定向变异**。

**多样性维护**：dgm 没有岛屿模型，多样性完全靠 ①`score_child_prop` 的孩子数惩罚 ②`keep_all` 保留全部变体（即使更差也留在 archive 可被选为父代）③每代并行 2 个不同 entry 的尝试。

### 1.5 失败处理与安全机制

- **失败变异 = 保留但标记**：评测失败/补丁为空的 run 仍写 metadata（含失败信息），只是 `filter_compiled` 不让它入 archive（`DGM_outer.py:152-165`）。失败变体的 `unresolved_ids` 反而是下一代诊断的输入。
- **超时三层**：自改进整体 1.5h（`DGM_outer.py:305`）；agent 运行 30min（`self_improve_step.py:348`）；每次 LLM 调用有重试。
- **回滚**：容器内 `git commit` 基线 + 每个变体独立目录 + 补丁链重放（`get_model_patch_paths`）。任何一代失败不影响父代，archive 只增不减（keep_all）。
- **隔离**：所有自修改代码在 Docker 容器内运行（`self_improve_step.py:263-274`），host 只收集补丁与评测结果。
- **人工审批点**：**没有**。dgm 是全自动无人值守进化，安全性完全靠 benchmark 验证 + 容器隔离。论文对此有专门讨论（安全性与能力的解耦评估）。

### 1.6 提示词工程

dgm 的提示是**两段式：先诊断，再实现**。

**诊断提示**（`prompts/self_improvement_prompt.py:77-120`）输入五块上下文：agent 运行日志（md_log，截断 250k 字符 L247-249）、GitHub issue 原文、agent 的预测补丁、**官方私有测试补丁**（test_patch）、官方评测结果（eval_log，经 `get_eval_log_text` L371-407 格式化为 FAIL_TO_PASS/PASS_TO_PASS 人话摘要）。要求输出 JSON：`log_summarization / potential_improvements / improvement_proposal / implementation_suggestion / problem_description`——最后一个字段**把改进写成 GitHub issue 的格式**。

**实现提示**（L174-181）：`coding_agent_summary`（L6-27，代码库结构摘要 + 约束：不要 while True、不要硬编码 repo 路径、加依赖要改 requirements.txt）+ `problem_description_prompt`（把诊断 JSON 的两个字段拼成 issue 描述）。系统提示里**嵌入整个当前代码库**（`get_current_code` L409-468，排除进化基础设施文件 L327-332），并附上祖先补丁链。

**特殊模式提示**：空补丁（L122-136）、随机性（L138-152）、上下文超长（L154-172）各有定制诊断提示，直接指出已知失败模式与建议方向（如"让 agent 重试多次选最优补丁"）。

---

## 2. OpenEvolve

OpenEvolve 是 AlphaEvolve 的开源复现：LLM 驱动的程序进化框架。核心 = MAP-Elites 特征网格 + 岛屿种群 + Pareto/精英 archive + 多 LLM ensemble 提议器 + artifact 数据库 + 级联评估。比 dgm 更"框架化"：被进化的对象是任意程序片段（`EVOLVE-BLOCK` 标记），评估器是用户提供的 `evaluate.py`。

### 2.1 核心循环

**控制器**：`openevolve/controller.py:421-575`（`_run_evolution`）：

```python
# 初始程序评测入档（L447-456）
initial_program = await self._add_initial_program(code, iteration)
# 启动进程池并行控制器（L482-508）
self.parallel_controller = ProcessParallelController(...)
# 进化主循环（带 checkpoint 回调）
await self._run_evolution_with_checkpoints(start, max_iterations, target_score)  # L522
# 若 0 个迭代产出候选 → 报 EvolutionFailedError（L528-533，区分"没找到更好"与"根本没跑起来"）
```

**单次迭代**（worker 进程内）：`openevolve/process_parallel.py:319-543`（`_run_iteration`）：

```python
# 1. 从数据库快照重建 programs（L334）
# 2. 按适应度排序本岛程序，取 top-N + diverse 作为 prompt 上下文（L348-374）
# 3. 组装 prompt（parent 代码 + metrics + 进化历史 + inspirations + artifacts）（L386-400）
# 4. LLM 生成变异（L421-431）
# 5. 解析响应：diff 模式逐块 SEARCH/REPLACE 应用（L438-504）；
#    全量重写模式解析代码块（L505-516）
# 6. enforce_evolve_blocks：回滚 EVOLVE-BLOCK 之外的编辑（L518-532）
# 7. 代码长度上限检查（L535-538）
# 8. 评测子程序（L540+）， novelty 预筛（评估前先查重，省评测费）
```

**结果回流**（主进程）：`process_parallel.py:963-1120`。子程序入数据库（`database.add`，L1037-1041）、存 artifacts（L1052-1054）、记 evolution trace（L1057-1093）、本岛 generation+1、检查是否该迁移（L1105-1115）。novelty 拒绝（`admitted_id is None`）与长度拒绝分别计数（L1019-1027）。

### 2.2 变体/候选方案的表示

**`Program` 数据类**（`openevolve/database.py:101-137`）：

```python
@dataclass
class Program:
    id: str
    code: str                              # 完整代码快照
    changes_description: str = ""          # LLM 生成的改动摘要（跨代累积）
    language: str = "python"
    parent_id: Optional[str] = None        # 谱系
    generation: int = 0
    timestamp: float
    iteration_found: int = 0               # 哪一代找到的
    metrics: Dict[str, float]              # 评测指标（含 combined_score）
    complexity: float = 0.0                # MAP-Elites 派生特征
    diversity: float = 0.0
    metadata: Dict[str, Any]               # island、migrant 标记、parent_metrics 等
    prompts: Optional[Dict]                # 生成它的 prompt（审计/复现）
    artifacts_json / artifact_dir          # 评测副产物（小存 JSON，大存文件）
    embedding: Optional[List[float]]       # novelty 检查用
```

**三层数据结构**（`database.py:322-470`）：
1. `programs: Dict[str, Program]` — 全量程序池；
2. `islands: List[Set[str]]` + `island_feature_maps: List[Dict[key, program_id]]` — 每岛独立的 MAP-Elites 网格；
3. `archive: Set[str]` — 全局精英集（默认 100 个，`config.py:344`），另有 `best_program_id` 绝对最优追踪（`_update_best_program` L1485-1525）。

### 2.3 评估与验证机制

- **评估器即插件**：用户写 `evaluate.py` 暴露 `evaluate(program_path)` 返回 metrics dict（`evaluator.py:137-185` 动态加载，按 mtime 热重载 L187-204）。
- **级联评估**（`_cascade_evaluate`，`evaluator.py:753-911`）：用户可定义 `evaluate_stage1/2/3`，逐级跑：
  ```
  stage1（快验证）→ 通过 cascade_thresholds[0]（默认 0.5，config.py:427）
    → stage2（基础性能）→ 通过 thresholds[1]（0.75）
      → stage3（全量评测）→ 最终分数
  ```
  任何一级失败/超时即返回，前级 metrics 保留并合并（`_merge_cascade_stage_metrics` L703-741），失败标记 `stageN_passed: 0.0` + `error`。**fail-closed**：后续级失败时 `combined_score` 置安全哨兵值（非负尺度取 0.0，负尺度取 -inf，L666-679），防止失败程序反而得高分。
- **超时处理**：`_run_with_timeout`（L114-135）超时后**替换整个线程池**——卡死的线程无法阻塞后续评测。
- **LLM 评测器**（`_llm_evaluate` L913-1021）：多模型 ensemble 按权重加权平均，非数值反馈进 artifacts 而不污染分数，非法/非有限分数跳过而非记零（L982-1007）。
- **Artifacts**：程序可返回调试数据，<10KB 存 DB、大文件存磁盘（`database.py:2756-2802`），并注入下一轮 prompt（`prompt/sampler.py:679-711`，默认 20KB 上限 + 密钥脱敏 L739-781）。

### 2.4 进化搜索策略

**父代采样——三路混合**（`_sample_parent`，`database.py:1577-1595`）：

```python
rand_val = random.random()
if rand_val < exploration_ratio:      # 0.2（config.py:352）
    return self._sample_exploration_parent()   # 本岛均匀随机
elif rand_val < exploration_ratio + exploitation_ratio:  # 0.7（config.py:353）
    return self._sample_exploitation_parent()  # archive 精英（优先本岛）
else:
    return self._sample_random_parent()        # 全池随机
```

**MAP-Elites**（`_add`，L533-721）：程序按特征坐标（默认 complexity × diversity，可配 `feature_dimensions`）映射到网格 cell；同 cell 比适应度，胜者占据（L604-693）。被替换的程序若不再拥有任何 cell/岛则被清理（L708-713），并用 `_enforce_population_limit` 控制总量。特征坐标动态 min-max 缩放（`_calculate_feature_coords` L1197+，`_scale_feature_value` L2658+）。

**多样性/新颖性**（`_is_novel` L1339-1362 + `evaluate_novelty` L276-295）：候选先算 embedding，与同岛程序算余弦相似度，超阈值再让 LLM 判"NOVEL / NOT NOVEL"（`llm_judge_novelty` L200-273，解析失败**默认算 novel**——宁可错放不可错杀）。worker 可在**评测前**预筛（`_novelty_prechecked`，L587-602），不 novel 的候选直接不花评测钱。

**岛屿模型**（`migrate_programs`，L2173-2253）：默认 5 岛（config.py:345），round-robin 轮转进化；每 50 代（migration_interval）迁移一次，每岛迁移比例 10%（migration_rate），**环状拓扑**（L2239：目标 = 相邻两岛），迁移是**复制**（copy with new id + `migrant` 标记），重复代码跳过（L2262-2268）。岛空时用最优程序副本重新初始化（L1603-1629）。

**Pareto/精英 archive**：`_is_better`（L1382-1406）用 `(is_valid_finite, fitness)` 排序键——**失败/非有限分数的永远排在有效解下面**，防止 `{"combined_score": 0.0, "error": ...}` 挤掉负分有效解。archive 满时踢掉最差（L1470-1480）。

### 2.5 失败处理与安全机制

- **失败变异**：不删除。错误迭代记入 evolution trace（`log_failure`，process_parallel.py:1008-1018），保留 prompt/LLM 响应用于调试；数据库中失败程序排最后（rank key 的 `is_valid=0`），会被 population limit 优先清理。
- **防御性解析**：diff 无匹配、无变化、超长、EVOLVE-BLOCK 外编辑——全部显式拒绝并返回带原因的 `SerializableResult`（`_reject` 闭包，L406-418），错误信息附带 token 用量与截断标记。
- **checkpoint/恢复**：`_save_checkpoint`（controller.py:603-660）全量数据库 + best program 快照；`EvolutionFailedError` 区分"无候选产出"（基础设施故障）与"无改进"（正常搜索结果）。
- **信号处理**：SIGINT 优雅停机（L492-506），二次 Ctrl+C 强退。
- **人工审批点**：`llm.manual_mode` 模式（controller.py:316-343）把 LLM 请求落盘为 `manual_tasks_queue/` 目录下的任务文件，由人工/外部 UI 填充响应——一个可选的人工在环机制。

### 2.6 提示词工程

**模板系统**：`prompt/sampler.py:52-187`（`build_prompt`）。模板在 `prompts/defaults/*.txt`，支持自定义目录与随机模板变体（`_apply_template_variations` L667-677）。

**上下文组装**（`_format_evolution_history`，L263-491）：

```
## Previous Attempts（最近 3 次尝试：改动摘要 + 指标 + 与父代对比的 outcome 判定）
   —— outcome 由"所有数值指标 vs 父代"逐项比较得出（L303-347），
      布尔 flag 不算数值改进（L318-326 的注释明确修过这个 bug）
## Top Programs（top-N 精英，含代码/摘要 + 关键特征）
## Diverse Programs（随机抽样的多样性程序）
## Inspirations（跨岛/跨代灵感，去重 L473-479，标注类型：
   diverse / migrant / random / 高分 / 替代 / 实验性 / 探索性，L551-581）
```

**灵感程序展示**（`_extract_unique_features` L583-665）：不只是贴代码——从 metadata 的 changes、指标的极端值（≥0.9 优秀 / ≤0.3 替代方案）、代码特征（有类、用 numpy、行数少/多）提取"独特卖点"，让 LLM 理解**为什么**这个程序值得参考。

**artifacts 注入**：父代评测的调试输出（错误日志等）作为 `## Artifacts` 段注入 prompt（L148-151），让 LLM 看到上一代为什么失败——这是"失败即上下文"的工程化。

---

## 3. ShinkaEvolve

SakanaAI 的样本高效程序进化。与 OpenEvolve 同为"程序进化框架"，但更强调**样本效率**：novelty 判定的 rejection sampling、多种父代采样策略可插拔、灵感上下文按"最差到最好"排序利用 LLM 近因偏好、LLM ensemble 的 bandit 选择、系统提示词共同进化（meta-prompt evolution）、停滞时动态孵化新岛。

### 3.1 核心循环

**异步 runner**：`shinka/core/async_runner.py`。主循环是**双任务并发**模型：

- `_proposal_coordinator_task`（L3046-3181）：协调提案生成，保持评测队列满载。每 5s 醒来：检查停滞/预算/端点故障 → 计算 `pipeline_target`（在跑评测 + 在生成提案的目标和）→ 补足差额启动新提案。API 预算预留：每个在飞提案预留 `avg_proposal_cost`（L3105-3156），首次成本未知时只放行 1 个。
- `_generate_evolved_proposal`（L3364+）：单次提案的完整管线：

```python
for attempt in range(max_novelty_attempts):        # L3409，默认 3
    for resample in range(max_patch_resamples):    # L3410
        # 1. 采样父代 + 灵感（无正确程序时进入 FIX 模式）
        parent, archive_insp, topk_insp, needs_fix = \
            await async_db.sample_with_fix_mode_async(...)   # L3412-3424
        # 2. 生成补丁（fix 模式走修复提示，正常模式走进化提示）
        patch_result = await self._run_patch_async(...)    # L3455-3467
        # 3. 失败换模型重试（bandit 后验），端点故障标记 failed_models
        # 4. 补丁成功 → 算 embedding → novelty 检查（L3526-3543）
        #    拒绝 → 换父代/灵感重采样（rejection sampling）
        # 5. 通过 → 提交评测（JobScheduler），评测完入库
```

文档版循环（`docs/core_concepts.md:24-36`）：采样父代/灵感 → LLM 提议补丁 → 验证物化 → 评测收集指标 → 持久化入数据库 → 更新 archive/岛/meta 状态。

### 3.2 变体/候选方案的表示

**`Program`**（`shinka/database/dbase.py:171-287`）——比 OpenEvolve 多了"可解释性"字段：

```python
@dataclass
class Program:
    id: str
    code: str
    parent_id: Optional[str]
    archive_inspiration_ids: List[str]     # 用了哪些 archive 灵感（谱系+可复现）
    top_k_inspiration_ids: List[str]       # 用了哪些 top-k 灵感
    island_idx: Optional[int]
    generation: int
    code_diff: Optional[str]               # 补丁本身（不只是快照）
    combined_score: float
    public_metrics: Dict                   # 展示给 LLM 的指标
    private_metrics: Dict                  # 仅用于排序的指标（防 gaming）
    text_feedback: str / List[str]         # 评测器的文字反馈（注入 prompt）
    correct: bool                          # 功能正确性门禁（核心！）
    children_count: int                    # 父代选择的 novelty bonus 用
    complexity: float
    embedding: List[float]                 # novelty 相似度用
    embedding_pca_2d / _3d, embedding_cluster_id   # 可视化
    migration_history: List[Dict]          # 迁移履历
    in_archive: bool
    system_prompt_id: Optional[str]        # meta-prompt 进化：哪个系统提示生成的
```

存储是 **SQLite**（`dbase.py:305-313` 类注释），支持只读连接并发采样（async runner 的 thread-local 只读 DB）。

### 3.3 评估与验证机制

- **评测器契约**：`evaluate.py` 返回 `combined_score` + 正确性（`docs/core_concepts.md:17-20`）。`correct=False` 的程序**不能当父代**（所有采样 SQL 都带 `correct = 1`），除非整个数据库没有正确程序——此时进入 **FIX 模式**（`parents.py:768-792`）：随机选一个错误程序，用它的 stdout/stderr + 祖先链生成修复提示（`sampler.py:211-285` `sample_fix`）。
- **执行隔离**：JobScheduler 支持本地解释器 / sourced env / SLurm+Conda / SLurm+Docker 四种执行模式（`docs/core_concepts.md:98-104`），评测代码与进化循环解耦。
- **超时与挂起检测**：`_adaptive_hang_limit_seconds`（async_runner.py:158）按历史最长评测时间自适应；`_is_job_hung` L6594。
- **预算控制**：`max_api_costs` 硬上限（L474-481），按提案预留 + 已提交成本核算；成本记账精确到每次 LLM 调用（billing.py）。
- **public/private metrics 分离**：展示给 LLM 的指标与排序用指标分开——防止 LLM 看到指标后"针对指标优化"（reward gaming）。

### 3.4 进化搜索策略

**父代采样——六种可插拔策略**（`parents.py:692-889` `CombinedParentSelector`）：

| 策略 | 逻辑 | 行号 |
|---|---|---|
| `power_law` | archive 按分数排序后按幂律采样（alpha 控制头部偏重） | L102-230 |
| `weighted` | **sigmoid 性能 × novelty bonus**：`s_i = sigmoid(λ·(α_i-α_0)/MAD)`，`h_i = 1/(1+children_i)`，`w = s_i·h_i`；α_0 取中位数、MAD 做鲁棒归一化 | L233-425 |
| `beam_search` | 锁定同一父代连续变异 num_beams 次再换 | L428-562 |
| `best_of_n` | 永远从初始程序变异（对照） | L565-625 |
| `sequential` | 永远取最新正确程序（贪心爬山） | L628-689 |
| `tournament` | 从 top-K 随机抽 num_draws 个取最优 | tournament.py:14-60 |

`weighted` 策略（L359-390）与 dgm 的 `score_child_prop` 思想同源（孩子数惩罚），但做了**尺度鲁棒化**（中位数 + MAD 归一化，适配不同量纲的任务）。

**灵感采样——两层**（`inspirations.py`）：

1. `ArchiveInspirationSelector`（L36-143）：①全局最优（若 correct）→ ②父代所在岛的 elite（按 `elite_selection_ratio` 取前 N）→ ③同岛随机补足 → ④全局随机兜底。全链路去重。
2. `TopKInspirationSelector`（L146-245）：从 archive 取分数最高的 k 个（排除父代与已选灵感）。

**灵感排序——利用 LLM 近因偏好**（`InspirationContextBuilder`，L291-385）：默认 `ascending` = **按分数从差到好排序**，"best programs appear last and have more influence due to recency bias in LLMs"（L295-298）。这是把 LLM 的位置偏差变成工程参数的典型做法。

**Novelty 判定——rejection sampling**（`core/novelty_judge.py:60-172`）：

```python
for attempt in range(max_novelty_attempts):        # 默认 3
    similarity_scores = db.compute_similarity(embedding, parent.island_idx)
    if max_similarity <= threshold: return True    # 接受
    # 相似度过高 → LLM 判定与最相似程序是否"实质不同"
    is_novel = check_llm_novelty(proposed_code, most_similar_program)
    if is_novel: return True                        # LLM 说 novel → 接受
    # 拒绝 → 换一组父代/灵感重新生成（rejection sampling 的核心）
return False                                        # 3 次全拒绝
```

这就是论文说的"进化盲区（blind spots）检测"的代码实现：用相似度 + LLM 判定把"LLM 只会反复生成同质解"的盲区暴露出来，并通过重采样强制探索。

**岛屿模型 + 动态孵化**（`islands.py` + `dbase.py:3087-3164`）：
- `ElitistMigrationStrategy`（L225-354）：每 `migration_interval` 代迁移，每岛迁 `migration_rate` 比例，**保护最优程序不迁移**（island_elitism），只迁 correct 且 generation>0 的，迁移目的地随机（非环状）。
- **停滞孵化**：`is_stagnant`（dbase.py:3087-3104）——`current_generation - best_score_generation >= stagnation_threshold`（默认 100）即停滞；`check_and_spawn_island_if_stagnant`（L3120-3164）孵化新岛（复制最优程序作种子），并把 best_score_generation 前移防止连续孵化。

**LLM ensemble 的 bandit 选择**（`llm/prioritization.py:79+`）：多 mutation 模型时用 UCB1 变体选模型——奖励侧效用 + 探索 bonus + 可选成本感知混合 + **failure memory**（最近 N 次交付失败按指数衰减计入可靠性）。状态以严格 JSON 持久化（`bandit_state.py:39-69`，原子写 + 非有限数值特殊编码）。

**Meta-prompt 进化**（`core/prompt_evolver.py`）：系统提示词本身也进化——提示词 archive + UCB 采样（`SystemPromptSampler` L106+：`UCB = fitness + c·sqrt(log N/n)`，fitness 为该提示产出程序的分数百分位均值）+ 用与程序相同的 diff/full 变异算子改写提示（`prompts_prompt_evo.py`）。

### 3.5 失败处理与安全机制

- **FIX 模式**：数据库无正确程序时不放弃，而是选错误程序 + 其错误输出做定向修复（`sampler.py:211-285`）。这是"失败是输入不是输出"的极致。
- **失败持久化**：`_persist_failed_generation`（async_runner.py:4977）把失败提案与失败产物（`_collect_failure_artifacts` L3979）落盘，terminal 失败可恢复（`_recover_terminal_proposal_failures` L7585）。
- **端点故障熔断**：连续 N 次提案找不到可用 LLM 端点 → 停止单次运行（`_endpoint_stop`，L339-342 + L3050-3062），但在停前让已提交评测跑完。
- **模型故障转移**：单模型失败 → bandit 后验中剔除该模型换下一个重试（L3488-3502）。
- **预算硬顶**：`APIBudgetExceeded` 异常直接中止（L3510-3511）。
- **人工审批点**：无自动审批；安全靠 correct 门禁 + 执行隔离 + 预算上限。`telemetry_safety.py` 与 WebUI 有访问控制（webui/security.py）。

### 3.6 提示词工程

**mutation 提示**（`core/sampler.py:77-209` `sample`）：

1. **patch 类型按概率采样**：`diff`（SEARCH/REPLACE 局部修改）/ `full`（全量重写，多个模板变体随机选）/ `cross`（交叉，混合灵感程序的片段）——`patch_type_probs` 可配（默认 `defaults.py`）。无灵感时自动剔除 cross 并重归一化（L91-115）。
2. **系统提示 = 任务系统提示 + meta 推荐 + 格式指令**：meta 推荐（来自 meta-summarizer 对历史失败的分析）插在格式指令**之前**（L117-134）。
3. **用户消息 = 灵感评估历史 + 当前程序 + 指标 + 文字反馈 + 指令**（L148-209）：灵感历史按 ascending 排序（最差→最好），每条含代码 + 分数 + 文字反馈；当前程序附 `combined_score` 与 public_metrics。
4. **diff 格式约束**（`prompts/prompts_diff.py:1-44`）：NAME/DESCRIPTION/DIFF 三段标签；SEARCH 必须**逐字复制**含缩进；多个独立编辑块连续排列；**EVOLVE-BLOCK 之外只读**；"changes will be applied sequentially"（顺序应用，写 SEARCH 时假设前面的已应用）。

**FIX 提示**（`sampler.py:211-285`）：错误程序的 stdout/stderr 单独成段（`format_error_output_section`）+ 祖先链评估历史（correct=False 也展示）+ 文字反馈——专为"让 LLM 看着报错修代码"设计。

---

## 4. 三项目机制对照表

| 机制 | dgm | OpenEvolve | ShinkaEvolve |
|---|---|---|---|
| 档案库 | 目录树 + metadata.json + jsonl 状态 | 内存 Program 池 + MAP-Elites 网格 + 精英 archive | SQLite Program 表 + archive 表 + 岛 |
| 父代选择 | sigmoid(score)×1/(1+children) | 三路混合：探索0.2/利用0.7/随机0.1 | 6 策略可插拔（power_law/weighted/beam/tournament/…） |
| 变异方式 | LLM 诊断→issue 式问题陈述→agent 自改 | diff（SEARCH/REPLACE）或全量重写 | diff/full/cross 按概率 + fix 模式 |
| 级联评估 | small→medium（40% 门槛）+ 动态全量门槛 | stage1→2→3（0.5/0.75/0.9 阈值） | correct 门禁（单级）+ 预算控制 |
| Novelty | 无（靠孩子数惩罚） | embedding 余弦 + LLM judge（评测前预筛） | 相似度 + LLM judge + rejection sampling 重采样 |
| 岛屿模型 | 无 | 5 岛 round-robin + 环状迁移 | 多岛 + 精英保护迁移 + 停滞孵化新岛 |
| 失败处理 | 保留失败变体，失败任务成下一代输入 | 失败入 trace，rank 沉底 | FIX 模式 + 失败产物落盘 + 端点熔断 |
| 安全隔离 | Docker 容器 | EVOLVE-BLOCK 强制 + 进程池 | 执行模式解耦（本地/SLurm/Docker）+ correct 门禁 |
| 人工审批 | 无 | manual_mode 任务队列 | 无（预算硬顶） |
| 提示工程 | 诊断+实现两段式，嵌全代码库 | 模板 + 进化历史 + 灵感 + artifacts 注入 | patch 类型概率 + 灵感升序 + meta 推荐 + 提示词自进化 |

---

## 5. 对 dsh-self-evolution 的移植建议

**现状盘点**（基于 `dsh-self-evolution/src/` 与 README）：

- 证据门禁 facts（`evidence-gate.ts`，路径+行区间 SHA-256 硬校验）
- BM25 召回（`recall.ts`，CJK bigram）+ 可选混合向量召回（`embedder.ts`/`vector-index.ts`）
- skill 提升（`promoter.ts`：≥3 条 subject Jaccard≥0.5 的事实 → skill，G2 评测 verified 才生效）
- 效用闭环（`outcomes.ts`：outcomeWatch 规则提取指标 → z 分 EWMA → 低于阈值淘汰）
- 修改提案（`selfmodify.ts`：只审计受保护路径，不执行）
- G2 评测（`g2-eval.ts` 纯判定 + `g2-llm-judge.ts` LLM 判分 + `g2-runner.ts` 异步 runner）
- 反思（`reflector.ts` 周期性子代理反思）、过期检测（`staleness.ts`）、去重（`dedup.ts`）、审计链（`store.ts`）

按**实现成本/收益比**排序的移植建议（成本：低 = 纯逻辑/复用现有模块；中 = 新模块但无新基础设施；高 = 需要新执行基础设施）：

### 第 1 条：级联评测（cheap→expensive）— 成本：低，收益：极高

- **来源**：OpenEvolve `evaluator.py:753-911`（stage1→2→3 + 阈值门禁）；dgm `self_improve_step.py:125-178`（small→medium 40% 门槛）。
- **现状痛点**：`g2-runner.ts` 对每个 pending-eval skill 一次性跑 10 个任务对 × 注入/无注入 = 20 次 LLM 判分。大部分 skill 在第 1 对就注定失败（空洞/无关），却跑完了全部。
- **落地**：
  - 新增 `src/cascade-eval.ts`：把 G2 评测拆为 `stage1`（1 对任务，纯判定函数复用 `decideVerdict`）→ `stage2`（3 对）→ `stage3`（全 10 对）；阈值可配（默认 `[1, 3, 10]` 对，stage1 注入版得分 < 基线即 tombstoned）。
  - 改 `g2-runner.ts`：按级联顺序执行，stage 失败即短路并写 `evaluatedAt` + `tombstoned` 原因进审计。
  - 收益：LLM 评测成本降 60-80%（弱 skill 在 stage1 被淘汰），且与现有 fail-closed 判定语义完全兼容。

### 第 2 条：失败即数据（FIX 模式）— 成本：低，收益：高

- **来源**：ShinkaEvolve `parents.py:768-792`（无 correct 程序时进入 fix mode）+ `sampler.py:211-285`（fix 提示：错误输出 + 祖先链）。
- **现状痛点**：`evidence-gate.ts` 拒绝的 fact、`g2-eval.ts` tombstoned 的 skill，其失败原因只在审计链里躺着；reflector 下一轮反思时并不知道自己上轮为什么失败。
- **落地**：
  - 新增 `src/fix-loop.ts`：反思前先查询最近的失败记录（`evolution.fact.rejected`、`skill.evaluated`→tombstoned、`skill.utility-updated`→淘汰），把**失败原因分类统计**（缺证据 / 哈希不匹配 / 主题重复 / G2 无增量价值）注入 reflector 的反思提示。
  - 改 `reflector.ts`：反思提示追加"上轮失败分析"段（复用 `inject.ts` 的预算控制）。
  - 收益：把 dgm"失败任务的 unresolved_ids 是下一代输入"和 ShinkaEvolve"fix 模式"的核心洞察移植过来——**失败是进化最好的方向梯度**。

### 第 3 条：档案条目的谱系元数据（parent/generation/inspirations）— 成本：低，收益：高

- **来源**：dgm `self_improve_step.py:256-257`（`parent_commit`）+ `utils/evo_utils.py:28-41`（补丁链回溯）；ShinkaEvolve `dbase.py:181-188`（`parent_id`/`archive_inspiration_ids`/`top_k_inspiration_ids`）。
- **现状痛点**：`EvolutionFact.supersedes: string[]` 只记录"取代了谁"，没有"从谁变异而来、用了哪些上下文"；skill 的 `sourceFactIds` 是提升时的快照，无法回答"这个 skill 是哪次反思、参考了哪些旧事实产生的"。
- **落地**：
  - 改 `types.ts`：`EvolutionFact` 增加 `parentFactIds?: string[]`、`generation?: number`、`inspirationFactIds?: string[]`（本次写入时召回命中的事实 id——`recall.ts` 已有查询结果，顺手记录）；`EvolutionSkill` 增加 `parentSkillId?: string`。
  - 改 `tools.ts`（`evolution_record`）：从当轮召回结果自动填充 `inspirationFactIds`。
  - 改 `recall.ts`：支持按谱系查询（`/evolution show <id>` 展示族谱）。
  - 收益：审计链从"发生了什么"升级为"为什么发生"，是后续所有搜索策略（父代选择、多样性）的数据基础。**这是成本最低、解锁价值最大的单条改动**。

### 第 4 条：三路混合采样（探索/利用/随机）注入 — 成本：低，收益：中高

- **来源**：OpenEvolve `_sample_parent`（`database.py:1577-1595`，0.2/0.7/0.1）。
- **现状痛点**：`inject.ts` 每轮注入 top-N 召回结果——永远是同一批高分 skill 被注入，长尾 verified skill 永无出场机会（无法积累效用样本，也无法被跟随率淘汰）。
- **落地**：
  - 改 `inject.ts`：按 `explorationRatio`（默认 0.2）决定本轮注入策略——利用模式取 top 召回（现状），探索模式从 verified skill 全集随机取（偏向低 `utility.samples` 的），随机模式从全部 facts 取。比例可配。
  - 收益：给效用闭环制造探索流量，解决"冷启动 skill 永远无法证明自己"的死锁；实现只是采样逻辑，无新模块。

### 第 5 条：Novelty 门禁升级（embedding 相似度 + LLM judge 双层）— 成本：低，收益：中

- **来源**：ShinkaEvolve `core/novelty_judge.py:60-172`（相似度阈值 → LLM 判定 → rejection sampling）；OpenEvolve `database.py:276-295`（评测前预筛）。
- **现状痛点**：`dedup.ts` 用 subject Jaccard（词面），"SQLite WAL 模式调优"与"SQLite 事务隔离级别调优"这种词面不同、语义相同的事实会重复入库，稀释召回质量。
- **落地**：
  - 改 `dedup.ts`：Jaccard 预筛后，对相似度在灰区的候选，若 `embeddingEnabled` 则算余弦相似度（`vector-index.ts` 已有）；超阈值（默认 0.92）且配置了 LLM 则走一次轻量 novelty judge（复用 `g2-provider.ts` 的 LLM 通路），解析失败**默认放行**（ShinkaEvolve 与 OpenEvolve 的共同选择：宁放勿杀）。
  - 收益：配合已有的 embedder 配置项，成本可控；拒绝时在审计链记录"与哪条事实相似"，可追溯。

### 第 6 条：skill 注入的孩子数惩罚 / 注入频次衰减 — 成本：低，收益：中

- **来源**：dgm `DGM_outer.py:91-100`（`1/(1+children_count)`）；ShinkaEvolve `parents.py:374-390`（`h_i = 1/(1+n_i)`）。
- **现状痛点**：效用闭环只看 outcome z 分；一个"注入 50 次只命中 2 次"的平庸 skill 与"注入 3 次命中 2 次"的优秀 skill 在 EWMA 上可能同分。
- **落地**：
  - 改 `inject.ts`：注入排序分 = 召回分 × `1/(1+injectionCount)`（`EvolutionSkill` 增加注入计数，store 已有字段扩展机制）。
  - 或复用 `followMisses`：排序分乘以 `1/(1+followMisses)`——已被注入但从未被遵循的 skill 快速沉底。
  - 收益：几行代码，让"已充分曝光的 skill"让位给新 skill，与第 4 条互补。

### 第 7 条：动态评测门槛（第二高分阈值）— 成本：低，收益：中

- **来源**：dgm `get_full_eval_threshold`（`DGM_outer.py:192-219`）：全量评测门槛 = archive 中全量评测节点的**第二高分**（且 ≥ 0.4 下限）。
- **现状痛点**：`g2-runner.ts` 对所有 pending-eval skill 一视同仁；`outcomes.ts` 的 `outcomeRetireThreshold` 是静态的。
- **落地**：
  - 改 `g2-eval.ts`：`requireImprovement` 的"严格改进"判定加动态 ε——取当前 verified skill 集合注入版得分的第二高分作为隐含门槛（新 skill 至少要接近现有第二好的才有全量评测资格，stage1 即可短路）。
  - 收益：verified 越多，新 skill 准入越严，评测预算自动向"可能进前列"的候选倾斜。

### 第 8 条：反思提示的多变异类型（patch type 概率化）— 成本：低，收益：中

- **来源**：ShinkaEvolve `core/sampler.py:89-115`（diff/full/cross 按概率采样 + 概率重归一化）；OpenEvolve `_apply_template_variations`（`prompt/sampler.py:667-677`）。
- **现状痛点**：`reflector.ts` 每次反思用同一套提示模板——反思产出会逐渐同质化（novelty 问题的 reflection 版）。
- **落地**：
  - 改 `reflector.ts`：定义 3 种反思模式——`local`（只改进已有 skill 的细节，对应 diff）、`rewrite`（推倒重写某个 skill，对应 full）、`cross`（把两个不同主题 skill 的洞察组合，对应 cross），按可配概率选择；无跨主题素材时自动剔除 cross。
  - 收益：反思产出多样性直接决定 fact/skill 池的多样性，是搜索空间覆盖的关键。

### 第 9 条：停滞检测 + 动态换策略（岛屿孵化思想的轻量版）— 成本：中，收益：中高

- **来源**：ShinkaEvolve `dbase.py:3087-3104`（`is_stagnant`）+ `dbase.py:3120-3164`（停滞孵化新岛）；OpenEvolve 岛迁移（`database.py:2173-2253`）。
- **现状痛点**：`reflectEvery` 固定周期反思，无论有没有产出；连续 N 轮无新 verified skill 时依然用同样的策略反思。
- **落地**：
  - 新增 `src/stagnation.ts`：追踪 `lastVerifiedGeneration`（最近一次 skill verified 的反思轮次）；超过 `stagnationThreshold`（默认 10 轮）触发：①换反思模式（第 8 条的 cross/rewrite 概率提升）；②调低 `subjectJaccardThreshold`（让更松散的簇也能成 skill）；③审计记录"策略切换"事件。
  - 改 `index.ts`：反思调度读取停滞状态。
  - 收益：完整的岛屿模型对 dsh 太重（没有并行种群），但"停滞→换探索方向"的轻量版收益明确。

### 第 10 条：LLM ensemble bandit 选择（反思/判分模型）— 成本：中，收益：中

- **来源**：ShinkaEvolve `llm/prioritization.py:79+`（UCB1 + failure memory + 成本感知）+ `bandit_state.py`（严格 JSON 原子持久化）。
- **现状痛点**：`reflector.ts` 与 `g2-llm-judge.ts` 固定用配置的单一 provider；多 provider 时无法按"产出 skill 的实际效用"自动切换。
- **落地**：
  - 新增 `src/bandit.ts`：UCB1 臂 = provider/model；奖励 = 该模型产出的 fact 通过证据门禁的比率 / skill 通过 G2 的比率；失败记忆（连续解析失败降权）。状态持久化到 `storageRoot/bandit-state.json`（仿 ShinkaEvolve 的原子写 + 版本字段）。
  - 改 `g2-provider.ts` / `reflector.ts`：调用前从 bandit 采样，结果回报。
  - 收益：仅当用户配置多个 provider 时才有价值——作为可选配置项实现。

### 第 11 条：skill 档案库的 MAP-Elites 分桶 — 成本：中，收益：中

- **来源**：OpenEvolve `database.py:533-721`（特征网格 + 同 cell 替换 + 孤儿清理）。
- **现状痛点**：verified skill 是平铺列表；同主题的 10 个近似 skill 全部保留，注入时互相竞争。
- **落地**：
  - 新增 `src/elites.ts`：按（主题簇 id，复杂度分桶）二维网格组织 verified skill；每 cell 保留效用 EWMA 最高者，其余 tombstone（走现有三通道淘汰闭环）。
  - 改 `promoter.ts`：新 skill 入档时先查 cell，被替换者 tombstone。
  - 收益：控制 skill 池规模、保证主题覆盖多样性；但需要主题聚类（已有 Jaccard 簇）与复杂度度量（可用 SKILL.md 行数近似），实现量中等。

### 第 12 条：人工审批队列（manual review queue）— 成本：中，收益：取决于场景

- **来源**：OpenEvolve `controller.py:316-343`（`manual_mode` 把 LLM 请求落盘为任务文件，人工填充响应）。
- **现状痛点**：`selfmodify.ts` 只审计不执行——这本身是正确的安全姿态；但 skill 的批量 tombstone、`forget` 等破坏性操作目前全自动。
- **落地**：
  - 新增 `src/review-queue.ts`：可配置 `requireApprovalFor: ["tombstone", "forget", "selfmodify"]`，命中操作写入 `<storageRoot>/review-queue/<id>.json`（含操作、理由、证据链），等人工通过 `/evolution review approve <id>` 或删除文件放行；超时默认拒绝（fail-closed）。
  - 改 `commands.ts`：加 `review` 子命令。
  - 收益：把 dgm 缺失、OpenEvolve 可选的"人工在环"补上，对组织内推广（不信任全自动淘汰）是必要件。

### 实施路线建议

- **第一批（1-2 周，纯逻辑改动）**：第 1、2、3、4、6、7 条——全部复用现有模块，不改存储布局（types 加可选字段向后兼容）。
- **第二批（2-4 周）**：第 5、8、9 条——需要新的 LLM 通路或跨模块状态。
- **第三批（按需）**：第 10、11、12 条——仅多 provider / 大规模 skill 池 / 组织化部署场景需要。

### 明确不建议移植的机制

- **Docker 容器隔离执行**（dgm）：dsh-self-evolution 不执行代码，DSH 自身的审批与沙箱已覆盖；移植只会增加部署负担。
- **进程池并行进化**（OpenEvolve `process_parallel.py`）：DSH 插件运行在宿主进程内，且记忆写入是低频操作；用后台任务队列（现有 `g2-runner.ts` 模式）足够。
- **SLurm/多机执行**（ShinkaEvolve）：单机本地插件的定位不符。
- **完整的 meta-prompt 进化**（ShinkaEvolve `prompt_evolver.py`）：反思提示的收益/成本比不如直接多模板变体（第 8 条）；等第 8 条验证有效后再考虑。
