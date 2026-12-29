# dsh-stage-guard

舞台自启 + 守护插件。DSH 起来后自动把舞台拉齐，中途挂了按指数退避重拉。

- 服务：`stage-app/server.mjs`（`localhost:<stagePort>`，端口见 `DEFAULTS.stagePort`，目录用 `STAGE_APP_DIR` 指定）
- 窗口：`stagewin/` 的 Electron 透明窗（`localhost:<windowPort>`，端口见 `DEFAULTS.windowPort`）
- 日志：`<guard-home>/guard.log`（每行一个动作，只在状态变化时写）

## 装在哪

```
<plugins>/dsh-stage-guard/                 ← 插件本体（本目录）
profiles\desktop\package.json              ← dependencies + dsh.profile.bundles 已加 dsh-stage-guard
profiles\desktop\node_modules\dsh-stage-guard → 指向上面目录的 junction
```

服务和窗口的默认目录为 `stage-app` 和 `stagewin`，可设置 `STAGE_APP_DIR`、`STAGEWIN_DIR`。
用 `STAGE_NODE_EXE` 指定 Node 可执行文件，默认沿用当前进程。日志目录由 `STAGE_GUARD_LOG_DIR` 指定，默认 `data/stage-guard`。
**插件在宿主启动时装配，装完需要重启一次 DSH 才会生效。**

## 开 / 关

| 开关 | 位置 | 默认 |
| --- | --- | --- |
| 总开关 | `cordis.patch.yml` 的 `config.enabled`，或环境变量 `STAGE_GUARD_ENABLED=0` | 随附配置关闭 |
| 只守服务不拉窗 | `config.spawnWindow: false`，或 `STAGE_GUARD_WINDOW=0` | 拉窗 |

关掉后重启 DSH；已经拉起的进程不会被关（插件只回收自己拉的那几个）。

## 手动起（宿主没重启时也能用）

```bash
cd <plugins>/dsh-stage-guard
node src/standalone.mjs            # 常驻守护，Ctrl+C 停
node src/standalone.mjs --once     # 收敛一次就走（手动把服务/窗拉起来）
node src/standalone.mjs --status   # 只看舞台/窗口两个端口通不通
node src/standalone.mjs --no-window
```

## 行为

- 启动时：舞台端口通就认领、不通就 `spawn server.mjs` 并等 `/api/state`；窗口同理等 `/health`。
- 守护：每 30 秒看一次；检测到掉线立刻重拉，失败退避 5s → 15s → 45s → 2min。
- 连续失败 5 次：写一行 `give-up` 后停手，不再无限重启（修好后重启 DSH 或删 `guard.lock`）。
- 单实例：`<guard-home>/guard.lock` 记着当前守护 pid，第二个实例直接让位。
- 宿主卸载时释放锁。默认保留舞台进程，只有 `reapOnExit` 为真时才回收本插件拉起的子进程。

## 自测

```bash
node test/give-up.test.mjs     # 假 server 必退：5 次退避后 givenUp=true
```

## 回滚

1. 删 `profiles\desktop\node_modules\dsh-stage-guard`（junction）与 `package.json` 里的依赖 / bundles 条目（或直接用备份覆盖）。
2. 重启 DSH。插件不在了，服务与窗口保持现状，需手动起。

## 已知限制

- 检测延迟最多 30 秒（下一次 tick 才发现掉线），不是秒级。
- 只认这两个入口；stage-app 或 stagewin 的启动方式变了（换 node、换 electron 路径），要改 `guard.mjs` 的 DEFAULTS。
- 窗口必须去掉 `ELECTRON_RUN_AS_NODE` 才能起（DSH 环境里默认有，插件里已处理）。
- 不负责窗口被用户手动最小化/隐藏的情况，只判进程与窗口端口。
