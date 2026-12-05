/* 启动前检查（只读）：数据库连不连得上、迁移跑齐了没有。
 *
 * 三条硬规矩：
 *   1. 只读 —— 这里不建表、不迁移、不 reset，连 schema_migrations 都只查不写；
 *   2. 在监听端口之前完成 —— 检查没过就不接受任何请求；
 *   3. 日志给出可操作指引，但不打印密码或完整连接串。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, DATABASE_URL, DRIVER, MIGRATIONS_DIR } from './config.ts';
import type { Db } from './db.ts';

export type Preflight =
  | { ok: true; applied: string[]; expected: string[]; warnings: string[] }
  | {
      ok: false;
      kind: 'unreachable' | 'missing-migrations' | 'schema';
      /** 已连上但读版本失败、或缺少迁移时的细节（已脱敏） */
      detail?: string;
      applied: string[];
      missing: string[];
      /** 连 schema_migrations 都没有：一个迁移都没跑过 */
      fresh?: boolean;
    };

/** 代码里有哪些迁移（按文件名排序，001、002… 编号即执行顺序） */
export function expectedMigrations(dir = MIGRATIONS_DIR): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort();
}

/** 连接目标的人话描述：只有主机、端口、库名，没有账号密码 */
export function targetLabel(): string {
  if (DRIVER === 'pglite') return `本地数据目录 ${DATA_DIR}`;
  if (!DATABASE_URL) return '未配置';
  try {
    const u = new URL(DATABASE_URL);
    const db = u.pathname.replace(/^\//, '') || '(默认库)';
    return `${u.hostname}:${u.port || '5432'}/${db}`;
  } catch {
    return '（连接串无法解析，已隐去）';
  }
}

/** 把连接串、账号密码从一段文本里抹掉 */
export function sanitize(text: string): string {
  let out = String(text ?? '');
  if (DATABASE_URL) out = out.split(DATABASE_URL).join('<连接串已隐藏>');
  out = out.replace(/postgres(?:ql)?:\/\/[^\s'"]*/gi, '<连接串已隐藏>');
  out = out.replace(/(password|pwd)\s*=\s*[^\s&;'"]+/gi, '$1=<已隐藏>');
  out = out.replace(/\b([\w.-]+):([^@\s/]+)@/g, '$1:<已隐藏>@');
  return out;
}

export function safeError(e: unknown): string {
  const anyE = e as any;
  const msg = anyE?.message ? String(anyE.message) : String(e);
  const code = anyE?.code ? String(anyE.code) : '';
  return sanitize(code ? `${msg}（${code}）` : msg);
}

/** 42P01 = undefined_table：库还没建过任何表 */
function isUndefinedTable(e: unknown): boolean {
  const anyE = e as any;
  return anyE?.code === '42P01' || /relation .* does not exist/i.test(String(anyE?.message || ''));
}

export async function preflight(db: Db, dir = MIGRATIONS_DIR): Promise<Preflight> {
  const expected = expectedMigrations(dir);

  /* 1. 连通性：一条最简单的只读查询。连不上就别谈迁移。 */
  try {
    await db.query('select 1 as ok');
  } catch (e) {
    return { ok: false, kind: 'unreachable', detail: safeError(e), applied: [], missing: expected };
  }

  /* 2. 已应用的迁移版本 */
  let applied: string[] = [];
  let fresh = false;
  try {
    const rows = await db.query(`select version from schema_migrations`);
    applied = rows.map((r: any) => String(r.version)).sort();
  } catch (e) {
    if (isUndefinedTable(e)) {
      fresh = true;              // 连版本表都没有：0 个迁移
    } else {
      return { ok: false, kind: 'schema', detail: safeError(e), applied: [], missing: expected };
    }
  }

  const missing = expected.filter(f => !applied.includes(f));
  if (missing.length) {
    return { ok: false, kind: 'missing-migrations', applied, missing, fresh };
  }

  /* 库里的版本比代码新（例如回滚了代码）：不拦，但要说一声 */
  const warnings: string[] = [];
  const unknown = applied.filter(v => !expected.includes(v));
  if (unknown.length) {
    warnings.push(`数据库里有代码不认识的迁移版本：${unknown.join(', ')}（代码可能比数据库旧）`);
  }

  return { ok: true, applied, expected, warnings };
}

/** 失败时的诊断日志。返回值就是退出码：2 = 启动前检查没过。 */
export function logPreflightFailure(p: Preflight & { ok: false }): number {
  console.error('[启动检查] 检查未通过，服务不会启动（未监听端口）');

  if (p.kind === 'unreachable') {
    console.error(`[启动检查] 诊断：连不上数据库（${DRIVER}，目标 ${targetLabel()}）`);
    console.error(`[启动检查] 原因：${p.detail || '未知'}`);
    console.error('[启动检查] 处理：确认数据库已启动、地址与网络可达、库已创建');
    console.error('[启动检查] 本检查不会重试、不会自动建库，也不会改动任何数据');
    return 2;
  }

  if (p.kind === 'schema') {
    console.error(`[启动检查] 诊断：能连上数据库（${DRIVER}，目标 ${targetLabel()}），但读不了迁移版本表`);
    console.error(`[启动检查] 原因：${p.detail || '未知'}`);
    console.error('[启动检查] 处理：确认 schema_migrations 表存在且结构正确（version 列）');
    console.error('[启动检查] 本检查不会自动修复或重建表');
    return 2;
  }

  /* 缺迁移 / 一个迁移都没跑过 */
  console.error(`[启动检查] 诊断：数据库迁移不完整（${DRIVER}，目标 ${targetLabel()}）`);
  console.error(`[启动检查] 缺少 ${p.missing.length} 个迁移：${p.missing.join(', ')}`);
  if (p.fresh) {
    console.error('[启动检查] 数据库里没有 schema_migrations 表：一个迁移都没执行过');
  } else {
    console.error(`[启动检查] 已应用 ${p.applied.length} 个：${p.applied.join(', ') || '无'}`);
  }
  console.error('[启动检查] 处理：先运行 npm run db:migrate，再重新启动');
  console.error('[启动检查] 本检查只读：没有自动迁移、没有重置或清空任何数据');
  return 2;
}

export function logPreflightSuccess(p: Preflight & { ok: true }): void {
  console.log(`[启动检查] 通过：数据库可连接（${DRIVER}，目标 ${targetLabel()}），` +
    `迁移已应用 ${p.applied.length} 个，与代码一致`);
  for (const w of p.warnings) console.warn(`[启动检查] 提醒：${w}`);
  console.log('[启动检查] 本检查只读，未执行任何迁移或数据修改');
}
