# -*- coding: utf-8 -*-
# 词性标注常驻进程（THULAC，清华）
# 协议：stdin 每行一个 JSON {"id": 序号, "text": "句子"}
#       stdout 每行回 {"id": 序号, "tokens": [{"w": 词, "pos": 词性}]}（或含 "error"）
# 首次启动时 THULAC 会向 stdout 打印 "Model loaded succeed"，服务端会自动忽略非 JSON 行。
import sys
import io
import json

# Windows 下 stdin/stdout 默认是 GBK 编码，必须强制 UTF-8，否则中文会乱码导致 THULAC 无法分词
sys.stdin = io.TextIOWrapper(sys.stdin.buffer, encoding='utf-8')
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', write_through=True)

import thulac

thu = thulac.thulac(seg_only=False)

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        req = json.loads(line)
    except Exception:
        continue
    rid = req.get('id', 0)
    text = str(req.get('text', ''))[:2000]
    out = {'id': rid, 'tokens': []}
    try:
        for w, t in thu.cut(text, text=False):
            out['tokens'].append({'w': str(w), 'pos': str(t)})
    except Exception as e:
        out['error'] = str(e)
    sys.stdout.write(json.dumps(out, ensure_ascii=False) + '\n')
    sys.stdout.flush()
