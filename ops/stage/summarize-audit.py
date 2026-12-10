#!/usr/bin/env python3
"""把 npm audit --json 的输出压成一行结论（只看生产依赖的漏洞计数）。"""
import json
import sys

with open(sys.argv[1], encoding="utf-8") as fh:
    data = json.load(fh)

vulns = (data.get("metadata") or {}).get("vulnerabilities") or {}
if not vulns:
    print("[scan] 生产依赖无已知漏洞")
    sys.exit(0)

parts = [f"{k}={v}" for k, v in vulns.items() if v]
print("[scan] 生产依赖漏洞：" + (", ".join(parts) if parts else "无"))
sys.exit(0)
