# -*- coding: utf-8 -*-
"""
生成 App 图标 / 启动图 / favicon

设计：等距收纳盒，盒口敞开露出里面的东西。
配色取自 App 主题（primary #E8843C）。

关键约束（都是被 60px 尺度的测试逼出来的）：
 1. 图形必须占满画面 —— 留白太多，桌面上会显得"小一号"
 2. 不要画立体深坑 —— 缩到 60px 后内壁的层次全糊成黑块
 3. 不要额外装饰元素 —— 右下角那个定位圆点在 60px 下完全看不出是什么
 4. 靠大面积色块区分明暗，不靠线条
"""
import os
from PIL import Image, ImageDraw, ImageFilter

S = 1024
SS = 4
W = S * SS

BG_TOP = (247, 233, 216)
BG_BOT = (250, 248, 245)
TOP    = (243, 165, 102)
LEFT   = (198, 100, 32)
RIGHT  = (222, 130, 52)
INSIDE = (122, 62, 26)
ITEM   = (252, 250, 247)

def lerp(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))

def make_icon():
    img = Image.new('RGB', (W, W))
    d = ImageDraw.Draw(img)
    for y in range(W):
        d.line([(0, y), (W, y)], fill=lerp(BG_TOP, BG_BOT, y / W))

    cx = W // 2
    # 放大到几乎撑满：w 从 300 -> 350
    w = int(352 * SS)
    h = int(w * 0.577)
    depth = int(340 * SS)

    # 垂直居中：顶面最高点 + 主体 + 阴影的总体重心落在画面中央
    body_h = h * 2 + depth
    ty = int((W - body_h) / 2) + int(h * 0.42)

    top   = (cx, ty)
    right = (cx + w, ty + h)
    bot   = (cx, ty + 2 * h)
    left  = (cx - w, ty + h)
    by = ty + h

    # 落地阴影
    shadow = Image.new('RGBA', (W, W), (0, 0, 0, 0))
    sd = ImageDraw.Draw(shadow)
    sy = bot[1] + depth
    sd.ellipse(
        [cx - w * 1.02, sy - int(60 * SS), cx + w * 1.02, sy + int(60 * SS)],
        fill=(125, 95, 62, 54),
    )
    shadow = shadow.filter(ImageFilter.GaussianBlur(int(30 * SS)))
    img = Image.alpha_composite(img.convert('RGBA'), shadow).convert('RGB')
    d = ImageDraw.Draw(img)

    # 两个侧面
    d.polygon([left, bot, (bot[0], bot[1] + depth), (left[0], left[1] + depth)], fill=LEFT)
    d.polygon([bot, right, (right[0], right[1] + depth), (bot[0], bot[1] + depth)], fill=RIGHT)
    # 顶面
    d.polygon([top, right, bot, left], fill=TOP)

    # ── 盒口 ──
    # 顺序很关键：先挖开口 → 画里面的东西 → 再用"前沿"盖住它的下半部分。
    # 反过来画的话球会浮在盒子正面，像贴上去的鸡蛋。
    k = 0.80
    o_top   = (cx, ty + int(h * (1 - k)))
    o_right = (cx + int(w * k), by)
    o_bot   = (cx, ty + h + int(h * k))
    o_left  = (cx - int(w * k), by)
    d.polygon([o_top, o_right, o_bot, o_left], fill=INSIDE)

    # 里面的东西：圆心压在盒口中线上，露出上半部分
    # 半径和圆心都要收着点：球太大就和盒子一样高，
    # 缩到 60px 后两者糊成一个圆，看不出"盒子里有东西"
    r = int(w * 0.36)
    icy = by + int(h * 0.06)
    d.ellipse([cx - r, icy - r, cx + r, icy + r], fill=ITEM)
    hr = int(r * 0.28)
    d.ellipse(
        [cx - int(r * 0.34) - hr, icy - int(r * 0.38) - hr,
         cx - int(r * 0.34) + hr, icy - int(r * 0.38) + hr],
        fill=(255, 255, 255),
    )

    # 盒口前沿：只有下面这半个菱形，用左暗右亮两片还原立体
    # 它盖住球的下半部分，视觉上球就是"陷在盒子里"
    front_y = by + int(h * k * 0.34)
    f_l = (cx - int(w * k), by)
    f_b = (cx, o_bot[1])
    f_r = (cx + int(w * k), by)
    d.polygon([f_l, f_b, (f_b[0], f_b[1] + int(h * 0.13)), (f_l[0], f_l[1] + int(h * 0.13))],
              fill=(150, 78, 34))
    d.polygon([f_b, f_r, (f_r[0], f_r[1] + int(h * 0.13)), (f_b[0], f_b[1] + int(h * 0.13))],
              fill=(168, 88, 38))

    return img.resize((S, S), Image.LANCZOS)

def make_splash():
    icon = make_icon()
    canvas = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    inner = int(S * 0.46)
    small = icon.resize((inner, inner), Image.LANCZOS)
    mask = Image.new('L', (inner, inner), 0)
    ImageDraw.Draw(mask).rounded_rectangle(
        [0, 0, inner, inner], radius=int(inner * 0.235), fill=255
    )
    off = (S - inner) // 2
    canvas.paste(small, (off, off), mask)
    return canvas

if __name__ == '__main__':
    root = os.path.join(os.path.dirname(__file__), '..')
    out = os.path.join(root, 'app', 'assets')
    os.makedirs(out, exist_ok=True)

    icon = make_icon()
    icon.save(os.path.join(out, 'icon.png'))
    make_splash().save(os.path.join(out, 'splash-icon.png'))
    icon.resize((196, 196), Image.LANCZOS).save(os.path.join(out, 'favicon.png'))

    # 检查图：桌面真实尺寸
    sheet = Image.new('RGB', (420, 160), (245, 245, 247))
    sheet.paste(icon.resize((60, 60), Image.LANCZOS), (24, 24))
    sheet.paste(icon.resize((120, 120), Image.LANCZOS), (110, 20))
    sheet.save(os.path.join(root, 'shots', 'icon-size-test.png'))
    icon.resize((256, 256), Image.LANCZOS).save(os.path.join(root, 'shots', 'icon-preview.png'))
    print('done')
