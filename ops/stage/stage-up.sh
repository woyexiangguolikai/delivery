#!/usr/bin/env bash
# 启动：先预检，通过才拉起 systemd 单元，最后等健康检查。
# 预检不过就退出，不会「先起来再说」。
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
. "$HERE/stage-lib.sh"

mkdir -p "$(dirname "${MOCK_REFUND_STORE}")"
chmod 0700 "$(dirname "${MOCK_REFUND_STORE}")"

stage_preflight

sudo systemctl start dsh-campus

for _ in $(seq 1 40); do
  if curl -fsS --max-time 2 "$APP_BASE/api/health" >/dev/null; then
    echo "[stage] 服务已启动：$APP_BASE/api/health"
    exit 0
  fi
  sleep 0.5
done
stage_die "启动后 20 秒内健康检查仍未通过，请看 journalctl -u dsh-campus -n 100"
