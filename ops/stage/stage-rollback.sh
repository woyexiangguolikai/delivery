#!/usr/bin/env bash
# 回滚：停服 → 把当前库改名保留 → 用备份重建原库 → 起服 → 健康检查。
# 必须显式加 --yes；不覆盖也不删除旧库（改名保留成 *_rollback_<ts>）。
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
. "$HERE/stage-lib.sh"

src="${1:-}"; confirm="${2:-}"
[ "$confirm" = "--yes" ] || stage_die "回滚会重建数据库。确认无误后加 --yes：stage-rollback.sh <备份目录> --yes"
[ -f "$src/db.dump" ] || stage_die "备份目录里没有 db.dump：$src"

dbname="$(python3 -c 'import sys,urllib.parse as u;print(u.urlparse(sys.argv[1]).path.lstrip("/"))' "$DATABASE_URL")"
ts="$(date -u +%Y%m%dT%H%M%SZ)"
keep="${dbname}_rollback_${ts}"

echo "[stage] 停止服务"; sudo systemctl stop dsh-campus
echo "[stage] 当前库改名为 ${keep}（保留，不删除）"
psql "$DATABASE_URL" -X -q -c "alter database ${dbname} rename to ${keep}" \
  || stage_die "改名失败（需要库属主或有权限的角色）。当前库未改动，服务仍停止。"

echo "[stage] 用备份重建 ${dbname}"
createdb --owner="${RESTORE_OWNER:-dsh_app}" "$dbname"
pg_restore --no-owner --no-privileges --dbname="$dbname" "$src/db.dump"

echo "[stage] 启动并检查"
"$HERE/stage-up.sh"

echo "[stage] 回滚完成。旧库保留为 ${keep}，确认无需后再手工删除。"
