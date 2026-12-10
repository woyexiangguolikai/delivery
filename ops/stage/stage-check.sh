#!/usr/bin/env bash
# 只做启动前检查：发布包迁移清单 + 数据库可达 + 迁移是否齐全。
# 退出码：0 通过；2 未通过（服务不该启动）。不迁移、不改数据。
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
. "$HERE/stage-lib.sh"
stage_preflight
echo "[stage] 启动前检查通过（未启动、未迁移）"
