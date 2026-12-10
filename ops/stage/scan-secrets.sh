#!/usr/bin/env bash
# 依赖与密钥扫描（本地可跑）。
#   1) 在工作区里找疑似密钥：私钥块、带密码的连接串、常见 token 形态；
#   2) 若环境有 npm，跑 npm audit --omit=dev 汇总生产依赖漏洞。
# 退出码：发现疑似密钥 → 3；npm audit 失败只警告，不改变退出码。
#
# 说明：`not_a_secret_test_canary` 是测试夹具里用来验证「日志不含口令」的假值，
# 名字本身就声明它不是密钥；除此之外任何带密码的连接串都会被报出来。
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

echo "[scan] 1/2 疑似密钥扫描（排除 node_modules / .git / data / shots）"
hits=0
while IFS= read -r line; do
  hits=$((hits + 1))
  echo "  $line"
done < <(grep -rInE --binary-files=without-match \
  --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=data --exclude-dir=shots \
  --exclude-dir=.workbuddy --exclude='*.png' --exclude='*.lock' \
  -e 'BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY' \
  -e 'postgres(ql)?://[^[:space:]/]+:[^@[:space:]]+@' \
  -e 'AKIA[0-9A-Z]{16}' \
  -e 'ghp_[A-Za-z0-9]{30,}' \
  -e 'sk-[A-Za-z0-9]{32,}' \
  . 2>/dev/null | grep -v 'CHANGE_ME\|__CHANGE_ME__\|示例\|占位\|not_a_secret_test_canary')

if [ "$hits" -gt 0 ]; then
  echo "[scan] 发现 $hits 处疑似密钥，请逐条确认" >&2
else
  echo "[scan] 未发现疑似密钥（示范值与测试假值已排除）"
fi

echo "[scan] 2/2 依赖审计（npm audit --omit=dev）"
AUDIT_JSON="$ROOT/.workbuddy/tmp/dsh-audit.json"
mkdir -p "$(dirname "$AUDIT_JSON")"
if command -v npm >/dev/null 2>&1; then
  ( cd server && npm audit --omit=dev --json > "$AUDIT_JSON" 2>/dev/null ) || true
  if [ -s "$AUDIT_JSON" ]; then
    python3 "$ROOT/ops/stage/summarize-audit.py" "$AUDIT_JSON" \
      || echo "[scan] 审计结果无法解析，请人工核对 $AUDIT_JSON"
  else
    echo "[scan] 没有拿到审计结果（可能无网络），请在有网环境执行：cd server && npm audit --omit=dev"
  fi
fi

[ "$hits" -eq 0 ]
