#!/usr/bin/env bash
# 安裝 agvui-server 開機自動啟動（systemd）
# 用法：sudo ./install-service.sh
set -euo pipefail

cd "$(dirname "$0")"

BIN=dist/agvui-server
SERVICE=agvui-server.service

if [[ $EUID -ne 0 ]]; then
  echo "請用 sudo 執行：sudo $0" >&2
  exit 1
fi

if [[ ! -x $BIN ]]; then
  echo "找不到 $BIN，請先打包：.venv/bin/pyinstaller --onefile --name agvui-server --clean -y server.py" >&2
  exit 1
fi

if [[ ! -f /var/kenmec/agvui/index.html ]]; then
  echo "警告：/var/kenmec/agvui/index.html 不存在，服務會一直重啟直到前端部署完成" >&2
fi

# 服務用哪個帳號跑：預設是執行 sudo 的人（要是登入桌面、跑 qmm 的那個帳號）
RUN_USER=${AGVUI_USER:-${SUDO_USER:-}}
if [[ -z $RUN_USER || $RUN_USER == root ]]; then
  echo "請指定服務帳號：sudo AGVUI_USER=<桌面使用者> $0" >&2
  exit 1
fi
id "$RUN_USER" >/dev/null

# 影像辨識頁面需要的工具（只擷取螢幕畫面，不碰相機）
for cmd in ffmpeg xwininfo; do
  command -v "$cmd" >/dev/null || echo "警告：找不到 $cmd，影像辨識頁面的即時影像無法使用（sudo apt install ffmpeg x11-utils）" >&2
done

install -m 755 "$BIN" /usr/local/bin/agvui-server
sed "s/__USER__/$RUN_USER/" "$SERVICE" > /etc/systemd/system/$SERVICE
chmod 644 /etc/systemd/system/$SERVICE

if [[ ! -f /etc/default/agvui-server ]]; then
  uid=$(id -u "$RUN_USER")
  sed "s#/run/user/1000/#/run/user/$uid/#" agvui-server.env > /etc/default/agvui-server
  echo "已建立 /etc/default/agvui-server，請確認 QMM_RESULTS_DIR、XAUTHORITY 是否正確"
fi

systemctl daemon-reload
systemctl enable "$SERVICE"
systemctl restart "$SERVICE"

systemctl --no-pager status "$SERVICE" || true
echo
echo "完成：開機會自動啟動，網址 http://<這台的 IP>:8064（服務帳號：$RUN_USER）"
