/* 启动入口：npm start
 *
 * 默认 127.0.0.1:5178，同时提供
 *   /              服务端驱动的学生首页（选校 → 选楼 → 门店）
 *   /shop.html     门店菜单
 *   /console.html  演示数据控制台（改营业状态、改菜价）
 *   /prototype/    原型的独立回归入口（不经过服务端）
 */
import { createApp } from './app.ts';
import { DATABASE_URL, DATA_DIR, DRIVER, HOST, PORT, SERVE_STATIC } from './config.ts';
import { openDb } from './db.ts';

const db = await openDb();
const app = createApp(db);

const server = app.listen(PORT, HOST, () => {
  const base = `http://${HOST}:${PORT}`;
  console.log(`[server] 驱动 ${DRIVER}` + (DRIVER === 'pglite'
    ? `（PGlite，数据目录 ${DATA_DIR}）`
    : `（PostgreSQL ${DATABASE_URL.replace(/:[^:@]*@/, ':***@')}）`));
  if (SERVE_STATIC) {
    console.log(`[server] 学生首页 ${base}/`);
    console.log(`[server] 演示控制台 ${base}/console.html`);
    console.log(`[server] 原型回归入口 ${base}/prototype/index.html`);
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
