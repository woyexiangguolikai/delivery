/* Issue #5 验收：骑手身份与段次解耦、线下发薪可核验。
 *
 * 运行（仓库根目录）：
 *   node prototype/tests/issue5.mjs
 *   node prototype/tests/issue5.mjs --shots
 *
 * 两笔订单，段次互换：
 *   第一单：A（兼职）送一段 → B（全职）抢二段并送达
 *   第二单：B（全职）送一段 → A（兼职）抢二段并送达
 * 验收单价：一段 2.00、二段 3.00（仅测试用）；全职按当月月薪 4,500.00。
 */
import { launch } from './harness.mjs';

const t = await launch();
const { BASE, cdp, evaluate, text, store, goto, hash, reload, click, type, shot, check, expect, rows, pageErrors, finish } = t;
const has = async s => (await text()).includes(s);
const S = expr => store(expr);
const SHOTS = process.argv.includes('--shots');

/* ==================================================================
   0. 两笔订单
   ================================================================== */
console.log('\n== 0. 建两笔订单 ==');
await goto(`${BASE}/app/student.html?fresh=1&area=a7#/shop/xiang`);

async function payOnce() {
  await click('#dish-beef .addbtn');
  await hash('#/cart');
  await click('.bar .btn', '去支付');
  await click('.bar .btn', '确认支付');
  await new Promise(r => setTimeout(r, 1750));
}

await payOnce();
await hash('#/shop/xiang');
await payOnce();
const orders = await S('return s.orders.map(o=>o.no)');
check('0.1 两笔订单都已生成', orders.length === 2, JSON.stringify(orders));
const O1 = orders[0], O2 = orders[1];

/* 先离开 ?fresh=1，后面刷新才不会被重置 */
await goto(`${BASE}/app/student.html#/orders`);

/* 商家：两单都接单 + 出餐 */
await goto(`${BASE}/app/merchant.html#/desk`);
await click('#acc-' + O1);
await click('#acc-' + O2);
await click('.seg button', '制作中');
await click('#cook-' + O1);
await click('#cook-' + O2);
const ready = await store(`return [Store.orderBy(s,'${O1}').status,Store.orderBy(s,'${O2}').status]`);
check('0.2 两单都到「待取」', ready[0] === 'ready' && ready[1] === 'ready', JSON.stringify(ready));

/* ==================================================================
   1. 第一单：A 送一段，B 抢二段
   ================================================================== */
console.log('\n== 1. 第一单：兼职 A 一段 → 全职 B 二段 ==');
await goto(`${BASE}/app/rider.html?me=A#/hall`);
const hallA = await store(`return Store.riderTasks(s,'A').map(x=>x.no+':'+x.kind)`);
check('1.1 A 的大厅能看到两单的一段（谁都能接）', hallA.length === 2, JSON.stringify(hallA));

await click('#take-' + O1);
await new Promise(r => setTimeout(r, 260));
const claimed1 = await store(`var o=Store.orderBy(s,'${O1}');return {rider:o.seg1.rider,status:o.status}`);
check('1.2 A 抢到第一单的一段，段次记在实际骑手名下',
  claimed1.rider === 'A' && claimed1.status === 'seg1Claimed', JSON.stringify(claimed1));

await click('.btn--signal.btn--lg', '确认取餐');
await click('.btn--signal.btn--lg', '确认入站');
await new Promise(r => setTimeout(r, 260));

/* 重复确认入站：不重复开二段 */
const dupStation = await evaluate(`Store.station('${O1}','A')`);
const seg2Tasks = await store(`return Store.riderTasks(s,'B').filter(x=>x.no==='${O1}')`);
check('1.3 重复确认入站被识别为重复', dupStation.ok === true && dupStation.dup === true, JSON.stringify(dupStation));
check('1.4 入站后只开放一条二段任务', seg2Tasks.length === 1 && seg2Tasks[0].kind === 'seg2', JSON.stringify(seg2Tasks));

/* 学生视角：中转期间只有「配送中」 */
await goto(`${BASE}/app/student.html#/order?no=` + encodeURIComponent(O1));
const stu1 = await store(`return {label:Store.studentState(s,'${O1}').label,status:Store.orderBy(s,'${O1}').status}`);
check('1.5 中转期间学生只看到「配送中」', stu1.label === '配送中' && stu1.status === 'atStation', JSON.stringify(stu1));

/* B 抢二段并送达 */
await goto(`${BASE}/app/rider.html?me=B#/hall`);
await click('#take-' + O1);
await new Promise(r => setTimeout(r, 260));
const claimed2 = await store(`var o=Store.orderBy(s,'${O1}');return {rider:o.seg2.rider,status:o.status}`);
check('1.6 B 抢到第一单的二段', claimed2.rider === 'B' && claimed2.status === 'seg2Claimed', JSON.stringify(claimed2));

await click('.btn--signal.btn--lg', '确认出站');
const stu2 = await store(`return Store.studentState(s,'${O1}').label`);
check('1.7 接续期间学生仍只看到「配送中」', stu2 === '配送中', stu2);
await click('.btn--signal.btn--lg', '确认送达');
await new Promise(r => setTimeout(r, 260));

const dupDeliver = await evaluate(`Store.deliver('${O1}','B')`);
const afterDeliver = await store(`var o=Store.orderBy(s,'${O1}');
  return {status:o.status,seg1:o.seg1.rider,seg2:o.seg2.rider,rows:Store.segmentRows(s,'B').filter(r=>r.no==='${O1}').length}`);
check('1.8 第一单送达，段次记录为 A 一段 / B 二段',
  afterDeliver.status === 'delivered' && afterDeliver.seg1 === 'A' && afterDeliver.seg2 === 'B', JSON.stringify(afterDeliver));
check('1.9 重复确认送达不重复记工作量',
  dupDeliver.ok === true && dupDeliver.dup === true && afterDeliver.rows === 1, JSON.stringify({ dupDeliver, rows: afterDeliver.rows }));

/* 学生：已送达，不是已取餐（已取餐只指学生实际取餐） */
await goto(`${BASE}/app/student.html#/order?no=` + encodeURIComponent(O1));
const t110 = await text();
check('1.10 送达后学生是「已送达」，不是「已取餐」', t110.includes('已送达') && !t110.includes('已取餐'),
  JSON.stringify(t110.split('\n').filter(l => l.includes('取餐') || l.includes('已送达'))));

/* ==================================================================
   2. 第二单：B 送一段，A 抢二段（互换）
   ================================================================== */
console.log('\n== 2. 第二单：全职 B 一段 → 兼职 A 二段（互换） ==');
await goto(`${BASE}/app/rider.html?me=B#/hall`);
await click('#take-' + O2);
await new Promise(r => setTimeout(r, 260));
const b1 = await store(`var o=Store.orderBy(s,'${O2}');return {rider:o.seg1.rider,status:o.status}`);
check('2.1 全职 B 也能接一段', b1.rider === 'B' && b1.status === 'seg1Claimed', JSON.stringify(b1));

await click('.btn--signal.btn--lg', '确认取餐');
await click('.btn--signal.btn--lg', '确认入站');
await new Promise(r => setTimeout(r, 260));

/* A 从正常页面抢二段；紧接着模拟 B 同时点了同一段，只有第一个成功 */
await goto(`${BASE}/app/rider.html?me=A#/hall`);
await click('#take-' + O2);
await new Promise(r => setTimeout(r, 260));
const raceB = await evaluate(`Store.claimSeg2('${O2}','B')`);
check('2.2 同一任务同时被抢，只有一人成功', raceB.ok === false && raceB.block === 'taken' && raceB.by === 'A',
  JSON.stringify(raceB));
check('2.3 二段落在先抢到的 A 名下', (await store(`return Store.orderBy(s,'${O2}').seg2.rider`)) === 'A');
const a2 = await store(`var o=Store.orderBy(s,'${O2}');return {rider:o.seg2.rider,status:o.status}`);
check('2.4 A 接到第二单二段（跨单切换后仍落到正确订单）', a2.rider === 'A' && a2.status === 'seg2Claimed', JSON.stringify(a2));

await click('.btn--signal.btn--lg', '确认出站');
await click('.btn--signal.btn--lg', '确认送达');
await new Promise(r => setTimeout(r, 260));

const both = await store(`var o1=Store.orderBy(s,'${O1}'),o2=Store.orderBy(s,'${O2}');
  return {o1:[o1.seg1.rider,o1.seg2.rider,o1.status],o2:[o2.seg1.rider,o2.seg2.rider,o2.status]}`);
check('2.5 两单段次互换完成', JSON.stringify(both.o1) === JSON.stringify(['A', 'B', 'delivered']) &&
  JSON.stringify(both.o2) === JSON.stringify(['B', 'A', 'delivered']), JSON.stringify(both));

/* ==================================================================
   3. 薪酬按实际完成的段核算
   ================================================================== */
console.log('\n== 3. 按实际段次核算 ==');
const payA = await store(`return Store.payroll(s,'A')`);
const payB = await store(`return Store.payroll(s,'B')`);
check('3.1 A 的明细是两段：第一单一段 + 第二单二段',
  payA.rows.length === 2 &&
  payA.rows.some(r => r.no === O1 && r.seg === 'seg1' && r.amount === 200) &&
  payA.rows.some(r => r.no === O2 && r.seg === 'seg2' && r.amount === 300),
  JSON.stringify(payA.rows));
expect('3.2 A 应付', 500, payA.due);
check('3.3 B 的工作量是一段、二段各一次', payB.workload.seg1 === 1 && payB.workload.seg2 === 1, JSON.stringify(payB.workload));
expect('3.4 B 应付（月薪）', 450000, payB.due);
check('3.5 全职的段次只计工作量，计件金额不进应付',
  payB.type === 'full' && payB.piece === 500 && payB.due === 450000, JSON.stringify({ piece: payB.piece, due: payB.due }));

/* 学生视角仍只看到配送中/已送达，不泄露段次 */
await goto(`${BASE}/app/student.html#/order?no=` + encodeURIComponent(O2));
const stuTxt = await text();
const segHits = stuTxt.split('\n').filter(l => l.includes('一段') || l.includes('二段'));
check('3.6 学生端不出现「一段 / 二段」字样', segHits.length === 0, JSON.stringify(segHits));
if (SHOTS) await shot('issue5-student-order.png');

/* ==================================================================
   4. 站长登记线下发放（兼职 A 的 5 元）
   ================================================================== */
console.log('\n== 4. 线下发放：先 2 元，再 3 元 ==');
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
await goto(`${BASE}/app/admin.html#/payroll`);

const startPay = await store(`return Store.payroll(s,'A')`);
check('4.1 站长看到 A 的应付 5.00 / 已登记 0 / 待付 5.00',
  startPay.due === 500 && startPay.paid === 0 && startPay.remain === 500, JSON.stringify(startPay));
check('4.2 页面显示应付、已登记实付、待付三项', await has('应付') && await has('已登记实付') && await has('待付余额'));

await type('#pay-amount', '2');
await type('#pay-voucher', 'PAY-TEST-001');
await click('.btn', '登记实付');
await new Promise(r => setTimeout(r, 320));
const after2 = await store(`return Store.payroll(s,'A')`);
expect('4.3 登记 2 元后已登记实付', 200, after2.paid);
expect('4.4 待付余额', 300, after2.remain);
check('4.5 留了一条发放记录', after2.payouts.length === 1 && after2.payouts[0].voucher === 'PAY-TEST-001', JSON.stringify(after2.payouts));
if (SHOTS) await shot('issue5-payroll-after-2.png');

/* 刷新后同一笔仍在 */
await reload();
const afterReload = await store(`return Store.payroll(s,'A')`);
check('4.6 刷新后登记还在，待付仍是 3.00',
  afterReload.payouts.length === 1 && afterReload.remain === 300, JSON.stringify(afterReload));

/* 重复凭证：不重复抵扣 */
await type('#pay-amount', '3');
await type('#pay-voucher', 'PAY-TEST-001');
await click('.btn', '登记实付');
await new Promise(r => setTimeout(r, 320));
const dupPay = await store(`return Store.payroll(s,'A')`);
check('4.7 重复凭证被识别，记录不增加', dupPay.payouts.length === 1, JSON.stringify(dupPay.payouts));
expect('4.8 重复凭证后待付仍为', 300, dupPay.remain);

/* 换一张凭证登记 3 元，余额归零 */
await type('#pay-amount', '3');
await type('#pay-voucher', 'PAY-TEST-002');
await click('.btn', '登记实付');
await new Promise(r => setTimeout(r, 320));
const settled = await store(`return Store.payroll(s,'A')`);
expect('4.9 结清后已登记实付', 500, settled.paid);
expect('4.10 结清后待付', 0, settled.remain);
check('4.11 两张凭证留档', settled.payouts.length === 2, JSON.stringify(settled.payouts));
if (SHOTS) await shot('issue5-payroll-settled.png');

/* ==================================================================
   5. 全职月薪：按月一条基本工资记录
   ================================================================== */
console.log('\n== 5. 全职月薪按月核对 ==');
await click('.tabs button', '全职');
await new Promise(r => setTimeout(r, 260));
const full0 = await store(`return Store.payroll(s,'B')`);
check('5.1 全职应付按月薪 4500，与段数无关', full0.due === 450000 && full0.type === 'full', JSON.stringify({ due: full0.due }));
check('5.2 站长页写明本月应发月薪 1 笔、可多笔实付', await has('本月应发月薪'));

await type('#pay-voucher', 'PAY-BASE-001');
await click('.btn', '登记实付');
await new Promise(r => setTimeout(r, 320));
const full1 = await store(`return Store.payroll(s,'B')`);
check('5.3 登记后应发月薪仍是一笔、待付归零',
  full1.salaryDueCount === 1 && full1.remain === 0, JSON.stringify({ salary: full1.salaryDueCount, remain: full1.remain }));

/* 结清后再登记：不能再造出第二笔应发，钱也不会重复出去 */
const again = await evaluate(`Store.registerPayout({riderId:'B',period:Store.periodNow(),amount:100,paidAt:'2026-12-04',handler:'陈立',voucher:'PAY-BASE-002'})`);
const fullAgain = await store(`return Store.payroll(s,'B')`);
check('5.4 结清后不再产生第二条应发月薪记录',
  again.ok === false && again.block === 'settled' && fullAgain.payouts.length === 1, JSON.stringify({ again, n: fullAgain.payouts.length }));

/* ==================================================================
   6. 骑手端能看到本人的发放记录
   ================================================================== */
console.log('\n== 6. 骑手端核对发放 ==');
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await goto(`${BASE}/app/rider.html?me=A#/earn`);
const earnText = await text();
check('6.1 骑手 A 的收入页显示应付 5.00', earnText.includes('5.00'));
check('6.2 明细能追到两笔原单', earnText.includes(O1) && earnText.includes(O2));
check('6.3 发放记录里有两次登记', earnText.includes('PAY-TEST-001') && earnText.includes('PAY-TEST-002'));
check('6.4 结清后待付 0.00', earnText.includes('0.00'));
if (SHOTS) await shot('issue5-rider-earn.png');

await goto(`${BASE}/app/rider.html?me=B#/earn`);
const earnB = await text();
check('6.5 全职收入页按月薪显示 4500.00', earnB.includes('4500.00'));
check('6.6 全职发放记录为月薪', earnB.includes('PAY-BASE-001') && earnB.includes('月薪发放'));
if (SHOTS) await shot('issue5-rider-earn-full.png');

check('7.1 全程没有页面 JS 异常', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));

/* ---------------- 对照表 ---------------- */
console.log('\n== 预期值 / 实际值 ==');
rows.forEach(r => {
  const fmt = v => typeof v === 'number' && v >= 100 ? (v / 100).toFixed(2) : String(v);
  console.log(r.name.padEnd(40) + fmt(r.want).padStart(10) + fmt(r.got).padStart(10) + '  ' + (r.ok ? '✓' : '✗'));
});
const diff = rows.filter(r => !r.ok);
if (diff.length) console.log(`\n${diff.length} 项与预期不符`);

console.log(`\n订单号：O1 = ${O1}　O2 = ${O2}`);
const failed = check('8.1 对照表全部一致', diff.length === 0, diff.map(d => d.name).join('、'));
process.exitCode = (await finish()) || (diff.length ? 1 : 0);
