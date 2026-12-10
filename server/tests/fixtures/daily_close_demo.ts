/* 站长日终对账的验收数据（只给测试用，不进正式 seed）
 *
 * 两天、两站、七个资金动作，全部能手算：
 *
 *   A  第一天 23:58 支付 34.00（商品实付 29 + 包装 2 + 配送 3）
 *      第二天 00:05 成功部分退款 9.67            → 收款归第一天，退款归第二天
 *   B  第二天 12:00 支付 25.00，12:20 商家拒单成功全退 25.00
 *   C  另一站（xh-z2）第二天 13:00 支付 18.00     → 不能出现在 xh-z1 的任何数字里
 *
 * 另有四笔「不计入净收」的单据，都挂在 xh-z1：
 *   D  部分退款处理中（渠道还没确认）              → 不扣减
 *   E  整单退款失败                                → 不扣减
 *   F  整单退款已成功但缺可靠成功时间（历史数据）  → 待核对，不猜日期
 *   G  部分退款已成功但渠道证据待核实              → 不扣减
 *
 * 期望：
 *   第一天（2026-12-01）收款 34.00、退款 0、净收 34.00
 *   第二天（2026-12-02）收款 25.00、整单退款 25.00、部分退款 9.67、净收 −9.67
 *   两天合计净收 24.33
 */
import { openDb } from '../../src/db.ts';

export const DAY1 = '2026-12-01';
export const DAY2 = '2026-12-02';
export const DAY3 = '2026-12-03';

const at = (day: string, hhmm: string) => `${day}T${hhmm}:00+08:00`;

interface OrderSpec {
  no: string;
  buildingId: string;
  buildingName: string;
  shopId: string;
  shopName: string;
  subtotal: number;
  packing: number;
  delivery: number;
  discount: number;
  status: string;
  createdAt: string;
}

async function clearOrder(db: any, no: string) {
  await db.query(`delete from after_sales_units where request_id in (select id from after_sales_requests where order_no = $1)`, [no]);
  await db.query(`delete from after_sales_items where request_id in (select id from after_sales_requests where order_no = $1)`, [no]);
  await db.query(`delete from after_sales_refunds where order_no = $1`, [no]);
  await db.query(`delete from after_sales_requests where order_no = $1`, [no]);
  await db.query(`delete from delivery_events where order_no = $1`, [no]);
  await db.query(`delete from delivery_tasks where order_no = $1`, [no]);
  await db.query(`delete from refunds where order_no = $1`, [no]);
  await db.query(`delete from payment_transactions where order_no = $1`, [no]);
  await db.query(`delete from payment_attempts where order_no = $1`, [no]);
  await db.query(`delete from order_items where order_id in (select id from orders where no = $1)`, [no]);
  await db.query(`delete from orders where no = $1`, [no]);
}

async function makeOrder(db: any, spec: OrderSpec): Promise<{ orderId: number; itemId: number; total: number }> {
  const total = spec.subtotal + spec.packing + spec.delivery - spec.discount;
  await db.query(
    `insert into orders
       (no, client_token, student_id, site_id, site_name, building_id, building_name,
        shop_id, shop_name, subtotal_cents, packing_cents, delivery_cents, discount_cents,
        total_cents, status, note, quote_snapshot, created_at)
     values ($1,$2,'stu-a','xh','星湖校区',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'日终对账验收','{"fixture":"daily-close"}',$13)`,
    [spec.no, 'fixture-daily-close-' + spec.no, spec.buildingId, spec.buildingName,
      spec.shopId, spec.shopName, spec.subtotal, spec.packing, spec.delivery,
      spec.discount, total, spec.status, spec.createdAt]);
  const order = (await db.query(`select id from orders where no = $1`, [spec.no]))[0];
  const item = (await db.query(
    `insert into order_items (order_id, dish_id, name, spec, qty, unit_price_cents, line_total_cents, sort)
     values ($1, $2, $3, '标准份', 1, $4, $4, 1) returning id`,
    [order.id, spec.shopId + '-dish', spec.shopName + '招牌', spec.subtotal]))[0];
  return { orderId: order.id, itemId: item.id, total };
}

async function addPayment(db: any, orderNo: string, txnNo: string, amount: number, succeededAt: string) {
  const att = (await db.query(
    `insert into payment_attempts (order_no, student_id, client_token, status, amount_cents, gateway, gateway_ref)
     values ($1,'stu-a',$2,'succeeded',$3,'local-mock',$4) returning id`,
    [orderNo, 'fixture-pay-' + txnNo, amount, 'mock-' + txnNo]))[0];
  await db.query(
    `insert into payment_transactions
       (txn_no, order_no, student_id, amount_cents, attempt_id, gateway, created_at, succeeded_at)
     values ($1,$2,'stu-a',$3,$4,'local-mock',$5,$5)`,
    [txnNo, orderNo, amount, att.id, succeededAt]);
  return Number(att.id);
}

async function addFullRefund(
  db: any, orderNo: string, refundNo: string, amount: number,
  status: string, requestedAt: string, succeededAt: string | null,
  evidenceIssue = ''
) {
  const txn = (await db.query(`select id from payment_transactions where order_no = $1`, [orderNo]))[0];
  await db.query(
    `insert into refunds
       (refund_no, order_no, txn_id, amount_cents, status, gateway, gateway_ref,
        gateway_calls, evidence_issue, requested_by, requested_name, created_at, updated_at, succeeded_at)
     values ($1,$2,$3,$4,$5,'local-mock',$6,1,$7,'staff-xiang-1','湘里小炒',$8,$8,$9)`,
    [refundNo, orderNo, txn.id, amount, status, status === 'succeeded' ? 'mock-' + refundNo : null,
      evidenceIssue, requestedAt, succeededAt]);
}

async function addPartialRefund(
  db: any, orderNo: string, requestNo: string, refundNo: string, itemId: number,
  amount: number, status: string, requestedAt: string, succeededAt: string | null,
  evidenceIssue = ''
) {
  const txn = (await db.query(`select id from payment_transactions where order_no = $1`, [orderNo]))[0];
  const req = (await db.query(
    `insert into after_sales_requests
       (request_no, order_no, student_id, shop_id, status, reason, amount_cents, qty_total,
        decided_by, decided_name, decided_at, created_at, updated_at)
     values ($1,$2,'stu-a','xh-xiang',$3,'少一份',$4,1,'staff-xiang-1','湘里小炒',$5,$5,$5)
     returning id`,
    [requestNo, orderNo, status, amount, requestedAt]))[0];
  await db.query(
    `insert into after_sales_items (request_id, line_id, dish_id, dish_name, qty, units, amount_cents)
     values ($1,$2,'xh-xiang-dish','湘里小炒招牌',1,'[1]'::jsonb,$3)`,
    [req.id, itemId, amount]);
  await db.query(
    `insert into after_sales_refunds
       (refund_no, request_id, order_no, txn_id, amount_cents, status, gateway, gateway_ref,
        gateway_calls, evidence_issue, created_at, updated_at, succeeded_at)
     values ($1,$2,$3,$4,$5,$6,'local-mock',$7,1,$8,$9,$9,$10)`,
    [refundNo, req.id, orderNo, txn.id, amount, status,
      status === 'succeeded' ? 'mock-' + refundNo : null, evidenceIssue, requestedAt, succeededAt]);
}

export async function seedDailyCloseDemo(db: any): Promise<void> {
  const nos = ['SO20261201-7001', 'SO20261202-7002', 'SO20261202-7003',
    'SO20261202-7004', 'SO20261202-7005', 'SO20261120-7006', 'SO20261202-7007'];
  for (const no of nos) await clearOrder(db, no);

  /* A：第一天 23:58 支付 34.00；第二天 00:05 成功部分退款 9.67 */
  const a = await makeOrder(db, {
    no: 'SO20261201-7001', buildingId: 'xh-b7', buildingName: '7 号楼',
    shopId: 'xh-xiang', shopName: '湘里小炒',
    subtotal: 2900, packing: 200, delivery: 300, discount: 0,
    status: 'delivered', createdAt: at(DAY1, '23:55')
  });
  await addPayment(db, 'SO20261201-7001', 'PT20261201-7001', a.total, at(DAY1, '23:58'));
  await addPartialRefund(db, 'SO20261201-7001', 'AS20261202-7001', 'RF20261202-7001', a.itemId,
    967, 'succeeded', at(DAY2, '00:02'), at(DAY2, '00:05'));

  /* B：第二天 12:00 支付 25.00；12:20 拒单成功全退 25.00 */
  const b = await makeOrder(db, {
    no: 'SO20261202-7002', buildingId: 'xh-b7', buildingName: '7 号楼',
    shopId: 'xh-mai', shopName: '麦香面馆',
    subtotal: 2500, packing: 0, delivery: 0, discount: 0,
    status: 'rejected', createdAt: at(DAY2, '11:58')
  });
  await addPayment(db, 'SO20261202-7002', 'PT20261202-7002', b.total, at(DAY2, '12:00'));
  await addFullRefund(db, 'SO20261202-7002', 'RF20261202-7002', b.total,
    'succeeded', at(DAY2, '12:10'), at(DAY2, '12:20'));

  /* C：另一站（xh-b11 → xh-z2）第二天 13:00 支付 18.00 —— 不能进入 xh-z1 */
  const c = await makeOrder(db, {
    no: 'SO20261202-7003', buildingId: 'xh-b11', buildingName: '11 号楼',
    shopId: 'xh-nai', shopName: '云间奶茶',
    subtotal: 1800, packing: 0, delivery: 0, discount: 0,
    status: 'delivered', createdAt: at(DAY2, '12:58')
  });
  await addPayment(db, 'SO20261202-7003', 'PT20261202-7003', c.total, at(DAY2, '13:00'));

  /* D：部分退款处理中（渠道未确认）—— 不扣减 */
  const d = await makeOrder(db, {
    no: 'SO20261202-7004', buildingId: 'xh-b7', buildingName: '7 号楼',
    shopId: 'xh-xiang', shopName: '湘里小炒',
    subtotal: 1200, packing: 0, delivery: 0, discount: 0,
    status: 'delivered', createdAt: at(DAY3, '09:00')
  });
  await addPayment(db, 'SO20261202-7004', 'PT20261202-7004', d.total, at(DAY3, '09:02'));
  await addPartialRefund(db, 'SO20261202-7004', 'AS20261202-7004', 'RF20261202-7004', d.itemId,
    600, 'processing', at(DAY3, '10:00'), null);

  /* E：整单退款明确失败 —— 不扣减 */
  const e = await makeOrder(db, {
    no: 'SO20261202-7005', buildingId: 'xh-b7', buildingName: '7 号楼',
    shopId: 'xh-mai', shopName: '麦香面馆',
    subtotal: 2000, packing: 0, delivery: 0, discount: 0,
    status: 'rejected', createdAt: at(DAY3, '14:00')
  });
  await addPayment(db, 'SO20261202-7005', 'PT20261202-7005', e.total, at(DAY3, '14:02'));
  await addFullRefund(db, 'SO20261202-7005', 'RF20261202-7005', e.total,
    'failed', at(DAY3, '14:10'), null);

  /* F：历史退款「已成功」但没有可靠成功时间 —— 待核对，不猜日期 */
  const f = await makeOrder(db, {
    no: 'SO20261120-7006', buildingId: 'xh-b3', buildingName: '3 号楼',
    shopId: 'xh-xiang', shopName: '湘里小炒',
    subtotal: 1500, packing: 0, delivery: 0, discount: 0,
    status: 'rejected', createdAt: '2026-11-20T10:00:00+08:00'
  });
  await addPayment(db, 'SO20261120-7006', 'PT20261120-7006', f.total, '2026-11-20T10:02:00+08:00');
  await addFullRefund(db, 'SO20261120-7006', 'RF20261120-7006', f.total,
    'succeeded', '2026-11-20T10:10:00+08:00', null);

  /* G：部分退款已成功，但渠道证据待核实 —— 不扣减 */
  const g = await makeOrder(db, {
    no: 'SO20261202-7007', buildingId: 'xh-b7', buildingName: '7 号楼',
    shopId: 'xh-xiang', shopName: '湘里小炒',
    subtotal: 800, packing: 0, delivery: 0, discount: 0,
    status: 'delivered', createdAt: at(DAY3, '15:00')
  });
  await addPayment(db, 'SO20261202-7007', 'PT20261202-7007', g.total, at(DAY3, '15:02'));
  await addPartialRefund(db, 'SO20261202-7007', 'AS20261202-7007', 'RF20261202-7007', g.itemId,
    800, 'succeeded', at(DAY3, '15:10'), at(DAY3, '15:12'), 'RECORD_MISSING');
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('fixtures/daily_close_demo.ts')) {
  const db = await openDb();
  await seedDailyCloseDemo(db);
  console.log('[fixture] 日终对账验收数据已写入');
  await db.close();
}
