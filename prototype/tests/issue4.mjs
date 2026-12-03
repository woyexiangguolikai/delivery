/* Issue #4 验收：订单快照 / 售罄恢复 / 退款守恒。
 *
 * 运行（仓库根目录）：
 *   node prototype/tests/issue4.mjs
 *   node prototype/tests/issue4.mjs --shots      # 同时刷新 shots/issue4-*.png
 *
 * 每个场景都从明确的起点进入，测试之间不继承状态：
 *   ?fresh=1  模拟「首次点餐」，空购物车、无订单
 *   ?step=0   演示入口，载入预置的 36 元已付订单
 *
 * 断言分两类：
 *   check()   通过/失败，决定进程退出码
 *   expect()  只记录「预期值 / 实际值」，用于交付说明里的对照表
 */
import path from 'node:path';
import { launch, ROOT } from './harness.mjs';

const WITH_SHOTS = process.argv.includes('--shots');
const t = await launch();

const { BASE, evaluate, text, store, goto, hash, reload, click, type, shot, check, expect, rows, pageErrors, finish } = t;
const has = async s => (await text()).includes(s);
const absent = async s => !(await text()).includes(s);
const S = expr => store(expr);

/* ==================================================================
   0. 入口：首次点餐必须是空车，36 元订单只能从演示入口进来
   ================================================================== */
console.log('\n== 0. 入口：空车起步 / 演示订单单独载入 ==');
await goto(`${BASE}/app/student.html#/home`);
const first = await S('return {order:Store.hasOrder(s),count:s.cart.items.length,total:t.total}');
check('0.1 首次进入没有已付订单', first.order === false, JSON.stringify(first));
check('0.2 首次进入购物车为空', first.count === 0, JSON.stringify(first));
check('0.3 首页没有把 36 元冒充成「已付」', !(await has('¥36.00')));
await hash('#/cart');
check('0.4 空车结算页写「购物车是空的」', await has('购物车是空的'));

await goto(`${BASE}/app/student.html?step=0#/order`);
const demo = await S('return {order:Store.hasOrder(s),no:Store.current(s).no,paid:t.total,items:Store.current(s).items.map(i=>[i.name,i.qty,i.price]),cart:s.cart.items.length}');
check('0.5 演示入口载入 36 元已付订单', demo.order === true && demo.paid === 3600, JSON.stringify(demo));
check('0.6 演示订单有单价快照（不是只存 id/数量）',
  Array.isArray(demo.items) && demo.items.every(x => typeof x[2] === 'number') && demo.items.length === 3,
  JSON.stringify(demo.items));
check('0.7 演示入口的草稿购物车与已付订单分开', demo.cart === 0, 'cart=' + demo.cart);

/* ==================================================================
   1. 付款后原订单不能再变
   ================================================================== */
console.log('\n== 1. 付款后：加菜 / 改价 / 换楼 / 换店都不能改写已付订单 ==');
await goto(`${BASE}/app/student.html?fresh=1&area=a7#/home`);
await click('article.shop .sv-name', '湘味小炒');
await click('#dish-beef .addbtn');
await click('#dish-rice .addbtn');
await click('#dish-rice .step button:last-of-type');
await click('#dish-soup .addbtn');
const beforePay = await S('return {subtotal:c.subtotal,total:c.total,count:c.count}');
expect('1.1 结算报价（商品 36.00 + 包装 2.00 + 配送 3.00 − 优惠 5.00）', 3600, beforePay.total);

await hash('#/cart');
await click('.bar .btn', '去支付');
await click('.bar .btn', '确认支付');
await t.cdp.send('Runtime.evaluate', { expression: '1' });
await new Promise(r => setTimeout(r, 1900));
const paid = await S('return {no:Store.current(s).no,paid:t.total,shop:Store.current(s).shopId,area:Store.current(s).areaName,building:Store.current(s).addr.building,point:Store.current(s).point,cart:s.cart.items.length,items:Store.current(s).items.map(i=>({id:i.id,name:i.name,spec:i.spec,qty:i.qty,price:i.price,sum:i.sum,net:i.net}))}');
check('1.2 支付成功生成订单，实付 36.00', paid.paid === 3600, JSON.stringify(paid));
check('1.3 支付后购物车清空（草稿与订单分开）', paid.cart === 0, 'cart=' + paid.cart);
check('1.4 快照保存门店 / 楼栋 / 交付点',
  paid.shop === 'xiang' && paid.area === '7 号楼 2 单元' && paid.building === '7 号楼 2 单元 201' && paid.point === '门口交接',
  JSON.stringify(paid));
check('1.5 快照保存规格 / 数量 / 单价 / 行金额',
  paid.items.length === 3 &&
  paid.items.some(i => i.id === 'beef' && i.qty === 1 && i.price === 2600 && i.spec === '中辣') &&
  paid.items.some(i => i.id === 'rice' && i.qty === 2 && i.price === 200) &&
  paid.items.some(i => i.id === 'soup' && i.qty === 1 && i.price === 600),
  JSON.stringify(paid.items));

/* 1.6 加一份 2 元米饭 */
await hash('#/shop/xiang');
await click('#dish-rice .addbtn');
const afterRice = await S('return {paid:t.total,no:Store.current(s).no,cart:s.cart.items.slice(),no2:Store.current(s).no}');
check('1.6 付完 36 元再加米饭，旧订单仍是 36.00', afterRice.paid === 3600, JSON.stringify(afterRice));
check('1.7 新加的是草稿购物车，不是旧订单的一部分',
  afterRice.cart.length === 1 && afterRice.cart[0].id === 'rice', JSON.stringify(afterRice.cart));

/* 1.8 改菜单价格 */
await evaluate("Store.setPrice('beef', 3600)");
const afterPrice = await S('return {paid:t.total,price:Store.current(s).items.filter(i=>i.id==="beef")[0].price,live:Store.dishOf("beef",s).price,sum:Store.current(s).items.filter(i=>i.id==="beef")[0].sum}');
check('1.8 菜单改价后旧订单金额不变', afterPrice.paid === 3600, JSON.stringify(afterPrice));
check('1.9 旧订单行单价与行金额仍是付款时的值',
  afterPrice.price === 2600 && afterPrice.sum === 2600, JSON.stringify(afterPrice));
check('1.10 菜单本身确实已经改价（不是没改成功）', afterPrice.live === 3600, JSON.stringify(afterPrice));

/* 1.11 换楼栋 */
await evaluate("Store.setArea('a11')");
const afterArea = await S('return {area:s.area,orderArea:Store.current(s).areaName,building:Store.current(s).addr.building,paid:t.total,no:Store.current(s).no}');
check('1.11 换楼栋不影响已付订单的交付点',
  afterArea.area === 'a11' && afterArea.building === '7 号楼 2 单元 201', JSON.stringify(afterArea));
check('1.12 换楼栋不产生新订单号', afterArea.no === paid.no, JSON.stringify(afterArea));

/* 1.13 换店 */
await hash('#/shop/mai');
await click('#dish-bao .addbtn');
const afterShop = await S('return {cartShop:s.cart.shopId,orderShop:Store.current(s).shopId,paid:t.total,shopName:Store.current(s).shopName}');
check('1.13 换店加购不改写已付订单门店',
  afterShop.cartShop === 'mai' && afterShop.orderShop === 'xiang' && afterShop.paid === 3600, JSON.stringify(afterShop));

/* 1.14 四端同号同额 */
await hash('#/order');
const stuPage = await store('return {no:Store.current(s).no,paid:t.total,refunded:t.refunded}');
check('1.14 学生订单页显示单号与实付', await has(stuPage.no) && await has('36.00'), stuPage.no);
if (WITH_SHOTS) await shot('issue4-student-order.png');

await goto(`${BASE}/app/merchant.html#/bill`);
const merPage = await store('return {no:Store.current(s).no,paid:t.total,merchant:t.merchant,platform:t.platform,delivery:t.deliveryRevenue}');
check('1.15 商家账单显示同一单号', await has(merPage.no), merPage.no);
check('1.16 商家应结 31.16（36.00 − 抽成 6.84 + 包装 2.00 口径）', merPage.merchant === 3116, 'merchant=' + merPage.merchant);
if (WITH_SHOTS) await shot('issue4-merchant-bill.png');

await goto(`${BASE}/app/admin.html#/finance`);
const admPage = await store('return {no:Store.current(s).no,paid:t.total,merchant:t.merchant,platform:t.platform,delivery:t.deliveryRevenue,balance:t.balance}');
check('1.17 站长财务显示同一单号', await has(admPage.no), admPage.no);
check('1.18 站长三笔分账合计等于实付',
  admPage.merchant + admPage.platform + admPage.delivery === 3600, JSON.stringify(admPage));
if (WITH_SHOTS) await shot('issue4-admin-finance.png');

/* 1.19 刷新后仍一致 */
await goto(`${BASE}/app/student.html#/order`);
const afterReload = await S('return {no:Store.current(s).no,paid:t.total,items:Store.current(s).items.length,price:Store.current(s).items.filter(i=>i.id==="beef")[0].price}');
check('1.20 刷新后订单号 / 金额 / 单价快照都不变',
  afterReload.no === stuPage.no && afterReload.paid === 3600 && afterReload.price === 2600, JSON.stringify(afterReload));

/* ==================================================================
   2. 售罄后学生能继续完成点餐
   ================================================================== */
console.log('\n== 2. 售罄：禁新增、可减少移除、重校验 ==');
await goto(`${BASE}/app/student.html?fresh=1&area=a7#/shop/xiang`);
await click('#dish-cabbage .addbtn');
await click('#dish-cabbage .step button:last-of-type');
await click('#dish-soup .addbtn');
const two = await S('return {count:c.count,subtotal:c.subtotal,block:c.block}');
check('2.1 两道菜（包菜 ×2 + 汤 = 30.00）可以结算', two.block === null && two.subtotal === 3000, JSON.stringify(two));

await evaluate("Store.soldOut('cabbage', true)");
const afterOff = await S('return {block:c.block,canOrder:c.canOrder,total:c.total,dropQuote:c.dropQuote,dropGap:c.dropGap,sold:c.soldOutItems.map(i=>i.id),count:c.count}');
check('2.2 购物车里有售罄商品时 block=soldout', afterOff.block === 'soldout', JSON.stringify(afterOff));
check('2.3 售罄时不给应付金额', afterOff.total === null, JSON.stringify(afterOff));
check('2.4 其他餐品仍然保留（2 行 3 件）', afterOff.count === 3 && afterOff.sold.length === 1, JSON.stringify(afterOff));
check('2.5 算得出「移除后应付」多少钱', afterOff.dropQuote === 600, JSON.stringify(afterOff));

const addBack = await evaluate("Store.cart('xiang','cabbage',1)");
const qtyAfterAdd = await S('return s.cart.items.filter(i=>i.id==="cabbage")[0].qty');
check('2.6 售罄商品不能再增加', addBack === false && qtyAfterAdd === 2, 'qty=' + qtyAfterAdd);

const paySoldOut = await evaluate('Store.pay()');
check('2.7 带着售罄商品付款被拒', paySoldOut.ok === false && paySoldOut.block === 'soldout', JSON.stringify(paySoldOut));

await hash('#/cart');
check('2.8 结算页写明哪道菜售罄', await has('手撕包菜') && await has('已售罄'));
check('2.9 结算页没有「去支付」', await absent('去支付'));
check('2.10 结算页给「移除」入口', await has('移除'));
if (WITH_SHOTS) await shot('issue4-cart-soldout.png');

await evaluate("Store.cart('xiang','cabbage',-1)");
const qtyAfterDec = await S('return s.cart.items.filter(i=>i.id==="cabbage")[0].qty');
check('2.11 售罄商品允许减少', qtyAfterDec === 1, 'qty=' + qtyAfterDec);

await evaluate('Store.dropSoldOut()');
const dropped = await S('return {block:c.block,gap:c.gap,total:c.total,count:c.count,items:c.items.map(i=>i.id)}');
check('2.12 移除售罄菜后剩汤 6.00，block=gap', dropped.block === 'gap' && dropped.gap === 900, JSON.stringify(dropped));
check('2.13 缺口写的是还差 9.00 起送', dropped.gap === 900);
await hash('#/cart');
check('2.14 结算页提示还差多少钱', await has('还差 ¥9.00'));
check('2.15 缺口时给「去凑单」入口', await has('去凑单'));
if (WITH_SHOTS) await shot('issue4-cart-gap.png');

await hash('#/shop/xiang');
await click('#dish-beef .addbtn');
const fixed = await S('return {block:c.block,subtotal:c.subtotal,total:c.total,canOrder:c.canOrder}');
check('2.16 凑到起送额后恢复可提交', fixed.block === null && fixed.canOrder === true && fixed.subtotal === 3200, JSON.stringify(fixed));

/* 2.17 去支付时重校验：营业状态变了 */
await hash('#/cart');
await click('.bar .btn', '去支付');
check('2.18 支付页出现确认按钮', await has('确认支付'));
await evaluate("Store.setShopOpen('xiang', false)");
await hash('#/cart');
const paused = await S('return {block:c.block,total:c.total}');
check('2.19 去支付后商家暂停，购物车 block=paused', paused.block === 'paused', JSON.stringify(paused));
await hash('#/pay');
check('2.20 支付页写清原因（商家暂停接单）', await has('商家暂停接单'));
check('2.21 支付页没有「确认支付」', await absent('确认支付'));
check('2.22 支付页给返回修改的入口', await has('返回购物车'));
const payPaused = await evaluate('Store.pay()');
check('2.23 暂停时 Store.pay() 拒绝', payPaused.ok === false && payPaused.block === 'paused', JSON.stringify(payPaused));
await evaluate("Store.setShopOpen('xiang', true)");

/* 2.24 确认支付时重校验：报价变了 */
await hash('#/cart');
await click('.bar .btn', '去支付');
const quoted = await has('¥32.00');
check('2.25 支付页报价 32.00', quoted);
await evaluate("Store.setPrice('beef', 4000)");
await evaluate('render()');
await click('.bar .btn', '确认支付');
await new Promise(r => setTimeout(r, 1800));
const quoteBlocked = await S('return {has:Store.hasOrder(s),total:c.total,paid:t.total}');
check('2.26 报价变化后确认支付被拒，没有生成订单', quoteBlocked.has === false, JSON.stringify(quoteBlocked));
check('2.27 支付页说明「价格已变化」并给返回入口', await has('价格已变化') && await has('返回购物车'));
if (WITH_SHOTS) await shot('issue4-pay-quote-changed.png');

/* 2.28 确认支付时重校验：库存不足 */
await evaluate("Store.setPrice('beef', 2600)");
await hash('#/shop/xiang');
await click('#dish-soup .step button:last-of-type');
await evaluate("Store.setStock('soup', 1)");
const short = await S('return {block:c.block,short:c.stockShort}');
check('2.29 库存不足时 block=stock', short.block === 'stock' && short.short.length === 1, JSON.stringify(short));
await hash('#/cart');
check('2.30 结算页写明哪道菜库存只剩几份', await has('库存') && await has('剩'));
check('2.31 结算页给调整数量的入口', await has('去调整'));
const payShort = await evaluate('Store.pay()');
check('2.32 库存不足时 Store.pay() 拒绝', payShort.ok === false && payShort.block === 'stock', JSON.stringify(payShort));

/* ==================================================================
   3. 退了多少钱，四端都要能核回来
   ================================================================== */
console.log('\n== 3a. 商家拒单：全退 36.00，不留负应结 ==');
await goto(`${BASE}/app/student.html?step=0#/order`);
const before = await S('return {no:Store.current(s).no,paid:t.total,refunds:Store.current(s).refunds.length}');
check('3.1 演示订单实付 36.00 且没有退款记录', before.paid === 3600 && before.refunds === 0, JSON.stringify(before));

await goto(`${BASE}/app/merchant.html#/desk`);
await click('.btn', '拒单');
await click('.opt', '门店太忙，暂时接不了');
await new Promise(r => setTimeout(r, 300));
const rejected = await store('return {status:Store.current(s).status,refunds:Store.current(s).refunds.map(r=>({id:r.id,state:r.state,amount:r.amount,kind:r.kind})),refunded:t.refunded,inFlight:t.refundInFlight,refundable:t.refundable}');
check('3.2 拒单产生一笔全额退款，状态不是已退款而是处理中',
  rejected.status === 'rejected' && rejected.refunds.length === 1 &&
  rejected.refunds[0].state === 'processing' && rejected.refunds[0].amount === 3600,
  JSON.stringify(rejected));
check('3.3 处理中不计入已退，但占住可退余额',
  rejected.refunded === 0 && rejected.inFlight === 3600 && rejected.refundable === 0, JSON.stringify(rejected));

await goto(`${BASE}/app/student.html#/refund`);
const processingText = await text();
/* 处理中不等于已到账：页面必须把 36.00 记在「处理中」，同时「已退款」仍是 0.00 */
check('3.4 学生端写「退款处理中」', processingText.includes('退款处理中'));
check('3.5 处理中的这一笔没有被写成已到账',
  !processingText.includes('已按原渠道退回') && /已退款\s*0\.00/.test(processingText),
  processingText.slice(0, 260));
if (WITH_SHOTS) await shot('issue4-refund-processing.png');
await click('.bar .btn', '模拟渠道到账');
await new Promise(r => setTimeout(r, 300));
const settled = await store('return {refunds:Store.current(s).refunds.map(r=>({id:r.id,state:r.state,amount:r.amount,channelRef:r.channelRef})),refunded:t.refunded,inFlight:t.refundInFlight,refundable:t.refundable,merchant:t.merchant,platform:t.platform,delivery:t.deliveryRevenue,balance:t.balance,paid:t.total}');
expect('E3.6 累计已退', 3600, settled.refunded);
expect('E3.7 剩余可退', 0, settled.refundable);
expect('E3.8 商家应结', 0, settled.merchant);
expect('E3.9 平台佣金（净）', 0, settled.platform);
expect('E3.10 配送收入', 0, settled.delivery);
check('3.11 不存在商家负应结', settled.merchant >= 0, 'merchant=' + settled.merchant);
check('3.12 分账合计等于实付减已退', settled.merchant + settled.platform + settled.delivery === settled.paid - settled.refunded, JSON.stringify(settled));
check('3.13 学生端改为「已退款」', await has('已退款'));
if (WITH_SHOTS) await shot('issue4-refund-done.png');

/* 重复收到成功通知，只生效一次 */
await evaluate(`Store.settleRefund(${JSON.stringify(settled.refunds[0].id)})`);
await evaluate(`Store.settleRefund(${JSON.stringify(settled.refunds[0].id)})`);
const again = await store('return {n:Store.current(s).refunds.length,refunded:t.refunded,refundable:t.refundable}');
check('3.14 重复告诉同一笔已到账不会退第二次', again.n === 1 && again.refunded === 3600, JSON.stringify(again));

await goto(`${BASE}/app/merchant.html#/bill`);
const merRefund = await store('return {merchant:t.merchant,refunded:t.refunded,no:Store.current(s).no}');
check('3.15 商家账单应结 0.00 且显示已退 36.00', merRefund.merchant === 0 && merRefund.refunded === 3600, JSON.stringify(merRefund));
check('3.16 商家账单上应结写 0.00，不出现负应结', await has('0.00'), (await text()).slice(0, 200));
if (WITH_SHOTS) await shot('issue4-merchant-bill-refunded.png');

await goto(`${BASE}/app/admin.html#/finance`);
const admRefund = await store('return {merchant:t.merchant,platform:t.platform,delivery:t.deliveryRevenue,refunded:t.refunded,balance:t.balance}');
check('3.17 站长财务三笔都是 0.00', admRefund.merchant === 0 && admRefund.platform === 0 && admRefund.delivery === 0, JSON.stringify(admRefund));
check('3.18 站长合计 0.00（实付 36 − 已退 36）', admRefund.balance === 0, JSON.stringify(admRefund));
if (WITH_SHOTS) await shot('issue4-admin-finance-refunded.png');

/* ==================================================================
   3b. 少餐部分退款：两笔累加，不覆盖
   ================================================================== */
console.log('\n== 3b. 部分退款：按分摊金额，两笔不覆盖 ==');
await goto(`${BASE}/app/student.html?step=8#/order`);
const partBase = await S('return {paid:t.total,refunds:Store.current(s).refunds.length,status:Store.current(s).status}');
check('3.19 已送达订单实付 36.00', partBase.paid === 3600 && partBase.status === 'delivered', JSON.stringify(partBase));

await hash('#/refund');
check('3.20 售后页按「商品实付分摊额」标注可退', await has('分摊'));
const line = await S('return t.items.map(i=>({id:i.id,name:i.name,net:i.net,qty:i.qty,price:i.price}))');
expect('E3.21 米饭行实付分摊额（2 件）', 344, line.filter(i => i.id === 'rice')[0].net);
expect('E3.22 米饭单件实付分摊额', 172, line.filter(i => i.id === 'rice')[0].net / 2);

/* 第一笔退款走页面：米饭 +1 → 提交申请 */
await click('#rf-rice .step button:last-of-type');
check('3.23 页面「本次申请」显示 1.72（按分摊额，不是 2.00 标价）', await has('¥1.72'));
await click('.bar .btn', '提交申请');
await new Promise(r => setTimeout(r, 300));
const req1 = await store('return Store.current(s).refunds.map(r=>({id:r.id,qty:r.qty,amount:r.amount,state:r.state,itemId:r.itemId}))');
check('3.24 提交后生成一条待处理记录，金额 1.72', req1.length === 1 && req1[0].amount === 172 && req1[0].state === 'pending', JSON.stringify(req1));
const r1 = { id: req1[0].id, amount: req1[0].amount };
const dup1 = await evaluate("Store.requestRefund({itemId:'rice',qty:1,reason:'少送 / 漏送'})");
check('3.25 同一申请重复提交只认一条记录（返回同一笔）', dup1.dup === true && dup1.id === r1.id, JSON.stringify(dup1));
const only1 = await S('return Store.current(s).refunds.length');
check('3.26 退款记录条数仍为 1', only1 === 1, 'n=' + only1);

await evaluate(`Store.approveRefund(${JSON.stringify(r1.id)})`);
await evaluate(`Store.settleRefund(${JSON.stringify(r1.id)})`);
const afterR1 = await store('return {refunds:Store.current(s).refunds.map(r=>({id:r.id,qty:r.qty,amount:r.amount,state:r.state,itemId:r.itemId})),refunded:t.refunded,refundable:t.refundable,merchant:t.merchant,platform:t.platform,delivery:t.deliveryRevenue}');
expect('E3.27 第一笔退款金额', 172, afterR1.refunds[0].amount);
expect('E3.28 第一笔后累计已退', 172, afterR1.refunded);
expect('E3.29 第一笔后剩余可退', 3428, afterR1.refundable);
expect('E3.29b 第一笔后商家应结', 2954, afterR1.merchant);
expect('E3.29c 第一笔后平台净收入', 174, afterR1.platform);
expect('E3.29d 第一笔后配送收入', 300, afterR1.delivery);

const r2 = await evaluate("Store.requestRefund({itemId:'rice',qty:1,reason:'少送 / 漏送'})");
await evaluate(`Store.approveRefund(${JSON.stringify(r2.id)})`);
await evaluate(`Store.settleRefund(${JSON.stringify(r2.id)})`);
const afterR2 = await store('return {refunds:Store.current(s).refunds.map(r=>({id:r.id,itemId:r.itemId,qty:r.qty,amount:r.amount,state:r.state,merchantClaw:r.merchantClaw,platformClaw:r.platformClaw})),refunded:t.refunded,refundable:t.refundable,merchant:t.merchant,platform:t.platform,delivery:t.deliveryRevenue,balance:t.balance,paid:t.total}');
check('3.29 第二笔是另一条记录，没有覆盖第一笔',
  afterR2.refunds.length === 2 && afterR2.refunds[0].id === r1.id && afterR2.refunds[0].amount === 172,
  JSON.stringify(afterR2.refunds));
expect('E3.30 第二笔金额', 172, afterR2.refunds[1].amount);
expect('E3.31 两笔累计已退', 344, afterR2.refunded);
expect('E3.32 剩余可退', 3256, afterR2.refundable);
expect('E3.33 商家应结', 2792, afterR2.merchant);
expect('E3.34 平台净收入', 164, afterR2.platform);
expect('E3.35 配送收入（部分退款不退配送费）', 300, afterR2.delivery);
check('3.36 守恒：商家 + 平台 + 配送 = 实付 − 已退',
  afterR2.merchant + afterR2.platform + afterR2.delivery === afterR2.paid - afterR2.refunded, JSON.stringify(afterR2));
check('3.37 记录里带商品、数量、金额、状态',
  afterR2.refunds.length === 2 && afterR2.refunds.every(r => r.itemId === 'rice' && r.qty === 1 && typeof r.amount === 'number' && r.state === 'done'),
  JSON.stringify(afterR2.refunds));

/* 超退保护：米饭只有 2 份，第三笔要被拒 */
const r3 = await evaluate("Store.requestRefund({itemId:'rice',qty:1,reason:'少送 / 漏送'})");
check('3.38 同一商品退满后不能再申请', r3.ok === false, JSON.stringify(r3));

await hash('#/refund');
check('3.39 学生端列出两条退款记录', (await text()).split('¥1.72').length - 1 >= 2, await text());
check('3.40 页面写明配送费与包装费的处理规则', await has('包装费') && await has('配送费'));
check('3.41 未确认的正式政策标为待定', await has('待定') || await has('待站长确认'));
if (WITH_SHOTS) await shot('issue4-refund-records.png');

await goto(`${BASE}/app/merchant.html#/after`);
check('3.42 商家售后能看到两条已完成记录', (await text()).split('¥1.72').length - 1 >= 2, await text());
if (WITH_SHOTS) await shot('issue4-merchant-after.png');

await goto(`${BASE}/app/admin.html#/after`);
check('3.43 站长售后能看到同两条记录与可退余额 32.56', await has('32.56'), (await text()).slice(0, 300));
if (WITH_SHOTS) await shot('issue4-admin-after.png');

/* ==================================================================
   全路由无异常（共用 store.js，四端都要能加载）
   ================================================================== */
const ROUTES = [
  ['app/student.html', '#/home'], ['app/student.html', '#/shop/mai'], ['app/student.html', '#/shop/xiang'],
  ['app/student.html', '#/cart'], ['app/student.html', '#/pay'], ['app/student.html', '#/orders'],
  ['app/student.html', '#/order'], ['app/student.html', '#/refund'], ['app/student.html', '#/msg'],
  ['app/merchant.html', '#/desk'], ['app/merchant.html', '#/menu'], ['app/merchant.html', '#/after'], ['app/merchant.html', '#/bill'],
  ['app/rider.html', '#/hall'], ['app/rider.html', '#/task'], ['app/rider.html', '#/earn'],
  ['app/admin.html', '#/overview'], ['app/admin.html', '#/orders'], ['app/admin.html', '#/finance'],
  ['app/admin.html', '#/after'], ['demo.html', ''], ['index.html', '']
];
const broken = [];
for (const [file, h] of ROUTES) {
  const beforeErrors = pageErrors.length;
  await goto(`${BASE}/${file}${h}`);
  await new Promise(r => setTimeout(r, 200));
  if (pageErrors.length > beforeErrors) broken.push(file + h + ' :: ' + pageErrors[pageErrors.length - 1]);
}
check(`4.1 ${ROUTES.length} 个路由加载无 JS 异常`, broken.length === 0, broken.join(' | '));
check('4.2 全程没有页面 JS 异常', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));

/* 空状态：全新访问时四端都不能白屏或抛错 */
await goto(`${BASE}/app/admin.html?fresh=1#/overview`);
check('4.3 站长端无订单时显示空状态而不是报错', await has('还没有订单') || await has('没有订单') || await has('今日'), (await text()).slice(0, 120));
await goto(`${BASE}/app/merchant.html?fresh=1#/desk`);
check('4.4 商家端无订单时显示空状态', await has('没有待接的单'), (await text()).slice(0, 120));
await goto(`${BASE}/app/rider.html?fresh=1#/hall`);
check('4.5 骑手端无订单时显示空状态', await has('暂时没有可接的任务'), (await text()).slice(0, 120));

/* ---------------- 对照表 ---------------- */
console.log('\n== 预期值 / 实际值 ==');
console.log('项目'.padEnd(46) + '预期'.padStart(10) + '实际'.padStart(10) + '  ');
rows.forEach(r => {
  const fmt = v => typeof v === 'number' && v >= 100 ? (v / 100).toFixed(2) : String(v);
  console.log(r.name.padEnd(46) + fmt(r.want).padStart(10) + fmt(r.got).padStart(10) + '  ' + (r.ok ? '✓' : '✗'));
});
const diff = rows.filter(r => !r.ok);
if (diff.length) console.log(`\n${diff.length} 项数值与预期不符（见上表 ✗）`);

const failed = check('4.6 预期值对照表全部一致', diff.length === 0, diff.map(d => d.name).join('、'));
process.exitCode = (await finish()) || (diff.length ? 1 : 0);
