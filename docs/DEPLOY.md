# dsh-self-evolution 部署教程（LLM Runbook）

> 本文档面向**执行部署的 LLM agent**：按顺序执行，每一步都给出验证命令与
> 预期输出。任何一步失败，先查文末[故障排查](#故障排查)，不要跳步。
> 人类读者同样可以照做——每条命令都可直接复制执行。

## 0. 前置条件

| 依赖 | 要求 | 验证命令 | 预期 |
|---|---|---|---|
| Node.js | ≥ 22.19 | `node -v` | `v22.19` 及以上 |
| pnpm | 已安装 | `pnpm -v` | 任意 8.x+ |
| DeepSeek Harness 主仓 | 已 clone 并 install | `<主仓>/package.json` 存在 | 文件存在 |
| DSH CLI | 主仓内可用 | `pnpm --dir <主仓> dsh --version` | 输出版本号 |

下文用 `<H>` 表示 deepseek-harness 主仓的绝对路径（含 `package.json` 的
那个目录），用 `<P>` 表示本插件将被放置的目录，用 `<profile>` 表示 DSH
profile 名（如 `web`）。

## 1. 获取插件

开发依赖全部来自 npm（`@deepseek-ai/*` 已发布），**没有本地目录布局要求**，
插件可以放在任意位置：

```bash
git clone <本仓库URL> dsh-self-evolution
cd dsh-self-evolution
# 或者直接复制已下载的目录到任意位置
```

## 2. 安装依赖并自验

```bash
pnpm install
pnpm check
```

`pnpm check` = typecheck + vitest + build。预期最后输出
`Tests  N passed` 且无 TS 错误。build 产物在 `<P>/lib/`。

**验证**：

```bash
ls <P>/lib/types/index.js
```

预期：文件存在（tsconfig 的 `outDir` 是 `lib/types`，产物在
`<P>/lib/types/` 而不是 `<P>/lib/`）。

## 3. 注册进 DSH profile

```bash
pnpm --dir <H> dsh plugin --profile <profile> add <P>
```

该命令会把插件写入 profile 的依赖与 bundles 列表。

**验证**：

```bash
grep "dsh-self-evolution" ~/.dsh/profiles/<profile>/package.json
```

预期：出现 `"dsh-self-evolution"` 依赖条目。

## 4. 写入插件配置

编辑 `~/.dsh/profiles/<profile>/cordis.patch.yml`，加入（或合并）：

```yaml
- id: self-evolution
  config:
    # 必须是绝对路径；该目录将由插件创建并独占使用
    storageRoot: /absolute/path/to/evolution-data
    # 存储后端：file（默认，JSON 文件 + 写入缓存）| sqlite（node:sqlite，
    # 事务写入 + 单文件，适合大记忆库；Node ≥ 22.5 内置，实验特性）
    storageBackend: file
    reflectEvery: 10
    enableSelfModify: false
    # 可选：过期事实策略 annotate(默认) | exclude | keep
    staleFactPolicy: annotate

    # ── 效用闭环（可选）───────────────────────────────────────────
    # outcome 自动提取规则：扫描工作区匹配 glob 的文件，用 pattern 的
    # 第一个捕获组提取数值，记功给本会话注入过的 skill（按内容词出现
    # 在 agent 输出中细粒度归因）。空数组 = 关闭（默认）。
    outcomeWatch:
      - glob: "result*.json"
        metric: "accuracy"
        pattern: '"accuracy":\s*([0-9.]+)'
        direction: maximize
    outcomeAlpha: 0.3            # EWMA 平滑系数
    outcomeRetireThreshold: -2   # 低于该值 → 淘汰
    outcomeMinSamples: 3         # 淘汰前最少样本数

    # ── 混合召回（可选）───────────────────────────────────────────
    # 配置 OpenAI 兼容 embeddings 端点后，BM25 与向量语义候选融合排序。
    # 不配置 = 纯 BM25（零网络依赖）。
    embeddingEnabled: false
    # embeddingBaseUrl: https://api.openai.com/v1
    # embeddingApiKey: sk-xxx
    # embeddingModel: text-embedding-3-small
    embeddingWeight: 0.3
```

> 注意：若 profile 已启用 `session-telemetry-otel` 后端，必须先禁用它——
> 本插件 `telemetry: true` 时挂载的 file backend 与之互斥（重复注册会
> 启动失败）。不使用 telemetry（默认）则无冲突。

**验证**：

```bash
pnpm --dir <H> dsh --profile <profile> --dump-config 2>/dev/null | grep -A3 "self-evolution"
```

预期：能看到 `storageRoot` 等配置项。

## 5. 启动并验证

```bash
pnpm --dir <H> dsh --profile <profile>
```

启动后在 DSH 会话中依次验证：

| # | 操作 | 预期 |
|---|---|---|
| 1 | 输入 `/evolution help` | 返回命令帮助文本 |
| 2 | 让 agent 执行 `evolution_search`（query 随意） | 返回空的 facts/skills 列表（新库） |
| 3 | 让 agent 记录一条带证据的事实 | 返回 `fact_id`，且 `<storageRoot>/facts/` 出现 json 文件 |
| 4 | 重启 DSH 后再次 `evolution_search` | 能召回第 3 步的事实（跨会话持久化生效） |

`<storageRoot>` 下应出现：`facts/ skills/ modifications/ outcomes/ audit/`。

## 6. 数据边界（部署后可向用户说明）

- 插件只读写 `storageRoot` 下的自有数据；对工作区项目文件**只读**
  （仅读取事实引用过的文件用于哈希验证）。
- 源码零网络调用；`telemetryFeedbackUrl` 默认关闭。
- 记忆按工作区目录哈希隔离，换项目互不可见。

## 故障排查

| 症状 | 原因 | 处理 |
|---|---|---|
| `pnpm install` 拉取 `@deepseek-ai/*` 失败 | 网络或 registry 不可达 | 检查网络；必要时为 pnpm 配置可访问的 npm registry |
| `Cannot find module '@deepseek-ai/cordis'` | 依赖未安装完整 | 在 `<P>` 重新执行 `pnpm install` 后再跑 `dsh plugin add` |
| 启动报 Node 版本错误 | Node < 22.19 | `nvm install 22.19 && nvm use 22.19` |
| 启动报 duplicate `sessionTelemetry` service | 同时启用了 otel 后端与插件 file backend | 在 profile 配置中禁用 `session-telemetry-otel` |
| `evolution_search` 有结果但 `evolution_record` 报 evidence gate 错误 | 模型给的 sha256/行号与文件不符 | 属预期防护：让 agent 重新读取文件后用真实哈希记录 |
| `dsh plugin add` 后会话里没有 evolution 工具 | 插件未进入 bundles | 检查 profile `package.json` 的 `dsh.profile.bundles` 是否含 `dsh-self-evolution` |
| MCP 桥接报"无法定位 DSH 主仓" | 布局特殊 | `export DSH_MAIN_PACKAGE_JSON=<H>/package.json` 后再运行 |

## 卸载 / 禁用

```bash
# 从 profile 移除（保留 storageRoot 数据）
pnpm --dir <H> dsh plugin --profile <profile> remove dsh-self-evolution
# 或手动：从 profile package.json 的 dependencies 与 bundles 中删除条目，
# 再删除 cordis.patch.yml 中对应的 insert 块，重启 DSH。

# 彻底清除数据（不可逆，含审计链）
rm -rf <storageRoot>
```

禁用而不卸载：把 bundles 数组中的 `dsh-self-evolution` 移除即可，数据保留。
