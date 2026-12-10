/* 学生接单前取消 · 跨日退款的验收数据（只给测试用，不进正式 seed）
 *
 * 目的只有一个：证明 #34 的站长日报**按退款确认成功的时刻归日**，
 * 而不是按取消/申请的时间归日；并且处理中、失败的退款不扣净收。
 *
 * 四个资金动作，全部挂在星湖·东门站（订单都送 7 号楼，xh-b7）：
 *
 *   A  12-05 23:58 支付 27.00（商品 26 + 包装 2 + 配送 2 − 优惠 3）
 *      12-05 23:59 学生取消，退款当天只是申请
 *      12-06 00:05 退款确认成功                      → 收款归 12-05，退款归 12-06
 *   B  12-06 09:00 支付 25.00，09:10 取消，退款 processing（渠道没结论）→ 不扣
 *   C  12-06 10:00 支付 18.00，10:10 取消，退款 failed                    → 不扣
 *   D  12-06 11:00 支付 27.00，11:05 取消，11:10 退款成功                → 当天扣
 *
 * 期望：
 *   12-05：收款 27.00、退款 0、净收 27.00
 *   12-06：收款 70.00（25 + 18 + 27）、整单退款 54.00（A 的跨日 27 + D 的当天 27）、
 *          净收 16.00
 *   12-06 的「不计入净收」恰好 2 笔：B 处理中、C 失败
 *   两天合计净收 43.00
 */
import { openDb } from '../../src/db.ts';

export const CANCEL_DAY1 = '2026-12-05';
export const CANCEL_DAY2 = '2026-12-06';

const at = (day: string, hhmm: string) => `${day}T${hhmm}:00+08:00`;

interface OrderSpec {
  no: string;
  subtotal: number;
  packing: number;
  delivery: number;
  discount: number;
  createdAt: string;
}

async function clearOrder(db: any, no: string) {
  await db.query(`delete from delivery_events where order_no = $1`, [no]);
  await db.query(`delete from delivery_tasks where order_no = $1`, [no]);
  await db.query(`delete from order_events where order_no = $1`, [no]);
  await db.query(`delete from refunds where order_no = $1`, [no]);
  await db.query(`delete from payment_transactions where order_no = $1`, [no]);
  await db.query(`delete from payment_attempts where order_no = $1`, [no]);
  await db.query(`delete from order_items where order_id in (select id from orders where no = $1)`, [no]);
  await db.query(`delete from orders where no = $1`, [no]);
}

async function makeCancelledOrder(db: any, spec: OrderSpec): Promise<number> {
  const total = spec.subtotal + spec.packing + spec.delivery - spec.discount;
  await db.query(
    `insert into orders
       (no, client_token, student_id, site_id, site_name, building_id, building_name,
        shop_id, shop_name, subtotal_cents, packing_cents, delivery_cents, discount_cents,
        total_cents, status, note, quote_snapshot, created_at)
     values ($1,$2,'stu-a','xh','星湖校区','xh-b7','7 号楼','xh-xiang','湘里小炒',
             $3,$4,$5,$6,$7,'cancelled','学生取消验收','{"fixture":"student-cancel"}',$8)`,
    [spec.no, 'fixture-student-cancel-' + spec.no, spec.subtotal, spec.packing,
      spec.delivery, spec.discount, total, spec.createdAt]);
  const order = (await db.query(`select id from orders where no = $1`, [spec.no]))[0];
  await db.query(
    `insert into order_items (order_id, dish_id, name, spec, qty, unit_price_cents, line_total_cents, sort)
     values ($1,'xh-xiang-beef','小炒黄牛肉','标准份',1,$2,$2,1)`,
    [order.id, spec.subtotal]);
  return Number(order.id);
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
}

/** 学生取消事件：与线上同一条台账，只是时间由夹具固定 */
async function addCancelEvent(db: any, orderNo: string, reason: string, at: string) {
  await db.query(
    `insert into order_events
       (order_no, event, from_status, to_status, actor_type, actor_id, actor_name, shop_id, reason, created_at)
     values ($1,'cancelled','pending_acceptance','cancelled','student','stu-a','林一（本地测试学生 A）',
             'xh-xiang',$2,$3)
     on conflict (order_no, event) do nothing`,
    [orderNo, reason, at]);
}

async function addCancelRefund(
  db: any, orderNo: string, refundNo: string, requestedAt: string,
  status: 'processing' | 'succeeded' | 'failed', succeededAt: string | null
) {
  const txn = (await db.query(
    `select id, amount_cents from payment_transactions where order_no = $1`, [orderNo]))[0];
  await db.query(
    `insert into refunds
       (refund_no, order_no, txn_id, amount_cents, status, gateway, gateway_ref,
        gateway_calls, evidence_issue, requested_by, requested_name,
        created_at, updated_at, succeeded_at)
     values ($1,$2,$3,$4,$5,'local-mock',$6,$7,'','stu-a','林一（本地测试学生 A）',$8,$8,$9)`,
    [refundNo, orderNo, txn.id, Number(txn.amount_cents), status,
      status === 'succeeded' ? 'mrefund-' + refundNo : null,
      status === 'succeeded' ? 1 : 1, requestedAt, succeededAt]);
}

export async function seedStudentCancelDemo(db: any): Promise<void> {
  const nos = ['SO20261205-8001', 'SO20261206-8002', 'SO20261206-8003', 'SO20261206-8004'];
  for (const no of nos) await clearOrder(db, no);

  /* A：跨日。23:58 收款 → 第二天 00:05 退款成功 */
  await makeCancelledOrder(db, {
    no: 'SO20261205-8001', subtotal: 2600, packing: 200, delivery: 200, discount: 300,
    createdAt: at(CANCEL_DAY1, '23:55')
  });
  await addPayment(db, 'SO20261205-8001', 'PT20261205-8001', 2700, at(CANCEL_DAY1, '23:58'));
  await addCancelEvent(db, 'SO20261205-8001', '点错了', at(CANCEL_DAY1, '23:59'));
  await addCancelRefund(db, 'SO20261205-8001', 'RF20261206-8001',
    at(CANCEL_DAY1, '23:59'), 'succeeded', at(CANCEL_DAY2, '00:05'));

  /* B：第二天取消，退款停在处理中 —— 不扣净收 */
  await makeCancelledOrder(db, {
    no: 'SO20261206-8002', subtotal: 2500, packing: 0, delivery: 0, discount: 0,
    createdAt: at(CANCEL_DAY2, '08:58')
  });
  await addPayment(db, 'SO20261206-8002', 'PT20261206-8002', 2500, at(CANCEL_DAY2, '09:00'));
  await addCancelEvent(db, 'SO20261206-8002', '等太久', at(CANCEL_DAY2, '09:10'));
  await addCancelRefund(db, 'SO20261206-8002', 'RF20261206-8002',
    at(CANCEL_DAY2, '09:10'), 'processing', null);

  /* C：第二天取消，退款明确失败 —— 不扣净收 */
  await makeCancelledOrder(db, {
    no: 'SO20261206-8003', subtotal: 1800, packing: 0, delivery: 0, discount: 0,
    createdAt: at(CANCEL_DAY2, '09:58')
  });
  await addPayment(db, 'SO20261206-8003', 'PT20261206-8003', 1800, at(CANCEL_DAY2, '10:00'));
  await addCancelEvent(db, 'SO20261206-8003', '不想要了', at(CANCEL_DAY2, '10:10'));
  await addCancelRefund(db, 'SO20261206-8003', 'RF20261206-8003',
    at(CANCEL_DAY2, '10:10'), 'failed', null);

  /* D：第二天取消并当天退款成功 —— 当天扣 */
  await makeCancelledOrder(db, {
    no: 'SO20261206-8004', subtotal: 2600, packing: 200, delivery: 200, discount: 300,
    createdAt: at(CANCEL_DAY2, '10:55')
  });
  await addPayment(db, 'SO20261206-8004', 'PT20261206-8004', 2700, at(CANCEL_DAY2, '11:00'));
  await addCancelEvent(db, 'SO20261206-8004', '点错了', at(CANCEL_DAY2, '11:05'));
  await addCancelRefund(db, 'SO20261206-8004', 'RF20261206-8004',
    at(CANCEL_DAY2, '11:05'), 'succeeded', at(CANCEL_DAY2, '11:10'));
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('fixtures/student_cancel_demo.ts')) {
  const db = await openDb();
  await seedStudentCancelDemo(db);
  console.log('[fixture] 学生取消跨日验收数据已写入');
  await db.close();
}
