# memory/：记忆库 Python 侧

三个文件，标准库即可运行（检索用 BM25 风格的轻量实现，不依赖第三方包）：

| 文件 | 行数 | 职责 |
| --- | ---: | --- |
| `mem.py` | 810 | 记忆库 CLI：note/search/touch/index/decay/pin 等 |
| `redact.py` | 350 | 敏感词与个人信息脱敏规则 |
| `mem_core.py` | 88 | 文件锁、路径与通用小工具 |

```bash
python memory/mem.py search "关键词"     # 检索（带同义词与模糊匹配）
python memory/mem.py note "一条新事实"   # 追加到当日笔记
```

与 Node 侧的接口：桥接按行读取记忆卡渲染结果；本目录只负责存储、检索与脱敏，
不感知 IM 协议。示例目录用 `data/memory/`，可用 `MEMORY_DIR` 覆盖。
