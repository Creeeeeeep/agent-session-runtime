# -*- coding: utf-8 -*-
"""portfolio 记忆库工具。
  py -3 mem.py index            重建 INDEX.md
  py -3 mem.py search <词>      全库检索（md/txt）
  py -3 mem.py touch <key>      给某个话题/印象加权
  py -3 mem.py decay            按遗忘曲线衰减并写回 MEMORY.md
  py -3 mem.py product <路径> <说明>  登记产物（L3）
  py -3 mem.py selfnote         看自我叙述
  py -3 mem.py selfnote --append <文件>   追加一段叙述（超上限自动归档）
  py -3 mem.py delete --id <卡id> --reason <原因> [--dry-run]  软删一条卡记录（status=deleted，不删行；同时写墓碑）
  py -3 mem.py restore --id <卡id> [--reason <原因>]  把软删的改回 active
"""
import os, sys, json, math, time, datetime, io, subprocess

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEIGHTS = os.path.join(ROOT, "weights.json")
MEMORY = os.path.join(ROOT, "MEMORY.md")
PRODUCTS = os.path.join(ROOT, "products", "products.json")
SELF = os.path.join(ROOT, "self", "selfnote.md")
SELF_ARCH = os.path.join(ROOT, "self", "archive")
MARK_A = "<!-- AUTO:WEIGHT -->"
MARK_B = "<!-- /AUTO:WEIGHT -->"
SKIP = {"archive"}
# t742：INDEX 不列未入库目录（raw/备份里的聊天原文只留在硬盘，不进 git；search 仍照旧扫全库）。
INDEX_SKIP = {"raw", "raw-redacted", "reference", "backups", "logs", "log", "state", "memory-surface"}

import re

SYN = {
    "车票": ["买票", "车钱", "火车票", "高铁", "回家的票"],
    "买票": ["车票", "车钱", "火车票"],
    "钱": ["余额", "花费", "费用", "烧钱", "额度"],
    "余额": ["钱", "剩多少"],
    "记忆": ["记忆库", "记忆链", "记忆系统", "笔记"],
    "语音": ["声音", "音色", "说话", "录音"],
    "出图": ["画图", "生图", "lora", "comfyui"],
    "伴侣": ["partner", "对象"],
    "妹妹": ["10003", "老妹"],
}
LOCK = os.path.join(ROOT, ".lock")
# t742：写盘即提交的旁路日志（log/ 已被 .gitignore 排除，不会自我提交）。
GIT_LOG = os.path.join(ROOT, "log", "git-commit.log")
# t1205：卡库在 B 套（运行时层），名字是死的；可用环境变量 YU_MEMORY_CARD 覆盖（测试用）。
CARD_DEFAULT = os.environ.get("MEMORY_CARD") or os.path.join(ROOT, "memory-card.json")
CURATOR = os.path.join(ROOT, "notes", "curator")


def _git_log(line):
    try:
        d = os.path.dirname(GIT_LOG)
        if not os.path.isdir(d):
            os.makedirs(d)
        with io.open(GIT_LOG, "a", encoding="utf-8", newline="\n") as fh:
            fh.write("%s %s\n" % (datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"), line))
    except Exception:
        pass


def git_commit(action, files=None):
    """t742：每次写盘后自动提交一次。失败只记 log，不抛错、不阻塞写作。"""
    try:
        if not os.path.isdir(os.path.join(ROOT, ".git")):
            return False
        msg = action + ((" " + ", ".join([f for f in files if f])) if files else "")
        env = dict(os.environ)
        env.update({
            "GIT_AUTHOR_NAME": "portfolio-memory",
            "GIT_AUTHOR_EMAIL": "mem@local",
            "GIT_COMMITTER_NAME": "portfolio-memory",
            "GIT_COMMITTER_EMAIL": "mem@local",
        })
        subprocess.run(["git", "add", "-A"], cwd=ROOT, env=env, capture_output=True, timeout=30)
        staged = subprocess.run(["git", "diff", "--cached", "--quiet"], cwd=ROOT, env=env, capture_output=True, timeout=30)
        if staged.returncode == 0:
            return False  # 没有变化就不产生空提交
        r = subprocess.run(["git", "commit", "-q", "-m", msg], cwd=ROOT, env=env, capture_output=True, timeout=30)
        if r.returncode == 0:
            _git_log("commit ok: " + msg)
            return True
        _git_log("commit failed: " + msg + " | " + (r.stderr or b"").decode("utf-8", "ignore")[:200])
        return False
    except Exception as e:
        _git_log("commit error: %s | %s" % (action, e))
        return False


class Guard(object):
    """进程内可重入的锁文件（t744）。

    跨进程仍靠 LOCK 文件互斥；同一进程里再进（main() 已持锁、cmd_note() 又 with）
    直接放行，不再白等 80×0.15s。退出时只有最外层才删 LOCK。
    """
    _depth = 0
    _pid = None

    def __init__(self):
        self._held = False

    def __enter__(self):
        if Guard._depth > 0 and Guard._pid == os.getpid():
            Guard._depth += 1
            return self
        for _ in range(80):
            try:
                fd = os.open(LOCK, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
                os.write(fd, str(os.getpid()).encode())
                os.close(fd)
                self._held = True
                break
            except FileExistsError:
                try:
                    if time.time() - os.path.getmtime(LOCK) > 30:
                        os.remove(LOCK)
                        continue
                except Exception:
                    pass
                time.sleep(0.15)
        Guard._depth += 1
        Guard._pid = os.getpid()
        return self

    def __exit__(self, *a):
        Guard._depth -= 1
        if Guard._depth > 0:
            return
        Guard._depth = 0
        Guard._pid = None
        if not self._held:
            return
        try:
            os.remove(LOCK)
        except Exception:
            pass


def _terms(kw):
    out = [kw]
    for k, al in SYN.items():
        if k in kw:
            out += al
    return list(dict.fromkeys([x for x in out if x]))


def _bigrams(kw):
    k = "".join(ch for ch in kw if not ch.isspace())
    return list(dict.fromkeys(k[i:i + 2] for i in range(max(0, len(k) - 1))))



def sensitive_terms():
    """t1307：敏感检索排除清单（每行一个词/片段，空行与 # 注释忽略）。
    文件不存在 = 完全不变的行为；存在时 search 会跳过命中这些词的行并报告跳过行数。
    为什么是词表而不是加密：raw 原文层是主人层的底稿不能删，这一层只做「检索不返回」。"""
    path = os.path.join(ROOT, ".sensitive-terms")
    terms = []
    if not os.path.exists(path):
        return terms
    try:
        for raw in io.open(path, encoding="utf-8", errors="ignore").read().splitlines():
            t = raw.strip().lower()
            if not t or t.startswith("#"):
                continue
            terms.append(t)
    except Exception:
        return []
    return terms


def walk_md():
    for base, dirs, files in os.walk(ROOT):
        dirs[:] = [d for d in dirs if d not in SKIP and not d.startswith(".")]
        for f in files:
            if f.lower().endswith((".md", ".txt")):
                p = os.path.join(base, f)
                if os.path.basename(p) == "INDEX.md":
                    continue
                yield p


def rel(p):
    return os.path.relpath(p, ROOT).replace("\\", "/")


def first_line(p):
    try:
        with io.open(p, encoding="utf-8", errors="ignore") as fh:
            for line in fh:
                s = line.strip()
                if s:
                    return s.lstrip("# ").strip()[:60]
    except Exception:
        pass
    return ""


# t767：INDEX.md 顶部的生成时间（本地 +08:00）。search 的「偏旧」判断只读这一行，
# 不另记时间戳，保证与 INDEX.md 同源。
GENERATED_AT_RE = re.compile(r"^generatedAt:\s*(\S+)\s*$")
STALE_HOURS = 24
TZ8 = datetime.timezone(datetime.timedelta(hours=8))


def generated_at_line():
    return "generatedAt: %s" % datetime.datetime.now(TZ8).isoformat(timespec="seconds")


def index_generated_at():
    """读 INDEX.md 里的 generatedAt；没有/读不到返回空串（降级为不提示）。"""
    p = os.path.join(ROOT, "INDEX.md")
    try:
        with io.open(p, encoding="utf-8", errors="ignore") as fh:
            for line in fh:
                m = GENERATED_AT_RE.match(line.strip())
                if m:
                    return m.group(1)
    except Exception:
        pass
    return ""


def warn_stale_index():
    """t767：索引超过 24 小时往 stderr 提醒一句；时间直接用 INDEX.md 里的值。"""
    raw = index_generated_at()
    if not raw:
        return
    try:
        dt = datetime.datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        return
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=TZ8)
    hours = (datetime.datetime.now(TZ8) - dt).total_seconds() / 3600.0
    if hours > STALE_HOURS:
        _stderr("⚠️ 索引偏旧（%d 小时，最后生成 %s）" % (int(hours), raw))


def _stderr(text):
    """t767：控制台按原生编码；重定向/管道时写 UTF-8 字节，日志里不会变成转义串。"""
    line = text + "\n"
    try:
        if not sys.stderr.isatty():
            buf = getattr(sys.stderr, "buffer", None)
            if buf is not None:
                buf.write(line.encode("utf-8", "replace"))
                buf.flush()
                return
    except Exception:
        pass
    try:
        sys.stderr.write(line)
        sys.stderr.flush()
    except Exception:
        pass


def _read_index_rows():
    """读现有 INDEX.md 的行：relp -> {size, mtime, line}；增量时 mtime+size 没变就复用整行。"""
    p = os.path.join(ROOT, "INDEX.md")
    out = {}
    try:
        with io.open(p, encoding="utf-8", errors="ignore") as fh:
            for line in fh:
                s = line.strip()
                if not s.startswith("|"):
                    continue
                cells = [c.strip() for c in s.strip("|").split("|")]
                if len(cells) != 4:
                    continue
                name, size, mtime = cells[0], cells[1], cells[2]
                if name in ("文件",) or name.startswith("---") or not size.isdigit():
                    continue
                out[name] = {"size": int(size), "mtime": mtime, "line": s}
    except Exception:
        return {}
    return out


def cmd_index(incremental=False):
    previous = _read_index_rows() if incremental else {}
    rows = []
    reused = 0
    for p in sorted(walk_md()):
        try:
            st = os.stat(p)
        except OSError:
            continue
        relp = rel(p)
        if relp.split("/")[0] in INDEX_SKIP:
            continue
        mtime = datetime.datetime.fromtimestamp(st.st_mtime).strftime("%m-%d %H:%M")
        prev = previous.get(relp)
        if prev and prev["size"] == st.st_size and prev["mtime"] == mtime:
            rows.append(prev["line"])
            reused += 1
            continue
        rows.append("| %s | %d | %s | %s |" % (relp, st.st_size, mtime, first_line(p)))
    out = ["# 记忆库索引", "", "自动生成，别手改。检索用 `py -3 mem.py search <词>`。", generated_at_line(), "",
           "| 文件 | 大小 | 改于 | 开头 |", "| --- | --- | --- | --- |"]
    out.extend(rows)
    out.append("")
    with io.open(os.path.join(ROOT, "INDEX.md"), "w", encoding="utf-8") as fh:
        fh.write("\n".join(out))
    print("INDEX ok", len(rows), "files")
    if incremental:
        print("INDEX incremental reused", reused, "files")
    return ["INDEX.md"]


def cmd_search(kw):
    warn_stale_index()
    if not kw.strip():
        print("用法: mem.py search <词>")
        return
    terms = _terms(kw)
    grams = _bigrams(kw)
    # t1307：敏感检索排除。没有 .sensitive-terms 时这个列表为空、行为与改前完全一致。
    exclude = sensitive_terms()
    skipped = 0
    scored = {}
    BAK_TOP = ("backups", "reference")
    for p in sorted(walk_md()):
        relp = rel(p)
        # t840：备份/reference 是同一份内容的快照，命中扣分，别把真条目挤出前 60
        bak = relp.split("/")[0] in BAK_TOP
        try:
            lines = io.open(p, encoding="utf-8", errors="ignore").read().splitlines()
        except Exception:
            continue
        for n, line in enumerate(lines, 1):
            low = line.lower()
            if exclude and any(t in low for t in exclude):
                skipped += 1
                continue
            sc = 0
            for t in terms:
                if t.lower() in low:
                    sc += 3
            if grams and len(grams) > 1:
                hit = sum(1 for g in grams if g in line)
                if hit >= max(1, len(grams) // 2):
                    sc += 1
            if sc:
                if bak:
                    sc = sc - 2
                    if sc <= 0:
                        continue
                scored[(relp, n, line.strip()[:160])] = sc
    if not scored:
        print("没搜到:", kw, ("（已按敏感清单跳过 %d 行）" % skipped) if skipped else "")
        return
    # t840：同一句话在多个文件重复时只报第一条（备份已扣分，正常会先报真文件）
    seen = set()
    out = []
    for (f, n, line), sc in sorted(scored.items(), key=lambda x: -x[1]):
        key = re.sub(r"\s+", "", line)
        if key in seen:
            continue
        seen.add(key)
        out.append((f, n, line))
        if len(out) >= 60:
            break
    for f, n, line in out:
        print("%s:%d: %s" % (f, n, line))
    if len(scored) > len(out):
        print("...还有 %d 条" % (len(scored) - len(out)))
    if skipped:
        print("（已按敏感清单跳过 %d 行）" % skipped)


def load_w():
    if os.path.exists(WEIGHTS):
        try:
            with io.open(WEIGHTS, encoding="utf-8") as fh:
                return json.load(fh)
        except Exception:
            return {}
    return {}


def save_w(w):
    with io.open(WEIGHTS, "w", encoding="utf-8") as fh:
        json.dump(w, fh, ensure_ascii=False, indent=1)


def cmd_pin(key, on=True):
    w = load_w()
    e = w.get(key) or {"w": 1.0, "last": time.time(), "hit": 1}
    e["pinned"] = bool(on)
    if on:
        e["w"] = max(float(e.get("w", 0)), 1.0)
    e["last"] = time.time()
    w[key] = e
    save_w(w)
    print(("PIN " if on else "UNPIN ") + key)
    return ["weights.json"]


def cmd_touch(key):
    w = load_w()
    e = w.get(key) or {"w": 0.0}
    e["w"] = float(e.get("w", 0.0)) + 1.0
    e["last"] = time.time()
    e["hit"] = int(e.get("hit", 0)) + 1
    w[key] = e
    save_w(w)
    print("touch", key, "w=", round(e["w"], 2))
    return ["weights.json"]


def cmd_decay(rewrite=True):
    w = load_w()
    now = time.time()
    for k, e in list(w.items()):
        if e.get("pinned"):
            e["last"] = now
            continue
        dt = (now - float(e.get("last", now))) / 86400.0
        e["w"] = float(e.get("w", 0)) * (0.5 ** (dt / 7.0))
        e["last"] = now
        if e["w"] < 0.05 and e.get("hit", 0) < 2:
            del w[k]
    save_w(w)
    pinned = [kv for kv in w.items() if kv[1].get("pinned")]
    rest = [kv for kv in w.items() if not kv[1].get("pinned")]
    # t777: 字频不等于「在意」——旧代码把权重前 12 写回 MEMORY.md，
    # 结果是「重启好了/好了/了吗」这类口头禅常年占着顶部。
    # 现在只把 pinned 写回；权重仍算、仍裁，只用于内部排序与清理。
    top = pinned + sorted(rest, key=lambda kv: -kv[1]["w"])[:12]
    pinned_only = list(pinned)
    print("decay ok, alive=", len(w))
    for k, e in top:
        print("  %.2f  %s" % (e["w"], k))
    if not rewrite:
        return
    block = [MARK_A, "## 现在还在意的", ""]
    if pinned_only:
        for k, e in pinned_only:
            block.append("- %s（钉住）" % k)
    else:
        block.append("- 还没有钉住的；想留一句就 mem.py pin <词>。")
    block += ["", MARK_B]
    text = ""
    if os.path.exists(MEMORY):
        with io.open(MEMORY, encoding="utf-8") as fh:
            text = fh.read()
    if MARK_A in text and MARK_B in text:
        a = text.index(MARK_A)
        b = text.index(MARK_B) + len(MARK_B)
        text = text[:a] + "\n".join(block) + text[b:]
    else:
        text = "\n".join(block) + "\n\n" + text
    with io.open(MEMORY, "w", encoding="utf-8") as fh:
        fh.write(text)
    print("MEMORY.md 权重段已更新")
    return ["weights.json", "MEMORY.md"]


def cmd_product(path, desc=""):
    os.makedirs(os.path.dirname(PRODUCTS), exist_ok=True)
    lst = []
    if os.path.exists(PRODUCTS):
        try:
            with io.open(PRODUCTS, encoding="utf-8") as fh:
                lst = json.load(fh)
        except Exception:
            lst = []
    lst.append({"path": path, "desc": desc, "ts": datetime.datetime.now().strftime("%Y-%m-%d %H:%M")})
    with io.open(PRODUCTS, "w", encoding="utf-8") as fh:
        json.dump(lst, fh, ensure_ascii=False, indent=1)
    lines = ["# 产物索引（L3）", "", "正文在硬盘上，这里只记账。", "", "| 时间 | 说明 | 路径 |", "| --- | --- | --- |"]
    for it in lst[-400:]:
        lines.append("| %s | %s | %s |" % (it["ts"], it["desc"], it["path"]))
    with io.open(os.path.join(ROOT, "products", "INDEX.md"), "w", encoding="utf-8") as fh:
        fh.write("\n".join(lines) + "\n")
    print("product ok, total", len(lst))
    return ["products/products.json", "products/INDEX.md"]


def cmd_selfnote():
    if not os.path.exists(SELF):
        print("还没有自我叙述")
        return
    with io.open(SELF, encoding="utf-8") as fh:
        print(fh.read())


def cmd_selfappend(src):
    with io.open(src, encoding="utf-8") as fh:
        add = fh.read().strip()
    cur = ""
    if os.path.exists(SELF):
        with io.open(SELF, encoding="utf-8") as fh:
            cur = fh.read()
    stamp = datetime.datetime.now().strftime("%Y-%m-%d %H:%M")
    new = cur.rstrip() + "\n\n### " + stamp + "\n" + add + "\n"
    limit = 4000
    if len(new) > limit:
        os.makedirs(SELF_ARCH, exist_ok=True)
        arch = os.path.join(SELF_ARCH, "selfnote-%s.md" % datetime.datetime.now().strftime("%Y%m%d-%H%M"))
        with io.open(arch, "w", encoding="utf-8") as fh:
            fh.write(new)
        new = "# 自我叙述\n\n（旧的已归档到 self/archive/；这里只留最近的一段。）\n\n### " + stamp + "\n" + add + "\n"
        print("archived ->", arch)
    os.makedirs(os.path.dirname(SELF), exist_ok=True)
    with io.open(SELF, "w", encoding="utf-8") as fh:
        fh.write(new)
    print("selfnote ok, len", len(new))
    return [rel(SELF)]


def cmd_note(text, tag="general"):
    if tag == "day":
        d = os.path.join(ROOT, "days")
        if not os.path.isdir(d):
            os.makedirs(d)
        p = os.path.join(d, datetime.datetime.now().strftime("%Y-%m-%d") + ".md")
        now = datetime.datetime.now().strftime("%H:%M")
        with Guard():
            if not os.path.exists(p):
                io.open(p, "w", encoding="utf-8", newline="\n").write("# " + datetime.datetime.now().strftime("%Y-%m-%d") + "\n")
            with io.open(p, "a", encoding="utf-8", newline="\n") as fh:
                fh.write("- %s %s\n" % (now, text))
        print("DAY", rel(p), len(text))
        return [rel(p)]
    d = os.path.join(ROOT, "windows")
    if not os.path.isdir(d):
        os.makedirs(d)
    p = os.path.join(d, tag + ".md")
    now = datetime.datetime.now().strftime("%Y-%m-%d %H:%M")
    with Guard():
        with io.open(p, "a", encoding="utf-8", newline="\n") as fh:
            fh.write("- [%s] %s\n" % (now, text))
    print("NOTE", rel(p), len(text))
    return [rel(p)]


def _card_path():
    """t1205：卡库路径（B 套运行时层）。环境变量优先，便于测试时指向副本。"""
    return os.environ.get("YU_MEMORY_CARD") or CARD_DEFAULT


def _iso_now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _card_tombstones_path(card_path=None):
    """t1300：墓碑与卡同目录。唯一实现是运行时记忆卡模块的 resolveMemoryCardPaths
    → <memoryDir>/memory-tombstones.jsonl，格式 {id, ts}；别另造文件或字段。"""
    p = card_path or _card_path()
    return os.path.join(os.path.dirname(p), "memory-tombstones.jsonl")


def _tombstone_ids(p):
    ids = set()
    if not os.path.exists(p):
        return ids
    with io.open(p, encoding="utf-8", errors="replace") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                row = json.loads(line)
            except Exception:
                continue
            if isinstance(row, dict) and row.get("id"):
                ids.add(str(row["id"]).strip())
    return ids


def _append_tombstone(p, cid, now_iso):
    """t1300：追加 {id, ts}；已存在就不加行（与 appendMemoryTombstone 的去重一致）。"""
    cid = str(cid or "").strip()
    if not cid or not p:
        return False
    if cid in _tombstone_ids(p):
        return False
    d = os.path.dirname(p)
    if d and not os.path.isdir(d):
        os.makedirs(d)
    with io.open(p, "a", encoding="utf-8", newline="\n") as fh:
        fh.write(json.dumps({"id": cid, "ts": now_iso}, ensure_ascii=False) + "\n")
    return True


def _remove_tombstones(p, cid):
    """t1300：restore 时摘掉该 id 的行；保留其余行原文，删空则留空文件。"""
    cid = str(cid or "").strip()
    if not cid or not os.path.exists(p):
        return 0
    if cid not in _tombstone_ids(p):
        return 0
    kept = []
    removed = 0
    with io.open(p, encoding="utf-8", errors="replace", newline="") as fh:
        for raw in fh:
            probe = raw.strip()
            hit = False
            if probe:
                try:
                    row = json.loads(probe)
                    hit = isinstance(row, dict) and str(row.get("id", "")).strip() == cid
                except Exception:
                    hit = False
            if hit:
                removed += 1
            else:
                kept.append(raw)
    if not removed:
        return 0
    tmp = p + ".tmp-t1300"
    with io.open(tmp, "w", encoding="utf-8", newline="") as fh:
        fh.write("".join(kept))
    os.replace(tmp, p)
    return removed


def _card_records(doc):
    recs = doc.get("records") if isinstance(doc, dict) else doc
    return recs if isinstance(recs, list) else []


def _find_record(recs, cid):
    for r in recs:
        if isinstance(r, dict) and r.get("id") == cid:
            return r
    return None


def _save_card(p, doc):
    """原子写：先写 .tmp 再 replace；dump 形态与现有文件逐字节一致（indent=2 + 末尾换行）。"""
    tmp = p + ".tmp-t1205"
    body = json.dumps(doc, ensure_ascii=False, indent=2) + "\n"
    with io.open(tmp, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(body)
    os.replace(tmp, p)
    return os.path.getsize(p)


def _append_deletion(entry):
    if not os.path.isdir(CURATOR):
        os.makedirs(CURATOR)
    p = os.path.join(CURATOR, "deletions-%s.jsonl" % datetime.datetime.now().strftime("%Y-%m-%d"))
    with io.open(p, "a", encoding="utf-8", newline="\n") as fh:
        fh.write(json.dumps(entry, ensure_ascii=False) + "\n")
    return rel(p), p


def _arg(after, name):
    if name in after:
        i = after.index(name) + 1
        if i < len(after):
            return after[i]
    return ""


def cmd_card_status(action, cid, reason="", dry_run=False):
    """t1205：卡记录软删 / 还原。只改 status 相关字段，绝不删行、不动 text。

    delete → status=deleted + deletedAt + deletedReason（读端 memory-status.statusOf 天然认它）
    restore → status=active（若该条本来有 supersededBy，则回 superseded，避免把已作废的复活）
    """
    p = _card_path()
    if not os.path.exists(p):
        print("卡文件不存在:", p)
        return []
    with io.open(p, encoding="utf-8") as fh:
        doc = json.load(fh)
    recs = _card_records(doc)
    r = _find_record(recs, cid)
    if r is None:
        print("没这条:", cid)
        return []
    now = _iso_now()
    cur = r.get("status") if isinstance(r.get("status"), str) else ""
    cur = cur.strip().lower()
    if action == "delete":
        # t1300：墓碑只在 status=deleted 且 reason 非空时写；没有理由的删除连删都不做，
        # 否则会出现「删了但没墓碑」，full 档照样能把它捞回来。
        if not (reason or "").strip():
            print("ERROR delete 必须带 --reason（墓碑只在 status=deleted 且 reason 非空时写，拒绝无理由删除）")
            return []
        if cur == "deleted":
            print("已经是 deleted，跳过:", cid)
            return []
        before = cur or ("superseded" if r.get("supersededBy") else "")
        r["status"] = "deleted"
        r["deletedAt"] = now
        r["deletedReason"] = reason or "owner-request"
        r["statusBeforeDelete"] = before
    else:
        if cur != "deleted":
            print("不是 deleted，跳过:", cid)
            return []
        # 还原到删除前的形态：原本没有 status 键的，就把键摘掉（读端 statusOf 会当 active），
        # 而不是留下 status:active + 一串删除痕迹——「留回原状态」按逐字节还原验。
        prev = r.get("statusBeforeDelete")
        prev = prev if isinstance(prev, str) else ""
        if prev:
            r["status"] = prev
        else:
            r.pop("status", None)
        for k in ("deletedAt", "deletedReason", "statusBeforeDelete", "restoredReason", "restoredAt"):
            r.pop(k, None)
    # 先摘掉临时字段再落盘：restore 之后记录回到「无 statusBeforeDelete」的老形态。
    before_delete = r.get("statusBeforeDelete") or ""
    if action == "restore":
        r.pop("statusBeforeDelete", None)
    if dry_run:
        print("DRY-RUN " + action + " " + cid + " | status=" + str(r.get("status")) +
              " | 未写卡、未写墓碑 | before=" + str(before_delete or ""))
        return []
    size = _save_card(p, doc)
    head = re.sub(r"\s+", " ", str(r.get("text") or ""))[:40]
    status_now = r.get("status") or ("superseded" if r.get("supersededBy") else "active")
    entry = {
        "ts": now,
        "action": action,
        "id": cid,
        "kind": r.get("kind"),
        "textHead": head,
        "reason": reason or "",
        "statusBefore": before_delete,
        "statusNow": status_now,
        "records": len(recs),
        "bytes": size,
        "file": os.path.basename(p),
    }
    tomb = _card_tombstones_path(p)
    tomb_added = False
    tomb_removed = 0
    if action == "delete" and str(r.get("status") or "") == "deleted" and str(r.get("deletedReason") or "").strip():
        tomb_added = _append_tombstone(tomb, cid, now)
    elif action == "restore":
        tomb_removed = _remove_tombstones(tomb, cid)
    entry["tombstone"] = tomb if (tomb_added or tomb_removed) else ""
    entry["tombstoneAdded"] = 1 if tomb_added else 0
    entry["tombstoneRemoved"] = tomb_removed
    log_rel, log_abs = _append_deletion(entry)
    print(("DELETED " if action == "delete" else "RESTORED ") + cid +
          " | status=" + str(r.get("status")) + " | before=" + str(entry["statusBefore"] or "") +
          " | records=" + str(len(recs)) + " | bytes=" + str(size) +
          " | tombstone=" + ("+" + str(entry["tombstoneAdded"]) if tomb_added else
                             ("-" + str(tomb_removed) if tomb_removed else "0")))
    print("log", log_rel, os.path.getsize(log_abs), "B")
    return [log_rel]


def _harden_stdio():
    """控制台输出兜底：GBK 终端遇到 ⏎/emoji 之类不可编码字符时转义输出，不再抛 UnicodeEncodeError。

    只改 errors，不改 encoding——UTF-8 环境下输出逐字节不变。
    """
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(errors="backslashreplace")
        except (AttributeError, ValueError, OSError):
            pass


def main():
    _harden_stdio()
    a = sys.argv[1:]
    if not a:
        print(__doc__)
        return
    c = a[0]
    written = []
    with Guard():
        if c == "index":
            written = cmd_index("--incremental" in a[1:]) or []
        elif c == "search":
            cmd_search(" ".join(a[1:]))
        elif c == "touch":
            written = cmd_touch(" ".join(a[1:])) or []
        elif c == "decay":
            written = cmd_decay() or []
        elif c == "product":
            written = cmd_product(a[1], a[2] if len(a) > 2 else "") or []
        elif c == "selfnote":
            if "--append" in a:
                written = cmd_selfappend(a[a.index("--append") + 1]) or []
            else:
                cmd_selfnote()
        elif c == "pin":
            written = cmd_pin(" ".join(a[1:]), True) or []
        elif c == "unpin":
            written = cmd_pin(" ".join(a[1:]), False) or []
        elif c == "note":
            tag = a[a.index("--tag") + 1] if "--tag" in a else "general"
            body = " ".join(a[1:]).replace("--tag " + tag, "").strip()
            if "--day" in body:
                tag = "day"
                body = body.replace("--day", "").strip()
            written = cmd_note(body, tag) or []
        elif c == "delete":
            written = cmd_card_status("delete", _arg(a[1:], "--id"), _arg(a[1:], "--reason"),
                                      dry_run="--dry-run" in a[1:]) or []
        elif c in ("restore", "--restore"):
            written = cmd_card_status("restore", _arg(a[1:], "--id"), _arg(a[1:], "--reason"),
                                      dry_run="--dry-run" in a[1:]) or []
        else:
            print(__doc__)
    # t742：写盘即提交（锁已释放；失败只记 log，不影响命令结果）。
    if written:
        git_commit(c, written)


if __name__ == "__main__":
    main()
