#!/usr/bin/env sh
# 在 ROS 的 docker 容器裡跑 mock_ros.py，本機不用裝任何 ROS 套件。
# 參數原封不動傳給 mock_ros.py：
#
#   npm run mock:ros -- --action S
#   npm run mock:ros -- --action all --step 3 --warnings 3
#   ROS_CONTAINER=my-ros sh scripts/mock-ros-docker.sh --demo
#
# Ctrl+C 結束。
set -e

CONTAINER="${ROS_CONTAINER:-ros-noetic}"
DIR="$(cd "$(dirname "$0")" && pwd)"

docker cp "$DIR/mock_ros.py" "$CONTAINER:/tmp/mock_ros.py"

# 有 TTY 才加 -t，Ctrl+C 才會傳進容器
TTY_FLAG=""
[ -t 0 ] && TTY_FLAG="-t"

exec docker exec -i $TTY_FLAG "$CONTAINER" bash -c '
  source /opt/ros/noetic/setup.bash
  for ws in ~/cor_ws/devel /root/cor_ws/devel; do
    [ -f "$ws/setup.bash" ] && source "$ws/setup.bash" && break
  done
  exec python3 /tmp/mock_ros.py "$@"
' mock_ros "$@"
