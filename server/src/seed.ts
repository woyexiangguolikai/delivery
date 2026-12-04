/* 导入演示数据（虚构内容）。
 *
 * 每份 seed SQL 自己开头 truncate，所以可以反复导入：
 * 导入后一定是同一份数据，测试的预期值不会因为上一次跑过而漂移。
 */
import fs from 'node:fs';
import path from 'node:path';
import { SEED_DIR } from './config.ts';
import type { Db } from './db.ts';

export async function seed(db: Db, dir = SEED_DIR): Promise<string[]> {
  const files = fs.existsSync(dir)
    ? fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort()
    : [];
  const ran: string[] = [];
  for (const file of files) {
    const sql = fs.readFileSync(path.join(dir, file), 'utf8');
    await db.withTransaction(async tx => { await tx.exec(sql); });
    ran.push(file);
  }
  return ran;
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('src/seed.ts')) {
  const { openDb } = await import('./db.ts');
  const db = await openDb();
  const ran = await seed(db);
  const counts = await db.query(
    `select (select count(*) from sites)::int as s,
            (select count(*) from buildings)::int as b,
            (select count(*) from shops)::int as sh,
            (select count(*) from shop_buildings)::int as sb,
            (select count(*) from dishes)::int as d`);
  const c = counts[0];
  console.log(`[seed] 执行 ${ran.length} 份：${ran.join(', ')}`);
  console.log(`[seed] 校区 ${c.s} / 楼栋 ${c.b} / 门店 ${c.sh} / 配送关系 ${c.sb} / 菜品 ${c.d}`);
  await db.close();
}
