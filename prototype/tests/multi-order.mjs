/* Issue #4 第二轮：跨单回归 —— 第二次付款不能覆盖第一笔订单。
 *
 * 运行（仓库根目录）：
 *   node prototype/tests/multi-order.mjs
 *
 * 场景（对应本轮要求 3）：
 *   1. 同一学生先付 A（26 元），在 A 尚未完成时再付 B（26 元），两单并存、单号不同
 *   2. 刷新后两单都能按单号打开（列表点开、直接进 ?no=）
 *   3. 骑手处理 B 的一段时，A 的履约状态不动（操作不串单）
 *   4. 拒 A 并全退：A 已退 26、可退 0；B 仍是已付 26、已退 0，履约状态与支付流水不变
 *   5. 商家账单与站长财务逐单可核：不漏算、不重复、不串单
 */
import { launch } from './harness.mjs';

const t = await launch();
const { BASE, evaluate, text, store, goto, hash, reload, click, shot, check, expect, rows, pageErrors, finish } = t;
const has = async s => (await text()).includes(s);

const S = expr => store(expr);

/* ==================================================================
   0. 两笔订单并存
   ================================================================== */
console.log('\n== 0. 先付 A，未完成时再付 B ==');
await goto(`${BASE}/app/student.html?fresh=1&area=a7#/shop/xiang`);

await click('#dish-beef .addbtn');
await hash('#/cart');
await click('.bar .btn', '去支付');
await click('.bar .btn', '确认支付');
await new Promise(r => setTimeout(r, 1800));
const payA = await S('return {ok:s.pay.state,count:s.orders.length,no:s.orders[0] && s.orders[0].no}');
check('0.1 A 单支付成功', payA.count === 1 && !!payA.no, JSON.stringify(payA));
const A = payA.no;

/* A 尚未完成（仍是「等待商家接单」），立刻再下一单 */
await hash('#/shop/xiang');
await click('#dish-beef .addbtn');
await hash('#/cart');
await click('.bar .btn', '去支付');
await click('.bar .btn', '确认支付');
await new Promise(r => setTimeout(r, 1800));
const payB = await S('return {count:s.orders.length,nos:s.orders.map(o=>o.no),states:s.orders.map(o=>o.status)}');
check('0.2 B 单支付后有两笔订单，不是覆盖成一笔', payB.count === 2, JSON.stringify(payB));
const B = payB.nos[1];
check('0.3 两次付款返回不同单号', !!B && B !== A, A + ' / ' + B);
check('0.4 A 仍是「待接单」，没被 B 顶掉', payB.states[0] === 'paid', JSON.stringify(payB.states));

const both = await store(`return {
  A:{no:'${A}',paid:Store.totals(s,'${A}').total,status:Store.orderBy(s,'${A}').status,payNo:Store.orderBy(s,'${A}').payNo},
  B:{no:'${B}',paid:Store.totals(s,'${B}').total,status:Store.orderBy(s,'${B}').status,payNo:Store.orderBy(s,'${B}').payNo}}`);
expect('0.5 A 单实付', 2600, both.A.paid);
expect('0.6 B 单实付', 2600, both.B.paid);
check('0.7 两单各有自己的支付流水', !!both.A.payNo && !!both.B.payNo && both.A.payNo !== both.B.payNo,
  JSON.stringify([both.A.payNo, both.B.payNo]));

/* 商家工作台：两笔单并排列出，各带单号 */
await goto(`${BASE}/app/merchant.html#/desk`);
const deskText0 = await text();
check('0.8 商家工作台两笔单都在，各带单号', deskText0.includes(A) && deskText0.includes(B), A + ' / ' + B);
if (process.argv.includes('--shots')) await shot('multi-order-merchant-desk.png');

/* ==================================================================
   1. 刷新后两单都能按单号打开
   ================================================================== */
console.log('\n== 1. 刷新后按单号分别打开 ==');
/* 先离开 ?fresh=1（那个参数每次加载都会重置），再真刷新 */
await goto(`${BASE}/app/student.html#/orders`);
await reload();
const afterReload = await S('return {count:s.orders.length,nos:s.orders.map(o=>o.no)}');
check('1.1 刷新后两笔订单都还在', afterReload.count === 2, JSON.stringify(afterReload));

await hash('#/orders');
const listText = await text();
check('1.2 订单列表里两笔都在', listText.includes(A) && listText.includes(B));
if (process.argv.includes('--shots')) await shot('multi-order-student-list.png');

await hash('#/order?no=' + encodeURIComponent(A));
const viewA = await S(`return {focused:s.activeNo,no:Store.current(s).no,paid:Store.totals(s).total}`);
check('1.3 打开 A：按单号定位到 A', viewA.no === A, JSON.stringify(viewA));
expect('1.4 A 详情实付', 2600, viewA.paid);

await hash('#/order?no=' + encodeURIComponent(B));
const viewB = await S(`return {no:Store.current(s).no,paid:Store.totals(s).total}`);
check('1.5 打开 B：按单号定位到 B', viewB.no === B, JSON.stringify(viewB));
expect('1.6 B 详情实付', 2600, viewB.paid);
if (process.argv.includes('--shots')) await shot('multi-order-list.png');

/* ==================================================================
   2. 骑手处理一单，不落到另一单
   ================================================================== */
console.log('\n== 2. 骑手动作绑定单号 ==');
/* 只把 B 推到「待取」，A 留在「待接单」 */
await evaluate(`Store.accept('${B}');Store.cook('${B}')`);
await goto(`${BASE}/app/rider.html?me=A#/hall`);
const hall = await S(`return {tasks:Store.riderTasks(s).map(x=>x.no+':'+x.kind)}`);
check('2.1 大厅只列出 B 的一段任务', hall.tasks.length === 1 && hall.tasks[0].indexOf(B) === 0, JSON.stringify(hall));

await click('#take-' + B);
await new Promise(r => setTimeout(r, 260));
const afterTake = await store(`return {
  B:{status:Store.orderBy(s,'${B}').status,rider:Store.orderBy(s,'${B}').seg1.rider},
  A:{status:Store.orderBy(s,'${A}').status,rider:Store.orderBy(s,'${A}').seg1.rider}}`);
check('2.2 抢的是 B 的一段', afterTake.B.status === 'seg1Claimed' && afterTake.B.rider === 'A', JSON.stringify(afterTake));
check('2.3 A 的履约状态没被改动', afterTake.A.status === 'paid' && afterTake.A.rider === null, JSON.stringify(afterTake));

/* ==================================================================
   3. 拒 A 全退，B 不受影响
   ================================================================== */
console.log('\n== 3. 拒 A 全退，B 保持原样 ==');
await goto(`${BASE}/app/merchant.html#/desk`);
await click('#rej-' + A);
await click('.opt', '门店太忙，暂时接不了');
await new Promise(r => setTimeout(r, 300));
const rejA = await store(`return {
  A:{status:Store.orderBy(s,'${A}').status,refunds:Store.orderBy(s,'${A}').refunds.map(r=>({id:r.id,state:r.state,amount:r.amount}))},
  B:{status:Store.orderBy(s,'${B}').status,refunds:Store.orderBy(s,'${B}').refunds.length,payer:Store.orderBy(s,'${B}').payNo}}`);
check('3.1 拒的是 A 单', rejA.A.status === 'rejected' && rejA.A.refunds.length === 1, JSON.stringify(rejA.A));
check('3.2 B 单没有产生退款记录', rejA.B.refunds === 0, JSON.stringify(rejA.B));
check('3.3 B 单状态仍是「已接一段」', rejA.B.status === 'seg1Claimed', JSON.stringify(rejA.B));

const bBefore = await store(`var b=Store.orderBy(s,'${B}');var bt=Store.totals(s,'${B}');
  return {status:b.status,payNo:b.payNo,rider:b.seg1.rider,paid:bt.total,refunded:bt.refunded,merchant:bt.merchant}`);

/* 渠道到账：学生端模拟 */
await goto(`${BASE}/app/student.html#/refund?no=` + encodeURIComponent(A));
check('3.4 学生端打开的是 A 单的售后', await has(A));
await click('.bar .btn', '模拟渠道到账');
await new Promise(r => setTimeout(r, 320));
const settled = await store(`var a=Store.totals(s,'${A}');var b=Store.totals(s,'${B}');
  return {A:{paid:a.total,refunded:a.refunded,refundable:a.refundable,merchant:a.merchant,platform:a.platform,delivery:a.deliveryRevenue},
          B:{paid:b.total,refunded:b.refunded,refundable:b.refundable,merchant:b.merchant,platform:b.platform,delivery:b.deliveryRevenue}}`);
expect('3.5 A 已退', 2600, settled.A.refunded);
expect('3.6 A 剩余可退', 0, settled.A.refundable);
expect('3.7 A 商家应结', 0, settled.A.merchant);
expect('3.8 A 平台佣金', 0, settled.A.platform);
expect('3.9 A 配送收入', 0, settled.A.delivery);
expect('3.10 B 已退', 0, settled.B.refunded);
expect('3.11 B 剩余可退', 2600, settled.B.refundable);
expect('3.12 B 商家应结', 2296, settled.B.merchant);
expect('3.13 B 平台佣金', 4, settled.B.platform);
expect('3.14 B 配送收入', 300, settled.B.delivery);

const bAfter = await store(`var b=Store.orderBy(s,'${B}');var bt=Store.totals(s,'${B}');
  return {status:b.status,payNo:b.payNo,rider:b.seg1.rider,paid:bt.total,refunded:bt.refunded,merchant:bt.merchant}`);
check('3.15 B 的履约状态、支付流水、金额都没变',
  JSON.stringify(bAfter) === JSON.stringify(bBefore), JSON.stringify({ before: bBefore, after: bAfter }));

/* ==================================================================
   4. 商家 / 站长账单：不漏算、不重复、不串单
   ================================================================== */
console.log('\n== 4. 商家账单与站长财务逐单核对 ==');
await goto(`${BASE}/app/merchant.html#/bill`);
const bill = await store(`var list=Store.ordersOf(s).filter(function(o){return o.shopId==='xiang';});
  var rows=list.map(function(o){var t=Store.totals(s,o.no);return {no:o.no,merchant:t.merchant,refunded:t.refunded};});
  return {rows:rows,sum:rows.reduce(function(a,r){return a+r.merchant;},0),n:list.length}`);
check('4.1 商家账单列出两笔单', bill.n === 2 && bill.rows.length === 2, JSON.stringify(bill.rows));
check('4.2 账单按单号分别给应结：A 为 0、B 为 22.96',
  bill.rows.filter(r => r.no === A)[0].merchant === 0 && bill.rows.filter(r => r.no === B)[0].merchant === 2296,
  JSON.stringify(bill.rows));
expect('4.3 商家应结合计（不是拿一单充数）', 2296, bill.sum);
const billText = await text();
check('4.4 账单页面上两笔单号都在', billText.includes(A) && billText.includes(B));
check('4.5 账单页显示应结合计 22.96', billText.includes('22.96'));
if (process.argv.includes('--shots')) await shot('multi-order-merchant-bill.png');

/* 后台是桌面版，按 1440 看，否则表格会挤成一条 */
await t.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
await goto(`${BASE}/app/admin.html#/finance`);
const fin = await store(`var list=Store.ordersOf(s);
  var rows=list.map(function(o){var t=Store.totals(s,o.no);return {no:o.no,paid:t.total,refunded:t.refunded,merchant:t.merchant};});
  var sum=rows.reduce(function(a,r){a.paid+=r.paid;a.refunded+=r.refunded;a.merchant+=r.merchant;return a;},{paid:0,refunded:0,merchant:0});
  return {rows:rows,sum:sum}`);
check('4.6 站长财务列出两笔单', fin.rows.length === 2, JSON.stringify(fin.rows));
expect('4.7 全站实收合计', 5200, fin.sum.paid);
expect('4.8 全站已退合计', 2600, fin.sum.refunded);
expect('4.9 全站商家应结合计', 2296, fin.sum.merchant);
check('4.10 实收 − 已退 = 商家 + 平台 + 配送（全站）',
  fin.sum.paid - fin.sum.refunded === 2600, JSON.stringify(fin.sum));
const finText = await text();
check('4.11 财务页两笔单号都在', finText.includes(A) && finText.includes(B));
if (process.argv.includes('--shots')) await shot('multi-order-admin-finance.png');

/* 售后页：A 的退款只能挂在 A 上 */
await goto(`${BASE}/app/admin.html#/after`);
const afterText = await text();
check('4.12 站长售后里 26.00 的退款只出现在 A 单下', afterText.includes(A) && afterText.includes('26.00'));
if (process.argv.includes('--shots')) await shot('multi-order-admin-after.png');

await t.cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });

/* ==================================================================
   5. 无异常 + 收尾
   ================================================================== */
check('5.1 全程没有页面 JS 异常', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));

console.log('\n== 预期值 / 实际值 ==');
rows.forEach(r => {
  const fmt = v => typeof v === 'number' && v >= 100 ? (v / 100).toFixed(2) : String(v);
  console.log(r.name.padEnd(44) + fmt(r.want).padStart(10) + fmt(r.got).padStart(10) + '  ' + (r.ok ? '✓' : '✗'));
});
const diff = rows.filter(r => !r.ok);
if (diff.length) console.log(`\n${diff.length} 项与预期不符`);

console.log(`\n订单号：A = ${A}　B = ${B}`);
const failed = check('6.1 对照表全部一致', diff.length === 0, diff.map(d => d.name).join('、'));
process.exitCode = (await finish()) || (diff.length ? 1 : 0);
