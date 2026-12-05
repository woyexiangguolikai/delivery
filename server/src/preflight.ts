/* 启动前检查（只读）：发布包里的迁移清单、数据库连不连得上、迁移跑齐了没有。
 *
 * 四条硬规矩：
 *   1. 只读 —— 这里不建表、不迁移、不 reset，连 schema_migrations 都只查不写；
 *   2. 在监听端口之前完成 —— 检查没过就不接受任何请求；
 *   3. 日志给出可操作指引，但不打印密码或完整连接串；
 *   4. 发布包自己的迁移清单缺了，先于数据库检查就拦下 —— 这时候连库都不打开，
 *      不可能「顺便改一下数据库」，也不会把运维引到「重置数据库」上去。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, DATABASE_URL, DRIVER, MIGRATIONS_DIR } from './config.ts';
import type { Db } from './db.ts';

/** 发布包缺迁移清单：目录丢了，或目录里没有 .sql */
export interface ManifestMissing {
  ok: false;
  kind: 'no-manifest';
  applied: string[];
  missing: string[];
  manifest: { dir: string; reason: 'missing-dir' | 'empty' };
}

export type ManifestCheck = { ok: true; expected: string[] } | ManifestMissing;

export type PreflightFailure =
  | ManifestMissing
  | { ok: false; kind: 'unreachable'; detail?: string; applied: string[]; missing: string[] }
  | { ok: false; kind: 'schema'; detail?: string; applied: string[]; missing: string[] }
  | {
      ok: false;
      kind: 'missing-migrations';
      applied: string[];
      missing: string[];
      /** 连 schema_migrations 都没有：一个迁移都没跑过 */
      fresh?: boolean;
    };

export type Preflight =
  | {
      ok: true;
      applied: string[];
      expected: string[];
      /** 数据库里有、但代码里没有的版本（只告警，不阻断） */
      unknown: string[];
    }
  | PreflightFailure;

/** 发布包里有哪些迁移（按文件名排序，001、002… 编号即执行顺序） */
export function expectedMigrations(dir = MIGRATIONS_DIR): string[] {
  if (!fs.existsSync(dir)) return [];
  try {
    return fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort();
  } catch {
    return [];
  }
}

/**
 * 检查发布包自身的迁移清单。
 * 目录不存在、或里面一个 .sql 都没有，都算「发布包不完整」——
 * 这时候如果继续，expected 会是空的，任何数据库都会被判成「版本齐了」。
 */
export function checkManifest(dir = MIGRATIONS_DIR): ManifestCheck {
  const expected = expectedMigrations(dir);
  if (expected.length) return { ok: true, expected };

  return {
    ok: false,
    kind: 'no-manifest',
    applied: [],
    missing: [],
    manifest: {
      dir,
      reason: fs.existsSync(dir) ? 'empty' : 'missing-dir'
    }
  };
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
  /* 0. 先看发布包自己：清单都没有，后面比什么都无意义，也不该去碰数据库 */
  const manifest = checkManifest(dir);
  if (!manifest.ok) return manifest;

  const expected = manifest.expected;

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

  /* 所需迁移齐了。库里多出来的版本（例如回滚了代码）只提醒，不拦。 */
  const unknown = applied.filter(v => !expected.includes(v));
  return { ok: true, applied, expected, unknown };
}

/** 失败时的诊断日志。返回值就是退出码：2 = 启动前检查没过。 */
export function logPreflightFailure(p: PreflightFailure): number {
  console.error('[启动检查] 检查未通过，服务不会启动（未监听端口）');

  /* 发布包问题排在第一位：它跟数据库无关，也不该让人去动数据库 */
  if (p.kind === 'no-manifest') {
    console.error('[启动检查] 诊断：发布包的迁移文件缺失，请恢复完整发布包');
    console.error(`[启动检查] 期望目录：${p.manifest.dir}`);
    console.error('[启动检查] 原因：' + (p.manifest.reason === 'missing-dir'
      ? '迁移目录不存在'
      : '迁移目录存在，但里面没有 .sql 迁移文件'));
    console.error('[启动检查] 处理：从完整发布包里恢复 migrations 目录（含 001… 等 .sql 文件）后重新启动');
    console.error('[启动检查] 这不是数据库问题：不需要重置或清空数据库；也不会创建目录、自动迁移或改数据');
    return 2;
  }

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
  const head = `[启动检查] 通过：数据库可连接（${DRIVER}，目标 ${targetLabel()}），`;

  if (p.unknown.length) {
    /* 所需迁移齐了，但库里有代码不认识的版本：只告警。
       这里不能说「与代码一致」—— 数据库确实多出了东西。 */
    console.log(head + `所需迁移已齐（${p.expected.length} 个）`);
    console.warn(`[启动检查] 提醒：数据库另有 ${p.unknown.length} 个代码不认识的迁移：` +
      `${p.unknown.join(', ')}（代码可能比数据库旧），不阻断启动`);
  } else {
    console.log(head + `迁移已应用 ${p.applied.length} 个，与代码一致`);
  }

  console.log('[启动检查] 本检查只读，未执行任何迁移或数据修改');
}
