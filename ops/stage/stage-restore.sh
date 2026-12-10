#!/usr/bin/env bash
# 恢复演练：把备份恢复到一个**新库**，绝不覆盖现有库。
# 用法：stage-restore.sh /var/backups/dsh-stage/20261210T020000Z
#
# 凭据同备份：连接参数走 PG* 环境变量，密码在 0600 的 PGPASSFILE 里，
# 命令行只有库名（库名不是秘密）。
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
. "$HERE/stage-lib.sh"

src="${1:-}"
[ -n "$src" ] || stage_die "用法：stage-restore.sh <备份目录>"
[ -f "$src/db.dump" ] || stage_die "备份目录里没有 db.dump：$src"

ts="$(date -u +%Y%m%dT%H%M%SZ)"
target="${RESTORE_DB_PREFIX:-dsh_stage_restore_}${ts}"

stage_pg_connect

echo "[stage] 恢复到新库 ${target}（现有库不动）"
createdb --owner="${RESTORE_OWNER:-dsh_app}" "$target"
pg_restore --no-owner --no-privileges -w --dbname="$target" "$src/db.dump"

echo "[stage] 与备份里的计数比对："
counts_dir="$(stage_mktemp_dir dsh-restore)" || stage_die "无法创建临时目录"
counts_tmp="$counts_dir/counts.txt"
trap 'rm -rf -- "$counts_dir"; stage_pg_disconnect' EXIT
psql -X -q -t -A -F' ' -w -d "$target" -c "
  select 'orders', count(*) from orders
  union all select 'payments', count(*) from payment_transactions
  union all select 'refunds', count(*) from refunds
  union all select 'after_sales', count(*) from after_sales_requests
  union all select 'after_sales_refunds', count(*) from after_sales_refunds
  union all select 'tasks', count(*) from delivery_tasks" > "$counts_tmp"

diff -u "$src/counts.txt" "$counts_tmp" || {
  echo "[stage] 计数与备份不一致，请人工核对后再切换" >&2
  exit 3
}
rm -rf -- "$counts_dir"
stage_pg_disconnect

echo "[stage] 计数一致。切换方式（人工确认后）："
echo "  1) 停服：ops/stage/stage-down.sh"
echo "  2) 改 /etc/dsh-stage/env 的 DATABASE_URL 指向 ${target}"
echo "  3) 起服：ops/stage/stage-up.sh"
echo "  4) 健康检查：ops/stage/stage-health.sh"
