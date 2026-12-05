```bash
$  python3 -m venv .venv
$  pip install -r requirements.txt
$ .venv/bin/pyinstaller --onefile --name agvui-server --clean -y server.py
```
## 開機自動啟動（systemd，port 8064）

前端檔案放在 `/var/kenmec/agvui`（要有 `index.html`），打包完後：

```bash
$ sudo ./install-service.sh                     # 服務帳號 = 執行 sudo 的人
$ sudo AGVUI_USER=agv ./install-service.sh      # 或指定帳號（要是登入桌面、跑 qmm 的帳號）
```

腳本會把 `dist/agvui-server` 複製到 `/usr/local/bin/`、安裝 `agvui-server.service` 並設為開機啟動；
第一次安裝會建立設定檔 `/etc/default/agvui-server`（範本：`agvui-server.env`）。

## 影像辨識頁面（/vision）

讀取棧板辨識程式（qmm）的即時畫面與辨識結果，**不會連線或操作相機**：

- 即時影像：用 `ffmpeg` 的 x11grab 擷取 qmm 開在桌面上的「RealSense Live Feed」視窗，轉成 MJPEG
  - 只在有人開著頁面時才跑 ffmpeg，沒人看 5 秒後自動關閉；以 `nice 19`、單執行緒、10 fps 執行，不搶辨識的 CPU
  - ffmpeg 5 以上用視窗擷取；舊版（Jetson 的 4.x）改用視窗座標擷取螢幕區域，此時視窗被其他視窗擋住會拍到擋住的畫面
  - qmm 視窗最小化時無法擷取（X11 不會繪製最小化的視窗）→ 用下面的「虛擬螢幕」

### 虛擬螢幕：RealSense 視窗不要出現在實體螢幕上

讓 qmm 開在看不見的虛擬螢幕 `:99`（Xvfb）上，效果等於永遠最小化，`/vision` 仍看得到畫面，
而且視窗永遠完整可見（不會被其他視窗擋住）。相機（網路相機）與 GPU 推論不受影響。

```bash
$ sudo ./setup-agv.sh --virtual-display              # 安裝 xvfb、agvui-xvfb.service、run-qmm-virtual.sh
$ run-qmm-virtual.sh /home/agv/qmm_v1.5.2/main       # 之後改用這個啟動 qmm
```

- 視窗收不到鍵盤：切模式 / YOLO 類型 / 辨識改用 TCP 8888 的 `modify` / `type` / `detect`
- 結束 qmm：`pkill -INT -x main`
- 辨識結果：唯讀 qmm 的 `results/` 資料夾（`result.json` 與各階段 PNG）

主機需要：

```bash
$ sudo apt install ffmpeg x11-utils
```

設定在 `/etc/default/agvui-server`（改完 `sudo systemctl restart agvui-server`）：

| 變數 | 說明 |
| --- | --- |
| `QMM_RESULTS_DIR` | qmm 的 results 資料夾 |
| `VISION_DISPLAY` | qmm 視窗所在的 X display，通常是 `:0` |
| `XAUTHORITY` | 該 display 的授權檔（GDM：`/run/user/<uid>/gdm/Xauthority`） |
| `VISION_FPS` / `VISION_MAX_WIDTH` | 串流 fps 與最大寬度 |

API（其他程式也可以直接用）：

| 路徑 | 說明 |
| --- | --- |
| `GET /api/vision/stream.mjpg` | MJPEG 即時串流（`<img src>`、VLC、OpenCV 都能開） |
| `GET /api/vision/snapshot.jpg` | 目前畫面單張 JPEG |
| `GET /api/vision/status` | 視窗/擷取狀態 |
| `GET /api/vision/results?offset=0&limit=20` | 辨識結果列表（新 → 舊），含 `latest` |
| `GET /api/vision/results/{id}` | 單筆結果，含多幀累積的子資料夾影像 |
| `GET /api/vision/files/{id}/{path}` | 結果影像檔 |

手動測試：

```bash
$ QMM_RESULTS_DIR=~/qmm_v1.5.2/main/results DISPLAY=:0 python server.py -p 8064
```

前端開發時 `yarn dev` 會把 `/api` 轉給 `http://localhost:8064`（可用 `AGVUI_API=http://<AGV IP>:8064 yarn dev` 指到車上）。

常用指令：

```bash
$ systemctl status agvui-server        # 看狀態
$ journalctl -u agvui-server -f        # 看 log
$ sudo systemctl restart agvui-server  # 重啟
$ sudo systemctl disable --now agvui-server  # 停用開機啟動
```

更新版本：重新打包後再跑一次 `sudo ./install-service.sh`。
