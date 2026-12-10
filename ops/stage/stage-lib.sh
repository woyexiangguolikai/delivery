#!/usr/bin/env bash
# 所有 stage-*.sh 共用的加载与检查。被 source，不单独执行。
set -euo pipefail

HERE_LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=stage-tmp.sh
. "$HERE_LIB/stage-tmp.sh"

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

# ---------------------------------------------------------------------------
# 数据库连接凭据：密码只进 0600 的 PGPASSFILE，不进任何子进程的 argv
# ---------------------------------------------------------------------------
#
# 为什么不能写 `psql "$DATABASE_URL"` / `pg_dump --dbname="$DATABASE_URL"`：
#   进程的 argv 在 /proc/<pid>/cmdline 与 `ps -ef` 里对同机用户可读，
#   还会被审计、监控、容器 runtime 的进程快照长期留存。连接串里带密码，
#   等于把密码抄进这些地方 —— 备份脚本往往以更高权限运行，代价更大。
#
# 这里的做法（每一步都可论证）：
#   1. 用 node 把 DATABASE_URL 拆成 host/port/db/user，密码单独写进 0600 的 pgpass；
#      密码只经环境变量传入 node，不出现在 node 的 argv 里。
#   2. 连接参数只走 PG* 环境变量：环境变量只有同用户与 root 可读（/proc/<pid>/environ
#      是 0400），且不会出现在 argv。
#   3. 子进程一律**不带** -d/--dbname，由 libpq 自己从环境变量拼连接串；
#      同时加 -w/--no-password，缺密码时立刻失败而不是卡在交互提示上。
#   4. 临时目录 0700，脚本退出时（正常/异常/信号）删除。
#
# 结果：任何子进程的 argv 里都只有 "psql -X -q -c ..." 这种形态，没有主机、没有口令。
stage_pg_connect() {
  [ -n "${STAGE_PG_DIR:-}" ] && return 0

  command -v node >/dev/null 2>&1 \
    || stage_die "找不到 node：拆分连接串需要 node（应用本身也依赖它，请先装好运行时）"

  local dir
  dir="$(stage_mktemp_dir dsh-stage-pg)" || stage_die "无法创建临时凭据目录"
  chmod 0700 "$dir"

  STAGE_PG_DIR="$dir"
  STAGE_PGPASS="$dir/pgpass"
  STAGE_PGCONF="$dir/conn.env"
  # 正常路径会显式 disconnect；这里兜住异常退出与信号（信号先 exit，再由 EXIT 兜底清理）
  trap 'stage_pg_disconnect' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  STAGE_PGPASS="$STAGE_PGPASS" STAGE_PGCONF="$STAGE_PGCONF" node - <<'NODE' || stage_die "拆分 DATABASE_URL 失败"
const fs = require('node:fs');
const raw = process.env.DATABASE_URL || '';
let u;
try {
  u = new URL(raw);
} catch {
  console.error('[stage] DATABASE_URL 不是合法 URL（期望 user:pass@host:port/db 形态）');
  process.exit(2);
}
if (!/^postgres(ql)?:$/.test(u.protocol)) {
  console.error('[stage] DATABASE_URL 协议必须是 postgres:// 或 postgresql://，实际是 ' + u.protocol);
  process.exit(2);
}
const dec = s => decodeURIComponent(s);
const user = dec(u.username || '');
const pass = dec(u.password || '');
const host = u.hostname || '127.0.0.1';
const port = u.port || '5432';
const db = dec(u.pathname.replace(/^\/+/, ''));
if (!user || !db) {
  console.error('[stage] DATABASE_URL 缺少用户名或库名');
  process.exit(2);
}
// pgpass 的字段用 : 分隔，字段内的 : 与 \ 要转义（PostgreSQL 文档 34.16）
const esc = s => String(s).replace(/\\/g, '\\\\').replace(/:/g, '\\:');
if (/[\r\n]/.test(pass) || /[\r\n]/.test(user) || /[\r\n]/.test(db)) {
  console.error('[stage] 连接串里的用户名/密码/库名不能含换行');
  process.exit(2);
}
if (pass) {
  fs.writeFileSync(
    process.env.STAGE_PGPASS,
    `${esc(host)}:${esc(port)}:${esc(db)}:${esc(user)}:${esc(pass)}\n`,
    { mode: 0o600 }
  );
  fs.chmodSync(process.env.STAGE_PGPASS, 0o600);
}
fs.writeFileSync(
  process.env.STAGE_PGCONF,
  `PGHOST=${host}\nPGPORT=${port}\nPGDATABASE=${db}\nPGUSER=${user}\n`,
  { mode: 0o600 }
);
fs.chmodSync(process.env.STAGE_PGCONF, 0o600);
NODE

  # 连接参数走环境变量；set -a 让它们对子进程可见
  set -a
  # shellcheck disable=SC1090
  . "$STAGE_PGCONF"
  set +a

  if [ -f "$STAGE_PGPASS" ]; then
    export PGPASSFILE="$STAGE_PGPASS"
  fi
  export PGCONNECT_TIMEOUT="${PGCONNECT_TIMEOUT:-10}"
}

stage_pg_disconnect() {
  if [ -n "${STAGE_PG_DIR:-}" ] && [ -d "$STAGE_PG_DIR" ]; then
    rm -rf "$STAGE_PG_DIR" || echo "[stage] 警告：临时凭据目录删除失败，请手工清理：$STAGE_PG_DIR" >&2
  fi
  STAGE_PG_DIR=""
  STAGE_PGPASS=""
  STAGE_PGCONF=""
  unset PGPASSFILE || true
}
