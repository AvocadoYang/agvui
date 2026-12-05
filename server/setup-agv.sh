#!/usr/bin/env bash
# AGV（Ubuntu 20.04）一鍵部署 agvui：
#   1. 安裝系統套件（ffmpeg、x11-utils、python3-venv…）
#   2. 建 Python venv、安裝 requirement.txt、用 PyInstaller 打包 agvui-server
#   3. 部署前端 dist/ 到 /var/kenmec/agvui
#   4. 建立 /etc/default/agvui-server 設定檔（qmm results 路徑、X 授權）
#   5. 安裝 systemd 服務（呼叫 install-service.sh）
#
# 用法（在 AGV 上、專案根目錄的 server/ 底下執行）：
#   sudo ./setup-agv.sh [--user <桌面帳號>] [--qmm-results <qmm results 資料夾>] [--virtual-display] [--skip-service]
#
#   --user          服務帳號，要是登入桌面、跑 qmm 的帳號（預設：執行 sudo 的人）
#   --qmm-results   qmm 的 results 資料夾（預設：自動在該帳號家目錄底下找）
#   --virtual-display
#                   qmm 改開在虛擬螢幕 :99（Xvfb）：RealSense 視窗不會出現在實體螢幕上，
#                   等於永遠最小化，但 /vision 仍看得到畫面。之後 qmm 要用
#                   run-qmm-virtual.sh <qmm main 資料夾> 啟動
#   --skip-service  只裝套件和打包，不部署前端、不裝 systemd 服務
#
# 前端要先在開發機 build 好（AGV 上的 Node 版本太舊，不在這裡 build）：
#   開發機：yarn build，再把整個專案（含 dist/）複製到 AGV
#
# 可以重複執行：已裝好的會略過；已存在的 /etc/default/agvui-server 不會被覆蓋
set -euo pipefail

cd "$(dirname "$0")"
SERVER_DIR=$(pwd)
PROJECT_DIR=$(dirname "$SERVER_DIR")
WEB_ROOT=/var/kenmec/agvui
ENV_FILE=/etc/default/agvui-server

RUN_USER=${SUDO_USER:-}
QMM_RESULTS=""
SKIP_SERVICE=0
VIRTUAL_DISPLAY=0
VDISPLAY=:99

while [[ $# -gt 0 ]]; do
  case $1 in
    --user) RUN_USER=$2; shift 2 ;;
    --qmm-results) QMM_RESULTS=$2; shift 2 ;;
    --skip-service) SKIP_SERVICE=1; shift ;;
    --virtual-display) VIRTUAL_DISPLAY=1; shift ;;
    -h | --help) sed -n '2,25p' "$0"; exit 0 ;;
    *) echo "未知參數：$1（--help 看用法）" >&2; exit 1 ;;
  esac
done

step() { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m警告：%s\033[0m\n' "$*" >&2; }
die() { printf '\033[1;31m錯誤：%s\033[0m\n' "$*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "請用 sudo 執行：sudo $0"
[[ -n $RUN_USER && $RUN_USER != root ]] || die "請指定服務帳號：sudo $0 --user <桌面帳號>"
id "$RUN_USER" >/dev/null 2>&1 || die "帳號 $RUN_USER 不存在"
RUN_HOME=$(getent passwd "$RUN_USER" | cut -d: -f6)
RUN_UID=$(id -u "$RUN_USER")

# 以服務帳號身分執行（venv、打包產物不要變成 root 的檔案）
as_user() { sudo -u "$RUN_USER" -H "$@"; }

if [[ -r /etc/os-release ]]; then
  . /etc/os-release
  [[ ${VERSION_ID:-} == "20.04" ]] || warn "這支腳本是為 Ubuntu 20.04 寫的，目前是 ${PRETTY_NAME:-未知}"
fi

# ---------------------------------------------------------------------------
step "1/5 安裝系統套件"
# ffmpeg     ：擷取 qmm 的「RealSense Live Feed」視窗（不碰相機）
# x11-utils  ：xwininfo，用來找視窗位置
# python3-venv / python3-dev / binutils：建 venv、PyInstaller 打包
APT_PKGS=(ffmpeg x11-utils python3 python3-venv python3-dev binutils curl)
# xvfb：虛擬螢幕（--virtual-display）
[[ $VIRTUAL_DISPLAY -eq 1 ]] && APT_PKGS+=(xvfb)
missing=()
for p in "${APT_PKGS[@]}"; do
  dpkg -s "$p" >/dev/null 2>&1 || missing+=("$p")
done
if [[ ${#missing[@]} -gt 0 ]]; then
  echo "要安裝：${missing[*]}"
  apt-get update
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "${missing[@]}"
else
  echo "都已安裝"
fi
ffmpeg -hide_banner -version | head -1
if ffmpeg -hide_banner -h demuxer=x11grab 2>/dev/null | grep -q window_id; then
  echo "ffmpeg 支援視窗擷取（window_id）"
else
  echo "ffmpeg 不支援 window_id，會改用螢幕區域擷取（qmm 視窗不要被其他視窗擋住）"
fi

# ---------------------------------------------------------------------------
step "2/5 建立 Python 環境並打包 agvui-server"
as_user python3 -m venv "$SERVER_DIR/.venv"
# 20.04 內建的 pip 20.0 不認得新版 wheel 的平台標籤，會改成從原始碼編譯而失敗，先升級
as_user "$SERVER_DIR/.venv/bin/python" -m pip install --upgrade pip
as_user "$SERVER_DIR/.venv/bin/pip" install -r "$SERVER_DIR/requirement.txt"
as_user bash -c "cd '$SERVER_DIR' && .venv/bin/pyinstaller --onefile --name agvui-server --clean -y server.py"
[[ -x $SERVER_DIR/dist/agvui-server ]] || die "打包失敗，找不到 $SERVER_DIR/dist/agvui-server"
echo "打包完成：$SERVER_DIR/dist/agvui-server"

if [[ $SKIP_SERVICE -eq 1 ]]; then
  step "完成（--skip-service：略過前端部署與服務安裝）"
  exit 0
fi

# ---------------------------------------------------------------------------
step "3/5 部署前端到 $WEB_ROOT"
if [[ -f $PROJECT_DIR/dist/index.html ]]; then
  mkdir -p "$WEB_ROOT"
  # 先刪舊檔再複製，避免舊版 hash 檔案越積越多
  find "$WEB_ROOT" -mindepth 1 -delete
  cp -a "$PROJECT_DIR/dist/." "$WEB_ROOT/"
  chmod -R a+rX "$WEB_ROOT"
  echo "已部署 $(find "$WEB_ROOT" -type f | wc -l) 個檔案"
else
  warn "找不到 $PROJECT_DIR/dist/index.html，略過前端部署"
  warn "請在開發機執行 yarn build，把 dist/ 複製到 $WEB_ROOT（或放到 $PROJECT_DIR/dist 後重跑這支腳本）"
fi

# ---------------------------------------------------------------------------
step "4/5 設定 $ENV_FILE"
if [[ -f $ENV_FILE && -z $QMM_RESULTS ]]; then
  echo "已存在，不覆蓋（要改請直接編輯 $ENV_FILE）"
  if [[ $VIRTUAL_DISPLAY -eq 1 ]]; then
    # 只改顯示相關的兩行，其他設定保留
    sed -i -e "s#^VISION_DISPLAY=.*#VISION_DISPLAY=$VDISPLAY#" \
      -e "s|^XAUTHORITY=|# 虛擬螢幕不需要授權檔：XAUTHORITY=|" "$ENV_FILE"
    echo "已將 VISION_DISPLAY 改為 $VDISPLAY（虛擬螢幕）"
  fi
else
  # 最準的方式：qmm 正在跑的話，直接讀它的程序資訊
  #   - results 在它的工作目錄底下（qmm 用相對路徑 results/ 存檔）
  #   - DISPLAY / XAUTHORITY 就是它開視窗用的（Jetson 的 gdm3 不一定是 :0）
  QMM_DISPLAY="" QMM_XAUTH=""
  for pid in $(pgrep -x main || true); do
    exe=$(readlink -f "/proc/$pid/exe" 2>/dev/null || true)
    # qmm 是 PyInstaller 打包的 main，旁邊會有 _internal/
    [[ -n $exe && -d $(dirname "$exe")/_internal ]] || continue
    echo "偵測到執行中的 qmm（pid $pid）：$exe"
    if [[ -z $QMM_RESULTS ]]; then
      QMM_RESULTS="$(readlink -f "/proc/$pid/cwd")/results"
    fi
    QMM_DISPLAY=$(tr '\0' '\n' < "/proc/$pid/environ" | sed -n 's/^DISPLAY=//p' | head -1)
    QMM_XAUTH=$(tr '\0' '\n' < "/proc/$pid/environ" | sed -n 's/^XAUTHORITY=//p' | head -1)
    break
  done
  [[ -n $QMM_DISPLAY ]] || echo "qmm 沒在執行，改用預設值推測（建議先開 qmm 再跑這支腳本，偵測最準）"

  # qmm results 資料夾：還是沒有就在家目錄底下找 */main/results（qmm 執行檔旁邊）
  if [[ -z $QMM_RESULTS ]]; then
    QMM_RESULTS=$(find "$RUN_HOME" -maxdepth 5 -type d -path '*/main/results' 2>/dev/null \
      | while read -r d; do [[ -f $(dirname "$d")/main ]] && echo "$d"; done | head -1 || true)
  fi
  if [[ -n $QMM_RESULTS ]]; then
    QMM_RESULTS=$(realpath -m "$QMM_RESULTS")
    [[ -d $QMM_RESULTS ]] || warn "$QMM_RESULTS 目前不存在（qmm 第一次辨識後才會建立）"
    echo "qmm results：$QMM_RESULTS"
  else
    QMM_RESULTS="$RUN_HOME/qmm_v1.5.2/main/results"
    warn "找不到 qmm 的 results 資料夾，先填 $QMM_RESULTS，請之後修改 $ENV_FILE"
  fi

  # X 授權檔：GDM（Ubuntu/Jetson 預設）在 /run/user/<uid>/gdm/Xauthority，其他在 ~/.Xauthority
  if [[ $VIRTUAL_DISPLAY -eq 1 ]]; then
    # 虛擬螢幕（Xvfb）只開本機 socket、不需要授權檔
    DISP=$VDISPLAY
    XAUTH_LINE="# 虛擬螢幕不需要授權檔：XAUTHORITY="
    echo "DISPLAY：$DISP（虛擬螢幕）"
  else
    XAUTH=${QMM_XAUTH:-/run/user/$RUN_UID/gdm/Xauthority}
    if [[ ! -f $XAUTH && -f $RUN_HOME/.Xauthority ]]; then
      XAUTH="$RUN_HOME/.Xauthority"
    fi
    [[ -f $XAUTH ]] || warn "找不到 X 授權檔（$RUN_USER 還沒登入桌面？）先填 $XAUTH"
    DISP=${QMM_DISPLAY:-:0}
    XAUTH_LINE="XAUTHORITY=$XAUTH"
    echo "DISPLAY：$DISP　XAUTHORITY：$XAUTH"
  fi

  sed -e "s#^QMM_RESULTS_DIR=.*#QMM_RESULTS_DIR=$QMM_RESULTS#" \
    -e "s|^XAUTHORITY=.*|$XAUTH_LINE|" \
    -e "s#^VISION_DISPLAY=.*#VISION_DISPLAY=$DISP#" \
    "$SERVER_DIR/agvui-server.env" > "$ENV_FILE"
  chmod 644 "$ENV_FILE"
  echo "已寫入 $ENV_FILE"
fi

# ---------------------------------------------------------------------------
step "5/5 安裝 systemd 服務"
if [[ $VIRTUAL_DISPLAY -eq 1 ]]; then
  sed "s/__USER__/$RUN_USER/" "$SERVER_DIR/agvui-xvfb.service" > /etc/systemd/system/agvui-xvfb.service
  chmod 644 /etc/systemd/system/agvui-xvfb.service
  install -m 755 "$SERVER_DIR/run-qmm-virtual.sh" /usr/local/bin/run-qmm-virtual.sh
  systemctl daemon-reload
  systemctl enable agvui-xvfb.service
  systemctl restart agvui-xvfb.service
  echo "虛擬螢幕 $VDISPLAY 已啟動（agvui-xvfb.service），qmm 啟動指令：run-qmm-virtual.sh <qmm main 資料夾>"
fi
AGVUI_USER=$RUN_USER "$SERVER_DIR/install-service.sh"

# 檢查服務是否真的起來了
sleep 2
if curl -fsS -o /dev/null http://127.0.0.1:8064/api/vision/status; then
  echo
  curl -fsS http://127.0.0.1:8064/api/vision/status | python3 -c '
import json, sys
s = json.load(sys.stdin)
print("影像辨識狀態：")
print("  qmm 視窗：", "找到" if s["window"] else "找不到（qmm 有開嗎？開在 " + s["display"] + " 上嗎？）")
print("  results ：", s["results"]["dir"], "OK" if s["results"]["available"] else "讀不到")
'
else
  warn "服務沒有回應，請看 log：journalctl -u agvui-server -n 50"
fi

step "完成：http://<AGV IP>:8064/vision"
if [[ $VIRTUAL_DISPLAY -eq 1 ]]; then
  [[ -n $QMM_RESULTS ]] || QMM_RESULTS=$(sed -n 's/^QMM_RESULTS_DIR=//p' "$ENV_FILE" | tr -d '"')
  echo "接下來把 qmm 的啟動方式改成（原本的視窗要先關掉）："
  echo "  run-qmm-virtual.sh ${QMM_RESULTS:+$(dirname "$QMM_RESULTS")}"
fi
