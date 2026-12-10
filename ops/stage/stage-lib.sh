#!/usr/bin/env bash
# 所有 stage-*.sh 共用的加载与检查。被 source，不单独执行。
set -euo pipefail

ENV_FILE="${ENV_FILE:-/etc/dsh-stage/env}"
APP_DIR="${APP_DIR:-/opt/dsh-stage/current}"
BACKUP_ROOT="${BACKUP_ROOT:-/var/backups/dsh-stage}"

if [ ! -r "$ENV_FILE" ]; then
  echo "[stage] 读不到环境文件：$ENV_FILE" >&2
  exit 2
fi

# 环境文件是 KEY=VALUE；这里只加载，不执行其中内容
set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a

: "${DATABASE_URL:?环境文件里缺少 DATABASE_URL}"
: "${HOST:?缺少 HOST}"
: "${PORT:?缺少 PORT}"

APP_BASE="http://${HOST}:${PORT}"

stage_die() { echo "[stage] $*" >&2; exit 1; }

stage_preflight() {
  ( cd "$APP_DIR/server" && node --import tsx src/preflight-cli.ts )
}
