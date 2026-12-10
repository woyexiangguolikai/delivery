/* 隔离内测走查：两个独立会话（学生 / 商家）外加骑手、站长各一个会话。
 *
 * 用途有两个：
 *   1. 人读：打印一张「谁、做了什么、期望、实际」的表，作为走查记录；
 *   2. 机读：--json 输出一份摘要，给 stage-drill 在重启/恢复后回查。
 *
 *   基础用法：  BASE=http://127.0.0.1:5178 node scripts/stage-scenario.mjs
 *   机器可读：  ... node scripts/stage-scenario.mjs --json /tmp/scenario.json
 *   重启回查：  ... node scripts/stage-scenario.mjs --verify /tmp/scenario.json
 *
 * 所有会话都是独立的 cookie jar —— 这等价于「两台设备 / 两个浏览器」各登录一个身份，
 * 而不是在同一份 cookie 里换人。
 */

const BASE = (process.env.BASE || 'http://127.0.0.1:5178').replace(/\/+$/, '');
const args = process.argv.slice(2);
const jsonOut = args[0] === '--json' ? args[1] : '';
const verifyIn = args[0] === '--verify' ? args[1] : '';

import fs from 'node:fs';

let failed = 0;
const rows = [];

function record(name, expected, actual, ok, detail = '') {
  rows.push({ name, expected, actual, ok, detail });
  if (!ok) failed++;
  if (!jsonOut && !verifyIn) {
    const flag = ok ? 'PASS' : 'FAIL';
    console.log(`${flag}  ${name} ｜ 期望 ${JSON.stringify(expected)} ｜ 实际 ${JSON.stringify(actual)}${ok ? '' : '  ← ' + detail}`);
  }
}

/** 一个独立会话：自己的 cookie 罐，和其他会话互不共享 */
function session() {
  const jar = new Map();
  return {
    async call(method, path, body) {
      const headers = { Accept: 'application/json' };
      if (jar.size) headers.cookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      const res = await fetch(BASE + path, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body)
      });
      const setCookies = res.headers.getSetCookie?.() || [];
      for (const c of setCookies) {
        const [pair] = c.split(';');
        const i = pair.indexOf('=');
        if (i > 0) jar.set(pair.slice(0, i), pair.slice(i + 1));
      }
      let data = null;
      const text = await res.text();
      try { data = text ? JSON.parse(text) : null; } catch { data = text; }
      return { status: res.status, body: data };
    },
    async login(path, key, value) {
      const r = await this.call('POST', path, { [key]: value });
      if (r.status !== 200 && r.status !== 201) {
        throw new Error(`${path} 登录失败 HTTP ${r.status}: ${JSON.stringify(r.body)}`);
      }
      return r.body?.session || null;
    }
  };
}

const orderPayload = (token) => ({
  siteId: 'xh', buildingId: 'xh-b7', shopId: 'xh-xiang',
  items: [{ dishId: 'xh-xiang-beef', qty: 1 }],
  clientToken: token,
  expected: {
    totalCents: 2500, subtotalCents: 2600, packingCents: 200,
    deliveryCents: 0, discountCents: 300,
    items: [{ dishId: 'xh-xiang-beef', unitPriceCents: 2600 }]
  }
});

async function paidOrder(stu, tag) {
  const made = await stu.call('POST', '/api/orders', orderPayload('stage-' + tag + '-' + Date.now()));
  if (made.status !== 201) throw new Error('下单失败: ' + JSON.stringify(made.body));
  const no = made.body.order.no;
  const paid = await stu.call('POST', `/api/orders/${no}/pay`, { clientToken: 'pay-' + tag + '-' + Date.now() });
  if (paid.status !== 200 || !paid.body?.payment?.transaction) {
    throw new Error('支付失败: ' + JSON.stringify(paid.body));
  }
  return no;
}

async function riderDeliver(mr, orderNo) {
  const board = await mr.call('GET', '/api/rider/board');
  if (board.status !== 200) throw new Error('骑手板失败: ' + JSON.stringify(board.body));
  const task = board.body.open.find(t => t.order.no === orderNo);
  if (!task) throw new Error('骑手板上没有订单 ' + orderNo);
  for (const step of ['claim', 'pickup', 'deliver']) {
    const r = await mr.call('POST', `/api/rider/tasks/${task.id}/${step}`, {});
    if (r.status !== 200) throw new Error(`骑手 ${step} 失败: ${JSON.stringify(r.body)}`);
  }
}

async function main() {
  if (verifyIn) return verify(verifyIn);

  const health = await session().call('GET', '/api/health');
  record('健康检查可读', { ok: true }, { ok: health.body?.ok }, health.body?.ok === true, JSON.stringify(health.body));
  record('演练模式开启演示能力', true, health.body?.mode?.demoEnabled,
    health.body?.mode?.demoEnabled === true,
    '这是演练库；生产口径应关闭，见 drill 的生产模式检查');

  /* 四个独立会话：学生 / 商家 / 骑手 / 站长 */
  const stuA = session(); await stuA.login('/api/session', 'studentId', 'stu-a');
  const stuB = session(); await stuB.login('/api/session', 'studentId', 'stu-b');
  const mX = session(); await mX.login('/api/merchant/session', 'staffId', 'staff-xiang-1');
  const mOther = session(); await mOther.login('/api/merchant/session', 'staffId', 'staff-mai-1');
  const mr = session(); await mr.login('/api/rider/session', 'riderId', 'rider-a');
  const mgr = session(); await mgr.login('/api/manager/session', 'managerId', 'mgr-z1');

  /* ---- 链路 A：点餐 → 模拟支付 → 接单 → 出餐 → 骑手直送 → 已送达 ---- */
  const noA = await paidOrder(stuA, 'a');
  const acc = await mX.call('POST', `/api/merchant/orders/${noA}/accept`, {});
  const srv = await mX.call('POST', `/api/merchant/orders/${noA}/serve`, {});
  await riderDeliver(mr, noA);
  const viewA = await stuA.call('GET', `/api/orders/${noA}`);
  record('学生点餐→支付→接单→出餐→直送→已送达',
    'delivered', viewA.body?.order?.status, viewA.body?.order?.status === 'delivered',
    JSON.stringify({ acc: acc.status, srv: srv.status }));

  /* ---- 链路 B：已支付 → 商家拒单 → 全额模拟退款 ---- */
  const noB = await paidOrder(stuA, 'b');
  const rej = await mX.call('POST', `/api/merchant/orders/${noB}/reject`, { reason: '演练：备料不足' });
  const payB = await stuA.call('GET', `/api/orders/${noB}/payments`);
  record('商家拒单并全额模拟退款',
    { order: 'rejected', refund: 'succeeded', refunded: 2500 },
    { order: rej.body?.order?.status, refund: rej.body?.refund?.status, refunded: payB.body?.payment?.reconciliation?.refundedCents },
    rej.body?.order?.status === 'rejected' && rej.body?.refund?.status === 'succeeded'
      && payB.body?.payment?.reconciliation?.refundedCents === 2500);

  /* ---- 链路 C：已送达 → 少餐售后 → 商家同意 → 部分退款 ---- */
  const noC = await paidOrder(stuA, 'c');
  await mX.call('POST', `/api/merchant/orders/${noC}/accept`, {});
  await mX.call('POST', `/api/merchant/orders/${noC}/serve`, {});
  await riderDeliver(mr, noC);
  const asView = await stuA.call('GET', `/api/orders/${noC}/after-sales`);
  const lineId = asView.body?.summary?.lines?.[0]?.lineId;
  const made = await stuA.call('POST', `/api/orders/${noC}/after-sales`, {
    items: [{ lineId, qty: 1 }], reason: '演练：少送一份'
  });
  const reqNo = made.body?.requests?.slice(-1)[0]?.requestNo;
  const okAs = await mX.call('POST', `/api/merchant/after-sales/${reqNo}/approve`, {});
  const asAfter = await stuA.call('GET', `/api/orders/${noC}/after-sales`);
  record('已送达少餐部分退款（按快照分摊）',
    { status: 'succeeded', refunded: 2300, remaining: 0 },
    {
      status: okAs.body?.request?.status,
      refunded: asAfter.body?.summary?.refundedCents,
      remaining: asAfter.body?.summary?.remainingCents
    },
    okAs.body?.request?.status === 'succeeded'
      && asAfter.body?.summary?.refundedCents === 2300
      && asAfter.body?.summary?.remainingCents === 0);

  /* ---- 权限：跨学生 / 跨门店 / 无会话 ---- */
  const crossStudent = await stuB.call('GET', `/api/orders/${noC}`);
  record('其他学生读不到这笔订单', 404, crossStudent.status, crossStudent.status === 404);
  const crossShop = await mOther.call('GET', `/api/merchant/orders/${noC}/after-sales`);
  record('其他门店读不到这笔售后', 404, crossShop.status, crossShop.status === 404);
  const anon = await session().call('GET', '/api/orders');
  record('无会话读订单列表被拒绝', 401, anon.status, anon.status === 401);
  const crossSite = await stuA.call('POST', '/api/quote', {
    siteId: 'yg', buildingId: 'yg-b7', shopId: 'xh-xiang', items: [{ dishId: 'xh-xiang-beef', qty: 1 }]
  });
  record('跨校区引用门店被拒绝', 409, crossSite.status, crossSite.status === 409);

  /* ---- 站长与骑手各看各的账 ---- */
  const station = await mgr.call('GET', '/api/payroll/station');
  record('站长可看本站在职骑手与账目', 200, station.status, station.status === 200);
  const riderSelf = await mr.call('GET', '/api/payroll/me');
  record('骑手可看自己的账', 200, riderSelf.status, riderSelf.status === 200);
  const riderCross = await mr.call('GET', '/api/payroll/riders/rider-b');
  record('骑手身份不能调用站长接口', 401, riderCross.status, riderCross.status === 401);

  const mgrOther = session(); await mgrOther.login('/api/manager/session', 'managerId', 'mgr-z2');
  const stationCross = await mgrOther.call('GET', '/api/payroll/riders/rider-a');
  record('别站站长查不到本店骑手的账', 403, stationCross.status, stationCross.status === 403);

  const summary = {
    base: BASE,
    orders: { delivered: noA, rejected: noB, afterSales: noC },
    expectations: {
      delivered: 'delivered',
      rejected: { order: 'rejected', refund: 'succeeded', refundedCents: 2500 },
      afterSales: { requestStatus: 'succeeded', refundedCents: 2300, remainingCents: 0 }
    },
    checks: rows.length,
    failed
  };

  if (jsonOut) {
    fs.writeFileSync(jsonOut, JSON.stringify(summary, null, 2), 'utf8');
    console.log(`[scenario] ${rows.length - failed}/${rows.length} 步通过，摘要写入 ${jsonOut}`);
  } else if (!verifyIn) {
    console.log(`\n[scenario] ${rows.length - failed}/${rows.length} 步通过`);
  }
  process.exit(failed ? 1 : 0);
}

/* 重启/恢复之后回查：同一批订单是否还在、状态是否没变、金额是否仍对得上 */
async function verify(file) {
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  const stuA = session(); await stuA.login('/api/session', 'studentId', 'stu-a');
  const mX = session(); await mX.login('/api/merchant/session', 'staffId', 'staff-xiang-1');

  const a = await stuA.call('GET', `/api/orders/${s.orders.delivered}`);
  record('重启后：已送达订单仍在', 'delivered', a.body?.order?.status, a.body?.order?.status === 'delivered');

  const b = await stuA.call('GET', `/api/orders/${s.orders.rejected}`);
  const payB = await stuA.call('GET', `/api/orders/${s.orders.rejected}/payments`);
  record('重启后：拒单与全额退款仍可查',
    { order: 'rejected', refunded: 2500 },
    { order: b.body?.order?.status, refunded: payB.body?.payment?.reconciliation?.refundedCents },
    b.body?.order?.status === 'rejected' && payB.body?.payment?.reconciliation?.refundedCents === 2500);

  const asC = await stuA.call('GET', `/api/orders/${s.orders.afterSales}/after-sales`);
  record('重启后：部分退款金额与申请仍在',
    { refunded: 2300, requests: 1 },
    { refunded: asC.body?.summary?.refundedCents, requests: asC.body?.requests?.length },
    asC.body?.summary?.refundedCents === 2300 && asC.body?.requests?.length === 1);

  const inbox = await mX.call('GET', '/api/merchant/after-sales');
  record('重启后：本店仍能看到这笔售后',
    1, (inbox.body?.items || []).filter(x => x.request.requestNo === asC.body?.requests?.[0]?.requestNo).length,
    (inbox.body?.items || []).some(x => x.request.requestNo === asC.body?.requests?.[0]?.requestNo));

  console.log(`\n[verify] ${rows.length - failed}/${rows.length} 项通过`);
  process.exit(failed ? 1 : 0);
}

main().catch(e => {
  console.error('[scenario] 失败：' + (e && e.stack || e));
  process.exit(1);
});
