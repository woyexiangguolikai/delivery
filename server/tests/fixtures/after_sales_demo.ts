/* 售后验收集的固定订单（只给测试用，不进正式 seed）
 *
 * 一笔「能手算」的已送达订单：
 *   3 份同款，每份 10 元 → 商品合计 30 元；整单商品优惠 1 元 → 商品实付 29 元
 *   包装费 0、配送费 0，订单实付 29 元
 * 菜单现价是 26 元 —— 故意的：售后金额必须按快照算，不能按现价重算。
 *
 * 同时给 rider-a 留一条 2027-11-15 已完成的直送任务（4 元），
 * 用来验证「售后不冲减骑手已完成配送的应付」。
 */
export const AFTER_SALES_ORDER_NO = 'SO20261208-9001';
export const AFTER_SALES_PERIOD = '2026-01';

export async function seedAfterSalesDemo(
  db: any, orderNo: string = AFTER_SALES_ORDER_NO, suffix = '9001',
  fees: {
    packingCents?: number; deliveryCents?: number;
    shopId?: string; shopName?: string;
    dishId?: string; dishName?: string;
  } = {}
): Promise<string> {
  const no = orderNo;
  const txnNo = `PT20260115-${suffix}`;
  /* 商品 3,000 − 优惠 100 = 2,900 的商品实付；包装费与配送费单独加总 */
  const packing = fees.packingCents ?? 0;
  const delivery = fees.deliveryCents ?? 0;
  const shopId = fees.shopId ?? 'xh-xiang';
  const shopName = fees.shopName ?? '湘里小炒';
  const dishId = fees.dishId ?? 'xh-xiang-beef';
  const dishName = fees.dishName ?? '小炒黄牛肉';
  const total = 3000 + packing + delivery - 100;
  await db.query(`delete from after_sales_units where request_id in (select id from after_sales_requests where order_no = $1)`, [no]);
  await db.query(`delete from after_sales_items where request_id in (select id from after_sales_requests where order_no = $1)`, [no]);
  await db.query(`delete from after_sales_refunds where order_no = $1`, [no]);
  await db.query(`delete from after_sales_requests where order_no = $1`, [no]);
  await db.query(`delete from delivery_events where order_no = $1`, [no]);
  await db.query(`delete from delivery_tasks where order_no = $1`, [no]);
  await db.query(`delete from payment_transactions where order_no = $1`, [no]);
  await db.query(`delete from payment_attempts where order_no = $1`, [no]);
  await db.query(`delete from order_items where order_id in (select id from orders where no = $1)`, [no]);
  await db.query(`delete from orders where no = $1`, [no]);

  await db.query(
    `insert into orders
       (no, client_token, student_id, site_id, site_name, building_id, building_name, shop_id, shop_name,
        subtotal_cents, packing_cents, delivery_cents, discount_cents, total_cents,
        status, discount_rule_id, discount_rule_name, note, quote_snapshot, created_at)
     values ($1,$2,'stu-a','xh','星湖校区','xh-b7','7号楼',$6,$7,
             3000, $3, $4, 100, $5, 'delivered', 'p-manual-30-1', '满 30 减 1（验收快照）',
             '售后验收用', '{"fixture":"after-sales"}', '2026-01-15T11:40:00+08:00')`,
    [no, 'fixture-after-sales-' + suffix, packing, delivery, total, shopId, shopName]);

  await db.query(
    `insert into order_items (order_id, dish_id, name, spec, qty, unit_price_cents, line_total_cents, sort)
     select id, $2, $3, '标准份', 3, 1000, 3000, 1
       from orders where no = $1`, [no, dishId, dishName]);

  const att = (await db.query(
    `insert into payment_attempts (order_no, student_id, client_token, status, amount_cents, gateway, gateway_ref)
     values ($1,'stu-a',$2,'succeeded',$4,'local-mock',$3)
     returning id`, [no, 'fixture-after-sales-' + suffix, 'mock-fixture-' + suffix, total]))[0];
  await db.query(
    `insert into payment_transactions (txn_no, order_no, student_id, amount_cents, attempt_id, gateway, created_at)
     values ($3,$1,'stu-a',$4,$2,'local-mock','2026-01-15T11:41:00+08:00')`,
    [no, att.id, txnNo, total]);

  const task = (await db.query(
    `insert into delivery_tasks
       (order_no, segment, mode, status, rider_id, station_id,
        origin_kind, origin_id, origin_name, dest_kind, dest_id, dest_name,
        claimed_at, picked_up_at, completed_at)
     values ($1, 1, 'direct', 'completed', 'rider-a', null,
             'shop',$2,$3,'student','xh-b7','7号楼',
             '2026-01-15T11:50:00+08:00','2026-01-15T11:55:00+08:00','2026-01-15T12:10:00+08:00')
     returning id`, [no, shopId, shopName]))[0];

  await db.query(
    `insert into delivery_events
       (order_no, segment, event, from_status, to_status, actor_id, actor_name, created_at)
     values ($1, 1, 'picked_up', 'rider_assigned', 'picked_up', 'rider-a', '阿青', '2026-01-15T11:55:00+08:00'),
            ($1, 1, 'delivered', 'picked_up', 'delivered', 'rider-a', '阿青', '2026-01-15T12:10:00+08:00')`, [no]);

  return no;
}

/* 作为脚本跑：给页面测试在起服务前把固定订单灌进去 */
if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('fixtures/after_sales_demo.ts')) {
  const { openDb } = await import('../../src/db.ts');
  const db = await openDb();
  const nos = [
    await seedAfterSalesDemo(db, 'SO20261208-9001', '9001'),
    await seedAfterSalesDemo(db, 'SO20261208-9002', '9002'),
    await seedAfterSalesDemo(db, 'SO20261208-9003', '9003'),
    await seedAfterSalesDemo(db, 'SO20261208-9004', '9004', { packingCents: 200, deliveryCents: 300 })
  ];
  console.log('[fixture] 售后验收订单 ' + nos.join(', '));
  await db.close();
}
