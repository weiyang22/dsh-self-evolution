# 开发指南

## 环境要求

- Node.js ≥ 22.19
- pnpm 8+

## 常用命令

```bash
pnpm install        # 安装依赖（全部来自 npm，无本地 link）
pnpm check          # typecheck + vitest + build
pnpm test           # 仅测试
pnpm build          # 输出到 lib/
```

## 对照 DeepSeek Harness 文档

本插件按以下顺序对照 DeepSeek Harness（`deepseek-harness` 主仓）文档实现
和验证（路径相对主仓根目录）：

1. `docs/cordis-primer.zh.md`
2. `docs/cordis-tutorial/01-first-plugin.zh.md`
3. `docs/cordis-tutorial/index.zh.md`
4. `docs/cordis-tutorial/02-lifecycle-and-effects.zh.md`
5. `docs/cordis-tutorial/03-services.zh.md`
6. `docs/cordis-tutorial/04-events.zh.md`
7. `docs/cordis-tutorial/05-config.zh.md`
8. `docs/cordis-tutorial/06-composition-and-hmr.zh.md`
9. `docs/cordis-tutorial/07-into-the-harness.zh.md`
10. `docs/cookbook/extension-cookbook.zh.md`
11. `docs/cookbook/adding-a-tool.zh.md`
12. `docs/cookbook/adding-a-settings-card.zh.md`
13. `docs/cookbook/adding-a-conversation-node.zh.md`
14. `docs/cordis-api/registry.zh.md`、`service.zh.md`、`events.zh.md`、`context.zh.md`、`fiber.zh.md`
15. `docs/config-catalog.zh.md`、`glossary.zh.md`、`architecture.zh.md`、`development.zh.md`、`event-producer-consumer.zh.md`

重点参考实现：`packages/acp/acp`、`packages/client/ui-theme`、
`packages/shell/tool-bash`、`packages/interaction/commands`、
`packages/subagent/subagent` 和 `packages/skill/skill`。

## 架构决策（v0.3）

| 决策 | 理由 |
|---|---|
| 文件存储 + 写入缓存（而非默认 SQLite） | `node:sqlite` 在 Node 22.x 仍是实验特性（需 flag 的版本跨度大）；写入缓存已消除 O(N) 文件 I/O 热路径，SQLite 作为 `sqlite-store.ts` 可选后端提供 |
| BM25 默认 + 可选混合召回 | 零网络依赖是安装承诺；embeddings 是 opt-in（OpenAI 兼容端点），向量在 turn/end 后台预计算规避注入层的同步约束 |
| G2 双路径评分（LLM 判分优先，检索回退） | 检索排名是自证循环（探针 query 取自 skill 自己的源事实）；LLM 判分测真实效用，但需要 subagent 接缝——不可用时回退保证可用性 |
| 事实去重用 Jaccard 而非 embedding | 去重只需捕捉「同结论换措辞」（词面高重叠），Jaccard 可复现、零成本；语义级去重留给混合召回就绪后 |

## 发布检查清单

1. `pnpm check` 全绿
2. `lib/` 不入库（`.gitignore` 已排除），发布产物由 `files` 字段控制
3. 确认 `schemas/` 与 `cordis.patch.yml` 随包发布
4. 版本号与 `CHANGELOG.md` 同步
