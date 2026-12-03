#!/usr/bin/env python3
"""
產生車輛卡片的叉車分層圖（側視圖），前端依 action_process 清單把圖層疊起來，任何動作組合都能呈現。

  python3 scripts/gen_forklift_sprites.py          # 只需要 Pillow

來源：src/assets/forkAction、src/assets/clamp 的現有像素圖（每格 16px），抽出車身、牙叉台車、夾具、貨箱，
再補畫傾角、棧板 / 貨架偵測、擋板、充電等新圖。輸出到 src/assets/forklift/<light|dark>/：

  body.png                  車身 + 門架（固定）
  front.png                 前輪（蓋在台車上面）
  fork_h{0-3}_t{0-2}.png    牙叉台車：高度 0(最低)~3(最高) × 傾角 0(水平)~2(最上仰)
  clamp_h{0-3}_c{0-5}.png   夾具門架 + 灰黑夾臂 + 貨箱 + 黃色棧板：高度 × 夾臂位置 0(最上)~5(夾緊)
  pallet_h{0-3}_{0-2}.png   棧板辨識：地上棧板 + 掃描光束（跟著台車高度）
  shelf_h{0-3}_{0-2}.png    貨架檢測：右側貨架 + 掃描光束
  baffle_h{0-3}_{0-3}.png   擋板校正：牙叉上的擋板前後滑動
  charge_{0-1}.png          充電：車頂閃電閃爍

所有圖層同尺寸（40 × 37 格，每格 SCALE px），疊在一起就對齊。
"""
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "src" / "assets"
OUT = ROOT / "src" / "assets" / "forklift"

SRC_CELL = 16  # 原圖一格 16px
SCALE = 4  # 輸出一格 4px（160×148，前端顯示約 80px 寬，2 倍螢幕剛好）
W, H = 40, 37  # 輸出畫布格數
# 原 forkAction 圖（35×28 格）的第 r 列 → 輸出第 r + FORK_DY 列；原 clamp 圖（35×34）→ + CLAMP_DY
FORK_DY = 9
CLAMP_DY = 3

# 牙叉台車頂端（forkAction 座標）：最低 → 最高，對照原圖 frame1~frame4
CARRIAGE_TOP = [23, 19, 16, 13]
CLAMP_SRC_LEVEL = 2  # 原 clamp 圖的台車在高度 2
TINE_X0, TINE_X1 = 23, 33  # 牙叉從第 23 欄到第 33 欄

# 新畫的像素用「角色」上色，light / dark 各一組（舊圖的顏色對照抽出來的）
PALETTE = {
    "light": {
        "out": (27, 31, 42),
        "steel": (58, 66, 88),
        "yellow": (240, 200, 40),
        "yellow_d": (205, 160, 20),
        "wood": (201, 154, 91),
        "wood_l": (224, 184, 120),
        "wood_d": (169, 125, 69),
        "beam": (22, 140, 255),
        "rack": (30, 80, 190),
        "rack_beam": (240, 120, 30),
        "white": (255, 255, 255),
    },
    "dark": {
        "out": (104, 114, 140),
        "steel": (168, 178, 202),
        "yellow": (250, 208, 50),
        "yellow_d": (214, 168, 24),
        "wood": (214, 168, 104),
        "wood_l": (236, 198, 138),
        "wood_d": (176, 132, 74),
        "beam": (90, 190, 255),
        "rack": (80, 140, 240),
        "rack_beam": (255, 140, 50),
        "white": (255, 255, 255),
    },
}


# ---------------------------------------------------------------------------
# 讀寫
# ---------------------------------------------------------------------------
def read_grid(path):
    """原圖 → 二維格子，每格一個 RGBA（透明 = None）"""
    im = Image.open(path).convert("RGBA")
    cols, rows = im.width // SRC_CELL, im.height // SRC_CELL
    grid = []
    for y in range(rows):
        row = []
        for x in range(cols):
            c = im.getpixel((x * SRC_CELL + SRC_CELL // 2, y * SRC_CELL + SRC_CELL // 2))
            row.append(c if c[3] else None)
        grid.append(row)
    return grid


class Layer:
    def __init__(self):
        self.px = {}

    def set(self, x, y, color):
        if color is not None and 0 <= x < W and 0 <= y < H:
            self.px[(x, y)] = color if len(color) == 4 else (*color, 255)

    def copy_from(self, grid, cells, dy, shift=0):
        """把原圖的指定格子複製過來；dy = 座標換算，shift = 額外上下位移"""
        for x, y in cells:
            if 0 <= y < len(grid) and 0 <= x < len(grid[0]):
                self.set(x, y + dy + shift, grid[y][x])

    def save(self, path):
        im = Image.new("RGBA", (W * SCALE, H * SCALE), (0, 0, 0, 0))
        for (x, y), c in self.px.items():
            im.paste(c, (x * SCALE, y * SCALE, (x + 1) * SCALE, (y + 1) * SCALE))
        path.parent.mkdir(parents=True, exist_ok=True)
        im.save(path, optimize=True)


def rect(x0, y0, x1, y1):
    return [(x, y) for y in range(y0, y1 + 1) for x in range(x0, x1 + 1)]


# ---------------------------------------------------------------------------
# 各圖層（座標都是輸出畫布的格子）
# ---------------------------------------------------------------------------
def carriage_top(level):
    return CARRIAGE_TOP[level] + FORK_DY


GROUND = 26 + FORK_DY  # 最下面一列（輪子底）


def body(fork_low):
    layer = Layer()
    # 車身：第 0~19 欄全部；門架：第 20 欄 16~22 列 + 頂蓋 (21,16)
    cells = [(x, y) for y in range(28) for x in range(20)]
    cells += [(20, y) for y in range(16, 23)] + [(21, 16)]
    layer.copy_from(fork_low, cells, FORK_DY)
    return layer


def front(fork_low):
    layer = Layer()
    layer.copy_from(fork_low, rect(20, 23, 22, 26), FORK_DY)
    return layer


def tine_rows(level, tilt):
    """回傳牙叉每一欄的 (x, 上緣列)；tilt = 叉尖往上抬幾格"""
    top = carriage_top(level) + 2
    n = TINE_X1 - TINE_X0 + 1
    return [(x, top - (i * (tilt + 1)) // n) for i, x in enumerate(range(TINE_X0, TINE_X1 + 1))]


def fork(level, tilt, pal):
    layer = Layer()
    t = carriage_top(level)
    # 台車：3 欄寬、6 列高，頂端一列較亮，超過地面就裁掉（前輪會蓋住下半）
    for y in range(t, min(t + 6, GROUND + 1)):
        for x in range(20, 23):
            layer.set(x, y, pal["steel"] if y == t else pal["out"])
    for x, y in tine_rows(level, tilt):
        layer.set(x, y, pal["steel"])
        layer.set(x, y + 1, pal["out"])
    return layer


def is_yellow(c):
    return c[0] > 180 and c[1] > 140 and c[2] < 90


PALLET_X0, PALLET_X1 = 25, 33  # 貨物下的棧板：第 25~33 欄
PALLET_BLOCKS = (25, 26, 29, 32, 33)  # 棧板墊塊，中間的空隙是牙叉插進去的叉孔


def clamp(level, clamp_grid, pal):
    """夾具門架 + 夾臂 + 貨箱 + 棧板：從原 clamp 圖抽出第 23 欄以後、牙叉以上的部分，再跟著台車高度上下移。
    夾臂改成灰黑色；貨箱和夾臂往上一格，空出來的那列放黃色棧板（墊塊壓在牙叉上，看起來是叉進叉孔）"""
    layer = Layer()
    dy = CLAMP_DY + carriage_top(level) - carriage_top(CLAMP_SRC_LEVEL)
    # 門架兩根直柱（夾臂原本經過的那幾列也補上）
    for y in range(1, 24):
        layer.set(23, y + dy, pal["steel"])
        layer.set(24, y + dy, pal["out"])
    for y in range(24):
        for x in range(23, 35):
            c = clamp_grid[y][x]
            if c is None:
                continue
            if is_yellow(c):
                c = pal["steel"] if c[:3] == pal["yellow"] else pal["out"]
            elif x in (23, 24):
                continue
            layer.set(x, y - 1 + dy, c)
    for x in range(PALLET_X0, PALLET_X1 + 1):
        layer.set(x, 23 + dy, pal["yellow"])
    for x in PALLET_BLOCKS:
        layer.set(x, 24 + dy, pal["yellow_d"])
        layer.set(x, 25 + dy, pal["yellow_d"])
    return layer


def beam_line(layer, x0, y0, x1, y1, color, dashed=True):
    steps = max(abs(x1 - x0), abs(y1 - y0))
    for i in range(steps + 1):
        if dashed and i % 2:
            continue
        x = round(x0 + (x1 - x0) * i / steps)
        y = round(y0 + (y1 - y0) * i / steps)
        layer.set(x, y, color)


def camera(layer, level, pal):
    """台車前緣的小鏡頭（光束起點）"""
    y = carriage_top(level) + 1
    layer.set(23, y, pal["beam"])
    layer.set(23, y - 1, pal["out"])
    return 24, y


def pallet(level, frame, pal):
    layer = Layer()
    # 地上的棧板：上板一列 + 三個墊塊，叉孔留空
    y_top = GROUND - 2
    for x in range(26, 39):
        layer.set(x, y_top, pal["wood_l"])
    for bx in (26, 31, 37):
        for x in (bx, bx + 1):
            layer.set(x, y_top + 1, pal["wood"])
            layer.set(x, y_top + 2, pal["wood_d"])
    sx, sy = camera(layer, level, pal)
    # 光束掃過棧板正面：上板 → 叉孔 → 墊塊
    target_y = [y_top, y_top + 1, y_top + 2][frame]
    beam_line(layer, sx, sy, 26, target_y, pal["beam"])
    layer.set(26, target_y, pal["white"])
    return layer


def shelf(level, frame, pal):
    layer = Layer()
    # 右側貨架：直柱 2 欄 + 兩層橫梁
    for y in range(6, GROUND + 1):
        layer.set(38, y, pal["rack"])
        layer.set(39, y, pal["rack"])
    for by in (12, 24):
        for x in range(34, 38):
            layer.set(x, by, pal["rack_beam"])
            layer.set(x, by + 1, pal["rack_beam"])
    sx, sy = camera(layer, level, pal)
    # 光束上下掃描貨架橫梁
    target_y = [12, 18, 24][frame]
    beam_line(layer, sx, sy, 37, target_y, pal["beam"])
    layer.set(37, target_y, pal["white"])
    return layer


def baffle(level, frame, pal):
    layer = Layer()
    # 牙叉上方的擋板（黃黑相間），沿著牙叉前後滑動做校正
    top = carriage_top(level) + 2
    x = TINE_X0 + 1 + [0, 2, 4, 2][frame]
    for i, y in enumerate(range(top - 4, top)):
        c = pal["yellow"] if i % 2 == 0 else pal["out"]
        layer.set(x, y, c)
        layer.set(x + 1, y, pal["yellow_d"] if i % 2 == 0 else pal["out"])
    return layer


BOLT = [
    "..XX",
    ".XX.",
    "XXXX",
    ".XX.",
    "XX..",
    "X...",
]


def charge(frame, pal):
    layer = Layer()
    # 駕駛座上方的閃電（frame 1 = 暗下來，看起來在閃）
    fill = pal["yellow"] if frame == 0 else pal["yellow_d"]
    x0, y0 = 5, 15
    for dy, row in enumerate(BOLT):
        for dx, ch in enumerate(row):
            if ch == "X":
                layer.set(x0 + dx, y0 + dy, fill)
    if frame == 0:
        for x, y in [(x0 - 1, y0 + 1), (x0 + 4, y0 + 4), (x0 + 5, y0)]:
            layer.set(x, y, pal["white"])
    return layer


# ---------------------------------------------------------------------------
def main():
    count = 0
    for theme in ("light", "dark"):
        pal = PALETTE[theme]
        out = OUT / theme
        fork_low = read_grid(SRC / "forkAction" / f"kenmec_forklift_icon_{theme}_nocargo_frame1_lowest.png")
        clamp_frames = [
            read_grid(p) for p in sorted((SRC / "clamp").glob(f"kenmec_forklift_icon_{theme}_clamp6_frame*.png"))
        ]
        assert len(clamp_frames) == 6, "src/assets/clamp 應該有 6 張圖"

        layers = {"body": body(fork_low), "front": front(fork_low)}
        for lv in range(4):
            for tilt in range(3):
                layers[f"fork_h{lv}_t{tilt}"] = fork(lv, tilt, pal)
            for c, grid in enumerate(clamp_frames):
                layers[f"clamp_h{lv}_c{c}"] = clamp(lv, grid, pal)
            for f in range(3):
                layers[f"pallet_h{lv}_{f}"] = pallet(lv, f, pal)
                layers[f"shelf_h{lv}_{f}"] = shelf(lv, f, pal)
            for f in range(4):
                layers[f"baffle_h{lv}_{f}"] = baffle(lv, f, pal)
        for f in range(2):
            layers[f"charge_{f}"] = charge(f, pal)

        for name, layer in layers.items():
            layer.save(out / f"{name}.png")
        count += len(layers)
    print(f"產生 {count} 張圖 → {OUT.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
