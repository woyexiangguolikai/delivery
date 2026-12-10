#!/usr/bin/env bash
# 停止服务（不删数据、不动数据库）
set -euo pipefail
sudo systemctl stop dsh-campus
echo "[stage] 已停止 dsh-campus（数据与数据库保持原样）"
