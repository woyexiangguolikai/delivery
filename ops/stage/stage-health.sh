#!/usr/bin/env bash
# 健康检查：只读。除了 ok，还核对「生产口径下演示能力必须是关的」。
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
. "$HERE/stage-lib.sh"

body="$(curl -fsS --max-time 3 "$APP_BASE/api/health")" || stage_die "健康检查不可达：$APP_BASE/api/health"

python3 - "$body" <<'PY'
import json, sys
h = json.loads(sys.argv[1])
assert h.get("ok") is True, "ok 不为 true"
print("[stage] driver=%s mode=%s demoEnabled=%s" % (
    h.get("driver"), (h.get("mode") or {}).get("reason"), (h.get("mode") or {}).get("demoEnabled")))
if (h.get("mode") or {}).get("demoEnabled") is True:
    print("[stage] 警告：演示能力是开启的 —— 这不是生产口径，只应在演练库出现", file=sys.stderr)
    sys.exit(3)
PY
echo "[stage] 健康检查通过（生产口径：演示能力关闭）"
