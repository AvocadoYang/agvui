#!/usr/bin/env bash
# 在虛擬螢幕 :99 上啟動 qmm（棧板辨識程式）
#   - 「RealSense Live Feed」視窗不會出現在實體螢幕上
#   - 要看畫面請開 agvui 的 /vision 頁面
#   - 視窗收不到鍵盤：切模式/YOLO 類型/辨識請用 TCP 8888 的 modify / type / detect
#   - 結束 qmm：pkill -INT -x main（等同在視窗按 Ctrl+C）
#
# 用法：run-qmm-virtual.sh <qmm 的 main 資料夾>
#   例：run-qmm-virtual.sh /home/agv/qmm_v1.5.2/main
# 虛擬螢幕由 agvui-xvfb.service 提供（setup-agv.sh --virtual-display 會安裝）
set -euo pipefail

QMM_DIR=${1:?用法：$0 <qmm 的 main 資料夾>}
DISPLAY_NUM=${QMM_DISPLAY:-:99}

[[ -x $QMM_DIR/main ]] || { echo "找不到 $QMM_DIR/main" >&2; exit 1; }

# 等虛擬螢幕就緒（開機時 Xvfb 可能比這支腳本晚起來）
for _ in $(seq 1 30); do
  xdpyinfo -display "$DISPLAY_NUM" >/dev/null 2>&1 && break
  sleep 1
done
if ! xdpyinfo -display "$DISPLAY_NUM" >/dev/null 2>&1; then
  echo "虛擬螢幕 $DISPLAY_NUM 沒有起來，請檢查：systemctl status agvui-xvfb" >&2
  exit 1
fi

# qmm 用相對路徑讀 config/、models/，寫 results/，所以要在它的資料夾執行
cd "$QMM_DIR"
unset XAUTHORITY
exec env DISPLAY="$DISPLAY_NUM" ./main
