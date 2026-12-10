/* 隔离内测演练（跨平台版）：在没有 Linux 运行时的开发机上，用同一份代码把
 * 「启动前检查 / 迁移 / 启动 / 业务走查 / 重启保留 / 备份恢复 / 生产模式关闭演示」
 * 跑成可重复的机器判据。
 *
 * 这**不是** Linux 实机演练：真正的 Linux 版本见 ops/stage/drill-linux.sh。
 * 两者共用同一个走查脚本 scripts/stage-scenario.mjs，判据一致。
 *
 * 用法：npm run stage:drill
 * 产物：临时目录（跑完删除）里的 drill-report.json 会打印到 stdout。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.ts';
import { migrate } from '../src/migrate.ts';
import { seed } from '../src/seed.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-stage-drill-'));
const DB_DIR = path.join(TMP, 'db');
const STORE = path.join(TMP, 'refunds', 'mock-refunds.json');
const PORT = 5600 + Math.floor(Math.random() * 300);
const BASE = `http://127.0.0.1:${PORT}`;

const checks: { name: string; ok: boolean; detail?: string }[] = [];
function check(name: string, ok: boolean, detail = '') {
  checks.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  ← ' + detail}`);
}

function env(extra: Record<string, string> = {}) {
  return {
    ...process.env,
    PGLITE_DIR: DB_DIR,
    MOCK_REFUND_STORE: STORE,
    HOST: '127.0.0.1',
    PORT: String(PORT),
    SERVE_STATIC: '1',
    DEMO_OPS: '',
    NODE_ENV: 'staging',
    ...extra
  };
}

function run(cmd: string, args: string[], extraEnv: Record<string, string> = {}, timeout = 60000) {
  return new Promise<{ code: number; out: string; err: string }>(resolve => {
    const p = spawn(cmd, args, { cwd: SERVER, env: env(extraEnv), windowsHide: true });
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err += d; });
    const timer = setTimeout(() => { try { p.kill(); } catch {} }, timeout);
    p.on('exit', code => { clearTimeout(timer); resolve({ code: code ?? -1, out, err }); });
  });
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

async function waitHealthy(timeout = 20000): Promise<boolean> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(BASE + '/api/health');
      if (r.ok) return true;
    } catch { /* 还没起来 */ }
    await sleep(200);
  }
  return false;
}

async function portOpen(): Promise<boolean> {
  return await new Promise(resolve => {
    const s = net.connect({ port: PORT, host: '127.0.0.1' });
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
  });
}

function startServer(extra: Record<string, string> = {}): ChildProcess {
  return spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    cwd: SERVER, env: env(extra), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
  });
}

async function stop(p: ChildProcess | null) {
  if (!p || p.exitCode !== null) return;
  p.kill();
  await new Promise<void>(r => p.once('exit', () => r()));
}

/* ---------------- 备份/恢复：逻辑导出，不覆盖任何现有目录 ---------------- */
const TABLES = [
  'sites', 'buildings', 'shops', 'shop_buildings', 'dishes', 'promotions',
  'students', 'merchant_staff', 'stations', 'riders', 'station_managers', 'pay_rates',
  'orders', 'order_items', 'order_events',
  'payment_attempts', 'payment_transactions', 'refunds',
  'delivery_tasks', 'delivery_events',
  'after_sales_requests', 'after_sales_items', 'after_sales_units', 'after_sales_refunds',
  'payroll_payouts'
];

async function exportTables(db: any, dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  const dump: Record<string, any[]> = {};
  for (const t of TABLES) {
    dump[t] = (await db.query(`select * from ${t}`)).map((row: any) =>
      Object.fromEntries(Object.entries(row).map(([k, v]) =>
        [k, v instanceof Date ? v.toISOString() : v])));
  }
  fs.writeFileSync(path.join(dir, 'dump.json'), JSON.stringify(dump), 'utf8');
  const manifest = Object.fromEntries(Object.entries(dump).map(([k, v]) => [k, v.length]));
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  return manifest;
}

async function importTables(db: any, dir: string) {
  const dump = JSON.parse(fs.readFileSync(path.join(dir, 'dump.json'), 'utf8'));
  for (const t of TABLES) {
    const rows = dump[t] || [];
    if (!rows.length) continue;
    const cols: { column_name: string; data_type: string }[] = await db.query(
      `select column_name, data_type from information_schema.columns
        where table_schema='public' and table_name=$1 order by ordinal_position`, [t]);
    const names = cols.map(c => c.column_name);
    const jsonb = new Set(cols.filter(c => c.data_type === 'jsonb' || c.data_type === 'json').map(c => c.column_name));
    for (const row of rows) {
      const values = names.map(n => {
        const v = row[n];
        if (v === undefined) return null;
        if (jsonb.has(n) && typeof v === 'object' && v !== null) return JSON.stringify(v);
        return v;
      });
      const holders = names.map((_, i) => '$' + (i + 1)).join(',');
      await db.query(`insert into ${t} (${names.join(',')}) values (${holders})`, values);
    }
  }
}

async function fingerprint(db: any) {
  const one = async (sql: string) => Number((await db.query(sql))[0].n || 0);
  return {
    orders: await one('select count(*)::int as n from orders'),
    orderTotal: await one('select coalesce(sum(total_cents),0)::int as n from orders'),
    payments: await one('select count(*)::int as n from payment_transactions'),
    paid: await one('select coalesce(sum(amount_cents),0)::int as n from payment_transactions'),
    refunds: await one('select count(*)::int as n from refunds'),
    refunded: await one('select coalesce(sum(amount_cents),0)::int as n from refunds where status=\'succeeded\''),
    afterSales: await one('select count(*)::int as n from after_sales_requests'),
    afterSalesRefunded: await one(
      'select coalesce(sum(amount_cents),0)::int as n from after_sales_refunds where status=\'succeeded\''),
    tasks: await one('select count(*)::int as n from delivery_tasks')
  };
}

async function main() {
  console.log('[drill] 临时目录 ' + TMP);

  /* T1 发布包缺迁移：连库都不打开，不监听端口 */
  const emptyMigrations = path.join(TMP, 'migrations-empty');
  fs.mkdirSync(emptyMigrations, { recursive: true });
  const t1 = await run(process.execPath, ['--import', 'tsx', 'src/preflight-cli.ts'],
    { MIGRATIONS_DIR: emptyMigrations });
  check('T1 发布包缺迁移 → 预检退出 2 且不监听',
    t1.code === 2 && !(await portOpen()) && /迁移文件缺失/.test(t1.err), JSON.stringify({ code: t1.code }));

  /* T2 库还没迁移：预检失败，服务不监听 */
  const t2 = await run(process.execPath, ['--import', 'tsx', 'src/preflight-cli.ts']);
  check('T2 空库未迁移 → 预检非 0 且不监听',
    t2.code !== 0 && !(await portOpen()) && /缺少/.test(t2.err), JSON.stringify({ code: t2.code }));

  /* T3 完整迁移 → 预检 0 */
  const m = await run(process.execPath, ['--import', 'tsx', 'src/migrate.ts']);
  check('T3 迁移执行成功', m.code === 0, m.err.slice(0, 300));
  const s = await run(process.execPath, ['--import', 'tsx', 'src/seed.ts']);
  check('T4 演示数据导入成功', s.code === 0, s.err.slice(0, 300));
  const t3 = await run(process.execPath, ['--import', 'tsx', 'src/preflight-cli.ts']);
  check('T5 迁移齐全 → 预检退出 0', t3.code === 0, t3.err.slice(0, 300));

  /* T6 启动 + 走查（另起一个进程，和真实部署一样） */
  let srv = startServer({ DEMO_OPS: '1', NODE_ENV: 'staging' });
  let up = await waitHealthy();
  check('T6 服务在迁移齐全后监听', up, '健康检查超时');
  const summaryFile = path.join(TMP, 'scenario.json');
  const sc = await run(process.execPath, ['scripts/stage-scenario.mjs', '--json', summaryFile],
    { BASE }, 120000);
  check('T7 双会话走查全部通过', sc.code === 0, (sc.out + sc.err).slice(-400));

  /* T8 重启后数据仍在 */
  await stop(srv);
  srv = startServer({ DEMO_OPS: '1', NODE_ENV: 'staging' });
  up = await waitHealthy();
  const vf = await run(process.execPath, ['scripts/stage-scenario.mjs', '--verify', summaryFile],
    { BASE }, 60000);
  check('T8 重启后订单/支付/拒单/部分退款都还在', up && vf.code === 0, (vf.out + vf.err).slice(-400));
  await stop(srv);

  /* T9 备份 → 恢复到新目录 → 指纹一致 */
  const srcDb = await openDb({ dataDir: DB_DIR });
  const before = await fingerprint(srcDb);
  const backupDir = path.join(TMP, 'backup');
  const manifest = await exportTables(srcDb, backupDir);
  await srcDb.close();

  const restoreDir = path.join(TMP, 'restore-db');
  const dstDb = await openDb({ dataDir: restoreDir });
  await migrate(dstDb);
  await importTables(dstDb, backupDir);
  const after = await fingerprint(dstDb);
  await dstDb.close();

  check('T9 备份导出包含全部业务表', manifest.orders > 0 && manifest.after_sales_requests > 0,
    JSON.stringify(manifest));
  check('T10 恢复后指纹与原库一致', JSON.stringify(before) === JSON.stringify(after),
    `before=${JSON.stringify(before)} after=${JSON.stringify(after)}`);

  /* T11 生产模式：即使误设 DEMO_OPS=1 也关闭演示能力 */
  srv = startServer({ DEMO_OPS: '1', NODE_ENV: 'production' });
  up = await waitHealthy();
  const h = await fetch(BASE + '/api/health').then(r => r.json()).catch(() => null);
  const demoSession = await fetch(BASE + '/api/session', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ studentId: 'stu-a' })
  });
  check('T11 生产模式关闭演示能力', up && h?.mode?.demoEnabled === false && demoSession.status === 403,
    JSON.stringify({ up, demo: h?.mode?.demoEnabled, session: demoSession.status }));
  await stop(srv);

  /* T12 日志不含密码/连接串（启动日志脱敏） */
  const logCheck = await run(process.execPath, ['--import', 'tsx', 'src/preflight-cli.ts'], {
    DATABASE_URL: 'postgres://app:not_a_secret_test_canary@127.0.0.1:59999/none'
  });
  check('T12 预检日志不含密码、不含完整连接串',
    !logCheck.err.includes('not_a_secret_test_canary') && !/postgres:\/\/app/.test(logCheck.err),
    logCheck.err.slice(0, 300));

  const failed = checks.filter(c => !c.ok).length;
  const report = { tmp: TMP, checks, failed };
  fs.writeFileSync(path.join(TMP, 'drill-report.json'), JSON.stringify(report, null, 2), 'utf8');
  console.log(`\n[drill] ${checks.length - failed}/${checks.length} 通过`);
  if (fs.existsSync(summaryFile)) {
    console.log('[drill] 走查摘要：' + fs.readFileSync(summaryFile, 'utf8').replace(/\s+/g, ' ').slice(0, 400));
  }
  console.log('[drill] 报告：' + path.join(TMP, 'drill-report.json'));
  process.exit(failed ? 1 : 0);
}

main().catch(async e => {
  console.error('[drill] 失败：' + (e && e.stack || e));
  process.exit(1);
});
