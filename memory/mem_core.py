import json, os, re, time, datetime
from pathlib import Path

R = Path(r"./data/memory")
W = R / "weights.json"
LOCK = R / ".lock"
SYN = {
    "车票": ["买票", "车钱", "高铁", "火车", "票钱", "去见"],
    "钱": ["余额", "花费", "烧钱", "贵", "省钱", "欠费"],
    "记忆": ["记忆库", "memory", "记住", "忘了", "笔记"],
    "语音": ["声音", "音色", "开口", "说话", "tts", "录音"],
    "出图": ["画图", "绘图", "lora", "生图", "comfyui", "跑图"],
    "伴侣": ["partner", "对象", "她"],
    "家人": ["10003", "妹妹", "家"],
    "焦虑": ["迷茫", "压力", "找不到工作", "考不上", "没钱", "累"],
    "求婚": ["结婚", "四年", "十次", "承诺"],
    "b站": ["bilibili", "视频", "弹幕", "bv"],
}


def now():
    return time.time()


def load():
    if not W.exists():
        return {}
    try:
        return json.loads(W.read_text(encoding="utf-8")) or {}
    except Exception:
        return {}


def save(d):
    W.parent.mkdir(parents=True, exist_ok=True)
    tmp = W.with_suffix(".tmp")
    tmp.write_text(json.dumps(d, ensure_ascii=False, indent=1), encoding="utf-8")
    tmp.replace(W)


def add(key, w=1.0):
    d = load()
    e = d.setdefault(key, {"w": 0.0, "last": now(), "hit": 0})
    e["w"] = round(e.get("w", 0.0) + w, 3)
    e["last"] = now()
    e["hit"] = int(e.get("hit", 0)) + 1
    save(d)
    return e


def touch(key):
    d = load()
    if key in d:
        d[key]["w"] = round(d[key].get("w", 0.0) * 1.3 + 1.0, 3)
        d[key]["last"] = now()
        d[key]["hit"] = int(d[key].get("hit", 0)) + 1
    else:
        d[key] = {"w": 1.0, "last": now(), "hit": 1}
    save(d)
    return d[key]


def decay():
    d = load()
    t = now()
    for k, v in list(d.items()):
        v["w"] = round(v.get("w", 0.0) * (0.985 ** ((t - v.get("last", t)) / 86400)), 3)
        if v["w"] < 0.05 and v.get("hit", 0) < 2:
            del d[k]
    save(d)
    return d


def top(n=10):
    d = load()
    items = sorted(d.items(), key=lambda kv: kv[1].get("w", 0))
    return items[::-1][:n]


def summarize(text, maxc=220):
    t = re.sub(r"\s+", " ", text).strip()
    return t if len(t) <= maxc else t[:maxc] + "…"


def ensure_index():
    p = R / "cortex.json"
    if not p.exists():
        p.write_text(json.dumps({"loops": {}, "thoughts": [], "integrity": 1.0}, ensure_ascii=False), encoding="utf-8")
