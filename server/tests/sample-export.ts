/* 一次性样例生成（Issue #42）：复刻集成测试第四十八节的最小场景，
 * 把真实导出的 CSV 与 JSON 摘要写到 prototype/docs/ 下供验收查看。
 * 只写 docs 文件，不碰任何持久数据。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openDb } from '../src/db.ts';
import { migrate } from '../src/migrate.ts';
import { seed } from '../src/seed.ts';
import { createApp } from '../src/app.ts';

async function baseOf(s: any) {
  await new Promise<void>(r => s.once('listening', () => r()));
  return `http://127.0.0.1:${s.address().port}`;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-i42-sample-'));
const db = await openDb({ dataDir: tmp });
await migrate(db);
await seed(db);
const srv = createApp(db, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
const base = await baseOf(srv);

async function post(p: string, body: any, cookie = '') {
  const r = await fetch(base + p, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify(body)
  });
  return { status: r.status, body: await r.json().catch(() => null), cookie: r.headers.get('set-cookie') || '' };
}
async function get(p: string, cookie = '') {
  const r = await fetch(base + p, { headers: { Cookie: cookie } });
  const text = await r.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch { /* 非 JSON 保留原文 */ }
  return { status: r.status, text, body };
}

/* 会话 */
const stu = (await post('/api/session', { studentId: 'stu-a' })).cookie.match(/dsh_sid=[^;]+/)?.[0] || '';
const mgrRaw = (await post('/api/manager/session', { managerId: 'mgr-z1' })).cookie;
const MGR = 'dsh_mgr=' + (/dsh_mgr=([^;]+)/.exec(mgrRaw)?.[1] || '');
const rA = (await post('/api/rider/session', { riderId: 'rider-a' })).cookie.match(/dsh_rid=[^;]+/)?.[0] || '';
const rB = (await post('/api/rider/session', { riderId: 'rider-b' })).cookie.match(/dsh_rid=[^;]+/)?.[0] || '';
const rE = (await post('/api/rider/session', { riderId: 'rider-e' })).cookie.match(/dsh_rid=[^;]+/)?.[0] || '';
const mSess = await post('/api/merchant/session', { staffId: 'staff-xiang-1' });
const M = 'dsh_mid=' + (/dsh_mid=([^;]+)/.exec(mSess.cookie)?.[1] || '');

/* 历史调价与月中入职全职 */
await db.query(`insert into pay_rates (id, kind, amount_cents, effective_from, note)
  values ('rate-seg1-2026b', 'seg1', 250, '2026-12-15', '验收：调价从 12-15 起')`);
await db.query(`insert into riders (id, name, employment, station_id, active, hired_on)
  values ('rider-f', '小付', 'full_time', 'xh-z1', true, '2026-11-20')`);

async function readyOrder(tag: string) {
  const made = await post('/api/orders', {
    siteId: 'xh', buildingId: 'xh-b7', shopId: 'xh-xiang',
    items: [{ dishId: 'xh-xiang-beef', qty: 1 }],
    clientToken: 'tok-sample-' + tag,
    expected: {
      totalCents: 2500, subtotalCents: 2600, packingCents: 200,
      deliveryCents: 0, discountCents: 300,
      items: [{ dishId: 'xh-xiang-beef', unitPriceCents: 2600 }]
    }
  }, stu);
  if (!made.body?.order?.no) throw new Error('下单失败 ' + tag + ': ' + JSON.stringify(made).slice(0, 300));
  const no = made.body.order.no;
  await post(`/api/orders/${no}/pay`, { clientToken: 'pay-sample-' + tag }, stu);
  await post(`/api/merchant/orders/${no}/accept`, {}, M);
  await post(`/api/merchant/orders/${no}/serve`, {}, M);
  return no;
}
const taskFor = async (no: string, cookie: string) => {
  const b = await get('/api/rider/board', cookie);
  if (!b.body?.open) throw new Error('board 失败: ' + b.status + ' ' + b.text.slice(0, 200));
  return b.body.open.find((t: any) => t.order.no === no);
};
async function relay(no: string, first: string, second: string) {
  const t1 = await taskFor(no, first);
  for (const act of ['claim', 'pickup']) await post(`/api/rider/tasks/${t1.id}/${act}`, {}, first);
  await post(`/api/rider/tasks/${t1.id}/arrive`, { stationId: 'xh-z1' }, first);
  const t2 = await taskFor(no, second);
  for (const act of ['claim', 'pickup', 'deliver']) await post(`/api/rider/tasks/${t2.id}/${act}`, {}, second);
}
async function direct(no: string, who: string) {
  const t = await taskFor(no, who);
  for (const act of ['claim', 'pickup', 'deliver']) await post(`/api/rider/tasks/${t.id}/${act}`, {}, who);
}
const shift = (no: string, seg: 1 | 2, at: string) =>
  post('/api/demo/payroll/shift-completion', { orderNo: no, segment: seg, at });

/* 11 月三笔 + 跨年一笔 */
const NO1 = await readyOrder('p1'); await relay(NO1, rA, rB);
const NO2 = await readyOrder('p2'); await relay(NO2, rB, rA);
const NO3 = await readyOrder('p3'); await direct(NO3, rE);
const NO4 = await readyOrder('ny'); await relay(NO4, rA, rE);
await shift(NO1, 1, '2026-11-10T18:00:00+08:00');
await shift(NO1, 2, '2026-11-10T19:00:00+08:00');
await shift(NO2, 1, '2026-11-11T18:00:00+08:00');
await shift(NO2, 2, '2026-11-11T19:00:00+08:00');
await shift(NO3, 1, '2026-11-12T12:00:00+08:00');
await shift(NO4, 1, '2026-12-31T22:30:00+08:00');
await shift(NO4, 2, '2027-01-01T00:30:00+08:00');

/* 分次实付（凭证/备注带注入样本与转义样本） */
await post('/api/payroll/payouts', { riderId: 'rider-a', period: '2026-11', amountCents: 100,
  voucherNo: '=SUM(A1:A2)' }, MGR);
await post('/api/payroll/payouts', { riderId: 'rider-a', period: '2026-11', amountCents: 200,
  voucherNo: 'PV-48-002', note: '备注，含"引号"与\n换行🌟' }, MGR);
await post('/api/payroll/payouts', { riderId: 'rider-e', period: '2026-11', amountCents: 100,
  voucherNo: '+cmd|"/C calc"!A0', note: '@提醒，星期五' }, MGR);
await post('/api/payroll/payouts', { riderId: 'rider-b', period: '2026-11', amountCents: 200000,
  voucherNo: 'PV-48-101' }, MGR);
await post('/api/payroll/payouts', { riderId: 'rider-b', period: '2026-11', amountCents: 250000,
  voucherNo: 'PV-48-102' }, MGR);

const csv = await get('/api/payroll/station/export.csv?period=2026-11', MGR);
const json = await get('/api/payroll/station/export?period=2026-11', MGR);
const csv12 = await get('/api/payroll/station/export.csv?period=2026-12', MGR);

fs.mkdirSync('../prototype/docs', { recursive: true });
fs.writeFileSync('../prototype/docs/issue-42-sample.csv', csv.text, 'utf8');
fs.writeFileSync('../prototype/docs/issue-42-sample-2026-12.csv', csv12.text, 'utf8');
const d = json.body.export;
const summary = {
  station: d.station, period: d.period,
  riders: d.riders.map((x: any) => ({
    rider: x.rider, employment: x.employment.monthStatus, prorationPending: x.employment.prorationPending,
    workload: x.workload, lines: x.lines.length, payouts: x.payouts.length,
    payableCents: x.payableCents, paidCents: x.paidCents, balanceCents: x.balanceCents
  })),
  totals: d.totals
};
fs.writeFileSync('../prototype/docs/issue-42-sample.json', JSON.stringify(summary, null, 2), 'utf8');
console.log('CSV bytes:', Buffer.byteLength(csv.text), '| riders:', d.riders.length,
  '| totals:', JSON.stringify(d.totals));

await new Promise<void>(r => srv.close(() => r()));
await db.close();
fs.rmSync(tmp, { recursive: true, force: true });
