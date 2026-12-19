# 跨宿主自然语言接入指南（DSH · Codex · Antigravity · v2.5.2）

`dsh-self-evolution` 的核心设计原则是**“藏在宿主背后的共享组织记忆层”**：无论你在 **DSH**、**Codex** 还是 **Antigravity** 中工作，都可以直接用**自然语言**对 AI 说：

- *“查一下之前这个项目关于缓存/并发踩过什么坑？”*
- *“记住这条规则：修改 SQLite 状态必须走 `BEGIN IMMEDIATE` 事务。”*（开启受控写入后三端皆可）
- *“看看目前 RSI 进化到第几代了，最优变体是什么？”*

v2.5.2 彻底打通了三端共享记忆的 4 处关键边界：
1. **环境变量生效**：`EVOLUTION_STORAGE_ROOT`、`EVOLUTION_STORAGE_BACKEND`、`EVOLUTION_MCP_WRITABLE` 全部正式生效；
2. **三端工作区哈希 100% 对齐**：自动对 `--workspace`（包括 `"."`）和宿主 `cwd` 执行 `path.resolve()` 归一化，确保 DSH / Codex / Antigravity 推导出完全一致的 `workspace:<24hex>` 作用域；
3. **File / SQLite WAL 自动识别**：默认 `--backend auto`，检测到 `<storageRoot>/evolution.db` 自动以 WAL 模式安全读取/写入 SQLite，否则走 JSON 文件后端；
4. **自然语言引导 + 可选统一 G1 受控写入**：MCP Server 自动向宿主模型下发自然语言使用引导（`instructions`）；开启 `EVOLUTION_MCP_WRITABLE=true` 或 `--writable` 后开放 `evolution_record`，严格复用 DSH 同一套 G1 证据门禁（`verifyEvidenceRefs` + `findDuplicate` + 审计链），绝不允许无证据幻觉入库。

---

## 1. DSH（原生插件 · 全功能）

在你的 DSH profile 的 `cordis.patch.yml` 中注册插件，建议显式指定绝对路径的 `storageRoot`（便于与 Codex / Antigravity 共享）以及 `storageBackend: "sqlite"`（v2.5.2 已启用 WAL + `BEGIN IMMEDIATE`，最适合多宿主并发访问）：

```yaml
- id: self-evolution
  config:
    storageRoot: /absolute/path/to/.dsh/self-evolution
    storageBackend: sqlite
    reflectEvery: 10
    dailyBudgetUsd: 0.5
    dailyMaxCalls: 100
    rsiEnabled: true
    rsiMode: supervised
```

---

## 2. Codex 接入（`~/.codex/config.toml` 或项目级 `.codex/config.toml`）

> 首次在独立宿主使用时，先在插件目录安装 MCP 桥接依赖：`pnpm add @modelcontextprotocol/sdk zod`

```toml
[mcp_servers.evolution]
command = "node"
args = ["--import", "tsx", "/absolute/path/to/dsh-self-evolution/src/mcp-server-cli.ts"]
cwd = "/absolute/path/to/your-project"

[mcp_servers.evolution.env]
# 与 DSH 配置保持完全一致的存储根目录（自动识别 evolution.db 或 file 后端）
EVOLUTION_STORAGE_ROOT = "/absolute/path/to/.dsh/self-evolution"
# 可选：改为 "true" 后，Codex 也能直接用自然语言“记住这条规则”（严格过 G1 证据门禁）
EVOLUTION_MCP_WRITABLE = "true"
```

> **提示**：Codex 会把 `cwd` 作为子进程工作目录，v2.5.2 会自动 `path.resolve(process.cwd())` 推导与 DSH 完全一致的 `workspace:<hash>`，无需手动拼哈希。

---

## 3. Antigravity（反重力）接入（`mcp_config.json`）

```json
{
  "mcpServers": {
    "evolution": {
      "command": "node",
      "args": [
        "--import",
        "tsx",
        "/absolute/path/to/dsh-self-evolution/src/mcp-server-cli.ts",
        "--workspace",
        "/absolute/path/to/your-project"
      ],
      "env": {
        "EVOLUTION_STORAGE_ROOT": "/absolute/path/to/.dsh/self-evolution",
        "EVOLUTION_MCP_WRITABLE": "true"
      }
    }
  }
}
```

> **提示**：如果你在项目根目录启动 Antigravity，传 `"--workspace", "."` 同样可用（v2.5.2 会先 `path.resolve(".")` 再计算哈希，不会再与 DSH 错配）。

---

## 4. 暴露给宿主的 MCP 工具面

| 工具 | 权限模式 | 自然语言触发场景 |
|---|---|---|
| `evolution_search` | 默认只读 | “查一下之前关于 Redis 缓存/SQLite 锁的经验” |
| `evolution_recall_facts` | 默认只读 | “列出本项目已记录的所有代码证据规则” |
| `evolution_list` | 默认只读 | “目前积累了多少条记忆和技能？” |
| `evolution_metrics` | 默认只读 | “检查一下当前工作区的记忆健康度与跨项目隔离（M1–M6）” |
| `evolution_archive_query` | 默认只读 | “看看 RSI 的 Pareto 前沿或某个变体的演化谱系” |
| `evolution_rsi_status` | 默认只读 | “目前 RSI 进化到第几代了？当前最优变体和策略效果如何？” |
| `evolution_record` | 需 `--writable` / `EVOLUTION_MCP_WRITABLE=true` | “记住这条规则/踩坑”（强制走 G1 行区间/文件 SHA-256 门禁 + 去重极性检测 + 审计链） |

---

## 5. 一键自检

```bash
# 查看参数与工具面
node --import tsx src/mcp-server-cli.ts --help

# 在 Codex / Antigravity 对话中直接用自然语言测试：
# 1) "帮我查一下当前项目的 evolution 状态" -> 应自动调用 evolution_rsi_status 并返回 backend: "sqlite"|"file"
# 2) "把 README.md 第 1-5 行的约定记住" -> 开启 writable 后应自动校验哈希并写入共享库，切回 DSH 立即可查
```
