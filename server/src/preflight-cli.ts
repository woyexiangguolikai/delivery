/* 启动前检查的独立命令：npm run preflight
 *
 * 与 `src/server.ts` 启动时做的检查完全同一套（checkManifest → 连库 → preflight），
 * 但**只检查、不监听、不迁移**，退出码可直接给 systemd 的 ExecStartPre 用。
 *
 *   0  通过（发布包含迁移清单、数据库可连、迁移已齐）
 *  2  未通过（发布包缺迁移 / 连不上数据库 / 迁移不齐）—— 服务不应启动
 *
 * 只读：不建表、不迁移、不改数据。检查不过时日志给出可操作指引且不含密码。
 */
import { openDb } from './db.ts';
import { DRIVER } from './config.ts';
import {
  checkManifest, logPreflightFailure, logPreflightSuccess, preflight, safeError, targetLabel
} from './preflight.ts';

const manifest = checkManifest();
if (!manifest.ok) {
  process.exit(logPreflightFailure(manifest));
}

let db;
try {
  db = await openDb();
} catch (e) {
  console.error('[启动检查] 检查未通过，服务不会启动（未监听端口）');
  console.error(`[启动检查] 诊断：连不上数据库（${DRIVER}，目标 ${targetLabel()}）`);
  console.error(`[启动检查] 原因：${safeError(e)}`);
  console.error('[启动检查] 处理：确认数据库已启动、地址与网络可达、库已创建');
  process.exit(2);
}

const pre = await preflight(db);
if (!pre.ok) {
  const code = logPreflightFailure(pre);
  await db.close().catch(() => {});
  process.exit(code);
}

logPreflightSuccess(pre);
await db.close().catch(() => {});
process.exit(0);
