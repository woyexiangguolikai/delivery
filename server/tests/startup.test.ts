/* Issue #14 验收：启动前检查数据库连接与迁移版本。
 *
 * 四个场景全部用临时数据库，可重复运行，不碰 server/data/pg：
 *   1. 库只迁移到 003 → 启动失败、提示缺 004、端口没被监听
 *   2. 补迁移到 004 → 同一份数据启动成功，原有数据保留
 *   3. 完整库连续启动两次 → 不重复迁移，已有订单不变
 *   4. 数据库不可连接 → 诊断与「缺迁移」不同，且不暴露凭据
 *
 *   npm run test:startup
 */
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { openDb } from '../src/db.ts';
import { migrate } from '../src/migrate.ts';
import { seed } from '../src/seed.ts';

const CHECKS: { name: string; ok: boolean; detail?: string }[] = [];
function check(name: string, cond: boolean, detail = ''): boolean {
  CHECKS.push({ name, ok: !!cond, detail: cond ? '' : detail });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : '  ← ' + detail}`);
  return !!cond;
}
function eq(name: string, want: unknown, got: unknown): boolean {
  const ok = JSON.stringify(want) === JSON.stringify(got);
  return check(name, ok, `预期 ${JSON.stringify(want)} / 实际 ${JSON.stringify(got)}`);
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = path.resolve(HERE, '..');
const MIGRATIONS = path.join(SERVER_ROOT, 'migrations');
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function freePort(): Promise<number> {
  return await new Promise<number>(resolve => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}

interface Launched {
  proc: ChildProcess;
  text: () => string;
  exit: (ms?: number) => Promise<number | null>;
  waitFor: (re: RegExp, ms?: number) => Promise<boolean>;
}

function spawnServer(env: Record<string, string>): Launched {
  const proc = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    cwd: SERVER_ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  let out = '';
  proc.stdout!.on('data', d => { out += String(d); });
  proc.stderr!.on('data', d => { out += String(d); });

  return {
    proc,
    text: () => out,
    exit: (ms = 25000) => new Promise<number | null>(resolve => {
      if (proc.exitCode !== null) { resolve(proc.exitCode); return; }
      const timer = setTimeout(() => resolve(null), ms);
      proc.once('exit', code => { clearTimeout(timer); resolve(code); });
    }),
    waitFor: async (re: RegExp, ms = 25000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        if (re.test(out)) return true;
        if (proc.exitCode !== null) return re.test(out);
        await sleep(120);
      }
      return false;
    }
  };
}

async function stop(s: Launched): Promise<void> {
  if (s.proc.exitCode === null) s.proc.kill('SIGTERM');
  await s.exit(8000);
}

async function httpStatus(url: string): Promise<number> {
  try {
    const r = await fetch(url);
    return r.status;
  } catch {
    return -1;   // 连不上 = 端口没监听
  }
}

const SEED = path.join(SERVER_ROOT, 'seed');

/**
 * 只用 001–003 的迁移目录，造一个「只迁移到 003」的库。
 * 种子也只能用 003 那个年代的那几份 —— 后面几份（例如商家员工表）在 003 的库里根本不存在，
 * 拿它去 seed 会在「建库」这一步就撞上 relation does not exist，测的就不是启动检查了。
 */
function legacyMigrationDir(): string {
  const dir = tmp('dsh-i14-mig-');
  for (const f of ['001_schema.sql', '002_quote_rules.sql', '003_orders.sql']) {
    fs.copyFileSync(path.join(MIGRATIONS, f), path.join(dir, f));
  }
  return dir;
}

function legacySeedDir(): string {
  const dir = tmp('dsh-i14-seed-');
  for (const f of ['001_demo.sql', '002_quote_rules.sql', '003_students.sql']) {
    fs.copyFileSync(path.join(SEED, f), path.join(dir, f));
  }
  return dir;
}

const work: string[] = [];
try {
  /* 迁移总数现算：新增迁移不该让断言静默过期 */
  const MIGRATION_FILES = fs.readdirSync(path.join(SERVER_ROOT, 'migrations'))
    .filter(f => f.endsWith('.sql')).sort();
  const MIGRATIONS_COUNT = MIGRATION_FILES.length;
  /* ================= 1. 只迁移到 003 ================= */
  console.log('\n一、库只迁移到 003：启动失败，服务不接请求');

  const dir1 = tmp('dsh-i14-003-');
  const migDir = legacyMigrationDir();
  const seedDir = legacySeedDir();
  work.push(dir1, migDir, seedDir);

  {
    const db = await openDb({ dataDir: dir1 });
    const m = await migrate(db, migDir);
    await seed(db, seedDir);             // 有数据，才能验证「补迁移后保留」
    await db.close();
    eq('1.0 造出一个只到 003 的库', 3, m.applied.length);
  }

  const port1 = await freePort();
  const s1 = spawnServer({ PGLITE_DIR: dir1, PORT: String(port1), SERVE_STATIC: '0' });
  const code1 = await s1.exit();

  eq('1.1 启动以非零状态退出', 2, code1);
  check('1.2 日志说清是迁移不完整', /缺少 \d+ 个迁移/.test(s1.text()), s1.text().slice(0, 300));
  check('1.3 日志列出缺失的 004', /004_sessions\.sql/.test(s1.text()), s1.text().slice(0, 300));
  check('1.4 日志给出 npm run db:migrate', /npm run db:migrate/.test(s1.text()));
  check('1.5 日志说明不会自动迁移', /没有自动迁移/.test(s1.text()));
  eq('1.6 端口没有被监听（请求连不上）', -1, await httpStatus(`http://127.0.0.1:${port1}/api/health`));
  check('1.7 失败发生在监听之前（日志没有服务启动记录）',
    !/\[server\] 学生首页|\[server\] 仅 API/.test(s1.text()));

  {
    const db = await openDb({ dataDir: dir1 });
    const rows = await db.query(`select version from schema_migrations`);
    eq('1.8 检查本身没有补迁移（版本仍是 3 个）', 3, rows.length);
    const shops = await db.query(`select count(*)::int c from shops`);
    eq('1.9 也没有改动数据（门店仍是 8 家）', 8, shops[0].c);
    await db.close();
  }

  /* ================= 2. 补迁移到 004 ================= */
  console.log('\n二、补到 004 后，同一份数据可以正常启动');

  {
    const db = await openDb({ dataDir: dir1 });
    const m = await migrate(db);          // 用真实迁移目录补齐
    eq('2.1 补齐后只差的那几个迁移被应用',
      MIGRATION_FILES.slice(3), m.applied);
    await db.close();
  }

  const port2 = await freePort();
  const s2 = spawnServer({ PGLITE_DIR: dir1, PORT: String(port2), SERVE_STATIC: '0' });
  const started2 = await s2.waitFor(/\[server\] 仅 API/);
  check('2.2 补齐后启动成功', started2, s2.text().slice(-400));
  check('2.3 启动日志报告迁移与代码一致',
    new RegExp(`迁移已应用 ${MIGRATIONS_COUNT} 个，与代码一致`).test(s2.text()));
  eq('2.4 服务可以接受请求', 200, await httpStatus(`http://127.0.0.1:${port2}/api/health`));
  await stop(s2);

  {
    const db = await openDb({ dataDir: dir1 });
    const shops = await db.query(`select count(*)::int c from shops`);
    const dishes = await db.query(`select count(*)::int c from dishes`);
    eq('2.5 原有门店数据保留', 8, shops[0].c);
    eq('2.6 原有菜品数据保留', 18, dishes[0].c);
    await db.close();
  }

  /* ================= 3. 完整库连续启动两次 ================= */
  console.log('\n三、完整库连续启动两次：不重复迁移，已有订单不变');

  const dir3 = tmp('dsh-i14-full-');
  work.push(dir3);
  {
    const db = await openDb({ dataDir: dir3 });
    await migrate(db);
    await seed(db);
    await db.close();
  }

  const port3 = await freePort();
  const env3 = { PGLITE_DIR: dir3, PORT: String(port3), SERVE_STATIC: '0', DEMO_OPS: '1' };
  const s3 = spawnServer(env3);
  await s3.waitFor(/\[server\] 仅 API/);

  /* 在库里留一笔订单，验证重启不会动它 */
  const sess = await fetch(`http://127.0.0.1:${port3}/api/session`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ studentId: 'stu-a' })
  });
  const cookie = (/dsh_sid=([^;]+)/.exec(sess.headers.get('set-cookie') || '') || [])[1] || '';
  const created = await fetch(`http://127.0.0.1:${port3}/api/orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: `dsh_sid=${cookie}` },
    body: JSON.stringify({
      siteId: 'xh', buildingId: 'xh-b7', shopId: 'xh-xiang',
      items: [{ dishId: 'xh-xiang-beef', qty: 1 }],
      clientToken: 'tok-i14-0001',
      expected: {
        totalCents: 2500, subtotalCents: 2600, packingCents: 200,
        deliveryCents: 0, discountCents: 300,
        items: [{ dishId: 'xh-xiang-beef', unitPriceCents: 2600 }]
      }
    })
  });
  const orderJson: any = await created.json();
  eq('3.0 先建一笔订单', 201, created.status);
  const orderNo = orderJson.order.no;
  await stop(s3);

  const firstLog = s3.text();
  check('3.1 第一次启动也做了迁移检查', /\[启动检查\] 通过/.test(firstLog));
  check('3.2 第一次启动没有执行迁移（迁移早已齐）', !/新执行/.test(firstLog));

  const s4 = spawnServer(env3);
  await s4.waitFor(/\[server\] 仅 API/);
  check('3.3 第二次启动同样通过检查', /\[启动检查\] 通过/.test(s4.text()));
  check('3.4 第二次启动没有重复迁移', !/新执行/.test(s4.text()));

  const again = await fetch(`http://127.0.0.1:${port3}/api/orders/${encodeURIComponent(orderNo)}`,
    { headers: { Cookie: `dsh_sid=${cookie}` } });
  eq('3.5 重启后订单仍可读', 200, again.status);
  const againJson: any = await again.json();
  eq('3.6 订单金额没被改动', orderJson.order.amounts, againJson.order.amounts);
  eq('3.7 订单状态仍是待支付', 'pending_payment', againJson.order.status);
  await stop(s4);

  {
    const db = await openDb({ dataDir: dir3 });
    const migs = await db.query(`select count(*)::int c from schema_migrations`);
    const orders = await db.query(`select count(*)::int c from orders`);
    eq('3.8 迁移表行数没变（没有重复应用）', MIGRATIONS_COUNT, migs[0].c);
    eq('3.9 订单表仍是 1 笔（没有被清空或重放）', 1, orders[0].c);
    await db.close();
  }

  /* ================= 4. 数据库不可连接 ================= */
  console.log('\n四、数据库不可连接：诊断不同，且不暴露凭据');

  const deadPort = await freePort();
  const secretUrl = `postgres://app:not_a_secret_test_canary@127.0.0.1:${deadPort}/demo?sslmode=disable`;
  const port4 = await freePort();
  const s5 = spawnServer({ DATABASE_URL: secretUrl, PORT: String(port4), SERVE_STATIC: '0' });
  const code4 = await s5.exit();
  const log4 = s5.text();

  eq('4.1 连不上时也以非零状态退出', 2, code4);
  check('4.2 日志说「连不上数据库」', /连不上数据库/.test(log4), log4.slice(0, 300));
  check('4.3 与「缺迁移」是不同的诊断', !/缺少 \d+ 个迁移|npm run db:migrate/.test(log4), log4.slice(0, 300));
  check('4.4 日志不含密码', !log4.includes('not_a_secret_test_canary'), log4.slice(0, 300));
  check('4.5 日志不含完整连接串', !log4.includes(secretUrl) && !/postgres:\/\/app/.test(log4));
  check('4.6 日志给出目标主机与端口（便于排查，但不含账号）',
    log4.includes(`127.0.0.1:${deadPort}`), log4.slice(0, 300));
  check('4.7 提示如何处理', /确认数据库已启动/.test(log4));
  eq('4.8 端口没有被监听', -1, await httpStatus(`http://127.0.0.1:${port4}/api/health`));

  /* ================= 5. 发布包迁移清单（#16） ================= */
  console.log('\n五、发布包迁移清单：缺目录 / 空目录 / 正常匹配 / 库多出版本');

  const emptyMigDir = tmp('dsh-i16-empty-');
  work.push(emptyMigDir);
  fs.writeFileSync(path.join(emptyMigDir, 'README.txt'), '这个目录里没有 .sql\n');

  const goodMigDir = tmp('dsh-i16-good-');
  work.push(goodMigDir);
  for (const f of fs.readdirSync(MIGRATIONS)) {
    if (f.endsWith('.sql')) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(goodMigDir, f));
  }

  /* 5.1 缺目录：连数据库都不该打开 */
  const ghostDir = path.join(os.tmpdir(), 'dsh-i16-ghost-' + Date.now());
  const portM1 = await freePort();
  const sM1 = spawnServer({
    MIGRATIONS_DIR: ghostDir, PGLITE_DIR: ghostDir + '-db',
    PORT: String(portM1), SERVE_STATIC: '0'
  });
  const codeM1 = await sM1.exit();
  eq('5.1 缺迁移目录 → 退出码 2', 2, codeM1);
  check('5.2 日志点名「发布包的迁移文件缺失，请恢复完整发布包」',
    sM1.text().includes('发布包的迁移文件缺失，请恢复完整发布包'), sM1.text().slice(0, 300));
  check('5.3 日志写明是「迁移目录不存在」', /迁移目录不存在/.test(sM1.text()));
  check('5.4 日志明确不要去重置数据库', /不需要重置或清空数据库/.test(sM1.text()));
  check('5.5 日志没有把运维引向 db:migrate（那不是包的问题）',
    !/npm run db:migrate/.test(sM1.text()), sM1.text().slice(0, 300));
  eq('5.6 端口没有被监听', -1, await httpStatus(`http://127.0.0.1:${portM1}/api/health`));
  eq('5.7 没有创建迁移目录', false, fs.existsSync(ghostDir));
  eq('5.8 连数据库目录都没有创建（没打开过库）', false, fs.existsSync(ghostDir + '-db'));

  /* 5.2 空目录：有数据也不能被动过 */
  {
    const db = await openDb({ dataDir: dir3 });
    const before = await db.query(`select count(*)::int c from shops`);
    const beforeOrd = await db.query(`select count(*)::int c from orders`);
    await db.close();
    const portM2 = await freePort();
    const sM2 = spawnServer({
      MIGRATIONS_DIR: emptyMigDir, PGLITE_DIR: dir3,
      PORT: String(portM2), SERVE_STATIC: '0'
    });
    const codeM2 = await sM2.exit();
    eq('5.9 空迁移目录 → 退出码 2', 2, codeM2);
    check('5.10 日志同样是「发布包的迁移文件缺失」',
      sM2.text().includes('发布包的迁移文件缺失，请恢复完整发布包'), sM2.text().slice(0, 300));
    check('5.11 日志区分出「有目录但没有 .sql」', /没有 \.sql/.test(sM2.text()));
    eq('5.12 空目录场景也没有监听', -1, await httpStatus(`http://127.0.0.1:${portM2}/api/health`));

    const db2 = await openDb({ dataDir: dir3 });
    eq('5.13 门店数据没被动过', before[0].c, (await db2.query(`select count(*)::int c from shops`))[0].c);
    eq('5.14 订单数据没被动过', beforeOrd[0].c, (await db2.query(`select count(*)::int c from orders`))[0].c);
    const migs = await db2.query(`select count(*)::int c from schema_migrations`);
    eq('5.15 迁移版本没被补写', MIGRATIONS_COUNT, migs[0].c);
    await db2.close();
  }

  /* 5.3 正常匹配：换成一份临时复制出来的完整迁移目录，也该启动 */
  const portM3 = await freePort();
  const sM3 = spawnServer({
    MIGRATIONS_DIR: goodMigDir, PGLITE_DIR: dir3,
    PORT: String(portM3), SERVE_STATIC: '0'
  });
  check('5.16 正常清单可以启动', await sM3.waitFor(/\[server\] 仅 API/), sM3.text().slice(-300));
    check('5.17 日志说「迁移已应用 N 个，与代码一致」',
      new RegExp(`迁移已应用 ${MIGRATIONS_COUNT} 个，与代码一致`).test(sM3.text()),
      sM3.text().slice(0, 300));
  eq('5.18 正常清单下能接受请求', 200, await httpStatus(`http://127.0.0.1:${portM3}/api/health`));
  await stop(sM3);

  /* 5.4 库里多出版本：只告警，照常启动，但不能说「与代码一致」 */
  {
    const db = await openDb({ dataDir: dir3 });
    await db.query(`insert into schema_migrations (version) values ('999_future.sql')`);
    await db.close();
  }
  const portM4 = await freePort();
  const sM4 = spawnServer({ PGLITE_DIR: dir3, PORT: String(portM4), SERVE_STATIC: '0' });
  check('5.19 库里有额外迁移也照常启动', await sM4.waitFor(/\[server\] 仅 API/), sM4.text().slice(-300));
  const logM4 = sM4.text();
  check('5.20 日志说「所需迁移已齐」', /所需迁移已齐/.test(logM4), logM4.slice(0, 400));
  check('5.21 同时不说「与代码一致」', !/与代码一致/.test(logM4), logM4.slice(0, 400));
  check('5.22 点名多出来的版本', logM4.includes('999_future.sql'), logM4.slice(0, 400));
  eq('5.23 仍然能接受请求', 200, await httpStatus(`http://127.0.0.1:${portM4}/api/health`));
  await stop(sM4);

  /* ---------------- 六、预检 CLI（systemd ExecStartPre 用的那个入口） ----------------
   *
   * 与上面启动检查是同一套逻辑，但作为独立命令跑：成功退出 0，失败退出非 0，
   * 只读、不迁移、不监听端口。
   */
  const runPreflight = (env: Record<string, string>) => new Promise<{ code: number | null; out: string; err: string }>(resolve => {
    const p = spawn(process.execPath, ['--import', 'tsx', 'src/preflight-cli.ts'], {
      cwd: SERVER_ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
    });
    let out = '', err = '';
    p.stdout!.on('data', d => { out += d; });
    p.stderr!.on('data', d => { err += d; });
    p.on('exit', code => resolve({ code, out, err }));
  });

  const cliRoot = tmp('dsh-startup-cli-');
  work.push(cliRoot);
  const cliGood = path.join(cliRoot, 'cli-good');
  {
    const db = await openDb({ dataDir: cliGood });
    await migrate(db);
    await db.close();
  }
  const okRun = await runPreflight({ PGLITE_DIR: cliGood });
  check('6.1 预检 CLI：迁移齐全时退出 0', okRun.code === 0, (okRun.err || okRun.out).slice(0, 300));
  check('6.2 预检 CLI 会说明「只读、未迁移」', /只读/.test(okRun.out), okRun.out.slice(0, 300));

  const freshCli = path.join(cliRoot, 'cli-fresh');
  const badRun = await runPreflight({ PGLITE_DIR: freshCli });
  check('6.3 预检 CLI：空库未迁移时退出非 0', badRun.code !== 0, String(badRun.code));
  check('6.4 并说明缺少哪些迁移', /缺少 \d+ 个迁移/.test(badRun.err), badRun.err.slice(0, 300));

  const emptyManifest = path.join(cliRoot, 'cli-empty-migrations');
  fs.mkdirSync(emptyManifest, { recursive: true });
  const manRun = await runPreflight({ PGLITE_DIR: cliGood, MIGRATIONS_DIR: emptyManifest });
  check('6.5 预检 CLI：发布包缺迁移目录时退出 2', manRun.code === 2, String(manRun.code));
  check('6.6 并明确「发布包的迁移文件缺失」', /发布包的迁移文件缺失/.test(manRun.err), manRun.err.slice(0, 300));

  /* ---------------- 汇总 ---------------- */

  const failed = CHECKS.filter(c => !c.ok);
  console.log(`\n${CHECKS.length - failed.length}/${CHECKS.length} 通过`);
  if (failed.length) {
    console.log('失败：\n' + failed.map(f => ' - ' + f.name + (f.detail ? ' :: ' + f.detail : '')).join('\n'));
  }
  process.exit(failed.length ? 1 : 0);
} catch (e) {
  console.error('\n[致命] 测试中断：', e);
  process.exit(1);
} finally {
  await sleep(200);
  for (const d of work) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* PGlite 句柄可能还没释放 */ }
  }
}
