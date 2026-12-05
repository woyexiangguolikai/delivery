/* 启动入口：npm start
 *
 * 默认 127.0.0.1:5178，同时提供
 *   /              服务端驱动的学生首页（选校 → 选楼 → 门店）
 *   /shop.html     门店菜单
 *   /console.html  演示数据控制台（仅在 DEMO_OPS=1 且非生产模式下提供）
 *   /prototype/    原型的独立回归入口（不经过服务端）
 */
import { createApp } from './app.ts';
import {
  ALLOW_LOOPBACK_ORIGIN, CORS_ORIGINS, DATABASE_URL, DATA_DIR, DEMO_OPS, DRIVER, HOST, PORT, SERVE_STATIC
} from './config.ts';
import { openDb, type Db } from './db.ts';
import { resolveMode } from './mode.ts';
import {
  checkManifest, logPreflightFailure, logPreflightSuccess, preflight, safeError, targetLabel
} from './preflight.ts';

const mode = resolveMode();

/* 0) 先看发布包自己的迁移清单：缺目录或缺 .sql 就到此为止。
      这一步在打开数据库之前 —— 连库都不会碰，更不可能改数据。 */
const manifest = checkManifest();
if (!manifest.ok) {
  process.exit(logPreflightFailure(manifest));
}

/* 1) 启动前检查：连不上数据库、或迁移没跑齐，就在监听端口之前退出。
      检查本身只读 —— 不迁移、不 reset、不改数据。 */
let db: Db;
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

const app = createApp(db);

const server = app.listen(PORT, HOST, () => {
  const base = `http://${HOST}:${PORT}`;
  console.log(`[server] 驱动 ${DRIVER}` + (DRIVER === 'pglite'
    ? `（PGlite，数据目录 ${DATA_DIR}）`
    : `（PostgreSQL ${DATABASE_URL.replace(/:[^:@]*@/, ':***@')}）`));
  console.log(`[server] 运行模式 ${mode.nodeEnv}（${mode.reason}）：${mode.note}`);

  /* 生产模式又设了 DEMO_OPS：说清楚是被忽略，而不是悄悄失效 */
  if (mode.isProd && DEMO_OPS === '1') {
    console.warn('[server] 检测到 DEMO_OPS=1，但当前是生产模式，演示接口与演示控制台不会被开启。');
  }

  const origins = [
    ...CORS_ORIGINS,
    ...(ALLOW_LOOPBACK_ORIGIN && !mode.isProd ? ['http://127.0.0.1:<任意端口>', 'http://localhost:<任意端口>'] : [])
  ];
  console.log(`[server] 允许的跨域来源：${origins.length ? origins.join('、') : '仅同源'}`);

  if (SERVE_STATIC) {
    console.log(`[server] 学生首页 ${base}/`);
    console.log(`[server] 原型回归入口 ${base}/prototype/index.html`);
    if (mode.demoEnabled) {
      console.log(`[server] 演示控制台 ${base}/console.html（演示接口 /api/demo/* 已开启）`);
    } else {
      console.log('[server] 演示控制台与 /api/demo/* 已关闭');
    }
  } else {
    console.log(`[server] 仅 API（SERVE_STATIC=0）${base}/api/health`);
  }
});

async function shutdown(sig: string) {
  console.log(`[server] ${sig}，正在关闭`);
  server.close();
  await db.close();
  process.exit(0);
}
process.on('SIGINT', () => { void shutdown('SIGINT'); });
process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
