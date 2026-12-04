/* 把数据库恢复到「刚建好、有演示数据」的状态。
 *
 * PGlite：直接删数据目录，再迁移 + 导入；
 * 真实 PostgreSQL：必须先确认（CONFIRM_RESET=1），会 drop schema public。
 */
import fs from 'node:fs';
import { DATABASE_URL, DATA_DIR, DRIVER } from './config.ts';
import { openDb } from './db.ts';
import { migrate } from './migrate.ts';
import { seed } from './seed.ts';

if (DRIVER === 'pglite') {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  console.log(`[reset] 已删除数据目录 ${DATA_DIR}`);
} else {
  if (process.env.CONFIRM_RESET !== '1') {
    console.error('[reset] 当前连的是真实 PostgreSQL，重置会 drop schema public。');
    console.error('        确认要这么做请加 CONFIRM_RESET=1 重跑。');
    process.exit(2);
  }
  const db0 = await openDb();
  await db0.exec('drop schema public cascade; create schema public;');
  await db0.close();
  console.log(`[reset] 已清空 ${DATABASE_URL.replace(/:[^:@]*@/, ':***@')}`);
}

const db = await openDb();
const m = await migrate(db);
const s = await seed(db);
console.log(`[reset] 迁移 ${m.applied.length} 个，演示数据 ${s.length} 份`);
await db.close();
