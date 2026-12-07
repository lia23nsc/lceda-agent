# -*- coding: utf-8 -*-
"""生成 demo 用极小截图（原理图 / PCB），写到 base64 文本，供 demo.json 内联。"""
import base64, io, json
from PIL import Image, ImageDraw

BG = (12, 17, 24)
LINE = (143, 179, 201)
DIM = (73, 87, 103)
INK = (226, 233, 240)
WARN = (224, 183, 108)
RED = (230, 149, 142)


def sch():
    W, H = 400, 250
    im = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(im)
    # 边框
    d.rectangle([0, 0, W - 1, H - 1], outline=(26, 35, 46))
    # U1 盒子
    d.rectangle([150, 60, 250, 140], outline=LINE)
    d.text((196, 70), "U1", fill=INK)
    for i in range(5):
        y = 78 + i * 14
        if i < 2:
            d.line([110, y, 150, y], fill=LINE)
            d.ellipse([106, y - 2, 114, y + 2], outline=LINE)
        elif i > 2:
            d.line([250, y, 290, y], fill=LINE)
            d.ellipse([286, y - 2, 294, y + 2], outline=LINE)
    # R1 电阻
    d.rectangle([60, 160, 120, 186], outline=LINE)
    d.text((80, 168), "R1", fill=INK)
    d.line([90, 140, 90, 160], fill=LINE)
    d.line([90, 186, 90, 210], fill=LINE)
    # D1 二极管 + 悬空脚（琥珀色虚线）
    d.line([150, 210, 210, 210], fill=LINE)
    d.polygon([(210, 200), (210, 220), (226, 210)], outline=LINE)
    d.line([226, 200, 226, 220], fill=LINE)
    d.line([226, 210, 268, 210], fill=WARN)
    d.line([268, 210, 274, 204], fill=WARN)
    d.line([268, 210, 274, 216], fill=WARN)
    d.text((248, 190), "NET_LED_A", fill=WARN)
    # 网标
    d.text((30, 40), "SHEET / PCB1", fill=DIM)
    d.text((300, 60), "VBUS", fill=DIM)
    d.text((300, 120), "VOUT_3V3", fill=DIM)
    return im


def pcb():
    W, H = 400, 250
    im = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(im)
    d.rectangle([0, 0, W - 1, H - 1], outline=(26, 35, 46))
    # 无板框：四角画虚线缺口提示
    for x in range(20, W - 20, 12):
        d.line([x, 16, x + 6, 16], fill=DIM)
        d.line([x, H - 17, x + 6, H - 17], fill=DIM)
    for y in range(16, H - 16, 12):
        d.line([20, y, 20, y + 6], fill=DIM)
        d.line([W - 21, y, W - 21, y + 6], fill=DIM)
    # U1 焊盘 5 个（SOT-23-5）
    for i in range(3):
        d.rectangle([150, 80 + i * 22, 172, 94 + i * 22], outline=LINE)
    for i in range(2):
        d.rectangle([228, 88 + i * 22, 250, 102 + i * 22], outline=LINE)
    d.rectangle([176, 80, 224, 138], outline=LINE)
    d.text((190, 100), "U1", fill=INK)
    d.text((26, 30), "PCB1 · 1/3 parts placed", fill=DIM)
    d.text((250, 200), "no board outline", fill=RED)
    d.line([250, 196, 330, 196], fill=RED)
    return im


out = {}
for name, im in (("schematic", sch()), ("pcb", pcb())):
    buf = io.BytesIO()
    im.convert("P", palette=Image.ADAPTIVE, colors=16).save(buf, "PNG", optimize=True)
    raw = buf.getvalue()
    b64 = base64.b64encode(raw).decode()
    out[name] = {"bytes": len(raw), "b64len": len(b64), "uri": "data:image/png;base64," + b64}
    print(name, "png bytes", len(raw), "base64 chars", len(b64))

with open("ui/_src/_shots.json", "w", encoding="utf-8") as f:
    json.dump(out, f, ensure_ascii=False, indent=1)
print("written ui/_src/_shots.json")