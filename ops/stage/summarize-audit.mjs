#!/usr/bin/env node
/* 把 `npm audit --omit=dev --json` 的输出压成一行结论。
 *
 * 退出码（调用方据此区分「干净」和「没看懂」）：
 *   0   生产依赖无已知漏洞
 *   10  存在已知漏洞（数量与等级见输出）
 *   11  结果不可解析（文件缺失、不是 JSON、结构不认识）
 *
 * 这里刻意不「猜」：拿不到 metadata.vulnerabilities 就报 11，
 * 而不是当成 0 —— 把解析失败说成「无漏洞」是这类脚本最坏的失败方式。
 */
import fs from 'node:fs';

const file = process.argv[2];
if (!file) {
  console.error('[scan] summarize-audit: 缺少 audit JSON 路径');
  process.exit(11);
}

let data;
try {
  data = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch (e) {
  console.error(`[scan] 审计结果无法解析（${file}）：${e.message}`);
  process.exit(11);
}

const vulns = data && data.metadata && data.metadata.vulnerabilities;
if (!vulns || typeof vulns !== 'object') {
  console.error(`[scan] 审计结果结构不认识（缺 metadata.vulnerabilities）：${file}`);
  process.exit(11);
}

const parts = Object.entries(vulns).filter(([, v]) => Number(v) > 0);
if (!parts.length) {
  console.log('[scan] 生产依赖无已知漏洞');
  process.exit(0);
}

console.log('[scan] 生产依赖漏洞：' + parts.map(([k, v]) => `${k}=${v}`).join(', '));
process.exit(10);
