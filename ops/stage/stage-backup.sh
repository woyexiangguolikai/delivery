#!/usr/bin/env bash
# 备份：数据库（pg_dump 自定义格式）+ 模拟退款台账 + 校验和 + 计数清单。
# 全部落在 BACKUP_ROOT 下的时间戳目录，**不覆盖任何已有目录**。
#
# 凭据：DATABASE_URL 只在本进程里读，密码写进 0600 的 PGPASSFILE；
# pg_dump / psql 的命令行里没有主机、没有库名、没有口令（见 stage-lib.sh）。
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
. "$HERE/stage-lib.sh"

ts="$(date -u +%Y%m%dT%H%M%SZ)"
dir="${BACKUP_ROOT%/}/${ts}"
[ -e "$dir" ] && stage_die "备份目录已存在，拒绝覆盖：$dir"
mkdir -p "$dir"
chmod 0700 "$dir"

stage_pg_connect
echo "[stage] 备份到 $dir（连接参数走环境变量，密码在 0600 的 PGPASSFILE 里）"

# -w：缺密码时立刻失败，不弹交互提示（后台/定时任务里弹提示等于挂死）
pg_dump --format=custom --no-owner --no-privileges -w --file="$dir/db.dump"

# 模拟退款台账是渠道证据的一部分，必须和库一起备份
if [ -f "${MOCK_REFUND_STORE}" ]; then
  cp "${MOCK_REFUND_STORE}" "$dir/mock-refunds.json"
else
  echo "[stage] 提示：还没有退款台账（${MOCK_REFUND_STORE}），本次只备份数据库"
fi

# 计数清单：恢复后用来核对
psql -X -q -t -A -F' ' -w -c "
  select 'orders', count(*) from orders
  union all select 'payments', count(*) from payment_transactions
  union all select 'refunds', count(*) from refunds
  union all select 'after_sales', count(*) from after_sales_requests
  union all select 'after_sales_refunds', count(*) from after_sales_refunds
  union all select 'tasks', count(*) from delivery_tasks" > "$dir/counts.txt"

# 凭据用完就删，不等进程退出
stage_pg_disconnect

( cd "$dir" && sha256sum db.dump counts.txt mock-refunds.json 2>/dev/null > sha256.txt || true )

echo "[stage] 完成："
ls -l "$dir"
cat "$dir/counts.txt"
echo "[stage] 校验：cd $dir && sha256sum -c sha256.txt"
