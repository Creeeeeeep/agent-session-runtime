# 来源与许可（SOURCES）

本仓库是一个「多 Agent 会话运行时」的公开子集，运行在 DeepSeek Harness (DSH) 宿主之上：自研部分以记忆账本、注入、插件生态为主体；桥接并发的 6 个模块脱离 bridge.js 独立重写（4 个有上游对应实现：failover / injector / prompt / host-client；queue 对应 bridge.js 的判忙+租约、poller 上游没有未读轮询，二者为本地原创）；另有 4 个同名文件取自上游、均加了归属头（逐字节相同为 0）：3 个仅措辞/注释调整、1 个改动。

## 1. 本仓库收录的插件（7 个，全部自研）

| 插件 | 版本 | 作用 | 行数 |
| --- | --- | --- | --- |
| `agent-teams-bridge` | 0.1.0 | 把已有 DSH 会话挂进 AgentTeams 名单并派发任务 | 1,062 |
| `dsh-team-ops` | 0.1.0 | 队伍/任务的创建、认领、改派等操作工具 | 480 |
| `dsh-self-heal` | 0.2.0 | profile 清单 BOM 修复与过期 auth cookie 清理 | 1,712 |
| `dsh-fold-diary` | 0.1.0 | 上下文压缩前写第一人称日记，长记忆的落盘仪式 | 1,103 |
| `dsh-stage-guard` | 0.1.0 | 舞台进程/窗口自启与指数退避重拉 | 649 |
| `dsh-research-probe` | 0.1.0 | 检索探针工具 | 606 |
| `dsh-report-discipline` | 0.1.0 | 工具回执纪律（防“说了没做”） | 177 |

合计 5,789 行（含各插件自带测试）；均无第三方依赖，只通过 DSH 插件 API 与宿主交互。

## 2. 全库插件来源表（52 个身份：自研 24 / 下载 28，其中下载+魔改 7）

口径：link 到本地路径且无上游字段 = 自研；npm 版本号或 github: = 下载；下载后在包内留下 `.bak`/本地改动 = 下载+魔改。**同名 ≠ 下载**：npm 上存在同名包但作者、描述、入口、依赖结构都不同的，仍判自研，见第 3 节。

### 2.1 自研（24）

| 插件 | 版本 | 来源 |
| --- | --- | --- |
| `agent-teams-bridge` | 0.1.0 | 本仓库收录 |
| `dsh-affinity` | 0.1.0 | 本机自研（未收录） |
| `dsh-cixisound` | — | 本机自研（未收录） |
| `dsh-composer-left` | 0.1.0 | 本机自研（未收录） |
| `dsh-desk-chat` | 0.1.0 | 本机自研（未收录） |
| `dsh-fold-diary` | 0.1.0 | 本仓库收录 |
| `dsh-game-world` | 0.1.0 | 本机自研（未收录） |
| `dsh-handoff` | 0.2.0 | 本机自研（未收录） |
| `dsh-heartbeat` | 0.2.0 | 本机自研（未收录） |
| `dsh-hooks` | 0.1.0 | 本机自研（未收录） |
| `dsh-hotpot-cut` | 0.1.0 | 本机自研（未收录） |
| `dsh-live2d` | 0.1.0 | 本机自研（未收录） |
| `dsh-night-wall` | 0.1.0 | 本机自研（未收录） |
| `dsh-plugin-catalog` | 0.1.0 | 本机自研（未收录） |
| `dsh-report-discipline` | 0.1.0 | 本仓库收录 |
| `dsh-research-probe` | 0.1.0 | 本仓库收录 |
| `dsh-run-mode` | 0.1.0 | 本机自研（未收录） |
| `dsh-run-skin` | 0.1.0 | 本机自研（未收录） |
| `dsh-self-heal` | 0.2.0 | 本仓库收录 |
| `dsh-session-spawn` | 0.1.0 | 本机自研（未收录） |
| `dsh-skin-manager` | 0.1.0 | 本机自研（未收录） |
| `dsh-stage-guard` | 0.1.0 | 本仓库收录 |
| `dsh-team-ops` | 0.1.0 | 本仓库收录 |
| `dsh-tool-gate` | 0.1.0 | 本机自研（未收录） |

### 2.2 下载、未见本地修改（21）

| 插件 | 版本 | 来源 |
| --- | --- | --- |
| `@deepseek-ai/dsh-computer-use` | 0.2.1-rc.5 | 0.2.1-rc.5 |
| `@deepseek-ai/dsh-experimental-computer-use-cua-driver-native` | 0.2.1-rc.5 | 0.2.1-rc.5 |
| `@sunr/dsh-reminder` | 0.14.3 | ^0.14.3 |
| `@vectorize-io/hindsight-coding-agents` | 0.8.6 | 0.8.6 |
| `cc-safety-net` | 2.7.5 | 2.7.5 |
| `dsh-bilibili` | 0.8.0 | <plugins>/dsh-bilibili |
| `dsh-client-ui-skin-tianlight` | 2.3.1 | 2.3.1 |
| `dsh-connect-workbuddy` | 5.24.14 | ^5.24.14 |
| `dsh-custom-lists` | 1.2.1 | github:youyaemmm-pixel/dsh-custom-lists |
| `dsh-damage-pulse` | 4.3.4 | 4.3.4 |
| `dsh-deep-ptc-mode` | 1.6.1 | 1.6.1 |
| `dsh-drawai-vectorizer` | 0.4.0 | github:sjdhdbbf/dsh-drawai-vectorizer |
| `dsh-free-search` | 0.9.37 | 0.9.37 |
| `dsh-guizang-design` | 0.1.4 | 0.1.4 |
| `dsh-inject` | 0.2.3 | 0.2.3 |
| `dsh-mattpocock-skills-deck` | 1.9.0-beta.33 | 1.9.0-beta.33 |
| `dsh-ops` | 0.4.4 | 0.4.4 |
| `dsh-pet` | 0.4.6 | 0.4.6 |
| `dsh-plugin-tool-management` | 0.21.9 | 0.21.9 |
| `dsh-see-now` | 0.2.2 | 0.2.2 |
| `dsh-video-storyboard` | 0.7.2 | 0.7.2 |

### 2.3 下载 + 魔改（7）

| 插件 | 版本 | 来源 |
| --- | --- | --- |
| `@nanmicoder/dsh-agent-teams` | 0.1.29 | 0.1.29（已本地修改，未收录） |
| `@zhdzh-good/multi-role-groupchat` | 1.6.0 | <plugins>/multi-role-groupchat（已本地修改，未收录） |
| `billion-context` | 0.1.219 | 0.1.213（已本地修改，未收录） |
| `dsh-fish-home` | 0.1.3 | 0.1.3（已本地修改，未收录） |
| `dsh-independent-input` | 0.2.0 | <plugins>/dsh-independent-input（已本地修改，未收录） |
| `dsh-theme-endfield` | 1.2.5 | 1.2.5（已本地修改，未收录） |
| `surfcore` | 0.8.9 | <workspace>/surfcore\plugins\surfcore（已本地修改，未收录） |

## 3. 同名包说明（6 个自研插件在 npm 有同名包，但实现不同）

| 插件 | npm 同名包 | 差异 |
| --- | --- | --- |
| `dsh-handoff` | zhijiangtang 0.1.0 单文件「导出 Markdown」 | 本地 0.2.0：lib/collect/schema/verify 多模块 + 校验 |
| `dsh-heartbeat` | analy3939 0.1.1（lib/index.js + vitest/tsc） | 本地 0.2.0：单文件 + 自写 test/register.test.mjs，结构不同 |
| `dsh-live2d` | Hacxy 0.1.0「网页右下角挂件」 | 本地是 Live2D 舞台工具桥（src/index.mjs），职责与入口都不同 |
| `dsh-plugin-catalog` | awesome-dsh-plugin 的 28 MB 数据包（仅 index.json/plugins.json） | 本地是只读插件目录 UI（有 src/index.mjs） |
| `dsh-session-spawn` | echo-smith 0.1.0（src/sessions.js + test/harness.mjs，11-17 发布） | 本地 lib/spawn.mjs + test/apply.test.mjs，最早 11-11，早 6 天 |
| `dsh-tool-gate` | ShehabYahya 1.0.0（lib/index.mjs + tsdown + vitest，2026-09） | 本地 0.1.0：index.js + lib/ + test/，按会话/预设摘工具 |

这 6 个只做说明，代码不随本仓库分发。

## 4. 许可义务速查

| 类别 | 数量 | 许可/义务 |
| --- | --- | --- |
| 自研 | 24 | MIT（本仓库 LICENSE；署名发布前替换为正式署名） |
| 下载（未改） | 21 | 各包自带许可，原样使用、未分发源码，无需在仓库内声明 |
| 下载 + 魔改 | 7 | 仅说明来源；若将来分发改动需保留各自上游许可 |
| surfcore（上游代码） | 4 个文件（另 6 个重写） | MIT，保留 Copyright (c) 2026 Derpyu520 and qq-bridge / QSH contributors，见 NOTICE |
| @snowluma/mcp、@snowluma/sdk | — | 上游可选运行时依赖，本仓库不分发亦不 import |

## 5. 数据来源与日期

数据来自 2026-12-09 的 profile `package.json`、本地插件目录与 npm registry 对比（`PLUGIN_SOURCES.md` / `REAUDIT.md`），只读盘点，未改任何插件。行数口径：`find <dir> -type f ! -name '*.bak*' ! -path '*/node_modules/*' | xargs cat | wc -l`。
