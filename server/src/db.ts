/* 数据库连接：一套 Db 接口，两种驱动。
 *
 *   DATABASE_URL 已设 → pg（真实 PostgreSQL）
 *   未设              → PGlite（PostgreSQL 19 核心的 wasm 构建，数据落在 server/data/pg）
 *
 * 两条路径执行的是同一批 SQL 文件，不写两套语句。
 */
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import pg from 'pg';
import { DATABASE_URL, DATA_DIR, DRIVER } from './config.ts';

export type Row = Record<string, any>;
export type Query = <T = Row>(sql: string, params?: unknown[]) => Promise<T[]>;

export interface Tx {
  query: Query;
  /** 一个事务里跑多条语句（迁移文件用；Simple Query 协议，可含 begin/commit 片段） */
  exec(sql: string): Promise<void>;
}

export interface Db {
  readonly driver: 'pglite' | 'pg';
  query: Query;
  exec(sql: string): Promise<void>;
  withTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  serverVersion(): Promise<string>;
  close(): Promise<void>;
}

export async function openDb(opts: { dataDir?: string } = {}): Promise<Db> {
  if (DRIVER === 'pg') {
    const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 8 });
    const query: Query = async (sql, params) => (await pool.query(sql as string, params as any[])).rows;
    return {
      driver: 'pg',
      query,
      async exec(sql) { await pool.query(sql); },
      async withTransaction(fn) {
        const client = await pool.connect();
        try {
          await client.query('begin');
          const out = await fn({
            query: async (sql, params) => (await client.query(sql as string, params as any[])).rows,
            exec: async sql => { await client.query(sql); }
          });
          await client.query('commit');
          return out;
        } catch (e) {
          await client.query('rollback');
          throw e;
        } finally {
          client.release();
        }
      },
      async serverVersion() {
        const r = await pool.query('select version() as v');
        return String(r.rows[0].v);
      },
      async close() { await pool.end(); }
    };
  }

  /* PGlite 的 nodefs 用非递归 mkdir，父目录不存在会直接 ENOENT */
  const dir = opts.dataDir || DATA_DIR;
  fs.mkdirSync(dir, { recursive: true });
  const lite = await PGlite.create(dir);
  const query: Query = async (sql, params) => (await lite.query(sql as string, params as any[])).rows as any;
  return {
    driver: 'pglite',
    query,
    async exec(sql) { await lite.exec(sql); },
    async withTransaction(fn) {
      return lite.transaction(async (tx) =>
        fn({
          query: async (sql, params) => (await tx.query(sql as string, params as any[])).rows as any,
          exec: async sql => { await tx.exec(sql); }
        }) as any);
    },
    async serverVersion() {
      const r = await lite.query('select version() as v');
      return String((r.rows[0] as any).v);
    },
    async close() { await lite.close(); }
  };
}
