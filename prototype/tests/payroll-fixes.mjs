/* Issue #5 追加验收：全职工资分次实付 + 按段完成时间归入工资期间。
 *
 * 运行（仓库根目录）：
 *   node prototype/tests/payroll-fixes.mjs
 *   node prototype/tests/payroll-fixes.mjs --shots
 *
 * 场景一：全职 B 月薪 4,500，先登记 1 元、再登记余款；重复凭证与超额都要被挡住。
 * 场景二：12-31 23:30 的订单，一段当晚 23:54 入站、二段次日 00:06 送达，
 *         一段进 12 月、二段进次年 1 月（北京时间）。
 */
import { launch } from './harness.mjs';

const t = await launch();
const { BASE, cdp, evaluate, text, store, goto, hash, reload, click, type, shot, check, expect, rows, pageErrors, finish } = t;
const has = async s => (await text()).includes(s);
const S = expr => store(expr);
const SHOTS = process.argv.includes('--shots');

/* 演示时钟：北京时间 2026-12-31 23:30，24 分钟后入站、36 分钟后送达 → 跨年 */
const T0 = Date.UTC(2026, 11, 31, 15, 30, 0);

async function payOne() {
  await click('#dish-beef .addbtn');
  await hash('#/cart');
  await click('.bar .btn', '去支付');
  await click('.bar .btn', '确认支付');
  await new Promise(r => setTimeout(r, 1750));
}

/* ==================================================================
   一、全职分次实付
   ================================================================== */
console.log('\n== 一、全职 B：先 1 元，再 4,499 元 ==');
await goto(`${BASE}/app/student.html?fresh=1&area=a7#/shop/xiang`);
await payOne();
const B1 = await S('return s.orders[0].no');

await goto(`${BASE}/app/merchant.html#/desk`);
await click('#acc-' + B1);
await click('.seg button', '制作中');
await click('#cook-' + B1);

await goto(`${BASE}/app/rider.html?me=B#/hall`);
await click('#take-' + B1);
await click('.btn--signal.btn--lg', '确认取餐');
await click('.btn--signal.btn--lg', '确认入站');
await new Promise(r => setTimeout(r, 260));

await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
await goto(`${BASE}/app/admin.html#/payroll`);
await click('.tabs button', '全职');
await new Promise(r => setTimeout(r, 260));

const full0 = await store(`return Store.payroll(s,'B')`);
check('1.1 全职应付按月薪 4,500，工作量为段数', full0.due === 450000 && full0.workload.total === 1,
  JSON.stringify({ due: full0.due, wl: full0.workload }));

/* 第一笔：1 元 */
await type('#pay-amount', '1');
await type('#pay-voucher', 'P1');
await click('.btn', '登记实付');
await new Promise(r => setTimeout(r, 320));
const after1 = await store(`return Store.payroll(s,'B')`);
expect('1.2 登记 1 元后已实付', 100, after1.paid);
expect('1.3 登记 1 元后待付', 449900, after1.remain);
check('1.4 只有一笔实付记录', after1.payouts.length === 1 && after1.payouts[0].voucher === 'P1', JSON.stringify(after1.payouts));
check('1.5 应发月薪仍是 1 笔', after1.salaryDueCount === 1, JSON.stringify(after1.salaryDueCount));

/* 刷新留存：同时确认页面仍停在「全职 B」，不会跳回默认的 A */
await reload();
check('1.6a 刷新后页面仍停在全职 B', await has('王明远') && await has('全职'));
const afterReload = await store(`return Store.payroll(s,'B')`);
check('1.6 刷新后 1 元实付与待付 4,499 都还在',
  afterReload.paid === 100 && afterReload.remain === 449900 && afterReload.payouts.length === 1,
  JSON.stringify({ paid: afterReload.paid, remain: afterReload.remain, n: afterReload.payouts.length }));

/* 重复凭证 P1：不重复抵扣 */
await type('#pay-amount', '4499');
await type('#pay-voucher', 'P1');
await click('.btn', '登记实付');
await new Promise(r => setTimeout(r, 320));
const dup = await store(`return Store.payroll(s,'B')`);
expect('1.7 重复 P1 后待付仍为', 449900, dup.remain);
check('1.8 重复 P1 不新增记录', dup.payouts.length === 1, JSON.stringify(dup.payouts));

/* 超额：提示原因、不动账 */
await type('#pay-amount', '5000');
await type('#pay-voucher', 'P3');
await click('.btn', '登记实付');
await new Promise(r => setTimeout(r, 320));
const over = await store(`return Store.payroll(s,'B')`);
check('1.9 超额登记被拒且不落账',
  over.remain === 449900 && over.payouts.length === 1 &&
  !over.payouts.some(p => p.voucher === 'P3'), JSON.stringify({ remain: over.remain, n: over.payouts.length }));

/* 第二笔：余款 4,499 元 */
await type('#pay-amount', '4499');
await type('#pay-voucher', 'P2');
await click('.btn', '登记实付');
await new Promise(r => setTimeout(r, 320));
const after2 = await store(`return Store.payroll(s,'B')`);
expect('1.10 两笔合计已实付', 450000, after2.paid);
expect('1.11 结清后待付', 0, after2.remain);
check('1.12 两笔实付各自留档', after2.payouts.length === 2 && after2.payouts.map(p => p.voucher).join(',') === 'P1,P2',
  JSON.stringify(after2.payouts.map(p => [p.voucher, p.amount])));
check('1.13 站长端能查到两张凭证', await has('P1') && await has('P2'));
if (SHOTS) await shot('fix-payroll-split.png');

/* 骑手端 */
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await goto(`${BASE}/app/rider.html?me=B#/earn`);
const earnB = await text();
check('1.14 骑手端能看到两笔实付与凭证', earnB.includes('P1') && earnB.includes('P2') && earnB.includes('月薪发放'),
  earnB.split('\n').filter(l => l.includes('P1') || l.includes('P2')).join(' | '));
check('1.15 骑手端应付显示 4500.00', earnB.includes('4500.00'));

/* ==================================================================
   二、按段完成时间归入工资期间
   ================================================================== */
console.log('\n== 二、跨月：一段进 12 月、二段进次年 1 月 ==');
await goto(`${BASE}/app/student.html?fresh=1&area=a7#/shop/xiang`);
await payOne();
const X1 = await S('return s.orders[0].no');

await goto(`${BASE}/app/merchant.html#/desk`);
await click('#acc-' + X1);
await click('.seg button', '制作中');
await click('#cook-' + X1);

/* 把演示时钟拨到 2026-12-31 23:30（北京时间），订单支付时间同刻 */
await evaluate(`Store.patch(function(s){ s.t0 = ${T0}; s.orders[0].paidAt = ${T0}; })`);

await goto(`${BASE}/app/rider.html?me=A#/hall`);
await click('#take-' + X1);
await click('.btn--signal.btn--lg', '确认取餐');
await click('.btn--signal.btn--lg', '确认入站');
await new Promise(r => setTimeout(r, 260));

await goto(`${BASE}/app/rider.html?me=B#/hall`);
await click('#take-' + X1);
await click('.btn--signal.btn--lg', '确认出站');
await click('.btn--signal.btn--lg', '确认送达');
await new Promise(r => setTimeout(r, 300));

const times = await store(`var o=Store.orderBy(s,'${X1}');
  return {stationAt:o.seg1.stationAt,deliveredAt:o.seg2.deliveredAt,
    p1:Store.periodOf(o.seg1.stationAt),p2:Store.periodOf(o.seg2.deliveredAt),
    l1:Store.clockLabel(o.seg1.stationAt),l2:Store.clockLabel(o.seg2.deliveredAt)}`);
check('2.1 入站在 12-31 23:54、送达在 01-01 00:06',
  times.l1 === '12-31 23:54' && times.l2 === '01-01 00:06', JSON.stringify(times));
check('2.2 两段分属 2026-12 / 2027-01', times.p1 === '2026-12' && times.p2 === '2027-01', JSON.stringify(times));

const decA = await store(`return Store.payroll(s,'A','2026-12')`);
const janA = await store(`return Store.payroll(s,'A','2027-01')`);
check('2.3 兼职 A 的一段进 12 月', decA.rows.length === 1 && decA.rows[0].seg === 'seg1' && decA.rows[0].no === X1,
  JSON.stringify(decA.rows));
expect('2.4 A 的 12 月应付', 200, decA.due);
check('2.5 A 的 1 月没有这一段', janA.rows.length === 0, JSON.stringify(janA.rows));

const decB = await store(`return Store.payroll(s,'B','2026-12')`);
const janB = await store(`return Store.payroll(s,'B','2027-01')`);
check('2.6 全职 B 的二段进次年 1 月', janB.rows.length === 1 && janB.rows[0].seg === 'seg2' && janB.rows[0].no === X1,
  JSON.stringify(janB.rows));
check('2.7 B 的 12 月工作量不含这一段', decB.rows.length === 0 && decB.workload.total === 0, JSON.stringify(decB.workload));
check('2.8 B 的 1 月工作量计 1 段', janB.workload.total === 1 && janB.workload.seg2 === 1, JSON.stringify(janB.workload));
expect('2.9 B 的 1 月应付仍是月薪', 450000, janB.due);
expect('2.10 B 的 12 月应付也是月薪', 450000, decB.due);

/* 刷新后一致 */
await reload();
const decAfter = await store(`return Store.payroll(s,'A','2026-12')`);
const janAfter = await store(`return Store.payroll(s,'B','2027-01')`);
check('2.11 刷新后归属不变', decAfter.rows.length === 1 && janAfter.rows.length === 1,
  JSON.stringify({ dec: decAfter.rows.length, jan: janAfter.rows.length }));

/* 重复确认不改变归属与金额 */
const dupStation = await evaluate(`Store.station('${X1}','A')`);
const dupDeliver = await evaluate(`Store.deliver('${X1}','B')`);
const afterDup = await store(`return {a:Store.payroll(s,'A','2026-12'),b:Store.payroll(s,'B','2027-01')}`);
check('2.12 重复确认入站/送达后金额与条数不变',
  dupStation.dup === true && dupDeliver.dup === true &&
  afterDup.a.rows.length === 1 && afterDup.a.due === 200 &&
  afterDup.b.rows.length === 1 && afterDup.b.workload.total === 1,
  JSON.stringify({ dupStation, dupDeliver, a: afterDup.a.rows.length, b: afterDup.b.rows.length }));

/* 站长端按期间切换 */
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
await goto(`${BASE}/app/admin.html#/payroll`);
await evaluate("local.rider='A';local.payPeriod='2026-12';render()");
check('2.13 站长端 12 月能看到 A 的一段', await has(X1) && await has('一段'));
if (SHOTS) await shot('fix-payroll-dec.png');
await evaluate("local.payPeriod='2027-01';render()");
check('2.14 切到 1 月，A 这一期没有段', await has('这一期间还没有完成的段'));

await evaluate("local.rider='B';local.payPeriod='2027-01';render()");
check('2.15 站长端 1 月能看到 B 的二段', await has(X1) && await has('二段'));
if (SHOTS) await shot('fix-payroll-jan.png');

check('3.1 全程没有页面 JS 异常', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));

/* ---------------- 对照表 ---------------- */
console.log('\n== 预期值 / 实际值 ==');
rows.forEach(r => {
  const fmt = v => typeof v === 'number' && v >= 100 ? (v / 100).toFixed(2) : String(v);
  console.log(r.name.padEnd(34) + fmt(r.want).padStart(10) + fmt(r.got).padStart(10) + '  ' + (r.ok ? '✓' : '✗'));
});
const diff = rows.filter(r => !r.ok);
if (diff.length) console.log(`\n${diff.length} 项与预期不符`);

console.log(`\n订单号：全职分次 = ${B1}　跨月 = ${X1}`);
const failed = check('4.1 对照表全部一致', diff.length === 0, diff.map(d => d.name).join('、'));
process.exitCode = (await finish()) || (diff.length ? 1 : 0);
