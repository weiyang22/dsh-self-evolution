# Cross-host deployment (v2.4)

`dsh-self-evolution` 的记忆/检索层（facts、skills、BM25+CJK recall、M1-M6 metrics）
与 RSI 档案层独立于宿主：数据落在文件存储根（默认 `~/.dsh/self-evolution`，
可用 `--storage-root` 或 `EVOLUTION_STORAGE_ROOT` 指定），读写只走 `src/store.ts`。
因此除 DSH 原生插件形态外，任何支持 MCP 的宿主都可以只挂**只读桥接**。

## 1. DSH（原生，全功能）

插件形态：`cordis.patch.yml` 里 `self-evolution` 配置行 + `link:D:/dsh-self-evolution`。
提供 4 个基础工具 + 3 个 RSI 工具 + `/evolution` 命令族（status / tick / approve /
rollback / pareto / lineage），并参与注入、反思、G2 判分、写回。

## 2. 独立 MCP server（只读桥接）

```bash
# 安装桥接依赖（独立部署时插件自身依赖树需要它们）
pnpm add @modelcontextprotocol/sdk zod

# 启动（stdio）
node --import tsx src/mcp-server-cli.ts --workspace <目标工作区目录>
```

工具面（全部只读）：

| 工具 | 用途 |
| --- | --- |
| `evolution_search` | BM25 + CJK 检索 facts/skills（可按 experimentId/scope 过滤） |
| `evolution_list` | 列出某个 experiment 的 facts/skills 元数据 |
| `evolution_metrics` | M1-M6 指标（含 reflector 成本估算） |
| `evolution_recall_facts` | 事实清单（含 evidenceRefs：路径/行区间/符号） |
| `evolution_archive_query` | RSI 档案：Pareto 前沿 / 谱系 / 全量 |
| `evolution_rsi_status` | RSI 状态：代数/tick/最优变体/MAP-Elites 单元/策略 bandit |

写操作（`evolution_record`、`evolution_promote`、skill 写回）**只在插件形态**开放：
它们依赖证据门禁、审计链与写回快照，MCP 桥接刻意不复制这套逻辑，避免两套
不同的可信度实现。

SDK 解析顺序：本包 `node_modules` → `DSH_MAIN_PACKAGE_JSON` 指向的宿主检出。
两者都没有时报错并给出安装指引（不再强依赖 DSH 检出）。

## 3. Codex

Codex 走 MCP 配置：把桥接命令写进 `~/.codex/config.toml`（或项目级 `.codex/`）：

```toml
[mcp_servers.evolution]
command = "node"
args = ["--import", "tsx", "C:/Users/<you>/.dsh/plugins/dsh-self-evolution/src/mcp-server-cli.ts"]
env = { EVOLUTION_STORAGE_ROOT = "C:/Users/<you>/.dsh/self-evolution" }
cwd = "C:/Users/<you>/projects/<repo>"
```

## 4. Antigravity

Antigravity 用 `mcp_config.json` 风格的条目，字段名与 Codex 略有差异：

```json
{
  "mcpServers": {
    "evolution": {
      "command": "node",
      "args": ["--import", "tsx", "src/mcp-server-cli.ts", "--workspace", "."],
      "env": { "EVOLUTION_STORAGE_ROOT": "C:/Users/<you>/.dsh/self-evolution" }
    }
  }
}
```

宿主并不传入 `experimentId` 时，桥接会用 `--workspace` 的 cwd 推导同一个
`workspace:<sha>:24` 键，因此 DSH 里写入事实后，其他宿主的检索能命中同一份记忆。

## 5. 任意 MCP 客户端

三条硬性要求：stdio 传输、`EVOLUTION_STORAGE_ROOT` 与本机一致、`--workspace`
指向你要检索的工作区。其余（Windows/Linux/macOS）无差异；路径用绝对路径即可。

## 6. 最小验证

```bash
node --import tsx src/mcp-server-cli.ts --workspace . --help   # 打印工具面
# 客户端连上后依次调用 evolution_rsi_status 与 evolution_search 即可确认链路
```

## 已知边界（v2.4）

- 桥接只读：写入必须回到 DSH 插件，避免绕过证据门禁。
- RSI tick 依赖 subagent 运行时（DSH 的 `SubagentRuntime`），其他宿主只能查询档案，
  不能自行推进代数。
- 真实执行评估（`WorkspaceExecutor`）需要工作区具备可运行的验证命令（`rsiExec*` 配置）；
  未配置时 evaluator 自动回退到 LLM 判分/检索评分。
