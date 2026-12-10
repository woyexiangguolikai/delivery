#!/usr/bin/env bash
# Linux 实机演练：临时 PostgreSQL 集群 + 临时目录，跑完全部删除。
# 覆盖：缺迁移不启动 / 完整迁移启动 / 走查 / 重启保留 / pg_dump 备份恢复 / 生产模式关闭演示。
#
# 用法（在隔离服务器上，不要在生产库上跑）：
#   sudo -u dsh ./drill-linux.sh
# 依赖：postgresql-16（initdb/pg_ctl/pg_dump/psql/createdb）、node 22、npm ci 已装好
#
# ⚠️ 本脚本**没有**在项目方的开发机上执行过（那台机器没有 Linux 运行时）。
#    首次在隔离服务器上执行前，先看 runbook 第 9 节「未运行部分」。
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
SERVER="$REPO/server"
TMP="$(mktemp -d /tmp/dsh-drill-XXXXXX)"
PGPORT="${PGPORT:-55432}"
BASE="http://127.0.0.1:5179"

PASS=0; FAIL=0
ok()   { echo "PASS  $*"; PASS=$((PASS+1)); }
bad()  { echo "FAIL  $*"; FAIL=$((FAIL+1)); }

APP_PID=""
cleanup() {
  local rc=$?
  [ -n "$APP_PID" ] && kill "$APP_PID" 2>/dev/null || true
  pg_ctl -D "$TMP/pg" -m immediate stop >/dev/null 2>&1 || true
  rm -rf "$TMP" 2>/dev/null || true
  # 说删就得真删：删不掉要报出来，并把退出码改成非 0（否则「跑完即删」只是句口号）
  if [ -e "$TMP" ]; then
    echo "[drill] 清理失败：临时目录仍在 $TMP" >&2
    rc=1
  fi
  exit "$rc"
}
trap cleanup EXIT

BIN="$(pg_config --bindir 2>/dev/null || echo /usr/lib/postgresql/16/bin)"

echo "[drill] 临时集群 $TMP/pg（端口 $PGPORT）"
"$BIN/initdb" -D "$TMP/pg" -A trust -U postgres >/dev/null
"$BIN/pg_ctl" -D "$TMP/pg" -o "-p $PGPORT -k $TMP" -l "$TMP/pg.log" start >/dev/null
"$BIN/createdb" -h 127.0.0.1 -p "$PGPORT" -U postgres dsh_drill

# 临时集群用 trust 认证，连接串里没有口令 —— 这里不需要 PGPASSFILE。
# 注意：换成带口令的连接串时，不要再把 URL 塞进 -d/--dbname（argv 会泄漏），
# 走 stage-lib.sh 的 stage_pg_connect。
export DATABASE_URL="postgresql://postgres@127.0.0.1:${PGPORT}/dsh_drill"
export MOCK_REFUND_STORE="$TMP/refunds/mock-refunds.json"
export HOST=127.0.0.1 PORT=5179 SERVE_STATIC=1
export NODE_ENV=staging DEMO_OPS=1

cd "$SERVER"

# 1) 空库未迁移：预检必须失败
if node --import tsx src/preflight-cli.ts >/dev/null 2>"$TMP/pre1.err"; then
  bad "空库预检应当失败"
else
  ok "空库未迁移 → 预检拒绝启动（$(tail -n1 "$TMP/pre1.err" | cut -c1-60)…）"
fi

# 2) 迁移 + 数据 + 预检
node --import tsx src/migrate.ts >/dev/null && ok "迁移执行成功"
node --import tsx src/seed.ts   >/dev/null && ok "演示数据导入成功"
node --import tsx src/preflight-cli.ts >/dev/null && ok "迁移齐全后预检通过"

# 3) 启动 + 走查
node --import tsx src/server.ts >"$TMP/app.log" 2>&1 &
APP_PID=$!
for _ in $(seq 1 40); do curl -fsS --max-time 2 "$BASE/api/health" >/dev/null && break; sleep 0.5; done
curl -fsS "$BASE/api/health" >/dev/null && ok "服务已监听并通过健康检查" || bad "服务没有起来"

BASE="$BASE" node scripts/stage-scenario.mjs --json "$TMP/scenario.json" && ok "双会话走查通过" || bad "双会话走查失败"

# 4) 重启后回查
kill "$APP_PID"; wait "$APP_PID" 2>/dev/null || true
node --import tsx src/server.ts >>"$TMP/app.log" 2>&1 &
APP_PID=$!
for _ in $(seq 1 40); do curl -fsS --max-time 2 "$BASE/api/health" >/dev/null && break; sleep 0.5; done
BASE="$BASE" node scripts/stage-scenario.mjs --verify "$TMP/scenario.json" && ok "重启后数据仍在" || bad "重启后数据不一致"

# 5) 备份 → 恢复到新库 → 计数比对
"$BIN/pg_dump" --format=custom --no-owner --no-privileges -d "$DATABASE_URL" -f "$TMP/db.dump"
q() { "$BIN/psql" -X -q -t -A -d "$1" -c "$2"; }
before="$(q "$DATABASE_URL" "select (select count(*) from orders),(select count(*) from payment_transactions),(select count(*) from refunds),(select count(*) from after_sales_requests)")"
"$BIN/createdb" -h 127.0.0.1 -p "$PGPORT" -U postgres dsh_restore
"$BIN/pg_restore" --no-owner --no-privileges -d "postgresql://postgres@127.0.0.1:${PGPORT}/dsh_restore" "$TMP/db.dump"
after="$(q "postgresql://postgres@127.0.0.1:${PGPORT}/dsh_restore" "select (select count(*) from orders),(select count(*) from payment_transactions),(select count(*) from refunds),(select count(*) from after_sales_requests)")"
[ "$before" = "$after" ] && ok "pg_dump 备份→新库恢复后计数一致 ($before)" || bad "恢复后计数不一致：$before vs $after"

# 6) 生产模式：即使误设 DEMO_OPS=1 也关闭演示
kill "$APP_PID"; wait "$APP_PID" 2>/dev/null || true
NODE_ENV=production DEMO_OPS=1 PORT=5180 node --import tsx src/server.ts >"$TMP/prod.log" 2>&1 &
APP_PID=$!
for _ in $(seq 1 40); do curl -fsS --max-time 2 "http://127.0.0.1:5180/api/health" >/dev/null && break; sleep 0.5; done
prod_demo="$(curl -fsS "http://127.0.0.1:5180/api/health" | python3 -c 'import json,sys;print(json.load(sys.stdin)["mode"]["demoEnabled"])')"
prod_session="$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{"studentId":"stu-a"}' "http://127.0.0.1:5180/api/session")"
[ "$prod_demo" = "False" ] && [ "$prod_session" = "403" ] && ok "生产模式关闭演示能力（demoEnabled=False、建会话 403）" \
  || bad "生产模式仍开着演示：demoEnabled=$prod_demo session=$prod_session"

echo
echo "[drill-linux] PASS=$PASS FAIL=$FAIL"
[ "$FAIL" -eq 0 ]
