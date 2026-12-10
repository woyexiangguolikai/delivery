#!/usr/bin/env bash
# 临时目录的取用规则。被 source，不单独执行。
#
# 为什么单独抽出来：Windows 的 Git Bash / MSYS 里 TMPDIR 常常是 `C:\Users\...\Temp`
# 这种带盘符的路径，直接拼进 `rm -rf` 会被安全策略拒绝（"embedded drive prefix"），
# 于是「清理临时目录」变成一条永远失败的语句。Linux 上 TMPDIR 一般是 /tmp 或未设，
# 这条规则不改变它的行为。
#
# 规则：TMPDIR 是盘符形态时退回 /tmp（MSYS 会把 /tmp 映射到同一个用户临时目录），
# 其余情况照用 TMPDIR。

stage_tmp_root() {
  local d="${TMPDIR:-/tmp}"
  case "$d" in
    [A-Za-z]:[\\/]*) d=/tmp ;;
  esac
  [ -d "$d" ] && [ -w "$d" ] || d=/tmp
  printf '%s' "$d"
}

stage_mktemp_dir() {
  local prefix="${1:-dsh-stage}"
  mktemp -d "$(stage_tmp_root)/${prefix}.XXXXXX"
}
