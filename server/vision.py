"""影像辨識頁面的後端 API（掛在 /api/vision）

安全原則：這個模組「絕對不碰相機」
  - 即時影像：用 ffmpeg x11grab 擷取棧板辨識程式（qmm）開在螢幕上的
    「RealSense Live Feed」視窗畫面，不開相機、不連 qmm 的 TCP 8888
  - 辨識結果：只「唯讀」qmm 的 results/ 資料夾
  - ffmpeg 只在有人觀看時啟動，沒人看 IDLE_TIMEOUT 秒後自動關閉；
    並以最低 CPU 優先權（nice 19）、單執行緒、低 fps 執行，避免搶到辨識的資源

設定（環境變數，或 server.py 的命令列參數）：
  QMM_RESULTS_DIR     qmm 的 results 資料夾（例：/home/agv/qmm_v1.5.2/main/results）
  VISION_DISPLAY      qmm 視窗所在的 X display（預設 $DISPLAY，沒有就 :0）
  VISION_WINDOW_TITLE 要擷取的視窗標題（預設 RealSense Live Feed）
  VISION_FPS          串流 fps（預設 10）
  VISION_MAX_WIDTH    串流最大寬度，超過會等比縮小（預設 960）

注意：Python 3.8 相容（Jetson 上的環境），不要用 3.9+ 語法
"""

import asyncio
import json
import os
import re
import shutil
import subprocess
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import FileResponse, Response, StreamingResponse

IMAGE_SUFFIXES = {".png", ".jpg", ".jpeg"}
BOUNDARY = "frame"


class Settings:
    def __init__(self) -> None:
        results = os.environ.get("QMM_RESULTS_DIR", "").strip()
        self.results_dir = Path(results).resolve() if results else None  # type: Optional[Path]
        self.display = os.environ.get("VISION_DISPLAY") or os.environ.get("DISPLAY") or ":0"
        self.window_title = os.environ.get("VISION_WINDOW_TITLE", "RealSense Live Feed")
        self.fps = max(1, min(30, int(os.environ.get("VISION_FPS", "10"))))
        self.max_width = max(160, int(os.environ.get("VISION_MAX_WIDTH", "960")))
        # 沒人看多久後關掉 ffmpeg（秒）
        self.idle_timeout = 5.0


settings = Settings()


def configure(
    results_dir: Optional[str] = None,
    display: Optional[str] = None,
    fps: Optional[int] = None,
    max_width: Optional[int] = None,
) -> None:
    """給 server.py 用命令列參數覆蓋環境變數"""
    if results_dir:
        settings.results_dir = Path(results_dir).resolve()
    if display:
        settings.display = display
    if fps:
        settings.fps = max(1, min(30, fps))
    if max_width:
        settings.max_width = max(160, max_width)


# ---------------------------------------------------------------------------
# 找視窗（xwininfo，x11-utils 套件）
# ---------------------------------------------------------------------------


class WindowInfo:
    def __init__(self, wid: int, x: int, y: int, width: int, height: int, viewable: bool) -> None:
        self.wid = wid
        self.x = x
        self.y = y
        self.width = width
        self.height = height
        self.viewable = viewable

    def geometry(self) -> Tuple[int, int, int, int]:
        return (self.x, self.y, self.width, self.height)


def _xwininfo(args: List[str]) -> Optional[str]:
    env = dict(os.environ, DISPLAY=settings.display)
    try:
        out = subprocess.run(
            ["xwininfo"] + args, env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=3
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if out.returncode != 0:
        return None
    return out.stdout.decode("utf-8", "replace")


def _field(text: str, name: str) -> Optional[int]:
    m = re.search(r"^\s*" + re.escape(name) + r":\s*(-?\d+)", text, re.MULTILINE)
    return int(m.group(1)) if m else None


def find_window() -> Optional[WindowInfo]:
    text = _xwininfo(["-name", settings.window_title])
    if not text:
        return None
    m = re.search(r"Window id:\s*(0x[0-9a-fA-F]+)", text)
    x = _field(text, "Absolute upper-left X")
    y = _field(text, "Absolute upper-left Y")
    w = _field(text, "Width")
    h = _field(text, "Height")
    if not m or None in (x, y, w, h):
        return None
    viewable = "IsViewable" in text
    return WindowInfo(int(m.group(1), 16), x, y, w, h, viewable)  # type: ignore[arg-type]


def root_size() -> Optional[Tuple[int, int]]:
    text = _xwininfo(["-root"])
    if not text:
        return None
    w, h = _field(text, "Width"), _field(text, "Height")
    return (w, h) if w and h else None


# ---------------------------------------------------------------------------
# ffmpeg 擷取（全部觀看者共用同一個 ffmpeg）
# ---------------------------------------------------------------------------

_window_id_supported = None  # type: Optional[bool]


def ffmpeg_path() -> Optional[str]:
    return shutil.which("ffmpeg")


def window_id_supported() -> bool:
    """ffmpeg 5.x 以上的 x11grab 才有 -window_id；Jetson 的 ffmpeg 4.x 沒有，改用螢幕區域擷取"""
    global _window_id_supported
    if _window_id_supported is None:
        exe = ffmpeg_path()
        ok = False
        if exe:
            try:
                out = subprocess.run(
                    [exe, "-hide_banner", "-h", "demuxer=x11grab"],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    timeout=5,
                )
                ok = b"window_id" in out.stdout
            except (OSError, subprocess.TimeoutExpired):
                ok = False
        _window_id_supported = ok
    return _window_id_supported


class ScreenCapture:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._thread = None  # type: Optional[threading.Thread]
        self._proc = None  # type: Optional[subprocess.Popen]
        self.viewers = 0
        self.last_access = 0.0
        self.frame = None  # type: Optional[bytes]
        self.frame_seq = 0
        self.frame_time = 0.0
        self.mode = None  # type: Optional[str]  # "window" | "region"
        self.window = None  # type: Optional[WindowInfo]
        self.last_error = None  # type: Optional[str]
        self._fps_count = 0
        self._fps_since = time.monotonic()
        self.measured_fps = 0.0

    # ---- 觀看者管理 ----

    def acquire(self) -> None:
        with self._lock:
            self.viewers += 1
            self.last_access = time.monotonic()
            self._ensure_running()

    def release(self) -> None:
        with self._lock:
            self.viewers = max(0, self.viewers - 1)
            self.last_access = time.monotonic()

    def touch(self) -> None:
        """單張截圖也算一次存取，讓 ffmpeg 多跑一下"""
        with self._lock:
            self.last_access = time.monotonic()
            self._ensure_running()

    def running(self) -> bool:
        return self._thread is not None and self._thread.is_alive()

    def _ensure_running(self) -> None:
        if not self.running():
            self._thread = threading.Thread(target=self._supervise, name="vision-capture", daemon=True)
            self._thread.start()

    def _idle(self) -> bool:
        with self._lock:
            return self.viewers == 0 and time.monotonic() - self.last_access > settings.idle_timeout

    # ---- 主迴圈：找視窗 → 跑 ffmpeg → 視窗變動或消失就重來 ----

    def _supervise(self) -> None:
        try:
            while not self._idle():
                if not ffmpeg_path():
                    self.last_error = "ffmpeg not installed"
                    time.sleep(2)
                    continue
                win = find_window()
                self.window = win
                if win is None:
                    self.last_error = "window not found"
                    time.sleep(2)
                    continue
                if not win.viewable or win.width < 2 or win.height < 2:
                    self.last_error = "window not viewable (minimized?)"
                    time.sleep(2)
                    continue
                self._run_ffmpeg(win)
                if not self._idle():
                    time.sleep(1)  # ffmpeg 結束（視窗移動、關閉…）稍等再重來
        finally:
            self._stop_proc()
            self.measured_fps = 0.0

    def _build_cmd(self, win: WindowInfo) -> Optional[List[str]]:
        exe = ffmpeg_path()
        if not exe:
            return None
        common_in = ["-f", "x11grab", "-draw_mouse", "0", "-framerate", str(settings.fps)]
        if window_id_supported():
            self.mode = "window"
            inp = common_in + ["-window_id", str(win.wid), "-i", settings.display]
        else:
            # 舊版 ffmpeg：依視窗座標擷取螢幕區域（視窗被擋住時會拍到擋住它的東西）
            self.mode = "region"
            x, y, w, h = win.x, win.y, win.width, win.height
            root = root_size()
            if root:
                x, y = max(0, x), max(0, y)
                w, h = min(w, root[0] - x), min(h, root[1] - y)
            if w < 2 or h < 2:
                self.last_error = "window is off screen"
                return None
            inp = common_in + ["-video_size", "%dx%d" % (w, h), "-i", "%s+%d,%d" % (settings.display, x, y)]
        vf = "scale='min(%d,iw)':-2,format=yuvj420p" % settings.max_width
        cmd = [exe, "-hide_banner", "-nostats", "-loglevel", "error", "-threads", "1"]
        cmd += inp
        cmd += ["-an", "-vf", vf, "-c:v", "mjpeg", "-q:v", "6", "-f", "mjpeg", "pipe:1"]
        if shutil.which("nice"):
            cmd = ["nice", "-n", "19"] + cmd
        return cmd

    def _run_ffmpeg(self, win: WindowInfo) -> None:
        cmd = self._build_cmd(win)
        if not cmd:
            time.sleep(2)
            return
        env = dict(os.environ, DISPLAY=settings.display)
        try:
            proc = subprocess.Popen(
                cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env
            )
        except OSError as e:
            self.last_error = "ffmpeg start failed: %s" % e
            return
        self._proc = proc
        self._fps_count = 0
        self._fps_since = time.monotonic()
        geom = win.geometry()
        next_check = time.monotonic() + 2
        buf = b""
        assert proc.stdout is not None
        while True:
            chunk = proc.stdout.read1(65536) if hasattr(proc.stdout, "read1") else proc.stdout.read(4096)  # type: ignore[attr-defined]
            if not chunk:
                break
            buf += chunk
            # 從 ffmpeg 的 mjpeg 輸出切出一張張 JPEG（SOI 0xFFD8 ~ EOI 0xFFD9）
            while True:
                start = buf.find(b"\xff\xd8")
                if start < 0:
                    buf = b""
                    break
                end = buf.find(b"\xff\xd9", start + 2)
                if end < 0:
                    buf = buf[start:]
                    break
                self._publish(buf[start : end + 2])
                buf = buf[end + 2 :]
            if len(buf) > 8 * 1024 * 1024:  # 保險：異常資料不要無限累積
                buf = b""
            now = time.monotonic()
            if now >= next_check:
                next_check = now + 2
                if self._idle():
                    break
                cur = find_window()
                # 視窗移動/縮放/關閉 → 重開 ffmpeg 用新的位置
                if cur is None or cur.geometry() != geom or not cur.viewable:
                    break
        self._stop_proc()
        err = b""
        if proc.stderr is not None:
            try:
                err = proc.stderr.read() or b""
            except (OSError, ValueError):
                pass
        msg = err.decode("utf-8", "replace").strip().splitlines()
        if msg:
            self.last_error = msg[-1][:300]

    def _publish(self, jpeg: bytes) -> None:
        self.frame = jpeg
        self.frame_seq += 1
        self.frame_time = time.time()
        self.last_error = None
        self._fps_count += 1
        now = time.monotonic()
        if now - self._fps_since >= 2:
            self.measured_fps = round(self._fps_count / (now - self._fps_since), 1)
            self._fps_count = 0
            self._fps_since = now

    def _stop_proc(self) -> None:
        proc, self._proc = self._proc, None
        if proc and proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()


capture = ScreenCapture()


# ---------------------------------------------------------------------------
# 辨識結果（唯讀 qmm 的 results/）
# ---------------------------------------------------------------------------

_SAFE_ID = re.compile(r"^[\w.-]+$")
_TS_ID = re.compile(r"^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})")
_json_cache = {}  # type: Dict[str, Tuple[float, Any]]


def _results_dir() -> Path:
    d = settings.results_dir
    if d is None:
        raise HTTPException(status_code=503, detail="QMM_RESULTS_DIR is not configured")
    if not d.is_dir():
        raise HTTPException(status_code=503, detail="results directory not found: %s" % d)
    return d


def _result_dir(result_id: str) -> Path:
    if not _SAFE_ID.match(result_id) or result_id in (".", ".."):
        raise HTTPException(status_code=404)
    d = _results_dir() / result_id
    if not d.is_dir():
        raise HTTPException(status_code=404)
    return d


def _id_to_iso(result_id: str) -> Optional[str]:
    m = _TS_ID.match(result_id)
    if not m:
        return None
    y, mo, d, h, mi, s = m.groups()
    return "%s-%s-%sT%s:%s:%s" % (y, mo, d, h, mi, s)


def _read_json(path: Path) -> Optional[Any]:
    try:
        mtime = path.stat().st_mtime
    except OSError:
        return None
    key = str(path)
    hit = _json_cache.get(key)
    if hit and hit[0] == mtime:
        return hit[1]
    try:
        with path.open("r", encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return None  # 可能還在寫入中，下次再讀
    _json_cache[key] = (mtime, data)
    if len(_json_cache) > 2000:
        _json_cache.clear()
    return data


def _image_kind(name: str) -> str:
    n = name.lower()
    for key, kind in (
        ("pose_overlay", "pose_overlay"),
        ("mode2_result", "mode2_result"),
        ("mode3_detection", "mode3_detection"),
        ("yolo_detection", "yolo_detection"),
        ("block_centers", "block_centers"),
        ("original_depth", "depth"),
        ("original_rgb", "rgb"),
    ):
        if key in n:
            return kind
    return "other"


# 主圖優先順序
_MAIN_ORDER = ["pose_overlay", "mode2_result", "mode3_detection", "yolo_detection", "rgb"]


def _summarize(d: Path, with_details: bool) -> Dict[str, Any]:
    images = []  # type: List[Dict[str, str]]
    groups = []  # type: List[Dict[str, Any]]
    has_json = False
    try:
        entries = sorted(os.scandir(str(d)), key=lambda e: e.name)
    except OSError:
        entries = []
    for e in entries:
        if e.is_file() and Path(e.name).suffix.lower() in IMAGE_SUFFIXES:
            images.append({"path": e.name, "kind": _image_kind(e.name)})
        elif e.is_file() and e.name == "result.json":
            has_json = True
        elif with_details and e.is_dir() and _SAFE_ID.match(e.name):
            sub = []
            try:
                for se in sorted(os.scandir(e.path), key=lambda x: x.name):
                    if se.is_file() and Path(se.name).suffix.lower() in IMAGE_SUFFIXES:
                        sub.append({"path": e.name + "/" + se.name, "kind": _image_kind(se.name)})
            except OSError:
                pass
            if sub:
                groups.append({"name": e.name, "images": sub})

    kinds = {img["kind"] for img in images}
    if "mode2_result" in kinds:
        mode = "mode2"
    elif "mode3_detection" in kinds:
        mode = "mode3"
    elif "pose_overlay" in kinds or has_json:
        mode = "mode1"
    else:
        mode = "unknown"

    main = None
    for kind in _MAIN_ORDER:
        main = next((img["path"] for img in images if img["kind"] == kind), None)
        if main:
            break
    if main is None and images:
        main = images[0]["path"]

    result = _read_json(d / "result.json") if has_json else None
    item = {
        "id": d.name,
        "time": (result or {}).get("timestamp") if isinstance(result, dict) else None,
        "mode": mode,
        "mainImage": main,
        "images": images,
        "result": result,
    }  # type: Dict[str, Any]
    if not item["time"]:
        item["time"] = _id_to_iso(d.name)
    if with_details:
        item["groups"] = groups
    return item


def _list_ids() -> List[str]:
    root = _results_dir()
    try:
        ids = [e.name for e in os.scandir(str(root)) if e.is_dir() and _SAFE_ID.match(e.name)]
    except OSError:
        ids = []
    ids.sort(reverse=True)  # 資料夾名稱是時間戳，字串排序 = 時間排序（新 → 舊）
    return ids


# ---------------------------------------------------------------------------
# API
# ---------------------------------------------------------------------------

router = APIRouter(prefix="/api/vision")


@router.get("/status")
def status() -> Dict[str, Any]:
    win = find_window()
    rd = settings.results_dir
    return {
        "display": settings.display,
        "windowTitle": settings.window_title,
        "ffmpeg": bool(ffmpeg_path()),
        "xwininfo": bool(shutil.which("xwininfo")),
        "window": None
        if win is None
        else {"id": hex(win.wid), "x": win.x, "y": win.y, "width": win.width, "height": win.height, "viewable": win.viewable},
        "capture": {
            "running": capture.running(),
            "mode": capture.mode,
            "viewers": capture.viewers,
            "fps": capture.measured_fps if capture.running() else 0,
            "targetFps": settings.fps,
            "lastFrameTime": capture.frame_time or None,
            "lastError": capture.last_error,
        },
        "results": {"dir": str(rd) if rd else None, "available": bool(rd and rd.is_dir())},
    }


def _mjpeg_part(jpeg: bytes) -> bytes:
    head = "--%s\r\nContent-Type: image/jpeg\r\nContent-Length: %d\r\n\r\n" % (BOUNDARY, len(jpeg))
    return head.encode() + jpeg + b"\r\n"


@router.get("/stream.mjpg")
async def stream() -> StreamingResponse:
    """MJPEG 串流，<img src="/api/vision/stream.mjpg"> 就能直接看"""

    async def gen():  # type: ignore[no-untyped-def]
        capture.acquire()
        try:
            last_seq = -1
            last_sent = 0.0
            while True:
                seq, frame = capture.frame_seq, capture.frame
                now = time.monotonic()
                # 新畫面就送；畫面沒更新（視窗關了）時每 5 秒重送一次，讓斷線能被偵測到
                if frame is not None and (seq != last_seq or now - last_sent > 5):
                    last_seq, last_sent = seq, now
                    yield _mjpeg_part(frame)
                await asyncio.sleep(0.03)
        finally:
            capture.release()

    return StreamingResponse(
        gen(),
        media_type="multipart/x-mixed-replace; boundary=" + BOUNDARY,
        headers={"Cache-Control": "no-cache, no-store", "Pragma": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.get("/snapshot.jpg")
async def snapshot() -> Response:
    """目前畫面的單張 JPEG（給其他程式抓圖用）；ffmpeg 沒在跑時會啟動並等最多 5 秒"""
    capture.touch()
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        if capture.frame is not None and time.time() - capture.frame_time < 2:
            break
        await asyncio.sleep(0.1)
        capture.touch()
    if capture.frame is None:
        raise HTTPException(status_code=503, detail=capture.last_error or "no frame")
    return Response(capture.frame, media_type="image/jpeg", headers={"Cache-Control": "no-store"})


@router.get("/results")
def list_results(offset: int = Query(0, ge=0), limit: int = Query(20, ge=1, le=200)) -> Dict[str, Any]:
    ids = _list_ids()
    root = _results_dir()
    items = [_summarize(root / i, with_details=False) for i in ids[offset : offset + limit]]
    latest = items[0] if offset == 0 and items else (_summarize(root / ids[0], False) if ids else None)
    return {"total": len(ids), "offset": offset, "items": items, "latest": latest}


@router.get("/results/{result_id}")
def get_result(result_id: str) -> Dict[str, Any]:
    return _summarize(_result_dir(result_id), with_details=True)


@router.get("/files/{result_id}/{file_path:path}")
def get_file(result_id: str, file_path: str) -> FileResponse:
    d = _result_dir(result_id).resolve()
    f = (d / file_path).resolve()
    if d not in f.parents or not f.is_file():
        raise HTTPException(status_code=404)
    if f.suffix.lower() not in IMAGE_SUFFIXES and f.name != "result.json":
        raise HTTPException(status_code=404)
    # 辨識結果寫完就不會再改，可以快取
    return FileResponse(str(f), headers={"Cache-Control": "public, max-age=86400"})
