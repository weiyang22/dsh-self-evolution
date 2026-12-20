# 跨宿主自然语言接入指南（DSH · Codex · Antigravity · v2.6.0）

`dsh-self-evolution` 的核心设计原则是**“藏在宿主背后的共享组织记忆层”**：无论你在 **DSH**、**Codex** 还是 **Antigravity** 中工作，都可以直接用**自然语言**完成记忆检索、规则沉淀与 RSI 状态查询。

v2.6.0 在 v2.5.2 基础上进一步修复了跨宿主实测缺陷（R05–R09）：
1. **零 `tsx` 依赖直接启动构建产物（R05）**：统一先在插件目录执行 `pnpm build`，宿主直接运行 `node /绝对路径/lib/types/mcp-server-cli.js`，不再要求目标项目目录安装 `tsx`；
2. **跨宿主热同步（R06）**：File / SQLite 双后端均维护变更序号，Codex / Antigravity 通过 MCP 写入后，运行中的 DSH 会话在搜索与轮次边界自动刷新缓存与召回索引；
3. **跨宿主写入与去重完全一致（R07 / R08）**：MCP 写入严格校验 `supersedes` 目标必须属于当前工作区，并与 DSH 共用 `visibleFacts` 活动事实集；
4. **工作区强隔离与路径完全对齐（R09）**：`src/scope.ts` 与 MCP 桥接共用 `path.resolve()` 归一化（消除末尾斜杠差异）；绑定工作区模式下拒绝工具入参越权查写其他项目（需显式加 `--all-workspaces` 才开放跨项目查询）。

---

## 0. 首次准备（在插件目录执行一次）

```bash
cd /absolute/path/to/dsh-self-evolution
pnpm install
# 安装 MCP 桥接所需的可选运行时依赖
pnpm add @modelcontextprotocol/sdk zod
# 构建产物（输出到 lib/types/mcp-server-cli.js）
pnpm build
```

---

## 1. DSH（原生插件 · 全功能）

在 DSH profile 的 `cordis.patch.yml` 中配置插件（推荐显式指定绝对路径 `storageRoot` 与 `storageBackend: "sqlite"`）：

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

```toml
[mcp_servers.evolution]
command = "node"
args = ["/absolute/path/to/dsh-self-evolution/lib/types/mcp-server-cli.js"]
cwd = "/absolute/path/to/your-project"

[mcp_servers.evolution.env]
EVOLUTION_STORAGE_ROOT = "/absolute/path/to/.dsh/self-evolution"
# 可选：先用只读模式验证，确认无误后再设为 "true" 开启 G1 受控写入
EVOLUTION_MCP_WRITABLE = "false"
```

---

## 3. Antigravity（反重力）接入（`mcp_config.json`）

```json
{
  "mcpServers": {
    "evolution": {
      "command": "node",
      "args": [
        "/absolute/path/to/dsh-self-evolution/lib/types/mcp-server-cli.js",
        "--workspace",
        "/absolute/path/to/your-project"
      ],
      "env": {
        "EVOLUTION_STORAGE_ROOT": "/absolute/path/to/.dsh/self-evolution",
        "EVOLUTION_MCP_WRITABLE": "false"
      }
    }
  }
}
```

> **提示**：在绑定工作区模式下（未传 `--all-workspaces`），即使工具调用传入其他项目的 `experimentId`，服务端也会强制锁定在当前工作区作用域内，防止跨项目记忆越权读取或污染。

---

## 4. 一键自检（可在任意无依赖项目目录运行）

```bash
cd /tmp
node /absolute/path/to/dsh-self-evolution/lib/types/mcp-server-cli.js --help
```

预期返回退出码 `0` 与完整的参数和 7 个工具说明。
