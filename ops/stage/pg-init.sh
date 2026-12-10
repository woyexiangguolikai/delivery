#!/usr/bin/env bash
# 独立 PostgreSQL：建角色 / 建库 / 收紧监听（Debian/Ubuntu，PG 16）
#
# 这个脚本只做四件事，且可以重复执行：
#   1. 角色不存在就建（密码从环境变量读，不落命令行参数）
#   2. 库不存在就建，属主给这个角色
#   3. 撤销 PUBLIC 的建库/建表权限（应用只需要读写自己的库）
#   4. 打印「监听地址只应为本机」的核对项（不替你改配置）
#
# 用法：
#   sudo PG_APP_PASSWORD='...' ./pg-init.sh dsh_stage dsh_app
set -euo pipefail

DB_NAME="${1:-dsh_stage}"
DB_ROLE="${2:-dsh_app}"
: "${PG_APP_PASSWORD:?必须通过环境变量 PG_APP_PASSWORD 提供密码}"

if [ "${#PG_APP_PASSWORD}" -lt 16 ]; then
  echo "[pg-init] 拒绝：密码少于 16 位" >&2
  exit 2
fi

run_pg() { sudo -u postgres psql -v ON_ERROR_STOP=1 -X -q "$@"; }

if [ "$(run_pg -tAc "select 1 from pg_roles where rolname='${DB_ROLE}'")" != "1" ]; then
  echo "[pg-init] 创建角色 ${DB_ROLE}"
  run_pg -c "create role ${DB_ROLE} login password '${PG_APP_PASSWORD}'"
else
  echo "[pg-init] 角色 ${DB_ROLE} 已存在，仅更新密码"
  run_pg -c "alter role ${DB_ROLE} password '${PG_APP_PASSWORD}'"
fi

if [ "$(run_pg -tAc "select 1 from pg_database where datname='${DB_NAME}'")" != "1" ]; then
  echo "[pg-init] 创建数据库 ${DB_NAME}"
  run_pg -c "create database ${DB_NAME} owner ${DB_ROLE}"
else
  echo "[pg-init] 数据库 ${DB_NAME} 已存在，跳过创建"
fi

run_pg -d "${DB_NAME}" -c "revoke all on schema public from public"
run_pg -d "${DB_NAME}" -c "grant usage, create on schema public to ${DB_ROLE}"

echo "[pg-init] 完成。核对以下两项（脚本不改配置）："
echo "  1) postgresql.conf: listen_addresses = 'localhost'"
echo "  2) pg_hba.conf:      host ${DB_NAME} ${DB_ROLE} 127.0.0.1/32 scram-sha-256"
echo "  改完：sudo pg_ctlcluster 16 main restart"
echo "  验证只在本机监听：ss -lntp | grep 5432   # 期望 127.0.0.1:5432，不应是 0.0.0.0"
