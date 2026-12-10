#!/usr/bin/env bash
# 独立 PostgreSQL：建角色 / 建库 / 收紧监听（Debian/Ubuntu，PG 16）
#
# 这个脚本只做四件事，且可以重复执行：
#   1. 角色不存在就建（密码只经文件/环境变量/交互输入进来，不落命令行）
#   2. 库不存在就建，属主给这个角色
#   3. 撤销 PUBLIC 的建库/建表权限（应用只需要读写自己的库）
#   4. 打印「监听地址只应为本机」的核对项（不替你改配置）
#
# 密码从哪来（按优先级，三种都不会把口令写进 shell history）：
#   1) PG_APP_PASSWORD_FILE=/root/dsh-stage.pass      ← 推荐：文件 0600，读完即用
#   2) PG_APP_PASSWORD=...（环境变量，systemd/CI 用；不要写在命令行前缀里）
#   3) 都不给 → 终端里静默输入（read -rs，不回显、不进 history）
#
# 为什么不能写成 `sudo PG_APP_PASSWORD='...' ./pg-init.sh`：
#   那是 sudo 自己的参数，会进 shell history，也会出现在 `ps -ef` 里。
#
# 密码在 SQL 里怎么传：走 **stdin**（printf 是 bash 内建，不产生进程），
# 不进 psql 的 -c 参数 —— 否则 `ps -ef` 就能看到口令。
#
# 用法：
#   sudo PG_APP_PASSWORD_FILE=/root/dsh-stage.pass ./pg-init.sh dsh_stage dsh_app
#   sudo ./pg-init.sh            # 交互输入密码
set -euo pipefail

DB_NAME="${1:-dsh_stage}"
DB_ROLE="${2:-dsh_app}"

# 角色名/库名会拼进 SQL，只允许标识符字符（其余一律拒绝，避免引号注入）
for v in "$DB_NAME" "$DB_ROLE"; do
  case "$v" in
    *[!A-Za-z0-9_]*|'') echo "[pg-init] 拒绝：库名/角色名只能是字母、数字、下划线：$v" >&2; exit 2 ;;
  esac
done
case "$DB_ROLE" in
  [0-9]*) echo "[pg-init] 拒绝：角色名不能以数字开头：$DB_ROLE" >&2; exit 2 ;;
esac
case "$DB_NAME" in
  [0-9]*) echo "[pg-init] 拒绝：库名不能以数字开头：$DB_NAME" >&2; exit 2 ;;
esac

# ---- 取密码：文件 > 环境变量 > 交互输入；三者的值都不出现在命令行 ----
if [ -n "${PG_APP_PASSWORD_FILE:-}" ]; then
  [ -r "$PG_APP_PASSWORD_FILE" ] || { echo "[pg-init] 读不到 PG_APP_PASSWORD_FILE：$PG_APP_PASSWORD_FILE" >&2; exit 2; }
  PG_APP_PASSWORD="$(head -n1 "$PG_APP_PASSWORD_FILE" | tr -d '\r\n')"
elif [ -z "${PG_APP_PASSWORD:-}" ]; then
  if [ -t 0 ]; then
    printf '[pg-init] 输入 %s 的密码（不回显）：' "$DB_ROLE" >&2
    IFS= read -rs PG_APP_PASSWORD || true
    printf '\n' >&2
  else
    echo "[pg-init] 没有密码来源：请设置 PG_APP_PASSWORD_FILE（推荐）或 PG_APP_PASSWORD；非交互环境不会提示输入" >&2
    exit 2
  fi
fi

if [ "${#PG_APP_PASSWORD}" -lt 16 ]; then
  echo "[pg-init] 拒绝：密码少于 16 位" >&2
  exit 2
fi

# run_pg：SQL 一律从 stdin 进来；-w 表示缺认证就失败，不要卡在提示上
run_pg() { sudo -u postgres psql -v ON_ERROR_STOP=1 -X -q -w "$@"; }

# 单引号转义：' → ''（PostgreSQL 字符串字面量规则）
pw_escaped=${PG_APP_PASSWORD//\'/\'\'}
unset PG_APP_PASSWORD

if [ "$(run_pg -tAc "select 1 from pg_roles where rolname='${DB_ROLE}'")" != "1" ]; then
  echo "[pg-init] 创建角色 ${DB_ROLE}"
  printf "%s\n" "create role ${DB_ROLE} login password '${pw_escaped}'" | run_pg
else
  echo "[pg-init] 角色 ${DB_ROLE} 已存在，仅更新密码"
  printf "%s\n" "alter role ${DB_ROLE} password '${pw_escaped}'" | run_pg
fi
unset pw_escaped

if [ "$(run_pg -tAc "select 1 from pg_database where datname='${DB_NAME}'")" != "1" ]; then
  echo "[pg-init] 创建数据库 ${DB_NAME}"
  printf "%s\n" "create database ${DB_NAME} owner ${DB_ROLE}" | run_pg
else
  echo "[pg-init] 数据库 ${DB_NAME} 已存在，跳过创建"
fi

printf "%s\n" "revoke all on schema public from public" | run_pg -d "${DB_NAME}"
printf "%s\n" "grant usage, create on schema public to ${DB_ROLE}" | run_pg -d "${DB_NAME}"

echo "[pg-init] 完成。核对以下两项（脚本不改配置）："
echo "  1) postgresql.conf: listen_addresses = 'localhost'"
echo "  2) pg_hba.conf:      host ${DB_NAME} ${DB_ROLE} 127.0.0.1/32 scram-sha-256"
echo "  改完：sudo pg_ctlcluster 16 main restart"
echo "  验证只在本机监听：ss -lntp | grep 5432   # 期望 127.0.0.1:5432，不应是 0.0.0.0"
