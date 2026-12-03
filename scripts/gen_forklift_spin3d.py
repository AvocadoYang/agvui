#!/usr/bin/env python3
"""
產生「自旋」時的立體叉車圖（3/4 俯視、8 個角度），牙叉高度 / 傾角 / 夾具 / 擋板在旋轉中也看得到。

  python3 scripts/gen_forklift_spin3d.py          # 只需要 Pillow

做法：依側視像素圖（src/assets/forkAction、src/assets/clamp）建一個體素模型，
每個零件分開，用跟原本 assets/spin 一樣的明暗（頂面 ×1.15、左側面 ×1.0、右側面 ×0.7）
以正交投影渲染。正交投影下垂直移動 = 畫面上下平移，所以夾具、貨箱、夾臂、擋板只渲染一次，
前端再用 CSS 往上移；牙叉台車每個高度各渲染一張（低的時候要被地面裁掉）。

輸出到 src/assets/spin3d/<light|dark>/，並寫出 src/pages/VehicleInfo/spin3dMeta.ts（畫布尺寸、
每個角度的圖層前後順序、每升 1 格要移多少）：

  body_a{0-7}.png               車身 + 門架 + 前輪
  fork_a{0-7}_h{0-3}_t{0-2}.png 牙叉台車：角度 × 高度 × 傾角
  clampm_a{0-7}.png             夾具門架 + 貨箱（高度 0 的位置，前端往上移）
  clampb_a{0-7}.png             夾臂（夾緊的位置，前端往上移）
  baffle_a{0-7}_{0-3}.png       擋板滑動 4 格（高度 0 的位置，前端往上移）
  charge_{0-1}.png              充電：左上角閃電閃爍（不跟著轉）
  pallet_{0-2}.png              棧板辨識：右上角棧板圖示 + 掃描光束（棧板 / 貨架是場景，不跟著車轉）
  shelf_{0-2}.png               貨架檢測：右上角貨架圖示 + 掃描光束

角度 0 = 側面、牙叉朝右，之後每格逆時針轉 45°（跟 assets/spin 的 000~315 一樣）。
"""
import math
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "src" / "assets"
OUT = ROOT / "src" / "assets" / "spin3d"
META = ROOT / "src" / "pages" / "VehicleInfo" / "spin3dMeta.ts"

SRC_CELL = 16
S = 3.0  # 1 個體素 = 3 個邏輯像素
PITCH = math.radians(30)  # 俯角
SUPER = 4  # 超取樣後取像素中心，邊緣維持像素風
OUT_SCALE = 2  # 1 個邏輯像素 = 輸出 2px
ANGLES = 8
WIDTH = 12  # 車寬（體素）
CENTER = (17.5, WIDTH / 2)  # 旋轉中心：車尾（x=1）到牙叉尖（x=34）的中間

# 側視圖座標：第 r 列 → 高度 z = GROUND_ROW - r
GROUND_ROW = 26  # forkAction 圖的最下一列
CARRIAGE_TOP = [23, 19, 16, 13]  # 台車頂端（forkAction 列），高度 0~3
LIFT = [CARRIAGE_TOP[0] - t for t in CARRIAGE_TOP]  # 每個高度升了幾格
CLAMP_DROW = 6  # clamp 圖第 r 列 = forkAction 第 r - 6 列
CLAMP_SRC_LEVEL = 2

# 顏色角色：light / dark（原 assets/spin 量出來的基準色，側視圖的顏色換成角色）
BASE = {
    "light": {
        "dark": (40, 45, 60),
        "steel": (72, 80, 104),
        "red": (214, 52, 44),
        "red_l": (240, 96, 88),
        "lamp": (235, 40, 40),
        "green": (60, 200, 90),
        "blue": (9, 49, 158),
        "white": (255, 255, 255),
        "yellow": (240, 200, 40),
        "yellow_d": (205, 160, 20),
        "hub": (27, 31, 42),
        "box_k": (224, 184, 120),
        "box_l": (201, 154, 91),
        "box_m": (169, 125, 69),
        "box_n": (110, 70, 30),
    },
    "dark": {
        "dark": (112, 122, 150),
        "steel": (170, 180, 205),
        "red": (236, 70, 60),
        "red_l": (255, 122, 112),
        "lamp": (255, 70, 70),
        "green": (70, 215, 105),
        "blue": (88, 150, 255),
        "white": (255, 255, 255),
        "yellow": (250, 208, 50),
        "yellow_d": (214, 168, 24),
        "hub": (34, 38, 50),
        "box_k": (236, 198, 138),
        "box_l": (214, 168, 104),
        "box_m": (176, 132, 74),
        "box_n": (104, 66, 28),
    },
}
# 側視圖（light 版）顏色 → 角色
SIDE_ROLE = {
    (235, 40, 40): "lamp",
    (27, 31, 42): "dark",
    (60, 200, 90): "green",
    (58, 66, 88): "steel",
    (240, 96, 88): "red_l",
    (214, 52, 44): "red",
    (9, 49, 158): "blue",
    (255, 255, 255): "white",
    (240, 200, 40): "yellow",
    (205, 160, 20): "yellow_d",
    (224, 184, 120): "box_k",
    (201, 154, 91): "box_l",
    (169, 125, 69): "box_m",
    (110, 70, 30): "box_n",
}


def read_roles(path):
    im = Image.open(path).convert("RGBA")
    grid = []
    for y in range(im.height // SRC_CELL):
        row = []
        for x in range(im.width // SRC_CELL):
            c = im.getpixel((x * SRC_CELL + 8, y * SRC_CELL + 8))
            row.append(SIDE_ROLE[c[:3]] if c[3] else None)
        grid.append(row)
    return grid


# ---------------------------------------------------------------------------
# 體素模型：{(x, y, z): 角色}
# ---------------------------------------------------------------------------
def build_body(side):
    vox = {}
    for r, row in enumerate(side):
        for c, role in enumerate(row):
            if role is None:
                continue
            # 同側視圖 body + front：只取車身（0~19 欄）、門架導軌（20 欄 16~22 列 + 頂蓋）、前輪（20~22 欄 23 列以下）；
            # 原圖最低位的台車 / 牙叉不放進車身，不然抬牙叉時地上會多留一組不動的牙叉
            if c >= 20 and not (c <= 22 and r >= 23) and not (c == 20 and 16 <= r <= 22) and (c, r) != (21, 16):
                continue
            z = GROUND_ROW - r
            if role == "red_l":  # 側視圖車尾的亮邊，立體圖靠明暗表現，不另外上色
                role = "red"
            if c >= 20 and r >= 23:  # 前輪：左右兩側
                for y in (0, 1, WIDTH - 2, WIDTH - 1):
                    hub = role == "dark" and y in (0, WIDTH - 1)
                    vox[(c, y, z)] = "hub" if hub else ("yellow" if role == "dark" else role)
            elif c >= 20:  # 牙叉門架導軌
                for y in range(2, WIDTH - 2):
                    vox[(c, y, z)] = role
            elif r <= 1:  # 車頂警示燈
                for y in (5, 6):
                    vox[(c, y, z)] = role
            elif r <= 13:  # 護頂架 / 門架：比車身窄，綠燈只在四個角
                for y in range(2, WIDTH - 2):
                    edge = y in (2, WIDTH - 3)
                    vox[(c, y, z)] = role if (role != "green" or edge) else "dark"
            else:  # 車身：條紋只在兩側
                for y in range(WIDTH):
                    side_face = y in (0, WIDTH - 1)
                    vox[(c, y, z)] = role if (role not in ("blue", "white") or side_face) else "red"
    return vox


def tine_tops(tilt):
    """牙叉每一欄往上抬幾格（同側視圖的傾角畫法）"""
    n = 11
    return [(i * (tilt + 1)) // n for i in range(n)]


def build_fork(level, tilt):
    vox = {}
    t = CARRIAGE_TOP[level]
    for r in range(t, t + 6):
        if r > GROUND_ROW:
            break
        for c in range(20, 23):
            for y in range(2, WIDTH - 2):
                vox[(c, y, GROUND_ROW - r)] = "steel" if r == t else "dark"
    for i, up in enumerate(tine_tops(tilt)):
        c = 23 + i
        z = GROUND_ROW - (t + 2) + up
        for y in (2, 3, WIDTH - 4, WIDTH - 3):
            vox[(c, y, z)] = "steel"
            vox[(c, y, z - 1)] = "dark"
    return vox


def clamp_rows_to_level0(r):
    """clamp 圖第 r 列（台車在高度 2）→ 高度 0 時的 z"""
    fork_row = r - CLAMP_DROW + (CARRIAGE_TOP[0] - CARRIAGE_TOP[CLAMP_SRC_LEVEL])
    return GROUND_ROW - fork_row


def bar_row(grid):
    """夾臂（黃色）在第幾列"""
    for r, row in enumerate(grid):
        if row[33] == "yellow" or row[33] == "yellow_d":
            return r
    raise ValueError("找不到夾臂")


def build_clamp(clamp_top, clamp_low):
    """夾具門架 + 貨箱 + 棧板（取最上面那張，去掉夾臂）、夾臂（取夾緊那張）。
    同側視圖：夾臂改灰黑色，貨箱和夾臂往上一格，下面墊黃色棧板（牙叉插在墊塊之間的叉孔）"""
    mast, bar = {}, {}
    br_top = bar_row(clamp_top)
    br_low = bar_row(clamp_low)
    for r, row in enumerate(clamp_top):
        for c, role in enumerate(row):
            if role is None or c < 22:
                continue
            z = clamp_rows_to_level0(r)
            if c in (23, 24):  # 門架：兩根直柱（夾臂那幾列也要補上）
                role = role if role in ("dark", "steel") else ("steel" if c == 23 else "dark")
                for y in (1, WIDTH - 2):
                    mast[(c, y, z)] = role
            elif br_top <= r <= br_top + 3:  # 夾臂、夾墊：另外取
                continue
            elif 25 <= c <= 32 and role.startswith("box"):
                for y in range(2, WIDTH - 2):
                    side_face = y in (2, WIDTH - 3)
                    mast[(c, y, z + 1)] = role if side_face or role != "box_n" else "box_l"
    # 棧板：上板在 clamp 圖第 23 列，墊塊第 24~25 列（跟牙叉同高）；牙叉在 y = 2,3 / WIDTH-4,WIDTH-3，墊塊避開
    for c in range(25, 34):
        for y in range(1, WIDTH - 1):
            mast[(c, y, clamp_rows_to_level0(23))] = "yellow"
    for c in (25, 26, 29, 32, 33):
        for y in (1, 5, 6, WIDTH - 2):
            for r in (24, 25):
                mast[(c, y, clamp_rows_to_level0(r))] = "yellow_d"
    for r in range(br_low, br_low + 4):
        for c, role in enumerate(clamp_low[r]):
            if role is None or c < 22:
                continue
            if r <= br_low + 1 and role not in ("yellow", "yellow_d"):
                continue
            if r >= br_low + 2 and not (27 <= c <= 32):
                continue
            z = clamp_rows_to_level0(r)
            ys = range(1, WIDTH - 1) if r <= br_low + 1 else range(2, WIDTH - 2)
            role = {"yellow": "steel", "yellow_d": "dark"}.get(role, role)  # 夾臂灰黑色
            for y in ys:
                bar[(c, y, z + 1)] = role
    # 夾臂每張圖往下移幾格（相對最上面那張）
    return mast, bar, br_low - br_top


def build_baffle(frame):
    vox = {}
    top = GROUND_ROW - (CARRIAGE_TOP[0] + 2)  # 高度 0 時牙叉上緣的 z
    x = 24 + [0, 2, 4, 2][frame]
    for i in range(4):
        z = top + 1 + i
        for c in (x, x + 1):
            for y in range(2, WIDTH - 2):
                vox[(c, y, z)] = "yellow" if i % 2 == 0 else "dark"
    return vox


# ---------------------------------------------------------------------------
# 渲染
# ---------------------------------------------------------------------------
def shade(rgb, k):
    return tuple(min(255, round(v * k)) for v in rgb) + (255,)


class Camera:
    def __init__(self, angle_index):
        th = math.radians(angle_index * 360 / ANGLES)
        self.c, self.s = math.cos(th), math.sin(th)
        self.cp, self.sp = math.cos(PITCH), math.sin(PITCH)

    def rotate(self, x, y):
        # 只旋轉（法向量用）；u = 畫面右，w = 朝向鏡頭
        return x * self.c - y * self.s, x * self.s + y * self.c

    def uw(self, x, y):
        # 位置：繞車子中心轉
        return self.rotate(x - CENTER[0], y - CENTER[1])

    def project(self, x, y, z):
        u, w = self.uw(x, y)
        return u * S, (-z * self.cp + w * self.sp) * S

    def depth(self, x, y, z):
        _, w = self.uw(x, y)
        return w * self.cp + z * self.sp


# 六個面：法向量 + 四個角（相對體素原點）
FACES = {
    (0, 0, 1): [(0, 0, 1), (1, 0, 1), (1, 1, 1), (0, 1, 1)],
    (1, 0, 0): [(1, 0, 0), (1, 1, 0), (1, 1, 1), (1, 0, 1)],
    (-1, 0, 0): [(0, 0, 0), (0, 1, 0), (0, 1, 1), (0, 0, 1)],
    (0, 1, 0): [(0, 1, 0), (1, 1, 0), (1, 1, 1), (0, 1, 1)],
    (0, -1, 0): [(0, 0, 0), (1, 0, 0), (1, 0, 1), (0, 0, 1)],
}


def visible_faces(cam):
    faces = []
    for n, corners in FACES.items():
        if n == (0, 0, 1):
            faces.append((n, corners, 1.15))
            continue
        u, w = cam.rotate(n[0], n[1])
        if w <= 1e-6:
            continue
        k = 1.0 if u < -0.2 else 0.7 if u > 0.2 else 0.85
        faces.append((n, corners, k))
    return faces


def render(vox, cam, colors, box):
    """box = (u0, v0, wpx, hpx) 畫布範圍（邏輯像素）"""
    u0, v0, wpx, hpx = box
    fine = Image.new("RGBA", (wpx * SUPER, hpx * SUPER), (0, 0, 0, 0))
    draw = ImageDraw.Draw(fine)
    faces = visible_faces(cam)
    # x,y 方向的體素中心朝鏡頭的深度排序（遠 → 近）
    for (x, y, z) in sorted(vox, key=lambda p: cam.depth(p[0] + 0.5, p[1] + 0.5, p[2] + 0.5)):
        rgb = colors[vox[(x, y, z)]]
        for n, corners, k in faces:
            if (x + n[0], y + n[1], z + n[2]) in vox:
                continue
            pts = []
            for cx, cy, cz in corners:
                px, py = cam.project(x + cx, y + cy, z + cz)
                pts.append(((px - u0) * SUPER, (py - v0) * SUPER))
            draw.polygon(pts, fill=shade(rgb, k))
    # 取每個邏輯像素的中心 → 放大成輸出尺寸
    small = fine.resize((wpx, hpx), Image.NEAREST, reducing_gap=None)
    return small.resize((wpx * OUT_SCALE, hpx * OUT_SCALE), Image.NEAREST)


def bounds(voxsets, cams):
    """voxsets = [(體素, 最多往上移幾格)]"""
    us, vs = [], []
    for cam in cams:
        for vox, lift_max in voxsets:
            for (x, y, z) in vox:
                for dx in (0, 1):
                    for dy in (0, 1):
                        for dz in (0, 1 + lift_max):
                            u, v = cam.project(x + dx, y + dy, z + dz)
                            us.append(u)
                            vs.append(v)
    pad = 2
    u0, v0 = math.floor(min(us)) - pad, math.floor(min(vs)) - pad
    return u0, v0, math.ceil(max(us)) - u0 + pad, math.ceil(max(vs)) - v0 + pad


def centroid_depth(vox, cam, lift=0):
    n = len(vox)
    return sum(cam.depth(x + 0.5, y + 0.5, z + 0.5 + lift) for (x, y, z) in vox) / n


# ---------------------------------------------------------------------------
# 不跟著轉的小圖示（畫在畫布上方的空白處）
# ---------------------------------------------------------------------------
ICON_PX = 3  # 圖示 1 格 = 3 個邏輯像素（跟體素一樣大）

ICONS = {
    "bolt": ["..YY", ".YY.", "YYYY", ".YY.", "YY..", "Y..."],
    "pallet": ["LLLLLLL", "M.M.M.M", "M.M.M.M"],
    "shelf": ["R....R", "OOOOOR", "R....R", "R....R", "OOOOOR", "R....R", "R....R"],
}
ICON_COLORS = {
    "light": {"Y": (240, 200, 40), "y": (205, 160, 20), "L": (224, 184, 120), "M": (169, 125, 69),
              "R": (30, 80, 190), "O": (240, 120, 30), "B": (22, 140, 255), "W": (255, 255, 255)},
    "dark": {"Y": (250, 208, 50), "y": (214, 168, 24), "L": (236, 198, 138), "M": (176, 132, 74),
             "R": (80, 140, 240), "O": (255, 140, 50), "B": (90, 190, 255), "W": (255, 255, 255)},
}


def draw_icon(im, rows, x0, y0, colors, recolor=None):
    for dy, row in enumerate(rows):
        for dx, ch in enumerate(row):
            if ch == ".":
                continue
            c = colors[(recolor or {}).get(ch, ch)]
            x, y = (x0 + dx * ICON_PX) * OUT_SCALE, (y0 + dy * ICON_PX) * OUT_SCALE
            im.paste(c + (255,), (x, y, x + ICON_PX * OUT_SCALE, y + ICON_PX * OUT_SCALE))


def overlay(box, theme, kind, frame):
    colors = ICON_COLORS[theme]
    im = Image.new("RGBA", (box[2] * OUT_SCALE, box[3] * OUT_SCALE), (0, 0, 0, 0))
    if kind == "charge":
        # frame 1 = 暗下來，看起來在閃
        draw_icon(im, ICONS["bolt"], 6, 14, colors, None if frame == 0 else {"Y": "y"})
        return im
    rows = ICONS[kind]
    w = len(rows[0]) * ICON_PX
    x0 = box[2] - w - 6
    y0 = 14 + (len(ICONS["shelf"]) - len(rows)) * ICON_PX
    draw_icon(im, rows, x0, y0, colors)
    # 掃描光束：從圖示左邊往左下閃爍、由上往下掃
    by = y0 + [0, len(rows) // 2, len(rows) - 1][frame] * ICON_PX
    for i in range(4):
        if i % 2 == 0:
            draw_icon(im, ["B"], x0 - (i + 1) * ICON_PX, by + i * ICON_PX // 2, colors)
    draw_icon(im, ["W"], x0 - ICON_PX, by, colors)
    return im


# ---------------------------------------------------------------------------
def main():
    side = read_roles(SRC / "forkAction" / "kenmec_forklift_icon_light_nocargo_frame1_lowest.png")
    clamp_files = sorted((SRC / "clamp").glob("kenmec_forklift_icon_light_clamp6_frame*.png"))
    clamp_grids = [read_roles(p) for p in clamp_files]

    body = build_body(side)
    forks = {(lv, t): build_fork(lv, t) for lv in range(4) for t in range(3)}
    clamp_mast, clamp_bar, bar_drop = build_clamp(clamp_grids[0], clamp_grids[-1])
    bar_rows = [bar_row(g) for g in clamp_grids]
    # 夾臂第 c 張相對夾緊位置要往上移幾格
    bar_lift = [bar_rows[-1] - r for r in bar_rows]
    baffles = [build_baffle(f) for f in range(4)]

    cams = [Camera(a) for a in range(ANGLES)]
    box = bounds(
        [(body, 0), *((v, 0) for v in forks.values()), (clamp_mast, max(LIFT)), (clamp_bar, max(LIFT) + max(bar_lift))]
        + [(v, max(LIFT)) for v in baffles],
        cams,
    )

    order = []
    count = 0
    for theme, colors in BASE.items():
        out = OUT / theme
        out.mkdir(parents=True, exist_ok=True)
        for a, cam in enumerate(cams):
            render(body, cam, colors, box).save(out / f"body_a{a}.png", optimize=True)
            for (lv, t), vox in forks.items():
                render(vox, cam, colors, box).save(out / f"fork_a{a}_h{lv}_t{t}.png", optimize=True)
            render(clamp_mast, cam, colors, box).save(out / f"clampm_a{a}.png", optimize=True)
            render(clamp_bar, cam, colors, box).save(out / f"clampb_a{a}.png", optimize=True)
            for f, vox in enumerate(baffles):
                render(vox, cam, colors, box).save(out / f"baffle_a{a}_{f}.png", optimize=True)
            count += 1 + len(forks) + 2 + len(baffles)
            if theme == "light":
                # 每個角度的圖層前後順序：零件中心離鏡頭由遠到近；夾臂壓在貨箱上，緊接在夾具門架後面
                parts = {
                    "body": centroid_depth(body, cam),
                    "fork": centroid_depth(forks[(1, 0)], cam),
                    "clampm": centroid_depth(clamp_mast, cam, LIFT[1]),
                    "baffle": centroid_depth(baffles[0], cam, LIFT[1]),
                }
                seq = sorted(parts, key=parts.get)
                seq.insert(seq.index("clampm") + 1, "clampb")
                order.append(seq)
        for f in range(2):
            overlay(box, theme, "charge", f).save(out / f"charge_{f}.png", optimize=True)
        for kind in ("pallet", "shelf"):
            for f in range(3):
                overlay(box, theme, kind, f).save(out / f"{kind}_{f}.png", optimize=True)
        count += 8

    # 每升 1 格，畫面往上移 S*cos(俯角) 個邏輯像素 → 佔圖片高度的百分比
    lift_pct = S * math.cos(PITCH) / box[3] * 100
    META.write_text(
        "// 由 scripts/gen_forklift_spin3d.py 產生，請勿手動修改\n\n"
        "/** 自旋立體圖的參數 */\n"
        "export const SPIN3D = {\n"
        f"  angles: {ANGLES},\n"
        f"  /** 每升 1 格，圖層往上移圖片高度的幾 %（CSS translateY） */\n"
        f"  liftPercent: {lift_pct:.4f},\n"
        f"  /** 圖片尺寸（px）；車身在下方，上方空白給升起的夾具與圖示 */\n"
        f"  width: {box[2] * OUT_SCALE},\n"
        f"  height: {box[3] * OUT_SCALE},\n"
        f"  /** 牙叉高度 0~3 各升幾格（夾具門架、貨箱、擋板跟著升） */\n"
        f"  levelLift: {LIFT},\n"
        f"  /** 夾臂第 0~5 張相對夾緊位置升幾格 */\n"
        f"  clampLift: {bar_lift},\n"
        f"  /** 每個角度的圖層順序（由下到上） */\n"
        f"  order: {order!r},\n"
        "} as const\n".replace("'", '"'),
    )
    print(f"產生 {count} 張圖 → {OUT.relative_to(ROOT)}，參數 → {META.relative_to(ROOT)}")
    print(f"畫布 {box[2] * OUT_SCALE}×{box[3] * OUT_SCALE}px，夾臂往下 {bar_drop} 格，每格 {bar_lift}")


if __name__ == "__main__":
    main()
