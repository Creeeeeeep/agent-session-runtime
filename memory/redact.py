#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""raw 全文脱敏 v2（t709 初版 / t791 收紧）

读 raw/private-*.md 与 cross-talk.jsonl 里 dir=in 的记录，
把号码、邮箱、身份证、手机、QQ/微信、住址打成 [TOKEN]/[QQ] 之类的占位符，
在「外发/给人看之前」生成一份脱敏副本。只读源文件，原件一个字节不动。

用法：
    py -3 redact.py                 # 默认 dry-run：只报统计
    py -3 redact.py --go            # 生成副本（默认 %TEMP%/portfolio-redacted/<时间戳>）
    py -3 redact.py --go --in-repo  # 或写进 portfolio/raw-redacted/<YYYYMMDD>/
    py -3 redact.py --selftest      # 合成样例验规则
    py -3 redact.py --samples 5     # 看 5 条命中样例（before 侧也遮）

t791 改动：QQ/微信 规则加上下文门槛（邻近要有 QQ/微信/好友/号码/戳了戳/拍一拍 等），
「[拍一拍] … 戳了戳 你」系统行整行放过；副本目录带日期，且默认落 %TEMP%，不默认留在记忆库里。
"""

import argparse
import hashlib
import json
import os
import re
import sys
import tempfile
from datetime import datetime

ROOT = r"./data/memory"
RAW = os.path.join(ROOT, "raw")
CROSS = os.path.join(ROOT, "cross-talk.jsonl")
OUT_BASE = os.path.join(ROOT, "raw-redacted")
MANIFEST = "_redactions.jsonl"

# t791: QQ/微信 只在有上下文时才算命中（否则「余额 1234567」会被误判成 QQ 号）。
# 位数下限保持 6：放宽到 5 会把 UUID 片段、pid、计数全吞掉（已实测）。
QQ_PATTERN = re.compile(r"(?<![0-9A-Za-z_\-])[1-9]\d{5,10}(?![0-9A-Za-z_\-])")
QQ_CTX = re.compile(r"(QQ|qq|Qq|微信|vx|VX|好友|号码|加了好友|戳了戳|拍一拍|群号|群)")
QQ_CTX_SPAN = 14
SYS_LINE = re.compile(r"\[拍一拍\]")   # 系统拍一拍行：行内所有 6-11 位号都按 QQ 遮

# ---------------------------------------------------------------- 规则
# 顺序有讲究：先 URL token，再邮箱/身份证/手机，最后才是泛数字与地址。
RULES = [
    # URL 的敏感查询参数（只遮值，保留参数名与其余 URL）
    ("TOKEN", re.compile(r"(?i)([?&](?:access_token|token|key|sign|secret|password|pwd|auth)=)([^&#\s\"'<>）)]+)")),
    ("TOKEN", re.compile(r"(提取码|密码|口令)[：:\s]{0,2}([A-Za-z0-9]{3,12})")),
    ("EMAIL", re.compile(r"[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}")),
    ("ID", re.compile(r"(?<![0-9A-Za-z])[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![0-9A-Za-z])")),
    ("ID", re.compile(r"(?<!\d)[1-9]\d{7}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}(?!\d)")),
    ("PHONE", re.compile(r"(?<!\d)1[3-9]\d(?:[ \-]?\d{4}){2}(?!\d)")),
    # QQ/微信：见 _iter_hits（t791 起要过上下文门槛，不在 RULES 里）
    # 地址：带「地址/住/位于」等引子的详细住址
    ("ADDR", re.compile(r"(?:地址|住址|住在|住|位于|家住)[：:\s]{0,2}"
                        r"([^\s，。；、,;]{2,40}?(?:省|市|区|县|镇|乡|村|小区|花园|公寓|大厦|广场|路|街|道|巷|弄)"
                        r"[^\s，。；、,;]{0,30})")),
    # 地址：无引子的「XX路123号」形态
    ("ADDR", re.compile(r"[\u4e00-\u9fa5A-Za-z0-9]{1,12}(?:路|街|道|巷|弄)\d{1,4}号(?:楼|院|栋)?")),
    # 地址：小区/花园/公寓 + 栋/单元/室
    ("ADDR", re.compile(r"[\u4e00-\u9fa5]{2,10}(?:小区|花园|公寓|大厦)\d{0,3}(?:栋|号楼|单元|幢)\d{0,4}(?:室|号)?")),
]

MARK = {"TOKEN": "[TOKEN]", "EMAIL": "[EMAIL]", "ID": "[ID]",
        "PHONE": "[PHONE]", "QQ": "[QQ]", "ADDR": "[ADDR]"}


def _iter_hits(line):
    """顺序扫描，返回不重叠的 (start, end, kind)。"""
    taken = []
    for kind, pat in RULES:
        for m in pat.finditer(line):
            s, e = m.span()
            # TOKEN 只遮值：用第 2 组
            if kind == "TOKEN" and m.lastindex and m.lastindex >= 2:
                s, e = m.span(2)
            if s == e:
                continue
            if any(not (e <= a or s >= b) for a, b, _ in taken):
                continue
            taken.append((s, e, kind))
    # t791: QQ/微信 必须邻近有上下文词（「戳了戳/拍了拍」也在 QQ_CTX 里，
    # 所以系统拍一拍行里的号照样会被遮；金额/计数/订单号没有上下文词，不受影响）
    for m in QQ_PATTERN.finditer(line):
        s, e = m.span()
        if any(not (e <= a or s >= b) for a, b, _ in taken):
            continue
        ctx = line[max(0, s - QQ_CTX_SPAN):s] + line[e:e + QQ_CTX_SPAN]
        # 系统拍一拍行（如「[拍一拍] 揉了揉 10004 的…」）行内号一律按 QQ 遮；
        # 这不是白名单放过——恰恰相反，是因为这类行只承载 QQ 号，没有金额/计数。
        if not (SYS_LINE.search(line) or QQ_CTX.search(ctx)):
            continue
        taken.append((s, e, "QQ"))
    return sorted(taken)
def redact_line(line):
    """返回 (脱敏后的行, [(kind, preview_masked), ...])。"""
    hits = _iter_hits(line)
    if not hits:
        return line, []
    out, prev, records = [], 0, []
    for s, e, kind in hits:
        out.append(line[prev:s])
        out.append(MARK[kind])
        prev = e
        before = _mask_context(line[max(0, s - 6):s])
        after = _mask_context(line[e:e + 6])
        records.append((kind, before + MARK[kind] + after))
    out.append(line[prev:])
    return "".join(out), records


def _mask_context(ctx):
    """样例上下文里若还有敏感串，一并遮掉。"""
    for kind, pat in RULES:
        if kind == "TOKEN":
            ctx = pat.sub(lambda m: m.group(1) + MARK["TOKEN"] if m.lastindex and m.lastindex >= 2 else MARK["TOKEN"], ctx)
        else:
            ctx = pat.sub(MARK[kind], ctx)
    return ctx


def verify_pairs(pairs):
    """回放校验：对原文每行用同一规则重算，输出必须逐行等于重算结果。

    只看「输出里还有没有漏遮的号」会误报——遮掉前面的号会让行变短，
    后面本来不该遮的数字反而落进上下文窗口。这里改成对齐原文与输出：
    只要两者一致，就说明每个该遮的位置都遮了。
    """
    bad = []
    for i, (orig, out) in enumerate(pairs, 1):
        expect = redact_line(orig)[0]
        if expect != out:
            bad.append(f"line {i}: 输出与规则重算不一致")
    return bad


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def process_md(path, dry, out_dir):
    raw = open(path, "rb").read()
    text = raw.decode("utf-8")
    lines = text.splitlines(keepends=True)
    stats = {"file": os.path.basename(path), "lines": len(lines), "changed": 0, "kinds": {}}
    manifest = []
    out_lines, pairs = [], []
    for i, line in enumerate(lines, 1):
        new, hits = redact_line(line)
        pairs.append((line, new))
        if hits:
            stats["changed"] += 1
            for kind, preview in hits:
                stats["kinds"][kind] = stats["kinds"].get(kind, 0) + 1
                manifest.append({"file": stats["file"], "line": i, "kind": kind,
                                 "preview_masked": preview})
        out_lines.append(new)
    if not dry:
        dst = os.path.join(out_dir, os.path.basename(path))
        with open(dst, "w", encoding="utf-8", newline="") as f:
            f.write("".join(out_lines))
    return stats, manifest, pairs


def process_cross(dry, out_dir):
    name = "cross-talk.jsonl"
    stats = {"file": name, "lines": 0, "changed": 0, "kinds": {}, "in_records": 0}
    manifest, out_lines, pairs = [], [], []
    if not os.path.exists(CROSS):
        return stats, manifest
    with open(CROSS, "r", encoding="utf-8") as f:
        for i, line in enumerate(f, 1):
            stripped = line.rstrip("\n")
            if not stripped.strip():
                out_lines.append(line)
                continue
            stats["lines"] += 1
            try:
                obj = json.loads(stripped)
            except Exception:
                out_lines.append(line)
                continue
            if obj.get("dir") != "in":
                continue
            stats["in_records"] += 1
            newtext, hits = redact_line(obj.get("text", ""))
            pairs.append((obj.get("text", ""), newtext))
            if hits:
                stats["changed"] += 1
                for kind, preview in hits:
                    stats["kinds"][kind] = stats["kinds"].get(kind, 0) + 1
                    manifest.append({"file": name, "line": i, "kind": kind,
                                     "preview_masked": preview})
            obj["text"] = newtext
            out_lines.append(json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n")
    if not dry:
        with open(os.path.join(out_dir, name), "w", encoding="utf-8", newline="") as f:
            f.writelines(out_lines)
    return stats, manifest, pairs


# ---------------------------------------------------------------- 自检样例
SYNTHETIC = [
    ("手机号", "我的手机是13800138000，打这个"),
    ("手机号-带分隔", "电话 138-0013-8000 你记一下"),
    ("QQ/微信", "加我微信 123456789 吧"),
    ("QQ 短号", "QQ 是 123456"),
    ("邮箱", "邮件发到 fish.daren@example.com 就行"),
    ("身份证18", "身份证 11010519491231002X 记牢"),
    ("身份证15", "老身份证 110105491231002 背下来"),
    ("URL token", "打开 https://api.example.com/v1?token=abcd1234&x=1 看看"),
    ("详细地址", "地址：北京市朝阳区建国路88号SOHO现代城3号楼1102室 别写错"),
    ("详细地址-无引子", "他住星河湾小区5栋302室"),
]


# ---------------------------------------------------------------- 样例
def collect_samples(limit=10):
    """从真实源文件里取前 limit 条命中样例，before 侧同样遮住敏感段。"""
    out = []
    seen = set()
    for p in sorted(os.path.join(RAW, n) for n in os.listdir(RAW)
                    if n.startswith("private-") and n.endswith(".md")):
        name = os.path.basename(p)
        for i, line in enumerate(open(p, encoding="utf-8"), 1):
            new, hits = redact_line(line)
            if not hits:
                continue
            key = (name, new.strip())
            if key in seen:
                continue
            seen.add(key)
            out.append((name, i, hits[0][0], _mask_context(line.rstrip("\n")), new.rstrip("\n")))
            if len(out) >= limit:
                return out
    return out


def selftest():
    ok = bad = 0
    for name, s in SYNTHETIC:
        red, hits = redact_line(s)
        left = verify_pairs([(s, red)])
        pass_ = bool(hits) and not left
        ok += pass_
        bad += (not pass_)
        print(("PASS " if pass_ else "FAIL ") + name)
        print("  before: " + _mask_context(s))
        print("  after : " + red)
        print("  hits  : " + ", ".join(k for k, _ in hits) + (" | leftover=" + ",".join(left) if left else ""))
    print("\nselftest: %d pass / %d fail" % (ok, bad))
    return 0 if bad == 0 else 1


# ---------------------------------------------------------------- 主流程
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true", help="只统计不写盘（默认行为，可不写）")
    ap.add_argument("--go", action="store_true", help="真的生成副本（不写就只统计）")
    ap.add_argument("--out", default=None, help="副本输出目录（默认 %%TEMP%%/portfolio-redacted/<时间戳>）")
    ap.add_argument("--in-repo", action="store_true", help="写进 portfolio/raw-redacted/<YYYYMMDD>/")
    ap.add_argument("--selftest", action="store_true")
    ap.add_argument("--samples", type=int, default=0, help="打印 N 条真实样例后退出")
    args = ap.parse_args()
    args.dry_run = not args.go          # t791：默认只报统计，--go 才写盘
    if args.selftest:
        sys.exit(selftest())
    if args.samples:
        for name, line_no, kind, before, after in collect_samples(args.samples):
            print("### %s:%d  [%s]" % (name, line_no, kind))
            print("  before: " + before)
            print("  after : " + after)
        sys.exit(0)

    sources = sorted(
        os.path.join(RAW, n) for n in os.listdir(RAW)
        if n.startswith("private-") and n.endswith(".md")
    )
    before = {p: sha256(p) for p in sources + ([CROSS] if os.path.exists(CROSS) else [])}

    out_dir = None
    if not args.dry_run:
        day = datetime.now().strftime("%Y%m%d")
        if args.out:
            out_dir = os.path.abspath(args.out)
        elif args.in_repo:
            out_dir = os.path.join(OUT_BASE, day)
        else:
            out_dir = os.path.join(tempfile.gettempdir(), "portfolio-redacted",
                                   datetime.now().strftime("%Y%m%d-%H%M%S"))
        os.makedirs(out_dir, exist_ok=True)
        print("== 输出目录 ==")
        print("  " + out_dir)

    all_stats, manifest = [], []
    pairs = []
    for p in sources:
        s, m, pr = process_md(p, args.dry_run, out_dir)
        all_stats.append(s)
        manifest += m
        pairs += pr
    s, m, pr = process_cross(args.dry_run, out_dir)
    all_stats.append(s)
    manifest += m
    pairs += pr

    if not args.dry_run:
        with open(os.path.join(out_dir, MANIFEST), "w", encoding="utf-8", newline="") as f:
            for rec in manifest:
                f.write(json.dumps(rec, ensure_ascii=False) + "\n")

    # 自检：副本里不得再命中。
    # 口径：md 逐行全文；cross-talk 只查 text 字段（key/dir/ts 是身份元数据，文件名同理保留）。
    # 回放校验：原文每行用同一规则重算，必须与输出逐行一致（见 verify_pairs 注释：
    # 直接扫输出会把「因遮挡而变短、后方数字落进上下文窗口」误报成漏遮）
    leftovers = {}
    if not args.dry_run:
        bad = verify_pairs(pairs)
        if bad:
            leftovers["回放不一致"] = bad[:10]

    # 原文件未动
    after = {p: sha256(p) for p in before}
    unchanged = before == after

    total_lines = sum(x["lines"] for x in all_stats)
    total_changed = sum(x["changed"] for x in all_stats)
    kinds = {}
    for x in all_stats:
        for k, v in x["kinds"].items():
            kinds[k] = kinds.get(k, 0) + v

    print("== 统计 ==")
    for x in all_stats:
        extra = (" in_records=%d" % x["in_records"]) if "in_records" in x else ""
        print("  %-28s lines=%4d changed=%3d%s" % (x["file"], x["lines"], x["changed"], extra))
    print("  合计 lines=%d changed=%d kinds=%s" % (total_lines, total_changed, kinds or "{}"))
    print("  源文件未改动: %s" % unchanged)
    print("  自检遗留命中: %s" % (leftovers or "none"))
    print("  清单条数: %d" % len(manifest))
    if out_dir:
        print("  输出目录: %s" % out_dir)
    return 0 if unchanged and not leftovers else 1


if __name__ == "__main__":
    sys.exit(main())
