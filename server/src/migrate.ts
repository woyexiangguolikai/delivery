/* 从空数据库开始跑迁移。
 *
 * 每个 .sql 文件在自己的事务里执行，失败则整份回滚、不写版本号；
 * 已执行过的文件按文件名记录在 schema_migrations 里，重复运行只跳过、不重放。
 */
import fs from 'node:fs';
import path from 'node:path';
import { MIGRATIONS_DIR } from './config.ts';
import type { Db } from './db.ts';

export interface MigrateReport {
  applied: string[];
  skipped: string[];
}

export async function migrate(db: Db, dir = MIGRATIONS_DIR): Promise<MigrateReport> {
  await db.exec(`
    create table if not exists schema_migrations (
      version    text primary key,
      applied_at timestamptz not null default now()
    )`);

  const done = new Set(
    (await db.query(`select version from schema_migrations`)).map(r => String(r.version))
  );

  const files = fs.existsSync(dir)
    ? fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort()
    : [];

  const applied: string[] = [];
  const skipped: string[] = [];

  for (const file of files) {
    if (done.has(file)) { skipped.push(file); continue; }
    const sql = fs.readFileSync(path.join(dir, file), 'utf8');
    await db.withTransaction(async tx => {
      await tx.exec(sql);
      await tx.query(`insert into schema_migrations (version) values ($1)`, [file]);
    });
    applied.push(file);
  }

  return { applied, skipped };
}

/* 直接执行：npm run db:migrate */
if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('src/migrate.ts')) {
  const { openDb } = await import('./db.ts');
  const { DRIVER, DATA_DIR, DATABASE_URL } = await import('./config.ts');
  const db = await openDb();
  const r = await migrate(db);
  console.log(`[migrate] 驱动 ${DRIVER}${DRIVER === 'pglite' ? '（' + DATA_DIR + '）' : '（' + DATABASE_URL.replace(/:[^:@]*@/, ':***@') + '）'}`);
  console.log(`[migrate] 新执行 ${r.applied.length} 个：${r.applied.join(', ') || '无'}`);
  console.log(`[migrate] 已存在跳过 ${r.skipped.length} 个：${r.skipped.join(', ') || '无'}`);
  await db.close();
}
