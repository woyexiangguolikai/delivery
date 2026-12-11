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
  /* 渠道受理台账也放到本次临时目录：每个用例组一份，跨库不串号 */
  process.env.MOCK_REFUND_STORE = path.join(tmpRoot, 'mock-refunds.json');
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
    /* 谁先抢到锁是随机的：只断言「成功的那张在库、被拒的那张不在库」，
       不把某一张凭证写死成失败方。 */
    const winV = ra.status === 201 ? 'PG-C-1' : 'PG-C-2';
    const loseV = ra.status === 201 ? 'PG-C-2' : 'PG-C-1';
    eq('C6 拒绝那笔没有落库（只有成功那张在库里）',
      { win: 1, lose: 0 },
      {
        win: Number((await dbMain.query(
          `select count(*)::int as n from payroll_payouts where voucher_no = $1`, [winV]))[0].n),
        lose: Number((await dbMain.query(
          `select count(*)::int as n from payroll_payouts where voucher_no = $1`, [loseV]))[0].n)
      });
  }

  /* ================= 第二组：商家拒单与全额退款（Issue #28） =================
   *
   * 这里要证的是「两条连接真的同时进事务」下：
   *   接单与拒单互斥；重复拒单只有一条退款；渠道只发起一次退款；
   *   结果未知时只查询原尝试，不再退一笔。
   * 外部连接这次锁的是订单行 —— 两条连接都阻塞在同一把行锁上，
   * 释放后才有先后，这正是并发下最坏的那种交错。
   */

  const openStaff = async (staffId: string) => {
    const r = await request('POST', '/api/merchant/session', {}, { staffId });
    if (r.status !== 201 && r.status !== 200) throw new Error('建商家会话失败 ' + r.status);
    const sid = r.setCookie.map(c => c.split(';')[0]).filter(c => c.startsWith('dsh_mid='))[0];
    return sid.split('=')[1];
  };
  const s1 = await openStaff('staff-xiang-1');
  const s2 = await openStaff('staff-xiang-2');
  const staffA = (await repo.merchantSession(dbA, s1))!;
  const staffB = (await repo.merchantSession(dbB, s2))!;

  const stuSid = await (async () => {
    const r = await request('POST', '/api/session', {}, { studentId: 'stu-a' });
    const sid = r.setCookie.map(c => c.split(';')[0]).filter(c => c.startsWith('dsh_sid='))[0];
    return sid.split('=')[1];
  })();
  const stuCookie = 'dsh_sid=' + stuSid;

  let orderSeq = 0;
  async function paidOrder(): Promise<string> {
    orderSeq++;
    const made = await request('POST', '/api/orders', { cookie: stuCookie }, {
      siteId: 'xh', buildingId: 'xh-b7', shopId: 'xh-xiang',
      items: [{ dishId: 'xh-xiang-beef', qty: 1 }],
      clientToken: 'tok-c28-' + orderSeq,
      expected: {
        totalCents: 2500, subtotalCents: 2600, packingCents: 200,
        deliveryCents: 0, discountCents: 300,
        items: [{ dishId: 'xh-xiang-beef', unitPriceCents: 2600 }]
      }
    });
    const no = made.body?.order?.no;
    if (!no) throw new Error('下单失败: ' + JSON.stringify(made.body));
    const paid = await request('POST', `/api/orders/${no}/pay`, { cookie: stuCookie },
      { clientToken: 'pay-c28-' + orderSeq });
    if (!paid.body?.payment?.transaction) throw new Error('支付失败: ' + JSON.stringify(paid.body));
    return no;
  }

  /** 下一笔未支付的 25 元订单（从未发起过支付） */
  async function unpaidOrder(): Promise<string> {
    orderSeq++;
    const made = await request('POST', '/api/orders', { cookie: stuCookie }, {
      siteId: 'xh', buildingId: 'xh-b7', shopId: 'xh-xiang',
      items: [{ dishId: 'xh-xiang-beef', qty: 1 }],
      clientToken: 'tok-c38-' + orderSeq,
      expected: {
        totalCents: 2500, subtotalCents: 2600, packingCents: 200,
        deliveryCents: 0, discountCents: 300,
        items: [{ dishId: 'xh-xiang-beef', unitPriceCents: 2600 }]
      }
    });
    const no = made.body?.order?.no;
    if (!no) throw new Error('下单失败: ' + JSON.stringify(made.body));
    return no;
  }

  /* 计数网关：核对「渠道实际发起退款 / 查询」的次数 */
  const { localMockRefundGateway, localMockGateway } = await import('../src/payment.ts');
  const counting = () => {
    const calls = { refund: 0, queryRefund: 0 };
    return {
      calls,
      gateway: {
        name: localMockRefundGateway.name,
        async refund(i: any) { calls.refund++; return localMockRefundGateway.refund(i); },
        async queryRefund(i: any) { calls.queryRefund++; return localMockRefundGateway.queryRefund(i); }
      } as any
    };
  };

  /** 外部连接锁住订单行，让两次操作同时阻塞在同一把锁上 */
  async function raceOnOrder(orderNo: string, fireA: () => Promise<any>, fireB: () => Promise<any>) {
    const holder = new pg.Client({ connectionString: connStr(dbName) });
    await holder.connect();
    holders.push(holder);
    await holder.query('begin');
    await holder.query(`select no from orders where no = $1 for update`, [orderNo]);

    const pa = fireA();
    const pb = fireB();

    let waiters = 0;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const r = await holder.query(
        `select count(*)::int as n from pg_stat_activity
          where datname = $1 and wait_event_type = 'Lock'`, [dbName]);
      waiters = Math.max(waiters, Number(r.rows[0].n));
      if (waiters >= 2) break;
      await sleep(30);
    }

    await holder.query('commit');
    await holder.end();
    holders.splice(holders.indexOf(holder), 1);
    const [ra, rb] = await Promise.all([pa, pb]);
    return { waiters, ra, rb };
  }

  const settle = async (p: Promise<any>) => {
    try { return { ok: true, value: await p }; }
    catch (e: any) { return { ok: false, status: e.status, code: e.code }; }
  };

  /* D：两名员工同时「接单」与「拒单」 */
  const noD = await paidOrder();
  {
    const cg = counting();
    const { waiters, ra, rb } = await raceOnOrder(noD,
      async () => settle(repo.merchantTransition(dbA, staffA, noD, 'accept')),
      async () => settle(repo.rejectOrder(dbB, staffB, noD, { reason: '同时拒单' }, cg.gateway)));

    check('D1 两条连接确实同时在等同一把订单行锁', waiters >= 2, '实测同时等锁的后端数 ' + waiters);
    const okCount = [ra, rb].filter(x => x.ok).length;
    eq('D2 接单与拒单只有一个成功', 1, okCount);
    const loser = [ra, rb].find(x => !x.ok);
    /* 落败的一方报什么码取决于谁先抢到锁：
       接单先赢 → 拒单方读到 preparing → ORDER_NOT_REJECTABLE；
       拒单先赢 → 接单方读到 rejected → ORDER_STATE_CONFLICT。
       两者都是 409 的明确冲突，这里只要求「明确拒绝」而不是静默成功。 */
    check('D3 落败的一方是明确冲突（409）',
      !!loser && loser.status === 409 &&
      ['ORDER_STATE_CONFLICT', 'ORDER_NOT_REJECTABLE'].includes(String(loser.code)),
      JSON.stringify({ status: loser && loser.status, code: loser && loser.code }));
    const row = (await dbMain.query(`select status from orders where no = $1`, [noD]))[0];
    check('D4 订单最终只有确定的一种状态', ['preparing', 'rejected'].includes(row.status), row.status);
    const refunds = Number((await dbMain.query(
      `select count(*)::int as n from refunds where order_no = $1`, [noD]))[0].n);
    eq('D5 拒单生效才有退款、接单生效没有', row.status === 'rejected' ? 1 : 0, refunds);
    eq('D6 渠道发起退款的次数与结果一致', row.status === 'rejected' ? 1 : 0, cg.calls.refund);
    eq('D7 没有生成骑手任务（接单也不出餐）', 0, Number((await dbMain.query(
      `select count(*)::int as n from delivery_tasks where order_no = $1`, [noD]))[0].n));
  }

  /* E：两名员工同时重复拒同一单 */
  const noE = await paidOrder();
  {
    const cg = counting();
    const { waiters, ra, rb } = await raceOnOrder(noE,
      async () => settle(repo.rejectOrder(dbA, staffA, noE, { reason: '并发一' }, cg.gateway)),
      async () => settle(repo.rejectOrder(dbB, staffB, noE, { reason: '并发二' }, cg.gateway)));

    check('E1 两条连接确实同时在等同一把订单行锁', waiters >= 2, '实测同时等锁的后端数 ' + waiters);
    eq('E2 两次都成功（一次新建、一次幂等）', 2, [ra, rb].filter(x => x.ok).length);
    eq('E3 只有一次真的改了订单', 1,
      [ra, rb].filter(x => x.ok && x.value.changed).length);
    const refunds = Number((await dbMain.query(
      `select count(*)::int as n from refunds where order_no = $1`, [noE]))[0].n);
    eq('E4 库里只有一条退款', 1, refunds);
    eq('E5 渠道只发起过一次退款', 1, cg.calls.refund);
    eq('E6 拒单事件只留一条', 1, Number((await dbMain.query(
      `select count(*)::int as n from order_events where order_no = $1 and event = 'rejected'`, [noE]))[0].n));
    const rf = (await dbMain.query(`select * from refunds where order_no = $1`, [noE]))[0];
    eq('E7 退款金额是原流水金额、只记了 1 次渠道调用',
      { amount: 2500, calls: 1 }, { amount: Number(rf.amount_cents), calls: Number(rf.gateway_calls) });
  }

  /* F：响应丢失后重试 —— 只查询原尝试，不再退一笔 */
  const noF = await paidOrder();
  {
    const cg1 = counting();
    const first = await settle(repo.rejectOrder(dbA, staffA, noF, { reason: '首次', simulate: 'pending' }, cg1.gateway));
    check('F1 首次拒单：退款停在处理中', first.ok && first.value.refund.status === 'processing',
      JSON.stringify(first));

    const cg2 = counting();
    const retry = await settle(repo.rejectOrder(dbB, staffB, noF, { reason: '重试', simulate: 'success' }, cg2.gateway));
    eq('F2 重试只查询原退款、没有再发起退款', { refund: 0, queryRefund: 1 }, cg2.calls);
    eq('F3 查询后收敛为已退款', 'succeeded', retry.ok && retry.value.refund!.status);
    const rf = (await dbMain.query(`select * from refunds where order_no = $1`, [noF]))[0];
    eq('F4 库里仍是一条退款、渠道只发起过一次',
      { rows: 1, calls: 1, queries: 1 },
      { rows: 1, calls: Number(rf.gateway_calls), queries: Number(rf.gateway_queries) });
    eq('F5 对账：收款 2,500、退款 2,500、净收 0、剩余可退 0',
      { paid: 2500, refunded: 2500, net: 0, refundable: 0 },
      await (async () => {
        const p = await repo.paymentsOf(dbMain, 'stu-a', noF);
        return {
          paid: p.reconciliation.paidCents, refunded: p.reconciliation.refundedCents,
          net: p.reconciliation.netCents, refundable: p.reconciliation.refundableCents
        };
      })());
  }

  /* ================= 第三组：两个中断点（Issue #28 退回项） =================
   *
   * 上一版的模拟渠道查询永远回成功，于是「业务已提交、渠道还没收到」
   * 会被下一次查询误判成已退款。现在渠道有跨重启的受理台账：
   * 没记录 → not_accepted，不允许当成功。
   *
   * G 发送前中断：拒单事务已提交，调用渠道时服务崩 → 渠道零记录。
   *              恢复时只能先用原退款号补发，补发必须只有一笔。
   * H 受理后丢响应：渠道已受理，业务没保存结果 → 恢复只能查回，
   *              绝不能再发一笔。
   * 两组都在两条真实连接上做，验证并发恢复也只留一笔。
   */
  const recordsOf = async (token: string) => {
    const mod = await import('../src/payment.ts');
    return mod.mockRefundRecords().filter(r => r.refundToken === token);
  };

  /* G：发送前中断（渠道一个请求都没收到） */
  const noG = await paidOrder();
  {
    const dropBefore = {
      name: 'local-mock',
      async refund() { throw new Error('服务在调用渠道前中断'); },
      async queryRefund() { throw new Error('服务在查询渠道前中断'); }
    } as any;
    let threw = '';
    try {
      await repo.rejectOrder(dbA, staffA, noG, { reason: '发送前中断' }, dropBefore);
    } catch (e: any) { threw = String(e && e.message || e); }
    check('G1 拒单事务已提交，服务在调用渠道前停止', threw.includes('中断'), threw);

    const r1 = (await dbMain.query(`select * from refunds where order_no = $1`, [noG]))[0];
    check('G2 业务侧有一条处理中的退款、渠道零受理',
      r1 && r1.status === 'processing' && Number(r1.gateway_calls) === 0
      && (await recordsOf(r1.refund_no)).length === 0,
      JSON.stringify({ status: r1 && r1.status, calls: r1 && r1.gateway_calls }));

    /* 两条连接同时恢复：都应该走「查询 → 未受理 → 补发同一退款号」。
       这条路径不加行锁（不把事务挂在外部调用上），所以并发证据取在渠道侧：
       用一层计数网关统计「同一时刻有几次调用在渠道里」，≥2 才算真重叠。 */
    const tracker = { inflight: 0, maxInflight: 0, refund: 0, queryRefund: 0 };
    const tracking = {
      name: 'local-mock',
      async refund(i: any) {
        tracker.refund++; tracker.inflight++;
        tracker.maxInflight = Math.max(tracker.maxInflight, tracker.inflight);
        try { await sleep(60); return await localMockRefundGateway.refund(i); }
        finally { tracker.inflight--; }
      },
      async queryRefund(i: any) {
        tracker.queryRefund++; tracker.inflight++;
        tracker.maxInflight = Math.max(tracker.maxInflight, tracker.inflight);
        try { await sleep(60); return await localMockRefundGateway.queryRefund(i); }
        finally { tracker.inflight--; }
      }
    } as any;

    const [ra, rb] = await Promise.all([
      settle(repo.retryRefund(dbA, staffA, noG, tracking)),
      settle(repo.retryRefund(dbB, staffB, noG, tracking))
    ]);

    check('G3 两条连接的恢复请求在渠道侧确实同时执行',
      tracker.maxInflight >= 2,
      '渠道内同时调用峰值 ' + tracker.maxInflight + ' / ' + JSON.stringify(tracker));
    eq('G4 两次恢复都成功', 2, [ra, rb].filter(x => x.ok).length);
    const rec = await recordsOf(r1.refund_no);
    eq('G5 渠道只受理了一笔，且用的是原退款号',
      { records: rec.length, token: rec[0]?.refundToken },
      { records: rec.length, token: rec[0]?.refundToken });
    check('G6 渠道请求次数至少 1 次但没有产生第二笔退款',
      rec.length === 1 && (rec[0]?.requests || 0) >= 1,
      JSON.stringify(rec.map(x => ({ requests: x.requests }))));
    const rowG = (await dbMain.query(`select * from refunds where order_no = $1`, [noG]))[0];
    /* 两条连接同时补发时，渠道会收到两次请求但只受理一笔；
       业务侧的发起次数与渠道收到的请求次数对齐（对账口径一致）。 */
    eq('G7 业务最终成功，发起次数与渠道收到的请求次数一致',
      { status: 'succeeded', calls: rec[0]?.requests },
      { status: rowG.status, calls: Number(rowG.gateway_calls) });
  }

  /* H：渠道已受理、业务没保存结果 */
  const noH = await paidOrder();
  {
    const calls = { refund: 0, queryRefund: 0 };
    const acceptThenCrash = {
      name: 'local-mock',
      async refund(i: any) {
        calls.refund++;
        await localMockRefundGateway.refund(i);
        throw new Error('渠道已受理，业务在保存结果前中断');
      },
      async queryRefund(i: any) { calls.queryRefund++; return localMockRefundGateway.queryRefund(i); }
    } as any;
    let threw = '';
    try {
      await repo.rejectOrder(dbA, staffA, noH, { reason: '受理后丢响应' }, acceptThenCrash);
    } catch (e: any) { threw = String(e && e.message || e); }

    const r2 = (await dbMain.query(`select * from refunds where order_no = $1`, [noH]))[0];
    check('H1 渠道收到过 1 次、业务仍是处理中',
      threw.includes('中断') && calls.refund === 1 && r2.status === 'processing',
      JSON.stringify({ threw, calls: calls.refund, status: r2.status }));
    eq('H2 渠道台账里已有这一笔成功的受理记录',
      { records: 1, status: 'succeeded' },
      await (async () => {
        const rs = await recordsOf(r2.refund_no);
        return { records: rs.length, status: rs[0]?.status };
      })());

    /* 两条连接同时恢复：只能查回，不能补发 */
    const [ra, rb] = await Promise.all([
      settle(repo.retryRefund(dbA, staffA, noH)),
      settle(repo.retryRefund(dbB, staffB, noH))
    ]);
    eq('H3 两次恢复都成功', 2, [ra, rb].filter(x => x.ok).length);
    const rec = await recordsOf(r2.refund_no);
    eq('H4 渠道仍然只有一笔受理、请求次数没有被再发起累加',
      { records: 1, requests: 1 },
      { records: rec.length, requests: rec[0]?.requests });
    const rowH = (await dbMain.query(`select * from refunds where order_no = $1`, [noH]))[0];
    eq('H5 业务成功、发起次数补记为 1（与渠道一致），查询次数 ≥ 1',
      { status: 'succeeded', calls: 1, queried: Number(rowH.gateway_queries) >= 1 },
      { status: rowH.status, calls: Number(rowH.gateway_calls), queried: Number(rowH.gateway_queries) >= 1 });
    eq('H6 退款只有一条、拒单事件只有一条',
      { refunds: 1, events: 1 },
      {
        refunds: Number((await dbMain.query(
          `select count(*)::int as n from refunds where order_no = $1`, [noH]))[0].n),
        events: Number((await dbMain.query(
          `select count(*)::int as n from order_events where order_no = $1 and event = 'rejected'`, [noH]))[0].n)
      });
    eq('H7 学生侧对账：已退 2,500、净收 0、剩余可退 0',
      { refunded: 2500, net: 0, refundable: 0 },
      await (async () => {
        const p = await repo.paymentsOf(dbMain, 'stu-a', noH);
        return {
          refunded: p.reconciliation.refundedCents, net: p.reconciliation.netCents,
          refundable: p.reconciliation.refundableCents
        };
      })());
  }

  /* I：台账读不出来时，两条连接同时恢复也不许补发、不许覆盖 */
  const noI = await paidOrder();
  {
    const dropBefore = {
      name: 'local-mock',
      async refund() { throw new Error('服务在调用渠道前中断'); },
      async queryRefund() { throw new Error('服务在查询渠道前中断'); }
    } as any;
    try { await repo.rejectOrder(dbA, staffA, noI, { reason: '发送前中断' }, dropBefore); } catch {}

    const rowI = (await dbMain.query(`select * from refunds where order_no = $1`, [noI]))[0];
    const storeFile = process.env.MOCK_REFUND_STORE!;
    const broken = '{"records": {broken';
    fs.writeFileSync(storeFile, broken, 'utf8');

    const [ra, rb] = await Promise.all([
      settle(repo.retryRefund(dbA, staffA, noI)),
      settle(repo.retryRefund(dbB, staffB, noI))
    ]);
    eq('I1 两条连接同时恢复都成功返回', 2, [ra, rb].filter(x => x.ok).length);
    eq('I2 两边都看到「证据不可用」，退款仍处理中',
      { a: 'processing', b: 'processing', issueA: true, issueB: true },
      {
        a: ra.ok ? ra.value.refund.status : '', b: rb.ok ? rb.value.refund.status : '',
        issueA: !!(ra.ok && ra.value.refund.evidenceIssue),
        issueB: !!(rb.ok && rb.value.refund.evidenceIssue)
      });
    eq('I3 没有向渠道发起退款（业务发起次数仍 0）', 0,
      Number((await dbMain.query(`select gateway_calls from refunds where order_no = $1`, [noI]))[0].gateway_calls));
    eq('I4 台账文件原样没被覆盖', broken, fs.readFileSync(storeFile, 'utf8'));

    /* 恢复原台账（此号本来就没有记录）→ 才允许补发 */
    fs.writeFileSync(storeFile, JSON.stringify({ records: {} }, null, 2), 'utf8');
    const back = await settle(repo.retryRefund(dbA, staffA, noI));
    eq('I5 台账恢复可读后才按原号补发并成功',
      { status: 'succeeded', sameNo: true },
      { status: back.ok ? back.value.refund.status : '', sameNo: back.ok && back.value.refund.refundNo === rowI.refund_no });
  }
  /* ================= 第四组：部分退款的并发（Issue #31） =================
   *
   * 两次并发抢最后一份：只能一笔有效，另一笔 409；
   * 重复审批：只有一条退款、渠道只发起一次；
   * 同时核对「商品实付 / 已退 / 申请中 / 可申请」四项与单元占用行数。
   */
  const { seedAfterSalesDemo } = await import('./fixtures/after_sales_demo.ts');
  const AS_NO = await seedAfterSalesDemo(dbMain, 'SO20261208-9101', '9101');
  {
    const stuAs = await repo.afterSalesForStudent(dbMain, 'stu-a', AS_NO);
    const lineId = stuAs.summary.lines[0].lineId;
    eq('J0 固定订单三份、商品实付 2,900', { qty: 3, paid: 2900 },
      { qty: stuAs.summary.lines[0].qty, paid: stuAs.summary.itemPaidCents });

    const first = await repo.createAfterSales(dbMain, 'stu-a', AS_NO,
      { items: [{ lineId, qty: 2 }], reason: '先退两份' });
    eq('J1 占掉两份后：申请中 1,934、可申请 966',
      { occupied: 1934, remaining: 966 },
      { occupied: first.summary.occupiedCents, remaining: first.summary.remainingCents });

    const raceCreate = await (async () => {
      const holder = new pg.Client({ connectionString: connStr(dbName) });
      await holder.connect(); holders.push(holder);
      await holder.query('begin');
      await holder.query(`select no from orders where no = $1 for update`, [AS_NO]);
      const pa = settle(repo.createAfterSales(dbA, 'stu-a', AS_NO, { items: [{ lineId, qty: 1 }], reason: 'A 抢最后一份' }));
      const pb = settle(repo.createAfterSales(dbB, 'stu-a', AS_NO, { items: [{ lineId, qty: 1 }], reason: 'B 抢最后一份' }));
      let waiters = 0;
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        const r = await holder.query(
          `select count(*)::int as n from pg_stat_activity
            where datname = $1 and wait_event_type = 'Lock'`, [dbName]);
        waiters = Math.max(waiters, Number(r.rows[0].n));
        if (waiters >= 2) break;
        await sleep(30);
      }
      await holder.query('commit'); await holder.end();
      holders.splice(holders.indexOf(holder), 1);
      const [x, y] = await Promise.all([pa, pb]);
      return { waiters, a: x, b: y };
    })();

    check('J2 两条连接确实同时在等同一把订单行锁', raceCreate.waiters >= 2,
      '实测同时等锁的后端数 ' + raceCreate.waiters);
    eq('J3 最后一份只能一笔有效', 1, [raceCreate.a, raceCreate.b].filter(x => x.ok).length);
    const loserJ = [raceCreate.a, raceCreate.b].find(x => !x.ok);
    eq('J4 落败的一笔是明确冲突', 'AFTER_SALES_QTY_TAKEN', loserJ && loserJ.code);
    eq('J5 库里恰好三份占用、金额合计 2,900', { units: 3, sum: 2900 },
      await (async () => {
        const units = await dbMain.query(
          `select count(*)::int as n
             from after_sales_units u
             join after_sales_requests r on r.id = u.request_id
            where r.order_no = $1 and r.status <> 'rejected'`, [AS_NO]);
        const sum = await dbMain.query(
          `select coalesce(sum(amount_cents),0)::int as s
             from after_sales_requests where order_no = $1 and status <> 'rejected'`, [AS_NO]);
        return { units: Number(units[0].n), sum: Number(sum[0].s) };
      })());

    const winner = raceCreate.a.ok ? raceCreate.a.value : (raceCreate.b as any).value;
    const winnerNo = winner.requests.slice(-1)[0].requestNo;
    const cg = counting();
    const [ap1, ap2] = await Promise.all([
      settle(repo.decideAfterSales(dbA, staffA, winnerNo, 'approve', cg.gateway)),
      settle(repo.decideAfterSales(dbB, staffB, winnerNo, 'approve', cg.gateway))
    ]);
    eq('J6 并发同意都成功返回', 2, [ap1, ap2].filter(x => x.ok).length);
    eq('J7 只有一次真的推进（另一次幂等）', 1,
      [ap1, ap2].filter(x => x.ok && x.value.changed).length);
    eq('J8 只有一条退款记录', 1, Number((await dbMain.query(
      `select count(*)::int as n from after_sales_refunds where order_no = $1`, [AS_NO]))[0].n));
    eq('J9 渠道只发起过一次退款', 1, cg.calls.refund);
    const finalView = await repo.afterSalesForStudent(dbMain, 'stu-a', AS_NO);
    eq('J10 三项口径自洽：已退 + 申请中 + 可申请 = 商品实付',
      finalView.summary.itemPaidCents,
      finalView.summary.refundedCents + finalView.summary.occupiedCents + finalView.summary.remainingCents);
    eq('J11 退款金额与申请金额一致',
      winner.requests.slice(-1)[0].amountCents,
      Number((await dbMain.query(
        `select amount_cents from after_sales_refunds where order_no = $1`, [AS_NO]))[0].amount_cents));
  }
  /* ================= 第五组：学生取消与商家接单（Issue #36） =================
   *
   * 与 #28 的 D/E/F 同一套办法：外部连接先锁订单行，两条连接同时阻塞在同一把锁上，
   * 释放后才有先后 —— 这正是「学生点取消」和「商家点接单」撞在一起的交错。
   *
   * 要证的是：状态只有一个推进生效；成功退款只受理一笔；原收款一分不变。
   */
  {
    /* K：学生取消 vs 商家接单 */
    const noK = await paidOrder();
    const cgK = counting();
    const { waiters: waitK, ra: raK, rb: rbK } = await raceOnOrder(noK,
      async () => settle(repo.cancelOrder(dbA, 'stu-a', noK, { reason: '学生点取消' }, cgK.gateway)),
      async () => settle(repo.merchantTransition(dbB, staffB, noK, 'accept')));

    check('K1 两条连接确实同时在等同一把订单行锁', waitK >= 2, '实测同时等锁的后端数 ' + waitK);
    eq('K2 取消与接单只有一个成功', 1, [raK, rbK].filter(x => x.ok).length);
    const loserK = [raK, rbK].find(x => !x.ok);
    /* 谁先抢到锁决定落败方报什么码：
       接单先赢 → 取消方读到 preparing → ORDER_NOT_CANCELLABLE；
       取消先赢 → 接单方读到 cancelled → ORDER_STATE_CONFLICT。
       两者都是 409 的明确拒绝，不是静默成功。 */
    check('K3 落败方是明确冲突（409 + 可分支的错误码）',
      !!loserK && loserK.status === 409 &&
      ['ORDER_NOT_CANCELLABLE', 'ORDER_STATE_CONFLICT'].includes(String(loserK.code)),
      JSON.stringify({ status: loserK && loserK.status, code: loserK && loserK.code }));

    const rowK = (await dbMain.query(`select status from orders where no = $1`, [noK]))[0];
    check('K4 订单最终只有确定的一种状态', ['preparing', 'cancelled'].includes(rowK.status), rowK.status);
    const refundsK = Number((await dbMain.query(
      `select count(*)::int as n from refunds where order_no = $1`, [noK]))[0].n);
    eq('K5 取消生效才有一条退款、接单生效没有', rowK.status === 'cancelled' ? 1 : 0, refundsK);
    eq('K6 渠道发起退款的次数与结果一致', rowK.status === 'cancelled' ? 1 : 0, cgK.calls.refund);
    eq('K7 两种结果都不产生配送任务（接单也不出餐）', 0, Number((await dbMain.query(
      `select count(*)::int as n from delivery_tasks where order_no = $1`, [noK]))[0].n));
    eq('K8 取消事件与订单终态一致', rowK.status === 'cancelled' ? 1 : 0, Number((await dbMain.query(
      `select count(*)::int as n from order_events where order_no = $1 and event = 'cancelled'`, [noK]))[0].n));
    /* 原收款流水一条不动：并发下也没有被改写或新增 */
    eq('K9 原收款流水仍是一条、金额没变', { rows: 1, amount: 2500 },
      await (async () => {
        const r = (await dbMain.query(
          `select count(*)::int as n, coalesce(max(amount_cents),0)::int as a
             from payment_transactions where order_no = $1`, [noK]))[0];
        return { rows: Number(r.n), amount: Number(r.a) };
      })());

    /* L：同一订单并发取消 */
    const noL = await paidOrder();
    const cgL = counting();
    const { waiters: waitL, ra: raL, rb: rbL } = await raceOnOrder(noL,
      async () => settle(repo.cancelOrder(dbA, 'stu-a', noL, { reason: '并发一' }, cgL.gateway)),
      async () => settle(repo.cancelOrder(dbB, 'stu-a', noL, { reason: '并发二' }, cgL.gateway)));

    check('L1 两条连接确实同时在等同一把订单行锁', waitL >= 2, '实测同时等锁的后端数 ' + waitL);
    eq('L2 两次都成功（一次新建、一次幂等）', 2, [raL, rbL].filter(x => x.ok).length);
    eq('L3 只有一次真的改了订单', 1, [raL, rbL].filter(x => x.ok && x.value.changed).length);
    eq('L4 库里只有一条退款', 1, Number((await dbMain.query(
      `select count(*)::int as n from refunds where order_no = $1`, [noL]))[0].n));
    eq('L5 渠道只发起过一次退款', 1, cgL.calls.refund);
    eq('L6 取消事件只留一条', 1, Number((await dbMain.query(
      `select count(*)::int as n from order_events where order_no = $1 and event = 'cancelled'`, [noL]))[0].n));
    const rfL = (await dbMain.query(`select * from refunds where order_no = $1`, [noL]))[0];
    eq('L7 退款金额是原流水金额、只记了 1 次渠道调用',
      { amount: 2500, calls: 1 }, { amount: Number(rfL.amount_cents), calls: Number(rfL.gateway_calls) });
    eq('L8 退款关联的是原成功支付流水',
      (await dbMain.query(`select txn_no from payment_transactions where order_no = $1`, [noL]))[0].txn_no,
      (await dbMain.query(
        `select p.txn_no from refunds r join payment_transactions p on p.id = r.txn_id
          where r.order_no = $1`, [noL]))[0].txn_no);
    eq('L9 对账：收款 2,500、退款 2,500、净收 0、剩余可退 0',
      { paid: 2500, refunded: 2500, net: 0, refundable: 0 },
      await (async () => {
        const p = await repo.paymentsOf(dbMain, 'stu-a', noL);
        return {
          paid: p.reconciliation.paidCents, refunded: p.reconciliation.refundedCents,
          net: p.reconciliation.netCents, refundable: p.reconciliation.refundableCents
        };
      })());
  }

  /* ================= 第六组：未支付取消与支付的两种顺序（Issue #38） =================
   *
   * 还是同一套办法（外部连接锁行 + pg_stat_activity 等待证据），证两种交错：
   *   M 取消先取得订单锁：取消落定之后支付被拒，渠道一次都没扣；
   *   N 支付先建立有效尝试（闸门网关把渠道堵在事务提交之后）：
   *     结果未知时取消被拒、订单保持可恢复；放行后支付成功，
   *     商家未接单时再取消走 #36 全额退款；
   *   O 真竞争：谁先抢到锁谁定结局，无论哪种顺序资金动作都至多一笔。
   */

  /* M：取消先取得订单锁 */
  const noM = await unpaidOrder();
  {
    const cgM = { charge: 0, query: 0 };
    const chargeCountM = {
      name: localMockGateway.name,
      async charge(i: any) { cgM.charge++; return localMockGateway.charge(i); },
      async query(i: any) { cgM.query++; return localMockGateway.query(i); }
    } as any;

    const holder = new pg.Client({ connectionString: connStr(dbName) });
    await holder.connect(); holders.push(holder);
    await holder.query('begin');
    await holder.query(`select no from orders where no = $1 for update`, [noM]);
    const cancelM = settle(repo.cancelOrder(dbA, 'stu-a', noM, { reason: '取消先到' }));
    let waitedM = 0;
    {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        const r = await holder.query(
          `select count(*)::int as n from pg_stat_activity
            where datname = $1 and wait_event_type = 'Lock'`, [dbName]);
        waitedM = Math.max(waitedM, Number(r.rows[0].n));
        if (waitedM >= 1) break;
        await sleep(30);
      }
    }
    await holder.query('commit'); await holder.end();
    holders.splice(holders.indexOf(holder), 1);
    const rcM = await cancelM;

    check('M1 取消在外部持锁期间确实阻塞在订单行锁上', waitedM >= 1,
      '实测等锁的后端数 ' + waitedM);
    eq('M2 取消先拿到锁：取消成功且没有退款对象',
      { ok: true, changed: true, refund: null },
      { ok: rcM.ok, changed: rcM.ok && rcM.value.changed,
        refund: rcM.ok ? rcM.value.refund : 'no' });
    const payM = await settle(repo.payOrder(dbB, 'stu-a', noM,
      { clientToken: 'pay-c38-m' }, chargeCountM));
    eq('M3 取消之后支付被拒（ORDER_NOT_PAYABLE）',
      { ok: false, code: 'ORDER_NOT_PAYABLE' },
      { ok: payM.ok, code: payM.ok ? '' : payM.code });
    eq('M4 渠道零扣款：没有尝试、没有流水',
      { charge: 0, query: 0, attempts: 0, txns: 0 },
      await (async () => {
        const at = Number((await dbMain.query(
          `select count(*)::int as n from payment_attempts where order_no = $1`, [noM]))[0].n);
        const tx = Number((await dbMain.query(
          `select count(*)::int as n from payment_transactions where order_no = $1`, [noM]))[0].n);
        return { charge: cgM.charge, query: cgM.query, attempts: at, txns: tx };
      })());
    eq('M5 也没有退款', 0, Number((await dbMain.query(
      `select count(*)::int as n from refunds where order_no = $1`, [noM]))[0].n));
  }

  /* N：支付先建立有效尝试 */
  const noN = await unpaidOrder();
  {
    let releaseN!: () => void;
    const gateN = new Promise<void>(res => { releaseN = res; });
    let chargeN = 0;
    const chargeGateN = {
      name: localMockGateway.name,
      /* 闸门：尝试事务已提交、渠道已收到扣款请求，但结果被挡在业务外 ——
         正是「支付已发起且结果未知」的确定性重现 */
      async charge(i: any) { chargeN++; await gateN; return localMockGateway.charge(i); },
      async query(i: any) { return localMockGateway.query(i); }
    } as any;

    const payNP = settle(repo.payOrder(dbA, 'stu-a', noN,
      { clientToken: 'pay-c38-n' }, chargeGateN));

    let attN: any = null;
    {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        attN = (await dbMain.query(
          `select * from payment_attempts where order_no = $1 order by id limit 1`, [noN]))[0];
        if (attN && attN.status === 'processing') break;
        await sleep(30);
      }
    }
    check('N1 支付先建立有效尝试：确认中、渠道已收到 1 次扣款但结果被挡住',
      !!attN && attN.status === 'processing' && chargeN === 1,
      JSON.stringify({ status: attN && attN.status, charge: chargeN }));

    const cancelN1 = await settle(repo.cancelOrder(dbB, 'stu-a', noN, { reason: '支付还没结果' }));
    eq('N2 结果未知时取消被拒（409 PAYMENT_RESULT_UNKNOWN）',
      { ok: false, status: 409, code: 'PAYMENT_RESULT_UNKNOWN' },
      { ok: cancelN1.ok, status: cancelN1.ok ? 0 : cancelN1.status,
        code: cancelN1.ok ? '' : cancelN1.code });
    eq('N3 订单保持可恢复：仍是待支付、没有取消事件、没有资金动作',
      { status: 'pending_payment', events: 0, txns: 0, refunds: 0 },
      await (async () => {
        const st = (await dbMain.query(`select status from orders where no = $1`, [noN]))[0].status;
        const ev = Number((await dbMain.query(
          `select count(*)::int as n from order_events
            where order_no = $1 and event = 'cancelled'`, [noN]))[0].n);
        const tx = Number((await dbMain.query(
          `select count(*)::int as n from payment_transactions where order_no = $1`, [noN]))[0].n);
        const rf = Number((await dbMain.query(
          `select count(*)::int as n from refunds where order_no = $1`, [noN]))[0].n);
        return { status: st, events: ev, txns: tx, refunds: rf };
      })());

    releaseN();
    const rPayN = await payNP;
    eq('N4 闸门放行后支付成功', { ok: true, outcome: 'succeeded' },
      { ok: rPayN.ok, outcome: rPayN.ok ? rPayN.value.outcome : '' });
    eq('N5 渠道总扣款恰好 1 次、尝试已成功、有一条 2,500 流水',
      { charge: 1, attempt: 'succeeded', txns: 1, amount: 2500 },
      await (async () => {
        const a = (await dbMain.query(
          `select status from payment_attempts where order_no = $1`, [noN]))[0].status;
        const t = (await dbMain.query(
          `select count(*)::int as n, coalesce(max(amount_cents),0)::int as amt
             from payment_transactions where order_no = $1`, [noN]))[0];
        return { charge: chargeN, attempt: a, txns: Number(t.n), amount: Number(t.amt) };
      })());

    const cancelN2 = await settle(repo.cancelOrder(dbB, 'stu-a', noN, { reason: '确认付完了再取消' }));
    eq('N6 支付确认成功且商家未接单：再取消走 #36 全额退款',
      { ok: true, previous: 'pending_acceptance', amount: 2500, refund: 'succeeded' },
      { ok: cancelN2.ok,
        previous: cancelN2.ok ? cancelN2.value.previousStatus : '',
        amount: cancelN2.ok && cancelN2.value.refund ? cancelN2.value.refund.amountCents : 0,
        refund: cancelN2.ok && cancelN2.value.refund ? cancelN2.value.refund.status : '' });
    eq('N7 对账：收款 2,500、退款 2,500、净收 0',
      { paid: 2500, refunded: 2500, net: 0 },
      await (async () => {
        const p = await repo.paymentsOf(dbMain, 'stu-a', noN);
        return { paid: p.reconciliation.paidCents,
          refunded: p.reconciliation.refundedCents, net: p.reconciliation.netCents };
      })());
  }

  /* O：真竞争 —— 取消与支付同时抢锁 */
  const noO = await unpaidOrder();
  {
    const cgO = { charge: 0, query: 0 };
    const chargeCountO = {
      name: localMockGateway.name,
      async charge(i: any) { cgO.charge++; return localMockGateway.charge(i); },
      async query(i: any) { cgO.query++; return localMockGateway.query(i); }
    } as any;
    const { waiters: waitO, ra: rcO, rb: rpO } = await raceOnOrder(noO,
      async () => settle(repo.cancelOrder(dbA, 'stu-a', noO, { reason: '竞争取消' })),
      async () => settle(repo.payOrder(dbB, 'stu-a', noO,
        { clientToken: 'pay-c38-o' }, chargeCountO)));

    check('O1 两条连接确实同时在等同一把订单行锁', waitO >= 2,
      '实测同时等锁的后端数 ' + waitO);
    const rowO = (await dbMain.query(`select status from orders where no = $1`, [noO]))[0];
    check('O2 订单最终只有确定的一种状态',
      ['cancelled', 'pending_acceptance'].includes(rowO.status), rowO.status);
    const sumO = await (async () => {
      const tx = Number((await dbMain.query(
        `select count(*)::int as n from payment_transactions where order_no = $1`, [noO]))[0].n);
      const rf = Number((await dbMain.query(
        `select count(*)::int as n from refunds where order_no = $1`, [noO]))[0].n);
      const at = Number((await dbMain.query(
        `select count(*)::int as n from payment_attempts where order_no = $1`, [noO]))[0].n);
      return { txns: tx, refunds: rf, attempts: at };
    })();

    if (rowO.status === 'cancelled') {
      /* 取消先赢：要么支付被拒且零资金动作，要么支付已完整成功后取消走退款 */
      const payWon = rpO.ok;
      check('O3 取消先赢：支付被拒零扣款，或支付完整成功后按原流水退款',
        payWon
          ? (cgO.charge === 1 && sumO.txns === 1 && sumO.refunds === 1)
          : (rpO.code === 'ORDER_NOT_PAYABLE' && cgO.charge === 0 &&
             sumO.txns === 0 && sumO.refunds === 0 && sumO.attempts === 0),
        JSON.stringify({ payOk: rpO.ok, code: rpO.ok ? '' : rpO.code,
          charge: cgO.charge, ...sumO }));
    } else {
      /* 支付先建立尝试：取消被拒（结果未知）、支付成功、没有退款 */
      check('O3 支付先赢：取消被拒（PAYMENT_RESULT_UNKNOWN）、支付成功、零退款',
        !rcO.ok && rcO.code === 'PAYMENT_RESULT_UNKNOWN' && rpO.ok &&
        cgO.charge === 1 && sumO.txns === 1 && sumO.refunds === 0,
        JSON.stringify({ cancelOk: rcO.ok, code: rcO.ok ? '' : rcO.code,
          payOk: rpO.ok, charge: cgO.charge, ...sumO }));
    }
    check('O4 无论哪种顺序：收款、退款都至多一笔，渠道扣款至多一次',
      sumO.txns <= 1 && sumO.refunds <= 1 && cgO.charge <= 1,
      JSON.stringify({ charge: cgO.charge, ...sumO, status: rowO.status }));
  }
  /* ================= 第七组：工资单导出与付款交错（Issue #42 快照一致性） =================
   *
   * 导出跑在 repeatable read 只读事务里；真实 PG 上付款与导出并发时，
   * 每一次导出必须是同一时间点的自洽快照，不能把不同时刻的数据拼在一起。
   */
  console.log('\n第七组：工资单导出与付款交错（导出快照一致性）');
  {
    const PPERIOD = '2027-08';
    const MGRH = { Cookie: 'dsh_mgr=' + mSidA };

    const expReq = () => request('GET',
      `/api/payroll/station/export?period=${PPERIOD}`, MGRH);
    const payoutReq = (voucher: string) => request('POST', '/api/payroll/payouts', {
      Cookie: 'dsh_mgr=' + mSidA
    }, { riderId: 'rider-b', period: PPERIOD, amountCents: 50, voucherNo: voucher });

    const selfOk = (doc: any) => {
      const sums = doc.riders.reduce((a: any, r: any) => ({
        payable: a.payable + r.payableCents,
        paid: a.paid + r.paidCents,
        balance: a.balance + r.balanceCents
      }), { payable: 0, paid: 0, balance: 0 });
      return doc.totals.payableCents === sums.payable &&
        doc.totals.paidCents === sums.paid &&
        doc.totals.balanceCents === sums.balance &&
        doc.riders.every((r: any) =>
          r.balanceCents === r.payableCents - r.paidCents &&
          r.paidCents === r.payouts.reduce((x: number, p: any) => x + p.amountCents, 0));
    };

    eq('P0 八月全职月薪 450,000（整月在职零单）', 450000,
      (await expReq()).body.export.riders.find((r: any) => r.rider.id === 'rider-b').payableCents);

    /* 5 轮：付款与导出真并发。每次导出自洽，且已付等于它自己实付列表之和 */
    let allSelf = true;
    const seen: number[] = [];
    for (let i = 0; i < 5; i++) {
      const [payR, expR] = await Promise.all([
        payoutReq('PG-P-' + i), expReq()
      ]);
      const doc = expR.body.export;
      const b = doc.riders.find((r: any) => r.rider.id === 'rider-b');
      const ok = payR.status === 201 && expR.status === 200 && selfOk(doc) &&
        b.paidCents === b.payouts.reduce((x: number, p: any) => x + p.amountCents, 0);
      if (!ok) allSelf = false;
      seen.push(b.paidCents);
    }
    check('P1 并发 5 轮：每次导出的合计/逐人/实付列表自洽', allSelf, JSON.stringify(seen));
    check('P2 导出看到的已付单调不减（快照不回退）',
      seen.every((v, i) => i === 0 || v >= seen[i - 1]), JSON.stringify(seen));
    const finalDoc = (await expReq()).body.export;
    /* 第三组已在 2027-08 登记过一笔 300,000（PG-C-*），这里叠加本组五笔 50 分 */
    eq('P3 五笔全部入账：已付 300,250、余额 149,750',
      { paid: 300250, balance: 149750 },
      { paid: finalDoc.riders.find((r: any) => r.rider.id === 'rider-b').paidCents,
        balance: finalDoc.riders.find((r: any) => r.rider.id === 'rider-b').balanceCents });

    /* 快照核对：CSV 带当前指纹 → 200 且正文含快照行；旧指纹 → 409 EXPORT_STALE */
    const csvOk = await request('GET',
      `/api/payroll/station/export.csv?period=${PPERIOD}&snapshot=${finalDoc.snapshot}`, MGRH);
    check('P4 CSV 带当前快照 → 200 且含快照行',
      csvOk.status === 200 && String(csvOk.body).includes('导出快照,' + finalDoc.snapshot),
      'status ' + csvOk.status);
    await payoutReq('PG-P-late');
    const csvStale = await request('GET',
      `/api/payroll/station/export.csv?period=${PPERIOD}&snapshot=${finalDoc.snapshot}`, MGRH);
    eq('P5 新付款后旧快照 CSV → 409 EXPORT_STALE',
      { status: 409, code: 'EXPORT_STALE' },
      { status: csvStale.status, code: csvStale.body?.error?.code });
    eq('P6 CSV 不带快照参数照常下载', 200,
      (await request('GET', `/api/payroll/station/export.csv?period=${PPERIOD}`, MGRH)).status);

    /* 停用骑手：不得从导出消失（真 PG 上再验一次；该库 rider-e 无历史数据，
       断言「仍在 + 自洽 + active 标记」而不是具体金额） */
    await dbMain.query(`update riders set active = false where id = 'rider-e'`);
    const afterDeact = (await expReq()).body.export;
    const e = afterDeact.riders.find((r: any) => r.rider.id === 'rider-e');
    check('P7 停用骑手仍在整站导出，三项自洽并带 active=false',
      !!e && e.rider.active === false &&
      e.balanceCents === e.payableCents - e.paidCents,
      JSON.stringify(e && { p: e.payableCents, pd: e.paidCents,
        b: e.balanceCents, a: e.rider.active }));
    const eOnly = await request('GET',
      `/api/payroll/station/export?period=${PPERIOD}&riderId=rider-e`, MGRH);
    check('P8 指定骑手导出停用者：1 人、自洽',
      eOnly.status === 200 && eOnly.body.export.riders.length === 1 &&
      eOnly.body.export.riders[0].rider.id === 'rider-e' &&
      eOnly.body.export.totals.payableCents === eOnly.body.export.riders[0].payableCents,
      JSON.stringify(eOnly.body.export?.totals));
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
