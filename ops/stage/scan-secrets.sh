#!/usr/bin/env bash
# 依赖与密钥扫描（本地可跑）。
#   1) 在工作区里找疑似密钥：私钥块、带密码的连接串、常见 token 形态；
#   2) npm audit --omit=dev 汇总生产依赖漏洞。
#
# 退出码 —— 「没命中」和「没扫成」必须能分开：
#   0   扫描完成：无密钥命中，生产依赖无已知漏洞
#   3   发现疑似密钥（逐条人工确认；确认是假值就把形态排除掉）
#   4   BLOCKED：扫描工具缺失/中途失败/结果不可解析 —— **这不等于干净**
#   5   生产依赖存在已知漏洞
#
# 为什么要有 4：以前 grep 不存在、npm 连不上、audit 输出解析失败都会走到
# 「未发现疑似密钥」然后退出 0。那种「绿」是假的：什么都没查，却报通过。
# 现在只要有一环没跑成，就打印 BLOCKED 并返回非零。
#
# 说明：`not_a_secret_test_canary` 是测试夹具里用来验证「日志不含口令」的假值，
# 名字本身就声明它不是密钥；除此之外任何带密码的连接串都会被报出来。
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
# shellcheck source=stage-tmp.sh
. "$ROOT/ops/stage/stage-tmp.sh"
cd "$ROOT" || { echo "[scan] BLOCKED: 进不去工作区 $ROOT" >&2; exit 4; }

TMPDIR_SCAN="$(stage_mktemp_dir dsh-scan)" || { echo "[scan] BLOCKED: 无法创建临时目录" >&2; exit 4; }
cleanup() { rm -rf "$TMPDIR_SCAN" || echo "[scan] 警告：临时目录删除失败：$TMPDIR_SCAN" >&2; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

blocked() { echo "[scan] BLOCKED: $*" >&2; exit 4; }

# ---------------------------------------------------------------------------
echo "[scan] 1/2 疑似密钥扫描（排除 node_modules / .git / data / shots）"

command -v grep >/dev/null 2>&1 \
  || blocked "找不到 grep，无法执行密钥扫描（没扫 ≠ 干净）"

raw="$TMPDIR_SCAN/raw.txt"
grep_err="$TMPDIR_SCAN/grep.err"
grep -rInE --binary-files=without-match \
  --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=data --exclude-dir=shots \
  --exclude-dir=.workbuddy --exclude='*.png' --exclude='*.lock' \
  -e 'BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY' \
  -e 'postgres(ql)?://[^[:space:]/]+:[^@[:space:]]+@' \
  -e 'AKIA[0-9A-Z]{16}' \
  -e 'ghp_[A-Za-z0-9]{30,}' \
  -e 'sk-[A-Za-z0-9]{32,}' \
  . > "$raw" 2> "$grep_err"
grep_rc=$?
case "$grep_rc" in
  0|1) : ;;                       # 0=有命中，1=无命中，都是「跑完了」
  *)   blocked "grep 运行失败（退出码 ${grep_rc}）：$(head -c 400 "$grep_err" | tr '\n' ' ')" ;;
esac

# 排除示范值/测试假值。这一层也要确认跑成了，否则「全部命中」会被当成真的命中。
filtered="$TMPDIR_SCAN/hits.txt"
grep -v 'CHANGE_ME\|__CHANGE_ME__\|示例\|占位\|not_a_secret_test_canary' "$raw" > "$filtered" 2>> "$grep_err"
filter_rc=$?
case "$filter_rc" in
  0|1) : ;;
  *)   blocked "命中过滤失败（退出码 ${filter_rc}）：$(head -c 400 "$grep_err" | tr '\n' ' ')" ;;
esac

hits=0
while IFS= read -r line; do
  [ -z "$line" ] && continue
  hits=$((hits + 1))
  echo "  $line"
done < "$filtered"

if [ "$hits" -gt 0 ]; then
  echo "[scan] 发现 $hits 处疑似密钥，请逐条确认" >&2
else
  echo "[scan] 未发现疑似密钥（示范值与测试假值已排除）"
fi

# ---------------------------------------------------------------------------
echo "[scan] 2/2 依赖审计（npm audit --omit=dev）"

command -v npm  >/dev/null 2>&1 || blocked "找不到 npm，无法做依赖审计（没审 ≠ 无漏洞）"
command -v node >/dev/null 2>&1 || blocked "找不到 node，无法解析审计结果"

audit_json="$TMPDIR_SCAN/audit.json"
audit_err="$TMPDIR_SCAN/audit.err"
cd "$ROOT/server" || blocked "进不去 server 目录：$ROOT/server"
npm audit --omit=dev --json > "$audit_json" 2> "$audit_err"
audit_rc=$?
# npm audit：0=无漏洞，1=有漏洞（JSON 仍然写出来了），>=2=命令本身失败（网络/registry/参数）
case "$audit_rc" in
  0|1) : ;;
  *)   blocked "npm audit 执行失败（退出码 ${audit_rc}）：$(head -c 400 "$audit_err" | tr '\n' ' ')" ;;
esac

[ -s "$audit_json" ] || blocked "npm audit 没有输出结果（退出码 ${audit_rc}）：$(head -c 400 "$audit_err" | tr '\n' ' ')"

node "$ROOT/ops/stage/summarize-audit.mjs" "$audit_json"
audit_sum_rc=$?
case "$audit_sum_rc" in
  0)  audit_state=clean ;;
  10) audit_state=vuln ;;
  *)  blocked "审计结果不可解析（summarize 退出码 ${audit_sum_rc}），原文件：$audit_json" ;;
esac

# ---------------------------------------------------------------------------
if [ "$hits" -gt 0 ]; then
  echo "[scan] 结论：发现疑似密钥（$hits 处）"
  exit 3
fi
if [ "$audit_state" = "vuln" ]; then
  echo "[scan] 结论：生产依赖存在已知漏洞"
  exit 5
fi
echo "[scan] 结论：扫描完成，无命中、无已知漏洞"
exit 0
