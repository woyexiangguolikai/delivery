/* 真并发验收：临时起一台独立 PostgreSQL，用两条真实数据库连接同时登记实付。
 *
 *   npm run test:concurrency
 *
 * 为什么不能拿 PGlite 代替：PGlite 只有一条连接，所有请求在库内串行执行，
 * 「两张凭证同时抢同一笔余额」「同一张凭证同时提交两次」这类场景永远撞不到一起，
 * 于是 23505 / 25P02 这类真并发才有的错误根本不会暴露。
 *
 * 这里用的是 npm 上的嵌入式 PostgreSQL 19 二进制（免安装、免管理员），
 * 每次在系统临时目录里 initdb → 起服务 → 建库 → 迁移 → 导入演示数据 → 跑完删掉。
 * 二进制不存在时不是「假装通过」，而是退出码 2 并打印 BLOCKED，由台账如实记为阻塞。
 *
 * 三个用例（对应要求的三组）：
 *   A 同凭证各 1 元       → 一笔新建、一次幂等；只记 1 元，余 4,499 元
 *   B 同凭证各 4,500 元   → 一笔新建、一次幂等；余额 0，第二次不能误报超额
 *   C 不同凭证各 3,000 元 → 一笔成功、一笔超额拒绝；实付 3,000 元、余 1,500 元
 *
 * 「两条连接确实重叠」是可证的：
 *   1. 两条独立的连接池（各自一条连接）；
 *   2. 测试先用外部连接锁住骑手行，两次登记因此同时阻塞在同一把锁上；
 *   3. 轮询 pg_stat_activity，确认同一时刻有两个后端在等锁，才放锁。
 * 不用「先后调用」冒充并发：先后调用时永远只会有 1 个后端在等锁。
 *
 * 为什么直接调 repo.registerPayout 而不是打 HTTP：
 * Node 的 HTTP 客户端在这里会把第二个请求排在第一个之后（同一 origin 的连接复用），
 * 实测只有一个请求真正进了数据库，那样「等锁的只有 1 个后端」，测不出并发。
 * 并发点本来就在数据库，所以这里让两条连接各自跑同一段生产代码；
 * 校验的返回值与 HTTP 层返回的 body 形状一致（payout / payroll / changed / duplicate）。
 * HTTP 层的串行行为与错误码由接口测试第三十四、三十五节覆盖。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

const SERVER_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PG_BIN = path.join(SERVER_DIR, 'node_modules', '@embedded-postgres', 'windows-x64', 'native', 'bin');
const INITDB = path.join(PG_BIN, 'initdb.exe');
const POSTGRES = path.join(PG_BIN, 'postgres.exe');

const CHECKS: { name: string; ok: boolean; detail?: string }[] = [];
let failed = 0;
function check(name: string, cond: boolean, detail = ''): boolean {
  CHECKS.push({ name, ok: !!cond, detail });
  if (!cond) failed++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : '  ← ' + detail}`);
  return !!cond;
}
function eq(name: string, want: unknown, got: unknown): boolean {
  const ok = JSON.stringify(want) === JSON.stringify(got);
  return check(name, ok, `预期 ${JSON.stringify(want)} / 实际 ${JSON.stringify(got)}`);
}

if (!fs.existsSync(INITDB) || !fs.existsSync(POSTGRES)) {
  console.log('BLOCKED  本机没有可用的 PostgreSQL 二进制，真并发验收未执行');
  console.log('  期望路径: ' + PG_BIN);
  console.log('  恢复方式: npm install -D embedded-postgres @embedded-postgres/windows-x64');
  process.exit(2);
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const dbName = 'dsh_concurrency';
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pg-'));
const dataDir = path.join(tmpRoot, 'data');
const port = 49300 + Math.floor(Math.random() * 400);
const connStr = (database: string) => `postgres://postgres@127.0.0.1:${port}/${database}`;

let pgProc: any = null;
let server: any = null;
const dbs: any[] = [];
const holders: any[] = [];

function runInitdb() {
  fs.mkdirSync(dataDir, { recursive: true });
  const r = spawnSync(INITDB, ['-D', dataDir, '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--locale=C'],
    { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('initdb 失败: ' + (r.stderr || r.stdout));
}

function startPostgres() {
  pgProc = spawn(POSTGRES, [
    '-D', dataDir, '-p', String(port), '-h', '127.0.0.1',
    '-c', 'fsync=off', '-c', 'synchronous_commit=off', '-c', 'full_page_writes=off',
    '-c', 'max_connections=40'
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  pgProc.stdout!.on('data', () => {});
  pgProc.stderr!.on('data', () => {});
}

async function waitForPostgres(pg: any) {
  const deadline = Date.now() + 30000;
  let lastErr: any = null;
  while (Date.now() < deadline) {
    const c = new pg.Client({ connectionString: connStr('postgres') });
    try { await c.connect(); await c.end(); return; }
    catch (e) { lastErr = e; try { await c.end(); } catch {} await sleep(300); }
  }
  throw new Error('连不上临时 PostgreSQL: ' + (lastErr && lastErr.message));
}

const pg = (await import('pg')).default;

try {
  console.log('临时 PostgreSQL: ' + PG_BIN);
  runInitdb();
  startPostgres();
  await waitForPostgres(pg);

  const admin = new pg.Client({ connectionString: connStr('postgres') });
  await admin.connect();
  await admin.query(`create database ${dbName}`);
  await admin.end();

  /* 应用连这个库：config.ts 在导入时读 DATABASE_URL，所以先设环境变量再动态导入 */
  process.env.DATABASE_URL = connStr(dbName);
  process.env.DEMO_OPS = '1';
  const { openDb } = await import('../src/db.ts');
  const { migrate } = await import('../src/migrate.ts');
  const { seed } = await import('../src/seed.ts');
  const { createApp } = await import('../src/app.ts');
  const repo = await import('../src/repo.ts');

  const dbMain = await openDb();
  dbs.push(dbMain);
  check('A0 应用确实连在独立 PostgreSQL 上', dbMain.driver === 'pg', String(dbMain.driver));
  const ver = await dbMain.serverVersion();
  console.log('  ' + ver.split(' ').slice(0, 3).join(' '));

  await migrate(dbMain);
  await seed(dbMain);

  /* 两条独立连接：各开一个池，各自一条连接 */
  const dbA = await openDb(); dbs.push(dbA);
  const dbB = await openDb(); dbs.push(dbB);
  await dbA.query('select 1');
  await dbB.query('select 1');

  const app = createApp(dbMain, { demoEnabled: true, isProd: false, serveStatic: false });
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>(r => server.once('listening', () => r()));
  const port2 = (server.address() as AddressInfo).port;

  /* 两个站长会话：走真实的建会话接口，再按会话 id 解析出身份 */
  const request = (method: string, pathname: string, headers: Record<string, string>, body?: unknown) =>
    new Promise<{ status: number; body: any; setCookie: string[] }>((resolve, reject) => {
      const payload = body === undefined ? null : JSON.stringify(body);
      const req = http.request({
        host: '127.0.0.1', port: port2, path: pathname, method, agent: false,
        headers: {
          ...headers,
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {})
        }
      }, res => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', c => { raw += c; });
        res.on('end', () => {
          let parsed: any = null;
          try { parsed = raw ? JSON.parse(raw) : null; } catch { parsed = raw; }
          resolve({ status: res.statusCode || 0, body: parsed, setCookie: res.headers['set-cookie'] || [] });
        });
      });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });

  const openManager = async (managerId: string) => {
    const r = await request('POST', '/api/manager/session', { cookie: '' }, { managerId });
    if (r.status !== 201 && r.status !== 200) throw new Error('建站长会话失败 ' + r.status);
    const sid = r.setCookie.map(c => c.split(';')[0]).filter(c => c.startsWith('dsh_mgr='))[0];
    return sid.split('=')[1];
  };
  const mSidA = await openManager('mgr-z1');
  const mSidB = await openManager('mgr-z1b');
  const mA = await repo.managerSession(dbA, mSidA);
  const mB = await repo.managerSession(dbB, mSidB);
  check('A0b 两个站长会话、两条数据库连接各自独立',
    !!mA && !!mB && mA.stationId === mB.stationId && mA.id !== mB.id,
    JSON.stringify({ a: mA && mA.id, b: mB && mB.id }));

  /* 跑一次登记，把返回值整理成与 HTTP 响应一致的样子 */
  const runOn = async (db: any, manager: any, input: any) => {
    try {
      const r = await repo.registerPayout(db, manager, input);
      return {
        status: r.changed ? 201 : 200,
        body: { payout: r.payout, payroll: r.detail, changed: r.changed, duplicate: r.duplicate }
      };
    } catch (e: any) {
      return { status: e.status || 500, body: { error: { code: e.code, message: e.message, details: e.details } } };
    }
  };

  /* 外部连接锁住骑手行，逼两次登记同时在锁上排队 */
  async function raceBoth(inputA: any, inputB: any) {
    const holder = new pg.Client({ connectionString: connStr(dbName) });
    await holder.connect();
    holders.push(holder);
    await holder.query('begin');
    await holder.query(`select id from riders where id = 'rider-b' for update`);

    const pa = runOn(dbA, mA, inputA);
    const pb = runOn(dbB, mB, inputB);

    let waiters = 0;
    let snapshot: any[] = [];
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const r = await holder.query(
        `select pid, state, wait_event_type, wait_event, left(query, 46) as q
           from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()
          order by pid`, [dbName]);
      const n = r.rows.filter((x: any) => x.wait_event_type === 'Lock').length;
      if (n > waiters) { waiters = n; snapshot = r.rows; }
      if (waiters >= 2) break;
      await sleep(30);
    }

    await holder.query('commit');
    await holder.end();
    holders.splice(holders.indexOf(holder), 1);

    const [ra, rb] = await Promise.all([pa, pb]);
    return { waiters, ra, rb, snapshot };
  }

  const payoutRows = async (period: string) => dbMain.query(
    `select voucher_no, amount_cents, handler_id, handler_name, period
       from payroll_payouts where rider_id='rider-b' and period=$1 order by id`, [period]);

  const balanceOf = async (period: string) =>
    repo.payrollDetail(dbMain, 'rider-b', period);

  /* ---------------- A：同一张凭证各登记 1 元 ---------------- */
  const PA = '2027-06';
  {
    const { waiters, ra, rb } = await raceBoth(
      { riderId: 'rider-b', period: PA, amountCents: 100, voucherNo: 'PG-A-1' },
      { riderId: 'rider-b', period: PA, amountCents: 100, voucherNo: 'PG-A-1' });

    check('A1 两条连接确实同时在等锁（真重叠）', waiters >= 2,
      '实测同时等锁的后端数 ' + waiters);
    eq('A2 同凭证各 1 元：一个 201 一个 200（幂等）', [200, 201], [ra.status, rb.status].sort());
    const created = [ra, rb].find(x => x.status === 201)!;
    const dup = [ra, rb].find(x => x.status === 200)!;
    check('A3 新建那笔 changed=true、幂等那笔 duplicate=true',
      created.body.changed === true && dup.body.changed === false && dup.body.duplicate === true,
      JSON.stringify({ created: created.body.changed, dup: dup.body.duplicate }));
    const rows = await payoutRows(PA);
    eq('A4 库里只有一笔 1 元实付', { count: 1, amount: 100 },
      { count: rows.length, amount: Number(rows[0]?.amount_cents) });
    const detail = await balanceOf(PA);
    eq('A5 余额 = 4,500 − 1 = 4,499 元', { payable: 450000, paid: 100, balance: 449900 },
      { payable: detail.payableCents, paid: detail.paidCents, balance: detail.balanceCents });
    eq('A6 幂等返回的就是首次登记的经办人', created.body.payout!.handlerId, dup.body.payout!.handlerId);
    eq('A7 落库经办人与真正新建那笔一致', created.body.payout!.handlerId, rows[0].handler_id);
    const rest = await runOn(dbMain, mA,
      { riderId: 'rider-b', period: PA, amountCents: 449900, voucherNo: 'PG-A-2' });
    eq('A8 余下的 4,499 元可以一次结清', { status: 201, balance: 0 },
      { status: rest.status, balance: rest.body.payroll?.balanceCents });
  }

  /* ---------------- B：同一张凭证各登记 4,500 元 ---------------- */
  const PB = '2027-07';
  {
    const { waiters, ra, rb } = await raceBoth(
      { riderId: 'rider-b', period: PB, amountCents: 450000, voucherNo: 'PG-B-1' },
      { riderId: 'rider-b', period: PB, amountCents: 450000, voucherNo: 'PG-B-1' });

    check('B1 两条连接确实同时在等锁（真重叠）', waiters >= 2,
      '实测同时等锁的后端数 ' + waiters);
    eq('B2 同凭证各 4,500 元：一个 201 一个 200', [200, 201], [ra.status, rb.status].sort());
    check('B3 第二次没有被误判为超额',
      ![ra, rb].some(x => x.status === 409 || x.body?.error?.code === 'PAYOUT_OVER_BALANCE'),
      JSON.stringify([ra.body?.error, rb.body?.error]));
    const rows = await payoutRows(PB);
    eq('B4 库里只有一笔 4,500 元', { count: 1, amount: 450000 },
      { count: rows.length, amount: Number(rows[0]?.amount_cents) });
    const detail = await balanceOf(PB);
    eq('B5 余额为 0', { paid: 450000, balance: 0 },
      { paid: detail.paidCents, balance: detail.balanceCents });
  }

  /* ---------------- C：不同凭证各登记 3,000 元，争抢 4,500 元余额 ---------------- */
  const PC = '2027-08';
  {
    const { waiters, ra, rb } = await raceBoth(
      { riderId: 'rider-b', period: PC, amountCents: 300000, voucherNo: 'PG-C-1' },
      { riderId: 'rider-b', period: PC, amountCents: 300000, voucherNo: 'PG-C-2' });

    check('C1 两条连接确实同时在等锁（真重叠）', waiters >= 2,
      '实测同时等锁的后端数 ' + waiters);
    eq('C2 不同凭证各 3,000 元：一笔成功一笔超额', [201, 409], [ra.status, rb.status].sort());
    const rejected = [ra, rb].find(x => x.status === 409)!;
    eq('C3 拒绝原因是超额', 'PAYOUT_OVER_BALANCE', rejected.body?.error?.code);
    const rows = await payoutRows(PC);
    eq('C4 库里只有一笔 3,000 元', { count: 1, amount: 300000 },
      { count: rows.length, amount: Number(rows[0]?.amount_cents) });
    const detail = await balanceOf(PC);
    eq('C5 实付 3,000 元、余额 1,500 元', { paid: 300000, balance: 150000 },
      { paid: detail.paidCents, balance: detail.balanceCents });
    eq('C6 拒绝那笔没有落库（凭证号不在库里）', 0, Number((await dbMain.query(
      `select count(*)::int as n from payroll_payouts where voucher_no='PG-C-2'`))[0].n));
  }
} catch (e: any) {
  check('致命错误', false, e && e.stack || String(e));
} finally {
  try { if (server) server.close(); } catch {}
  for (const h of holders) { try { await h.end(); } catch {} }
  for (const d of dbs) { try { await d.close(); } catch {} }
  try { if (pgProc) pgProc.kill(); } catch {}
  await sleep(500);
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
}

const total = CHECKS.length;
console.log(`\n${total - failed}/${total} 通过`);
process.exit(failed === 0 ? 0 : 1);
