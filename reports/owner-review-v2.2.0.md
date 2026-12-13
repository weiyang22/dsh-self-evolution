# dsh-self-evolution v2.2.0 · Owner 级深度 Review

> 日期：2026-12-13
> 视角：项目 Owner（代码正确性 × 评估效度 × 安全边界 × 参考项目增量迁移）
> 范围：`dsh-self-evolution/src/rsi/*`、接线层（`index.ts` / `commands.ts` / `tools.ts` / `store.ts`）、
> 参考项目（`openevolve/`、`ShinkaEvolve/`、`dgm/`、`clowder-ai/`）、既有 4 份报告。
> 说明：所有问题均对照源码行号核实，非泛泛而谈。

---

## 0. 总体判断（一句话）

**架构骨架是对的，安全红线是稳的，但「评估器」和「档案/岛」目前还是骨架级实现——**
**若不先修评估效度（P0），真实跑起来的 RSI 会退化为「BM25 关键词对齐 + 不可逆覆盖写回」，
而不是真正可度量的自我改进。**

---

## 1. P0：评估与写回的 5 个实质缺陷（真实运行前必须修）

### 1.1 L3 held-out 形同虚设（数据泄漏）
- **代码位置**：`dsh-self-evolution/src/index.ts:603-604`
  ```ts
  tasks: rsiTasks,
  heldoutTasks: rsiTasks,   // ← 同一个数组引用！
  ```
- **后果**：L2 基准与 L3 回归跑的是**同一批题**。只要 L2 通过，L3 的回归率按构造恒为 0，
  held-out 防过拟合能力完全失效。
- **附带问题**：`RSILoop.loadTasks()` 已实现 per-scope（`scopedEvalTasksPath`）+ 全局回退，
  但接线层绕过了它，直接读全局 `defaultEvalTasksPath(config.storageRoot)`；且启动时异步
  `push` 若失败只 `console.warn`，用户只看到后续所有变体报 `no benchmark tasks`。

### 1.2 评估只看「名字检索」，不看「内容效用」，且基线索引为空
- **代码位置**：`src/rsi/evaluator.ts:272` 用的是 `evaluateSkillAgainstTasks`（纯 BM25
  top-1=1.0 / top-N=0.5 / miss=0）；而项目自己在 `g2-llm-judge.ts` 已经指出该口径有
  「效度缺陷」，并实现了读内容判分的 `evaluateSkillWithJudge`——**RSI 评估器没有接入**。
- **更严重的接线 bug**：`src/index.ts:585-600` 的 `buildIndex(overrides)` 新建空 `Recall`，
  **只索引传入的 1 个 override skill，不索引全量在线 skills**。这导致
  `evaluateSkillAgainstTasks` 里的 `relevantAlternative`（在无注入索引中找相关替代）
  永远为 `false`，`baselineScore` 恒为 `0`。种子变体只要名字命中 query 就 `1.0 > 0` 通过。
- **安全后果**：这正是 CSA 报告点名的 **metric gaming** 温床——LLM 很快会学会往 skill 的
  name/description 里堆砌 benchmark 关键词来刷分，而不是改进步骤质量。

### 1.3 父代对照错配（谱系 baseline 漂移）
- **代码位置**：`src/rsi/loop.ts:181-187`
  ```ts
  parentSkill = skills.find((s) => s.name === parent.target && ...) ?? null;
  ```
- **后果**：无论父代是 `rejected`（从未上线）还是 `applied`（已覆盖在线 skill），
  baseline 都取**当前在线 skill**，而不是 `parent.payload`：
  - 父代 rejected → 拿在线原版当父代比，谱系代数（`generation`）虚增；
  - 父代 applied → 在线内容已被父代覆盖，变成自己跟自己比。

### 1.4 `code` 类变异 100% 死在 L1 沙箱
- **代码位置**：`src/rsi/evaluator.ts:142-144`
  ```ts
  const fileName = "candidate.js";
  await sandbox.writeCandidate(dir, fileName, input.payload);
  const result = await sandbox.syntaxCheck(dir, fileName); // node --check
  ```
- **后果**：本插件全部是 TypeScript，LLM 产出的任何 TS 类型注解（`const x: number = 1`）
  都会被 `node --check` 判为语法错误。`kind: "code"` 在 L1 必败，从未被真正评估过。
- **工具描述矛盾**：`src/tools.ts:969` 宣传沙箱支持 `tsc --noEmit`，但
  `src/rsi/sandbox.ts:50-53` 白名单只有 `node` / `git`，且选项注入防护会拦截 `--noEmit`。

### 1.5 `skill-only` 写回无快照、无回滚、状态失真
- **代码位置**：`src/rsi/loop.ts:374-403` + `src/store.ts:1115-1143`
- **问题**：
  1. 直接覆盖在线 skill 的 `content`，**不备份旧版本**、不更新 `description`（即使 LLM
     改了 frontmatter 描述）、不重置 `evalStatus` 重新走 G2；
  2. `onApplySkill` 即使返回 `false`（runtime 注册和 SKILL.md 落盘都失败），`loop.ts:376`
     依然把变体状态写成 `"applied"`；
  3. 写回后若线上效用退化，没有一键回滚入口（只能人工翻审计链）。

---

## 2. P1：设计契约与代码实现的偏差（「注释里有，代码里没有」）

| # | 设计承诺 | 实际代码 | 影响 |
|---|---|---|---|
| 1 | `supervised` 模式等待 `/evolution rsi approve <id>`（`loop.ts:378-383`） | `index.ts:607` 把非 `skill-only` 静默映射为 `observe`；`commands.ts` 无 `approve` | 人工审批闭环未接通 |
| 2 | `/evolution rsi tick [n]`（`upgrade-design.md:168`） | `commands.ts:163` 忽略 `arg`，一次只跑 1 tick | 无法批量跑 N 代 |
| 3 | MAP-Elites 特征网格「同 cell 比适应度、胜者占据、孤儿清理」 | `archive.ts` 只把 `featureCell` 当字符串存进 JSON，无 cell 竞争/替换逻辑 | 多样性只有标签，没有选择压 |
| 4 | 岛屿模型「迁移在 loop 层按代数触发」（`archive.ts:58`） | `assignIsland` 哈希 `cell\|target`，质量变则跨代跳岛；`loop.ts` 无任何迁移代码 | 岛只是静态哈希桶 |
| 5 | 停滞检测「切换策略、提高探索」（`archive.ts:212-213`） | `objectiveFor` 不读 `stagnated`，仅把布尔值抛给调用方 | 连续失败仍按原策略空转 |
| 6 | 多目标 Pareto（quality / novelty / cost） | `cost = level / 3`，走完流程恒为 `1.0`；未采集子代理真实 token/耗时 | cost 轴无区分度，Pareto 退化为两目标 |
| 7 | `proposer` 提案「必须通过证据门禁，无证据拒绝入库」 | `processProposal` 直接把 benchmark 任务文件 sha256 当 evidence，未校验提案证据 | 提案可凭空编造事实 |
| 8 | `pruneArchive` 淘汰最弱非 applied 变体 | `referenced` 保护所有节点的父代（含 rejected 的后代链），多代后几乎全员不可删；`void byId` / `void lineageOf` 死代码 | 档案有膨胀死锁风险 |
| 9 | 并发与幂等 | `tick()` 读-改-写 state 无锁；`runId = run_${Date.now().toString(36)}` | 并发 tick 丢代数、覆盖 run 文件 |
| 10 | 目录结构 | README/设计文档写 `src/rsi/` 含 `types.ts`（6 文件），实际只有 5 个 | 文档漂移 |

---

## 3. 还能从下载项目迁移什么？（增量清单）

> 前序报告已覆盖 clowder 记忆侧 8 条机制（渐进式 FTS、贝叶斯先验、单写者队列、注入消毒、
> 摘要压实等），此处不再重复，重点补充 **RSI 闭环本身**尚未迁移的高价值机制。

### 3.1 从 OpenEvolve 迁移
1. **真 MAP-Elites 同格竞争 + 岛间迁移 + `best_program_id` 绝对最优追踪**
   （`database.py:533-721, 2173-2253`）：每个 `(kind, complexityBucket)` cell 只留一个
   elite；每 N 代把各岛 elite 复制到相邻岛（带 `migrant` 标记）；全局记录历史最优快照。
2. **Artifacts 侧信道 + 密钥脱敏回灌**（`database.py:2756-2802`, `prompt/sampler.py:679-781`）：
   把沙箱 stderr、失败 taskId 列表、候选 diff 存为 artifact（<10KB 存 JSON，大文件落盘），
   下一轮 prompt 注入**脱敏后**的错误摘要（20KB 上限）。现在只给 LLM 看 600 字 payload 截断，
   LLM 根本不知道上一版具体错在哪道题、报什么错。
3. **SEARCH/REPLACE 局部 diff 变异 + `EVOLVE-BLOCK` 边界强制回滚**（`process_parallel.py:438-532`）：
   相比强制「输出完整全文」，局部 diff 更省 token、不截断长文档，且能保证未标记区域只读。
4. **Embedding 余弦预筛 + LLM novelty judge 灰区仲裁**（`database.py:276-295`）：
   词面 Jaccard 0.05 只能拦「原文复制」，抓不到同义改写；用语义相似度初筛、LLM 仲裁，
   解析失败**宁放勿杀**。

### 3.2 从 ShinkaEvolve 迁移
1. **Novelty Rejection Sampling**（`core/novelty_judge.py:60-172`）：当前 novelty 门禁一拒就
   结束本提案；应换父代/灵感**重采样最多 3 次**，打破 LLM 同质化解的「进化盲区」。
2. **FIX 模式**（`parents.py:768-792`, `sampler.py:211-285`）：当档案无 accepted 变体或连续
   停滞时，自动切入 fix 模式——选最近失败变体 + 错误输出 + 祖先链生成定向修复提示。
3. **灵感按质量升序排列**（`inspirations.py:291-385`）：把最好的灵感放在 prompt **最后**，
   利用 LLM 近因偏好（recency bias）提升好样本的影响力。
4. **public_metrics / private_metrics 分离**（`dbase.py:220-227`）：给 LLM 看的指标与内部
   排序指标分开，避免 LLM 针对暴露的指标投机取巧（防 reward gaming）。
5. **LLM Ensemble UCB1 Bandit + 失败记忆**（`llm/prioritization.py`, `bandit_state.py`）：
   多 provider 时按「解析成功率 × 入档率 - 成本」动态选提案模型，原子持久化 bandit 状态。

### 3.3 从 DGM 迁移
1. **两段式「先诊断、再实现」**（`prompts/self_improvement_prompt.py:77-120`）：当前
   `proposer.ts` 一次调用直接出 JSON；改为先读失败任务 eval_log 产出 `problem_statement`，
   再生成修改，提案命中率更高。
2. **动态全量评测门槛**（`DGM_outer.py:192-219`）：以档案全量评测的**第二高分**（下限 0.4）
   作为进入昂贵 L3/LLM 判分的门槛，自动节省评测预算。
3. **失败模式定向变异**（`DGM_outer.py:112-148`）：针对空补丁、随机波动、上下文超长分别
   走专门诊断分支，而非统一套话。

### 3.4 从 clowder-ai 迁移（写回与生命周期安全）
1. **写前账本 + 隔离区（quarantine）替代直接覆盖**（`worktree-reaper-core.mjs:9-17`）：
   RSI 覆盖 SKILL.md 前先把旧版移入可恢复隔离区（保留 14 天），写前记 `pending → done/aborted`
   事务账本，回滚即一键还原。
2. **声明制生命周期**：任何自动清理/淘汰动作只做可恢复移动，硬删除必须人工显式触发。

---

## 4. Owner 行动路线图（按优先级）

### P0 · 评估有效性与写回安全（v2.2.1，1–2 天，阻塞真实使用）
- [ ] L2 / L3 任务集物理隔离（如 70/30 确定性切分或独立 `heldout` 文件），走 `loadTasks` per-scope。
- [ ] `buildIndex` 索引**全量在线 skills + overrides**，修复 `baselineScore` 恒 0 的 bug。
- [ ] 接入 `evaluateSkillWithJudge`（不可用时回退检索路径），让 quality 真正反映内容效用。
- [ ] 父代 baseline 改用 `parent.payload`（构造临时 `EvolutionSkill`），杜绝谱系漂移。
- [ ] `code` 冒烟按扩展名处理（TS 用 `tsc --noEmit` 或明确只支持 JS / diff 静态校验）；
      修正 `evolution_sandbox_test` 工具描述与白名单的一致性。
- [ ] 写回前自动快照旧版本 + 支持 `/evolution rsi rollback <variantId>`；`onApplySkill`
      返回 `false` 时不标 `applied`；写回后重置 `evalStatus` 触发 G2 复评。

### P1 · 闭环契约补齐（v2.2.2，2–3 天）
- [ ] 实现 `supervised` 模式与 `/evolution rsi approve <id>`；`/evolution rsi tick [n]`。
- [ ] 采集子代理真实 token/耗时作为 `cost` 轴；`tick()` 加互斥锁 + 唯一 runId。
- [ ] 修复 `pruneArchive` 修剪死锁，清理 `void byId` / `void lineageOf` 死代码。
- [ ] 将 `isStagnated` 接入 `objectiveFor`（停滞时强制 cross/rewrite 探索模式）。
- [ ] 补齐 `src/rsi/types.ts` 或修正文档结构说明，消除文档漂移。

### P2 · 进化搜索质变（v2.3，1–2 周）
- [ ] DGM 两段式诊断 + OpenEvolve artifacts 错误回灌（含密钥脱敏）。
- [ ] SEARCH/REPLACE diff 变异算子 + 真 MAP-Elites 同格竞争与岛间迁移。
- [ ] ShinkaEvolve rejection sampling + FIX 模式 + 灵感升序排列 + public/private 指标分离。
- [ ] clowder 写前账本 + 隔离区回滚 + 记忆侧 8 条机制（按既有报告推进）。
