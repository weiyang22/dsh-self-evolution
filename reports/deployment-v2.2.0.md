# dsh-self-evolution v2.2.0 部署记录（2026-12-12）

## 部署目标

- Profile：`desktop`（`C:\Users\weiya\.dsh\profiles\desktop`）
- 插件目录：`D:\dsh-self-evolution`（profile package.json 以
  `link:D:/dsh-self-evolution` 依赖；该目录非 git 仓库，由工作区
  `D:\weiya\Desktop\RSI\dsh-self-evolution` 同步而来）
- 存储根：`C:/Users/weiya/.dsh/evolution`（不变，既有记忆保留）

## profile cordis.patch.yml 中的配置行（第 145-155 行）

```yaml
- id: self-evolution
  config:
    storageRoot: C:/Users/weiya/.dsh/evolution
    storageBackend: file
    reflectEvery: 10
    enableSelfModify: false
    staleFactPolicy: annotate
    # RSI 进化循环（v2.2.0）：启用 + skill-only 写回（通过评测的 skill
    # 变体写回在线注册与 SKILL.md；code/prompt 变体仍只入档）。
    rsiEnabled: true
    rsiMode: skill-only
```

## 验证状态

- 部署目录 `pnpm check` 全绿：35 文件 / 305 用例，`lib/types/rsi/` 六模块
  产物齐全（`types.ts` 为纯类型模块，无运行时产物，属预期）。
- GitHub 推送成功：`9f0f4e1..611ca7f main -> main`
  （https://github.com/weiyang22/dsh-self-evolution ）。
- 运行中的 DSH 进程仍持有旧模块（Node 模块缓存）——**需重启 DSH**，
  新会话加载 v2.2.0 后 RSI 工具（`evolution_rsi_tick` /
  `evolution_archive_query` / `evolution_sandbox_test`）与
  `/evolution rsi status` 命令才可用。

## 生效后验证清单（新会话）

1. `/evolution rsi status` → 返回 tick 计数与档案状态（初始全 0）
2. `/evolution rsi tick` → 跑第一个真实 tick（提案→门禁→评估→归档）
3. `/evolution archive variants` → 查看变异档案
4. `C:/Users/weiya/.dsh/evolution/rsi/` 下出现 `state.json` 与 `runs/`
