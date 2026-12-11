/* 查询层：所有「按楼栋取门店 / 取菜单」的 SQL 都在这里。
 *
 * 归属校验放在这一层而不是路由层，因为路由只负责取参数，
 * 而「这个楼栋属不属于这个校区」「这家店送不送这栋楼」是数据问题。
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Db, Tx } from './db.ts';
import { ApiError, bad, conflict, forbidden, notFound } from './errors.ts';
import {
  localMockGateway, localMockRefundGateway,
  type ChargeIntent, type ChargeResult, type MockOutcome,
  type PaymentGateway, type RefundGateway, type RefundIntent, type RefundResult
} from './payment.ts';

export type ShopStatus = 'open' | 'paused' | 'closed';

export interface Site { id: string; name: string; city: string }
export interface Building { id: string; siteId: string; name: string; shortName: string }

export interface ShopCard {
  id: string; name: string; category: string; status: ShopStatus;
  minOrderCents: number; deliveryFeeCents: number; etaMinutes: number;
  /** deliveryFeeCents === 0，前端据此显示「免配送费」而不是「¥0」 */
  freeDelivery: boolean;
  liveDishCount: number; notice: string;
}

export interface Dish {
  id: string; name: string; category: string; spec: string;
  priceCents: number; soldOut: boolean; stock: number;
}

export interface DeliveryTerm { deliveryFeeCents: number; etaMinutes: number; freeDelivery: boolean }

export interface ShopsAtResult {
  site: Site;
  building: Building;
  /** 营业中、且能送到该楼栋 —— 首页「N 家可送」用这个数 */
  openShops: ShopCard[];
  /** 能送到、但暂停/休息 —— 单独一栏，不混进可送店数 */
  closedShops: ShopCard[];
  deliverableCount: number;
  totalDeliverableCount: number;
}

export interface ShopDetailResult {
  site: Site;
  building: Building;
  shop: ShopCard;
  delivery: DeliveryTerm;
  dishes: Dish[];
}

/* ---------------- 基础读取 ---------------- */

export async function listSites(db: Db): Promise<Site[]> {
  const rows = await db.query(
    `select id, name, city from sites order by sort, id`);
  return rows.map(r => ({ id: r.id, name: r.name, city: r.city }));
}

export async function requireSite(db: Db, siteId: string): Promise<Site> {
  const rows = await db.query(`select id, name, city from sites where id = $1`, [siteId]);
  const r = rows[0];
  if (!r) throw notFound('SITE_NOT_FOUND', `没有这个校区：${siteId}`);
  return { id: r.id, name: r.name, city: r.city };
}

export async function requireBuilding(db: Db, buildingId: string): Promise<Building> {
  const rows = await db.query(
    `select id, site_id, name, short_name from buildings where id = $1`, [buildingId]);
  const r = rows[0];
  if (!r) throw notFound('BUILDING_NOT_FOUND', `没有这栋楼：${buildingId}`);
  return { id: r.id, siteId: r.site_id, name: r.name, shortName: r.short_name };
}

export async function buildingsOf(db: Db, siteId: string): Promise<Building[]> {
  await requireSite(db, siteId);
  const rows = await db.query(
    `select id, site_id, name, short_name from buildings where site_id = $1 order by sort, name`, [siteId]);
  return rows.map(r => ({ id: r.id, siteId: r.site_id, name: r.name, shortName: r.short_name }));
}

/**
 * 校验楼栋确实属于这个校区。
 * 只比 id 存在与否是不够的：两校都有「7 号楼」，id 不同但名字相同，
 * 混用时会查出一份「看起来正常、其实属于另一所学校」的列表。
 */
export async function requireBuildingInSite(db: Db, siteId: string, buildingId: string): Promise<Building> {
  const b = await requireBuilding(db, buildingId);
  if (b.siteId !== siteId) {
    throw conflict('BUILDING_SITE_MISMATCH',
      `楼栋「${b.name}」属于校区 ${b.siteId}，不在 ${siteId} 下`,
      { buildingId: b.id, buildingSiteId: b.siteId, siteId });
  }
  return b;
}

/* ---------------- 核心查询：按楼栋取门店 ---------------- */

const SHOP_COLS = `
  s.id, s.name, s.category, s.status, s.min_order_cents, s.notice,
  sb.delivery_fee_cents, sb.eta_minutes,
  (select count(*) from dishes d where d.shop_id = s.id and not d.sold_out and d.stock > 0)::int as live_dish_count`;

function toCard(r: any): ShopCard {
  return {
    id: r.id,
    name: r.name,
    category: r.category,
    status: r.status,
    minOrderCents: Number(r.min_order_cents),
    deliveryFeeCents: Number(r.delivery_fee_cents),
    etaMinutes: Number(r.eta_minutes),
    freeDelivery: Number(r.delivery_fee_cents) === 0,
    liveDishCount: Number(r.live_dish_count),
    notice: r.notice
  };
}

export async function shopsAt(db: Db, siteId: string, buildingId: string): Promise<ShopsAtResult> {
  const site = await requireSite(db, siteId);
  const building = await requireBuildingInSite(db, siteId, buildingId);

  /* 「可送」的判据只有一条：shop_buildings 里有 (shop, building) 这一行。
     不配送的店根本不在这份结果里 —— 免得前端拿 0 元的配送费
     把「不可送」画成「免配送费」。 */
  const rows = await db.query(
    `select ${SHOP_COLS}
       from shops s
       join shop_buildings sb on sb.shop_id = s.id
      where s.site_id = $1 and sb.building_id = $2
      order by case when s.status = 'open' then 0 else 1 end, sb.eta_minutes, s.min_order_cents, s.name`,
    [siteId, buildingId]);

  const all = rows.map(toCard);
  const openShops = all.filter(s => s.status === 'open');
  const closedShops = all.filter(s => s.status !== 'open');

  return {
    site, building,
    openShops,
    closedShops,
    /* 首页显示的数 = 现在真能下单的店数。
       商家一暂停，这个数立刻少一，和店内的营业状态同一时刻生效。 */
    deliverableCount: openShops.length,
    totalDeliverableCount: all.length
  };
}

/* ---------------- 核心查询：门店详情 + 菜单 ---------------- */

export async function shopDetail(
  db: Db, siteId: string, buildingId: string, shopId: string
): Promise<ShopDetailResult> {
  const site = await requireSite(db, siteId);
  const building = await requireBuildingInSite(db, siteId, buildingId);

  const rows = await db.query(
    `select id, site_id, name, category, status, min_order_cents, notice from shops where id = $1`,
    [shopId]);
  const s = rows[0];
  if (!s) throw notFound('SHOP_NOT_FOUND', `没有这家店：${shopId}`);

  /* 跨校串号：门店存在、楼栋也存在，但两者不是一所学校的。
     这种情况必须报错，不能「按门店返回菜单」蒙过去 ——
     否则用 A 校的楼栋能点开 B 校的店，配送费和时效全是错的。 */
  if (s.site_id !== siteId) {
    throw conflict('SHOP_SITE_MISMATCH',
      `门店「${s.name}」属于校区 ${s.site_id}，不在 ${siteId} 下`,
      { shopId: s.id, shopSiteId: s.site_id, siteId, buildingId });
  }

  const termRows = await db.query(
    `select delivery_fee_cents, eta_minutes from shop_buildings
      where shop_id = $1 and building_id = $2`, [shopId, buildingId]);
  const term = termRows[0];

  if (!term) {
    /* 门店存在、校区也对，但它就是不送这栋楼。
       把「它到底送哪些楼」一起返回，前端才能给出换楼栋的具体建议。 */
    throw conflict('NOT_DELIVERABLE',
      `「${s.name}」不配送到「${building.name}」`,
      {
        shopId: s.id, shopName: s.name, siteId,
        buildingId, buildingName: building.name,
        deliverableBuildings: await reachableBuildings(db, shopId)
      });
  }

  const dishRows = await db.query(
    `select id, name, category, spec, price_cents, sold_out, stock
       from dishes where shop_id = $1 order by sort, name`, [shopId]);

  const liveDishCount = dishRows.filter(d => !d.sold_out && Number(d.stock) > 0).length;

  return {
    site, building,
    shop: {
      id: s.id, name: s.name, category: s.category, status: s.status,
      minOrderCents: Number(s.min_order_cents),
      deliveryFeeCents: Number(term.delivery_fee_cents),
      etaMinutes: Number(term.eta_minutes),
      freeDelivery: Number(term.delivery_fee_cents) === 0,
      liveDishCount, notice: s.notice
    },
    delivery: {
      deliveryFeeCents: Number(term.delivery_fee_cents),
      etaMinutes: Number(term.eta_minutes),
      freeDelivery: Number(term.delivery_fee_cents) === 0
    },
    dishes: dishRows.map(d => ({
      id: d.id, name: d.name, category: d.category, spec: d.spec,
      priceCents: Number(d.price_cents), soldOut: !!d.sold_out, stock: Number(d.stock)
    }))
  };
}

/* ---------------- 结算报价 ----------------
 *
 * 一句话：价格只认数据库，客户端只说「哪道菜、几份」。
 * 请求里就算带了单价或合计，也一律不看 —— 这两个字段根本没有对应的入参。
 *
 * 校验顺序是固定的，因为学生看到的「第一个原因」必须稳定：
 *   参数形状 → 归属（楼栋/门店/菜品）→ 可送范围 → 营业状态 → 售罄 → 库存 → 起送
 */

export interface QuoteLine { dishId: string; qty: number }

export interface QuoteInput {
  siteId: string;
  buildingId: string;
  shopId: string;
  items: QuoteLine[];
}

export interface QuoteItem {
  dishId: string;
  name: string;
  spec: string;
  unitPriceCents: number;
  qty: number;
  lineTotalCents: number;
}

export interface QuotePromo {
  id: string;
  name: string;
  scope: 'shop' | 'site';
  thresholdCents: number;
  offCents: number;
  applied: boolean;
  /** 为什么生效 / 为什么不生效，页面直接可以照着写 */
  reason: 'applied' | 'threshold-not-met' | 'superseded';
}

export interface QuoteAmounts {
  subtotalCents: number;
  packingCents: number;
  deliveryCents: number;
  discountCents: number;
  totalCents: number;
}

export interface QuoteResult {
  site: Site;
  building: Building;
  shop: { id: string; name: string; status: ShopStatus; minOrderCents: number };
  delivery: { feeCents: number; freeDelivery: boolean; etaMinutes: number; label: string };
  packing: { feeCents: number; rule: 'per_order'; label: string };
  items: QuoteItem[];
  amounts: QuoteAmounts;
  discount: {
    totalCents: number;
    applied: QuotePromo | null;
    candidates: QuotePromo[];
    label: string;
  };
  minOrder: { minOrderCents: number; reached: boolean; gapCents: number };
  /** 这笔钱按哪些规则算出来的，逐条写出，页面与测试同一口径 */
  rules: string[];
  quotedAt: string;
}

const yuan = (cents: number) => '¥' + (Number(cents) / 100).toFixed(2);

/** 这家店实际送哪些楼（不配送时用于给出换楼建议） */
async function reachableBuildings(db: Db, shopId: string) {
  const rows = await db.query(
    `select b.id, b.name, b.short_name, sb.delivery_fee_cents, sb.eta_minutes
       from shop_buildings sb join buildings b on b.id = sb.building_id
      where sb.shop_id = $1 order by b.sort`, [shopId]);
  return rows.map(r => ({
    id: r.id, name: r.name, shortName: r.short_name,
    deliveryFeeCents: Number(r.delivery_fee_cents), etaMinutes: Number(r.eta_minutes)
  }));
}

export async function quote(db: Db, input: QuoteInput): Promise<QuoteResult> {
  const site = await requireSite(db, input.siteId);
  const building = await requireBuildingInSite(db, input.siteId, input.buildingId);

  const shopRows = await db.query(
    `select id, site_id, name, status, min_order_cents, packing_fee_cents, notice
       from shops where id = $1`, [input.shopId]);
  const s = shopRows[0];
  if (!s) throw notFound('SHOP_NOT_FOUND', `没有这家店：${input.shopId}`);
  if (s.site_id !== input.siteId) {
    throw conflict('SHOP_SITE_MISMATCH',
      `门店「${s.name}」属于校区 ${s.site_id}，不在 ${input.siteId} 下`,
      { shopId: s.id, shopSiteId: s.site_id, siteId: input.siteId, buildingId: input.buildingId });
  }

  const dishRows = await db.query(
    `select id, name, spec, price_cents, sold_out, stock from dishes where shop_id = $1`, [s.id]);
  const byId = new Map<string, any>(dishRows.map((d: any) => [d.id, d]));

  /* 同一道菜出现多次就合并数量：报价是「这份购物车值多少钱」，
     不是「按行开票」，重复行没有意义 */
  const merged = new Map<string, number>();
  for (const it of input.items) {
    merged.set(it.dishId, (merged.get(it.dishId) || 0) + it.qty);
  }

  /* 菜品归属要在「送不送这栋楼」之前判：
     点了别家店的菜是请求本身有问题，跟配送范围无关 */
  for (const dishId of merged.keys()) {
    if (byId.has(dishId)) continue;
    const other = await db.query(`select shop_id, name from dishes where id = $1`, [dishId]);
    if (!other[0]) throw notFound('DISH_NOT_FOUND', `没有这道菜：${dishId}`);
    throw conflict('DISH_NOT_IN_SHOP',
      `「${other[0].name}」不是「${s.name}」的菜`,
      { dishId, dishShopId: other[0].shop_id, shopId: s.id });
  }

  const termRows = await db.query(
    `select delivery_fee_cents, eta_minutes from shop_buildings
      where shop_id = $1 and building_id = $2`, [s.id, input.buildingId]);
  const term = termRows[0];
  if (!term) {
    throw conflict('NOT_DELIVERABLE',
      `「${s.name}」不配送到「${building.name}」`,
      {
        shopId: s.id, shopName: s.name, siteId: input.siteId,
        buildingId: building.id, buildingName: building.name,
        deliverableBuildings: await reachableBuildings(db, s.id)
      });
  }

  if (s.status !== 'open') {
    const paused = s.status === 'paused';
    throw conflict(paused ? 'SHOP_PAUSED' : 'SHOP_CLOSED',
      paused ? `「${s.name}」暂停接单，暂时不能下单` : `「${s.name}」休息中，暂时不能下单`,
      { shopId: s.id, shopName: s.name, status: s.status, notice: s.notice });
  }

  const soldOut = [...merged.keys()].filter(id => byId.get(id)!.sold_out);
  if (soldOut.length) {
    throw conflict('DISH_SOLD_OUT',
      `已售罄：${soldOut.map(id => byId.get(id)!.name).join('、')}`,
      {
        shopId: s.id,
        dishes: soldOut.map(id => ({ dishId: id, name: byId.get(id)!.name }))
      });
  }

  const short = [...merged.entries()]
    .filter(([id, qty]) => qty > Number(byId.get(id)!.stock))
    .map(([id, qty]) => ({
      dishId: id, name: byId.get(id)!.name,
      qty, stock: Number(byId.get(id)!.stock)
    }));
  if (short.length) {
    throw conflict('DISH_STOCK_SHORT',
      short.map(x => `${x.name} 只剩 ${x.stock} 份`).join('、'),
      { shopId: s.id, dishes: short });
  }

  const lines: QuoteItem[] = [...merged.entries()].map(([dishId, qty]) => {
    const d = byId.get(dishId)!;
    const unit = Number(d.price_cents);
    return {
      dishId, name: d.name, spec: d.spec,
      unitPriceCents: unit, qty, lineTotalCents: unit * qty
    };
  });

  const subtotalCents = lines.reduce((a, l) => a + l.lineTotalCents, 0);
  const packingCents = Number(s.packing_fee_cents);
  const deliveryCents = Number(term.delivery_fee_cents);
  const minOrderCents = Number(s.min_order_cents);

  /* 起送价按「商品小计」判断 —— 不含包装费、不含配送费、也不含优惠。
     这条写进 rules，页面与测试用它对齐。 */
  if (subtotalCents < minOrderCents) {
    throw conflict('BELOW_MIN_ORDER',
      `还差 ${yuan(minOrderCents - subtotalCents)} 起送`,
      {
        shopId: s.id, minOrderCents, subtotalCents,
        gapCents: minOrderCents - subtotalCents
      });
  }

  /* 优惠：门店级与校区级的规则都取出来，只有「门槛达标」的参与竞争，
     同一单只生效减免最多的一条（并列时取门槛低的，再并列按 id），
     其余写明为什么没生效 —— 这样「优惠怎么来的」永远答得上。 */
  const promoRows = await db.query(
    `select id, name, shop_id, site_id, threshold_cents, off_cents
       from promotions
      where active = true
        and (shop_id = $1 or (shop_id is null and site_id = $2))
      order by off_cents desc, threshold_cents asc, id`,
    [s.id, input.siteId]);

  const candidates: QuotePromo[] = promoRows.map((p: any) => ({
    id: p.id,
    name: p.name,
    scope: p.shop_id ? 'shop' : 'site',
    thresholdCents: Number(p.threshold_cents),
    offCents: Number(p.off_cents),
    applied: false,
    reason: 'threshold-not-met'
  }));

  const met = candidates.filter(c => subtotalCents >= c.thresholdCents);
  const best = met[0] || null;
  for (const c of candidates) {
    if (best && c.id === best.id) { c.applied = true; c.reason = 'applied'; }
    else if (subtotalCents < c.thresholdCents) { c.reason = 'threshold-not-met'; }
    else { c.reason = 'superseded'; }
  }

  const discountCents = best ? best.offCents : 0;
  const totalCents = Math.max(0, subtotalCents + packingCents + deliveryCents - discountCents);

  const freeDelivery = deliveryCents === 0;
  const rules = [
    '合计 = 商品小计 + 包装费 + 配送费 − 优惠',
    `商品小计：按数据库当前单价 × 数量，共 ${lines.length} 行`,
    `包装费：按单收取 ${yuan(packingCents)}（门店配置 packing_fee_cents）`,
    freeDelivery
      ? '配送费：本楼栋免配送费（门店 × 楼栋 配置为 0）'
      : `配送费：按「门店 × 楼栋」配置收取 ${yuan(deliveryCents)}`,
    best
      ? `优惠：${best.name}（满 ${yuan(best.thresholdCents)} 减 ${yuan(best.offCents)}，规则 ${best.id}），同一单只生效减免最多的一条`
      : '优惠：本次没有满足门槛的规则，优惠为 0',
    `起送价：按商品小计判断，起送 ${yuan(minOrderCents)}（不含包装费与配送费）`
  ];

  return {
    site, building,
    shop: { id: s.id, name: s.name, status: s.status, minOrderCents },
    delivery: {
      feeCents: deliveryCents,
      freeDelivery,
      etaMinutes: Number(term.eta_minutes),
      label: freeDelivery ? '本楼栋免配送费' : `配送费 ${yuan(deliveryCents)}`
    },
    packing: {
      feeCents: packingCents,
      rule: 'per_order',
      label: `包装费按单收取 ${yuan(packingCents)}`
    },
    items: lines,
    amounts: {
      subtotalCents,
      packingCents,
      deliveryCents,
      discountCents,
      totalCents
    },
    discount: {
      totalCents: discountCents,
      applied: best,
      candidates,
      label: best ? `${best.name} −${yuan(best.offCents)}` : '暂无可用优惠'
    },
    minOrder: {
      minOrderCents,
      reached: true,
      gapCents: 0
    },
    rules,
    quotedAt: new Date().toISOString()
  };
}

/* ---------------- 服务端会话 ----------------
 *
 * 身份的唯一来源。会话 id 是服务端生成的随机串，只写在 HttpOnly cookie 里；
 * 客户端拿不到、也改不了别人的 —— 它只能证明「我持有这条会话」。
 */

export interface SessionInfo { id: string; studentId: string; studentName: string }

export async function createSession(db: Db, studentId: string): Promise<SessionInfo> {
  const student = await requireStudent(db, studentId);
  const id = randomBytes(24).toString('hex');
  await db.query(
    `insert into sessions (id, student_id) values ($1, $2)`, [id, student.id]);
  return { id, studentId: student.id, studentName: student.name };
}

/** 会话有效就返回学生；无效（不存在 / 被清）返回 null，由调用方决定报什么 */
export async function sessionStudent(db: Db, sessionId: string): Promise<SessionInfo | null> {
  if (!sessionId) return null;
  const rows = await db.query(
    `select s.id, st.id as student_id, st.name as student_name
       from sessions s join students st on st.id = s.student_id
      where s.id = $1`, [sessionId]);
  if (!rows[0]) return null;
  await db.query(`update sessions set last_seen_at = now() where id = $1`, [sessionId]);
  return {
    id: rows[0].id,
    studentId: rows[0].student_id,
    studentName: rows[0].student_name
  };
}

export async function dropSession(db: Db, sessionId: string): Promise<void> {
  await db.query(`delete from sessions where id = $1`, [sessionId]);
}

/* ---------------- 待支付订单 ----------------
 *
 * 创建订单 = 再算一次价 + 与学生对过的价对比 + 落快照。
 * 不对就拒绝并说明哪里变了，让页面重新确认；对了才写库。
 * 同一学生 + 同一 clientToken 只会有一笔订单（唯一约束兜底）。
 */

export interface OrderItemInput { dishId: string; qty: number }

export interface ExpectedQuote {
  totalCents: number;
  subtotalCents?: number;
  packingCents?: number;
  deliveryCents?: number;
  discountCents?: number;
  items?: { dishId: string; unitPriceCents: number }[];
}

export interface CreateOrderInput {
  siteId: string;
  buildingId: string;
  shopId: string;
  items: OrderItemInput[];
  clientToken: string;
  expected: ExpectedQuote;
  /** 学生备注，只会被保存、不会参与报价 */
  note?: string;
}

export interface QuoteChange {
  field: 'dish-price' | 'packing-fee' | 'delivery-fee' | 'discount' | 'subtotal';
  dishId?: string;
  name?: string;
  from: number;
  to: number;
}

export interface OrderItemView {
  dishId: string; name: string; spec: string;
  qty: number; unitPriceCents: number; lineTotalCents: number;
}

/** 一次有效状态变更：订单号在行上，操作人与时间在这里 */
export interface OrderEventView {
  event: 'accepted' | 'served' | 'rejected' | 'cancelled';
  fromStatus: string;
  toStatus: string;
  actorType: 'merchant' | 'student';
  actorId: string;
  actorName: string;
  /** 拒单 / 取消的原因：只有这两个事件有值，接单/出餐是空串 */
  reason: string;
  at: string;
}

/** 学生能看到的公开状态。内部状态再多，也只映射到这 7 个之一。 */
export type PublicStatus =
  | 'pending_payment' | 'pending_acceptance' | 'preparing'
  | 'ready' | 'delivering' | 'delivered' | 'cancelled' | 'rejected';

const PUBLIC_STATUS_LABEL: Record<PublicStatus, string> = {
  pending_payment: '待支付',
  pending_acceptance: '已支付 · 待商家接单',
  preparing: '商家制作中',
  ready: '已出餐 · 待取',
  delivering: '配送中',
  delivered: '已送达',
  cancelled: '已取消',
  rejected: '商家已拒单'
};

/**
 * 内部状态 → 学生公开状态的唯一映射。
 *
 * 「骑手接了任务但还没从商家取走」仍然是「已出餐待取」：
 * 学生只看餐有没有离开商家，不看骑手是哪个、走到哪一步。
 * 「已取餐」这个词只属于学生本人到店自取的场景，配送链路里不出现。
 */
export function publicStatusOf(status: string): PublicStatus {
  switch (status) {
    case 'pending_payment': return 'pending_payment';
    case 'pending_acceptance': return 'pending_acceptance';
    case 'preparing': return 'preparing';
    case 'ready':
    case 'rider_assigned': return 'ready';
    case 'picked_up':
    case 'at_station':
    case 'seg2_assigned':
    case 'seg2_picked_up': return 'delivering';
    case 'delivered': return 'delivered';
    case 'rejected': return 'rejected';
    case 'paid': return 'pending_acceptance';
    case 'cancelled': return 'cancelled';
    default: return 'preparing';
  }
}

export const publicStatusLabel = (s: string): string =>
  PUBLIC_STATUS_LABEL[publicStatusOf(s)];

/** 履约进度的一步：文案与时间都由服务端给，页面不自己推 */
export interface TimelineStep {
  key: 'created' | 'paid' | 'accepted' | 'served' | 'delivering' | 'delivered';
  label: string;
  at: string | null;
  done: boolean;
}

export interface OrderView {
  no: string;
  status: string;
  /** 学生可见的状态（列表、详情、时间线、提示同一口径） */
  publicStatus: PublicStatus;
  statusLabel: string;
  createdAt: string;
  studentId: string;
  siteId: string;
  siteName: string;
  buildingId: string;
  buildingName: string;
  shopId: string;
  shopName: string;
  /** 学生下单时写的备注，快照语义：之后不改 */
  note: string;
  items: OrderItemView[];
  amounts: {
    subtotalCents: number; packingCents: number;
    deliveryCents: number; discountCents: number; totalCents: number;
  };
  discount: { ruleId: string | null; ruleName: string | null; totalCents: number };
  /** 商家接单 / 出餐的流水账，按时间正序 */
  events: OrderEventView[];
  /** 公开时间线：不含骑手、站点、段次，学生端直接照着渲染 */
  timeline: TimelineStep[];
  /** 履约汇总（骑手、站点、餐品位置）。只有商家端与骑手端拿得到，学生响应里没有这个字段 */
  delivery?: MerchantDeliverySummary | RiderDeliverySummary;
  /** 退款摘要：学生与商家都能看结果，但只有 succeeded 才写「已退款」 */
  refund?: {
    status: RefundStatus; label: string; amountCents: number; settled: boolean;
    /** 渠道证据不可用时非空：页面据此显示「待核实」而不是「已退款」 */
    evidenceIssue: string;
  };
  quoteSnapshot: unknown;
}

export async function requireStudent(db: Db, studentId: string) {
  const rows = await db.query(`select id, name from students where id = $1`, [studentId]);
  if (!rows[0]) {
    throw new ApiError(401, 'STUDENT_UNKNOWN', `没有这个本地测试学生：${studentId}`);
  }
  return { id: rows[0].id, name: rows[0].name };
}

/** 把「学生确认的价」与「此刻服务端算出的价」逐项比，说出差在哪 */
function diffQuote(expected: ExpectedQuote, q: QuoteResult): QuoteChange[] {
  const changes: QuoteChange[] = [];
  const expItems = new Map((expected.items || []).map(i => [i.dishId, i.unitPriceCents]));

  for (const it of q.items) {
    const from = expItems.get(it.dishId);
    if (typeof from === 'number' && from !== it.unitPriceCents) {
      changes.push({
        field: 'dish-price', dishId: it.dishId, name: it.name,
        from, to: it.unitPriceCents
      });
    }
  }

  const pairs: [QuoteChange['field'], number | undefined, number][] = [
    ['subtotal', expected.subtotalCents, q.amounts.subtotalCents],
    ['packing-fee', expected.packingCents, q.amounts.packingCents],
    ['delivery-fee', expected.deliveryCents, q.amounts.deliveryCents],
    ['discount', expected.discountCents, q.amounts.discountCents]
  ];
  for (const [field, from, to] of pairs) {
    if (typeof from === 'number' && from !== to) {
      changes.push({ field, from, to });
    }
  }

  /* 合计变了但四项都对得上，说明是明细结构变了（例如少了某道菜） */
  if (!changes.length && expected.totalCents !== q.amounts.totalCents) {
    changes.push({ field: 'subtotal', from: expected.totalCents, to: q.amounts.totalCents });
  }
  return changes;
}

/**
 * 组装订单视图。三种角色三套输出，差别只在这里，别处不各写一份。
 *
 *   student  —— status 就是公开状态；不带 delivery，学生无法从响应里
 *               推断中转站、段次、骑手，连状态字符串都不含这些信息；
 *   merchant —— status 是「商家经营所需的汇总状态」；delivery 只有
 *               { status, label }，没有任务列表、没有餐品位置、没有站点与骑手；
 *   rider    —— status 是内部状态，delivery 带段次、取送点、位置、负责骑手，
 *               骑手必须看得准才能送。
 */
export type OrderScope = 'student' | 'merchant' | 'rider';

export async function buildOrderView(db: Db | Tx, row: any, scope: OrderScope): Promise<OrderView> {
  const [items, events, timeline, delivery, refund] = await Promise.all([
    itemsOf(db, row.id),
    eventsOf(db, row.no),
    timelineOf(db, row),
    scope === 'student'
      ? Promise.resolve(undefined)
      : scope === 'merchant'
        ? merchantDeliveryOf(row)
        : riderDeliveryOf(db, row),
    /* 骑手不需要知道钱的事；学生与商家都要能看退款到哪一步了 */
    scope === 'rider' ? Promise.resolve(null) : refundOf(db, row.no)
  ]);

  /* 学生与商家都不返回内部状态字符串：seg2_assigned / at_station 这类值
     本身就能数出段次与中转，等于把内部流程印在响应里。 */
  const shownStatus = scope === 'rider' ? row.status
    : scope === 'merchant' ? merchantStatusOf(row.status).status
    : publicStatusOf(row.status);

  return {
    no: row.no,
    status: shownStatus,
    publicStatus: publicStatusOf(row.status),
    statusLabel: publicStatusLabel(row.status),
    createdAt: new Date(row.created_at).toISOString(),
    studentId: row.student_id,
    siteId: row.site_id,
    siteName: row.site_name,
    buildingId: row.building_id,
    buildingName: row.building_name,
    shopId: row.shop_id,
    shopName: row.shop_name,
    note: row.note || '',
    items: items.map(i => ({
      dishId: i.dish_id, name: i.name, spec: i.spec, qty: Number(i.qty),
      unitPriceCents: Number(i.unit_price_cents), lineTotalCents: Number(i.line_total_cents)
    })),
    amounts: {
      subtotalCents: Number(row.subtotal_cents),
      packingCents: Number(row.packing_cents),
      deliveryCents: Number(row.delivery_cents),
      discountCents: Number(row.discount_cents),
      totalCents: Number(row.total_cents)
    },
    discount: {
      ruleId: row.discount_rule_id,
      ruleName: row.discount_rule_name,
      totalCents: Number(row.discount_cents)
    },
    events: events.map(toEventView),
    timeline,
    ...(delivery ? { delivery } : {}),
    ...(refund
      ? {
          refund: {
            status: refund.status, label: refund.statusLabel,
            amountCents: refund.amountCents, settled: refund.settled,
            evidenceIssue: refund.evidenceIssue
          }
        }
      : {}),
    quoteSnapshot: row.quote_snapshot
  };
}

function toEventView(r: any): OrderEventView {
  return {
    event: r.event,
    fromStatus: r.from_status,
    toStatus: r.to_status,
    actorType: r.actor_type,
    actorId: r.actor_id,
    actorName: r.actor_name,
    reason: r.reason || '',
    at: new Date(r.created_at).toISOString()
  };
}

async function itemsOf(db: Db | Tx, orderId: number | string) {
  return db.query(
    `select dish_id, name, spec, qty, unit_price_cents, line_total_cents
       from order_items where order_id = $1 order by sort, id`, [orderId]);
}

async function eventsOf(db: Db | Tx, orderNo: string) {
  return db.query(
    `select event, from_status, to_status, actor_type, actor_id, actor_name, reason, created_at
       from order_events where order_no = $1 order by created_at, id`, [orderNo]);
}

/* ---------------- 学生可见的时间线 ----------------
 *
 * 只由「订单状态 + 已有证据（流水、商家事件、骑手事件）」推出来，
 * 六个步骤的文案固定，不含骑手、站点、段次 —— 学生端直接照着渲染，
 * 不再自己拼时间，也就不会出现「列表一个说法、详情另一个说法」。
 */
const TIMELINE_STEPS: { key: TimelineStep['key']; label: string; at: string }[] = [
  { key: 'created', label: '下单', at: 'pending_payment' },
  { key: 'paid', label: '支付成功', at: 'pending_acceptance' },
  { key: 'accepted', label: '商家接单', at: 'preparing' },
  { key: 'served', label: '已出餐待取', at: 'ready' },
  { key: 'delivering', label: '配送中', at: 'picked_up' },
  { key: 'delivered', label: '已送达', at: 'delivered' }
];

/** 状态停在第几步：0 下单、1 支付、2 接单、3 出餐、4 配送中、5 已送达 */
function stageIndexOf(status: string): number {
  switch (status) {
    case 'pending_payment': return 0;
    case 'pending_acceptance': case 'paid': return 1;
    case 'preparing': return 2;
    case 'ready': case 'rider_assigned': return 3;
    case 'picked_up': case 'at_station': case 'seg2_assigned': case 'seg2_picked_up': return 4;
    case 'delivered': return 5;
    /* 拒单发生在「已支付、待接单」：支付那一步算完成，接单没有发生 */
    case 'rejected': return 1;
    case 'cancelled': return 0;
    default: return 0;
  }
}

async function timelineOf(db: Db | Tx, row: any): Promise<TimelineStep[]> {
  const [txn, evs, devs] = await Promise.all([
    db.query(`select created_at from payment_transactions where order_no = $1`, [row.no]),
    eventsOf(db, row.no),
    db.query(
      `select segment, event, created_at from delivery_events
        where order_no = $1 order by created_at, id`, [row.no])
  ]);

  const iso = (v: any) => (v ? new Date(v).toISOString() : null);
  const acc = evs.find((e: any) => e.event === 'accepted');
  const srv = evs.find((e: any) => e.event === 'served');
  /* 一段取餐即进入「配送中」；接力二段的取餐不改变这一步的时间 */
  const picked = devs.find((e: any) => e.event === 'picked_up' && Number(e.segment) === 1);
  const delivered = devs.find((e: any) => e.event === 'delivered');

  const times: Record<TimelineStep['key'], string | null> = {
    created: iso(row.created_at),
    paid: iso(txn[0] && txn[0].created_at),
    accepted: iso(acc && acc.created_at),
    served: iso(srv && srv.created_at),
    delivering: iso(picked && picked.created_at),
    delivered: iso(delivered && delivered.created_at)
  };

  const stage = stageIndexOf(row.status);
  /* 学生取消发生在「已支付、商家未接单」之后：支付那一步是真的走完了，
     时间线上必须留着「支付成功」，不能因为终态是 cancelled 就把它划掉。
     （cancelled 只有一个含义：本轮的取消都在支付之后） */
  const shownStage = row.status === 'cancelled' && txn[0] ? Math.max(stage, 1) : stage;
  return TIMELINE_STEPS.map((s, i) => ({
    key: s.key,
    label: s.label,
    at: i <= shownStage ? times[s.key] : null,
    done: i <= shownStage
  }));
}

/* ---------------- 骑手履约：身份、任务板、取餐与接力 ----------------
 *
 * 授权只认三样东西，别的一概不看：
 *   会话 → 骑手 → 所属站点（以及站点所属校区）
 *   任务 → 当前骑手、当前状态、前置状态
 *   订单 → 现在停在哪一步
 * 客户端传的骑手 id、站点 id、订单状态都不参与判断。
 */

export type Employment = 'part_time' | 'full_time';

export interface RiderInfo {
  id: string; name: string; employment: Employment;
  stationId: string; stationName: string;
  siteId: string; siteName: string;
}

export type RiderSessionInfo = RiderInfo & { sessionId: string };

const RIDER_SQL = `
  select r.id, r.name, r.employment, r.station_id, r.active,
         st.name as station_name, st.site_id,
         si.name as site_name
    from riders r
    join stations st on st.id = r.station_id
    join sites si on si.id = st.site_id`;

function toRider(r: any): RiderInfo {
  return {
    id: r.id, name: r.name, employment: r.employment,
    stationId: r.station_id, stationName: r.station_name,
    siteId: r.site_id, siteName: r.site_name
  };
}

export async function listRiders(db: Db): Promise<RiderInfo[]> {
  const rows = await db.query(`${RIDER_SQL} order by st.sort, r.employment desc, r.id`);
  return rows.map(toRider);
}

async function requireRider(db: Db, riderId: string): Promise<RiderInfo> {
  const rows = await db.query(`${RIDER_SQL} where r.id = $1 and r.active`, [riderId]);
  if (!rows[0]) {
    throw new ApiError(401, 'RIDER_UNKNOWN', `没有这个本地测试骑手：${riderId}`);
  }
  return toRider(rows[0]);
}

export async function createRiderSession(db: Db, riderId: string): Promise<RiderSessionInfo> {
  const rider = await requireRider(db, riderId);
  const id = randomBytes(24).toString('hex');
  await db.query(`insert into rider_sessions (id, rider_id) values ($1, $2)`, [id, riderId]);
  return { ...rider, sessionId: id };
}

export async function riderSession(db: Db, sessionId: string): Promise<RiderSessionInfo | null> {
  if (!sessionId) return null;
  const rows = await db.query(`${RIDER_SQL} where r.id = (select rider_id from rider_sessions where id = $1)`, [sessionId]);
  const r = rows[0];
  if (!r) return null;
  await db.query(`update rider_sessions set last_seen_at = now() where id = $1`, [sessionId]);
  return { ...toRider(r), sessionId };
}

export async function dropRiderSession(db: Db, sessionId: string): Promise<void> {
  await db.query(`delete from rider_sessions where id = $1`, [sessionId]);
}

export interface DeliveryTaskCore {
  id: number;
  orderNo: string;
  segment: 1 | 2;
  mode: 'direct' | 'relay';
  status: 'open' | 'claimed' | 'picked_up' | 'completed' | 'cancelled';
  rider: { id: string; name: string } | null;
  station: { id: string; name: string } | null;
  origin: { kind: 'shop' | 'station'; id: string; name: string };
  dest: { kind: 'station' | 'student'; id: string; name: string };
  claimedAt: string | null;
  pickedUpAt: string | null;
  completedAt: string | null;
}

/* 商家只看「本店经营需要的汇总」：餐有没有被骑手接走、在不在路上、送到了没有。
   段次、中转站、骑手是谁都不下发 —— 那些是骑手端的活，商家知道了也做不了什么。 */
export type MerchantDeliveryStatus =
  | 'awaiting_rider' | 'rider_assigned' | 'delivering' | 'delivered';

export interface MerchantDeliverySummary {
  status: MerchantDeliveryStatus;
  label: string;
}

/** 骑手端要的是精确信息：段次、取送点、餐在哪、谁负责 */
export interface RiderDeliverySummary {
  status: string;
  label: string;
  itemLocation: { kind: 'shop' | 'rider' | 'station' | 'student'; id: string; name: string };
  tasks: DeliveryTaskCore[];
}


/**
 * 商家汇总状态。
 *
 * 履约中的四个内部状态（取餐 / 入站 / 二段接单 / 二段取餐）在商家这里
 * 都收成一个「配送中」：从商家的角度，餐离开店之后就只有「在路上」这一个事实。
 * 状态字符串本身也不下发内部值 —— 否则前端从 status 就能数出段次。
 */
export function merchantStatusOf(status: string): { status: string; label: string } {
  if (status === 'rider_assigned') return { status: 'delivering', label: '骑手已接单 · 待取餐' };
  if (status === 'picked_up' || status === 'at_station' ||
      status === 'seg2_assigned' || status === 'seg2_picked_up') {
    return { status: 'delivering', label: '配送中' };
  }
  return { status: publicStatusOf(status), label: publicStatusLabel(status) };
}

const TASK_SQL = `
  select t.id, t.order_no, t.segment, t.mode, t.status,
         t.rider_id, t.station_id,
         t.origin_kind, t.origin_id, t.origin_name,
         t.dest_kind, t.dest_id, t.dest_name,
         t.claimed_at, t.picked_up_at, t.completed_at,
         rr.name as rider_name, st.name as station_name
    from delivery_tasks t
    left join riders rr on rr.id = t.rider_id
    left join stations st on st.id = t.station_id`;

function toTaskCore(r: any): DeliveryTaskCore {
  const iso = (v: any) => (v ? new Date(v).toISOString() : null);
  return {
    id: Number(r.id),
    orderNo: r.order_no,
    segment: Number(r.segment) === 2 ? 2 : 1,
    mode: r.mode,
    status: r.status,
    rider: r.rider_id ? { id: r.rider_id, name: r.rider_name } : null,
    station: r.station_id ? { id: r.station_id, name: r.station_name } : null,
    origin: { kind: r.origin_kind, id: r.origin_id, name: r.origin_name },
    dest: { kind: r.dest_kind, id: r.dest_id, name: r.dest_name },
    claimedAt: iso(r.claimed_at),
    pickedUpAt: iso(r.picked_up_at),
    completedAt: iso(r.completed_at)
  };
}

export async function deliveryTasksOf(db: Db | Tx, orderNo: string): Promise<DeliveryTaskCore[]> {
  const rows = await db.query(`${TASK_SQL} where t.order_no = $1 order by t.segment`, [orderNo]);
  return rows.map(toTaskCore);
}

/** 商家汇总：只有状态与一句人话，没有任务、站点、骑手 */
function merchantDeliveryOf(row: any): MerchantDeliverySummary | undefined {
  const M: Record<string, MerchantDeliverySummary> = {
    ready: { status: 'awaiting_rider', label: '待骑手接单' },
    rider_assigned: { status: 'delivering', label: '骑手已接单 · 待取餐' },
    picked_up: { status: 'delivering', label: '配送中' },
    at_station: { status: 'delivering', label: '配送中' },
    seg2_assigned: { status: 'delivering', label: '配送中' },
    seg2_picked_up: { status: 'delivering', label: '配送中' },
    delivered: { status: 'delivered', label: '已送达' }
  };
  return M[row.status];
}

const STAFF_STATUS_LABEL: Record<string, string> = {
  ready: '待骑手接单',
  rider_assigned: '骑手已接单 · 待取餐',
  picked_up: '骑手配送中',
  at_station: '已到中转站 · 待接力',
  seg2_assigned: '二段骑手已接单',
  seg2_picked_up: '二段配送中',
  delivered: '已送达'
};

/** 骑手端汇总：状态 + 餐品位置 + 每段任务（骑手必须看准） */
async function riderDeliveryOf(db: Db | Tx, row: any): Promise<RiderDeliverySummary | undefined> {
  if (stageIndexOf(row.status) < 3) return undefined;

  const tasks = await deliveryTasksOf(db, row.no);
  const t1 = tasks.find(t => t.segment === 1);
  const t2 = tasks.find(t => t.segment === 2);

  let loc: RiderDeliverySummary['itemLocation'];
  switch (row.status) {
    case 'picked_up':
      loc = t1 && t1.rider
        ? { kind: 'rider', id: t1.rider.id, name: t1.rider.name }
        : { kind: 'shop', id: row.shop_id, name: row.shop_name };
      break;
    case 'at_station':
    case 'seg2_assigned':
      loc = t2 && t2.station
        ? { kind: 'station', id: t2.station.id, name: t2.station.name }
        : { kind: 'shop', id: row.shop_id, name: row.shop_name };
      break;
    case 'seg2_picked_up':
      loc = t2 && t2.rider
        ? { kind: 'rider', id: t2.rider.id, name: t2.rider.name }
        : { kind: 'shop', id: row.shop_id, name: row.shop_name };
      break;
    case 'delivered':
      loc = { kind: 'student', id: row.building_id, name: row.building_name };
      break;
    default:
      loc = { kind: 'shop', id: row.shop_id, name: row.shop_name };
  }

  return {
    status: row.status,
    label: STAFF_STATUS_LABEL[row.status] || publicStatusLabel(row.status),
    itemLocation: loc,
    tasks
  };
}

export interface RiderTaskView extends DeliveryTaskCore {
  /** 骑手页要的那点上下文：哪家店、送到哪、几件、多少钱、备注 */
  order: {
    no: string; status: string; publicStatus: PublicStatus; statusLabel: string;
    shopId: string; shopName: string; buildingName: string; siteName: string;
    note: string; totalCents: number; itemCount: number;
  };
}

export interface RiderBoard {
  rider: RiderInfo;
  /** 可以抢的：一段同校区、二段只有本站 */
  open: RiderTaskView[];
  /** 我手上还没做完的 */
  mine: RiderTaskView[];
  /** 我刚完成的（交接确认用） */
  done: RiderTaskView[];
}

/** 骑手任务板：只按会话对应的骑手、站点与校区过滤 */
export async function riderBoard(db: Db, rider: RiderInfo): Promise<RiderBoard> {
  const rows = await db.query(
    `${TASK_SQL}
       join orders o on o.no = t.order_no
      where (t.status = 'open' and (
               (t.segment = 1 and o.site_id = $1)
            or (t.segment = 2 and t.station_id = $2)))
         or (t.rider_id = $3 and t.status in ('claimed', 'picked_up'))
         or (t.rider_id = $3 and t.status = 'completed' and t.completed_at > now() - interval '2 hours')
      order by t.status = 'open' desc, t.created_at, t.segment`,
    [rider.siteId, rider.stationId, rider.id]);

  const counts = new Map<string, number>();
  for (const r of rows) counts.set(r.order_no, (counts.get(r.order_no) || 0) + 1);

  const itemCounts = new Map<string, { qty: number }>();
  const orderNos = [...new Set(rows.map((r: any) => r.order_no))];
  if (orderNos.length) {
    const agg = await db.query(
      `select oi.order_id, sum(oi.qty)::int qty, o.no
         from order_items oi join orders o on o.id = oi.order_id
        where o.no = any($1::text[]) group by oi.order_id, o.no`, [orderNos]);
    for (const a of agg) itemCounts.set(a.no, { qty: Number(a.qty) });
  }

  const orderNosAll = [...new Set(rows.map((r: any) => r.order_no))];
  const orderRows = orderNosAll.length
    ? await db.query(`select * from orders where no = any($1::text[])`, [orderNosAll])
    : [];
  const byNo = new Map<string, any>(orderRows.map((o: any) => [o.no, o]));

  const views: RiderTaskView[] = rows.map((r: any) => {
    const core = toTaskCore(r);
    const o = byNo.get(r.order_no)!;
    return {
      ...core,
      order: {
        no: o.no,
        status: o.status,
        publicStatus: publicStatusOf(o.status),
        statusLabel: publicStatusLabel(o.status),
        shopId: o.shop_id,
        shopName: o.shop_name,
        buildingName: o.building_name,
        siteName: o.site_name,
        note: o.note || '',
        totalCents: Number(o.total_cents),
        itemCount: itemCounts.get(o.no)?.qty ?? 0
      }
    };
  });

  return {
    rider,
    open: views.filter(v => v.status === 'open'),
    mine: views.filter(v => v.status === 'claimed' || v.status === 'picked_up'),
    done: views.filter(v => v.status === 'completed')
  };
}

/* ---- 履约操作 ---- */

export interface DeliveryChange {
  task: DeliveryTaskCore;
  order: OrderView;
  action: 'claim' | 'pickup' | 'arrive' | 'deliver';
  changed: boolean;
  previousStatus: string;
}

async function lockTask(tx: Tx, id: number) {
  return (await tx.query(`select * from delivery_tasks where id = $1 for update`, [id]))[0];
}

async function lockOrderRow(tx: Tx, orderNo: string) {
  const row = (await tx.query(`select * from orders where no = $1 for update`, [orderNo]))[0];
  if (!row) throw notFound('ORDER_NOT_FOUND', '订单不存在');
  return row;
}

async function riderEvent(
  tx: Tx, orderNo: string, segment: number, event: string,
  from: string, to: string, rider: RiderInfo, stationId: string | null
) {
  await tx.query(
    `insert into delivery_events
       (order_no, segment, event, from_status, to_status, actor_id, actor_name, station_id)
     values ($1,$2,$3,$4,$5,$6,$7,$8)
     on conflict (order_no, segment, event) do nothing`,
    [orderNo, segment, event, from, to, rider.id, rider.name, stationId]);
}

/** 抢单：条件更新，抢不到的人拿到 TASK_TAKEN，而不是「以为自己抢到了」 */
export async function claimTask(db: Db, rider: RiderInfo, taskId: number): Promise<DeliveryChange> {
  return db.withTransaction(async (tx) => {
    const t = await lockTask(tx, taskId);
    if (!t) throw notFound('TASK_NOT_FOUND', '没有这个配送任务');
    const order = await lockOrderRow(tx, t.order_no);

    /* 别人的任务：已经有人接了，说明这次没抢到 */
    if (t.status !== 'open') {
      throw conflict('TASK_TAKEN', '这个任务已经被接走了', {
        taskId, riderId: t.rider_id, status: t.status
      });
    }

    const segment = Number(t.segment);
    /* 一段：同校区任意站点都能接；二段：只认中转站所属的那个站 */
    if (segment === 1) {
      if (order.site_id !== rider.siteId) {
        throw forbidden('NOT_YOUR_SITE', '这个订单不在你所属的校区',
          { orderSiteId: order.site_id, riderSiteId: rider.siteId });
      }
    } else if (t.station_id !== rider.stationId) {
      throw forbidden('NOT_YOUR_STATION', '这个二段任务只归中转站所属的骑手',
        { taskStationId: t.station_id, riderStationId: rider.stationId });
    }

    /* 两段必须由不同骑手负责：送完一段的人不能再抢这单二段 */
    if (segment === 2) {
      const first = (await tx.query(
        `select rider_id from delivery_tasks where order_no = $1 and segment = 1`, [order.no]))[0];
      if (first && first.rider_id === rider.id) {
        throw conflict('SAME_RIDER_RELAY', '同一订单的两段要由不同骑手完成',
          { orderNo: order.no, riderId: rider.id });
      }
    }

    const expect = segment === 1 ? 'ready' : 'at_station';
    if (order.status !== expect) {
      throw conflict('TASK_NOT_CLAIMABLE', '这一单现在还不能接',
        { status: order.status, segment });
    }

    const moved = (await tx.query(
      `update delivery_tasks
          set status = 'claimed', rider_id = $2, claimed_at = now()
        where id = $1 and status = 'open'
        returning *`, [taskId, rider.id]))[0];
    if (!moved) {
      throw conflict('TASK_TAKEN', '这个任务已经被接走了', { taskId });
    }

    const to = segment === 1 ? 'rider_assigned' : 'seg2_assigned';
    await tx.query(
      `update orders set status = $2 where no = $1 and status = $3`,
      [order.no, to, expect]);
    await riderEvent(tx, order.no, segment, 'claimed', expect, to, rider, t.station_id || null);

    const fresh = (await tx.query(`select * from orders where no = $1`, [order.no]))[0];
    return {
      task: toTaskCore((await tx.query(`${TASK_SQL} where t.id = $1`, [taskId]))[0]),
      order: await buildOrderView(tx, fresh, 'rider'),
      action: 'claim', changed: true, previousStatus: expect
    };
  });
}

/** 取餐：一段从商家取走，二段从站取走。重复点返回 changed=false。 */
export async function pickupTask(db: Db, rider: RiderInfo, taskId: number): Promise<DeliveryChange> {
  return db.withTransaction(async (tx) => {
    const t = await lockTask(tx, taskId);
    if (!t) throw notFound('TASK_NOT_FOUND', '没有这个配送任务');
    const order = await lockOrderRow(tx, t.order_no);

    if (t.rider_id !== rider.id) {
      throw forbidden('NOT_YOUR_TASK', '这个任务不在你手上', { taskId });
    }
    const segment = Number(t.segment);
    const expect = segment === 1 ? 'rider_assigned' : 'seg2_assigned';
    const to = segment === 1 ? 'picked_up' : 'seg2_picked_up';

    if (t.status === 'picked_up' || t.status === 'completed') {
      return {
        task: toTaskCore((await tx.query(`${TASK_SQL} where t.id = $1`, [taskId]))[0]),
        order: await buildOrderView(tx, order, 'rider'),
        action: 'pickup', changed: false, previousStatus: order.status
      };
    }
    if (t.status !== 'claimed') {
      throw conflict('TASK_NOT_PICKABLE', '这个任务现在不能确认取餐',
        { status: t.status, segment });
    }
    if (order.status !== expect) {
      throw conflict('TASK_NOT_PICKABLE', '订单还没走到取餐这一步', { status: order.status });
    }

    await tx.query(
      `update delivery_tasks set status = 'picked_up', picked_up_at = now()
        where id = $1 and status = 'claimed'`, [taskId]);
    await tx.query(
      `update orders set status = $2 where no = $1 and status = $3`, [order.no, to, expect]);
    await riderEvent(tx, order.no, segment, 'picked_up', expect, to, rider, t.station_id || null);

    const fresh = (await tx.query(`select * from orders where no = $1`, [order.no]))[0];
    return {
      task: toTaskCore((await tx.query(`${TASK_SQL} where t.id = $1`, [taskId]))[0]),
      order: await buildOrderView(tx, fresh, 'rider'),
      action: 'pickup', changed: true, previousStatus: expect
    };
  });
}

/**
 * 确认入站（一段 relay 的终点）。
 *
 * 同一事务里做三件事，缺一不可：
 *   1. 一段任务完成（写 completed_at，记中转站）；
 *   2. 订单推进到 at_station（餐品位置随之变成中转站）；
 *   3. 插入唯一一条二段任务（unique (order_no, segment) 兜底，重复入站插不进第二条）。
 */
export async function arriveStation(
  db: Db, rider: RiderInfo, taskId: number, stationId: string
): Promise<DeliveryChange> {
  return db.withTransaction(async (tx) => {
    const t = await lockTask(tx, taskId);
    if (!t) throw notFound('TASK_NOT_FOUND', '没有这个配送任务');
    if (t.rider_id !== rider.id) {
      throw forbidden('NOT_YOUR_TASK', '这个任务不在你手上', { taskId });
    }
    if (Number(t.segment) !== 1) {
      throw conflict('BAD_PARAM', '只有一段任务需要入站', { taskId });
    }
    const order = await lockOrderRow(tx, t.order_no);

    const station = (await tx.query(
      `select id, name, site_id from stations where id = $1`, [stationId]))[0];
    if (!station) throw notFound('STATION_NOT_FOUND', `没有这个中转站：${stationId}`);
    if (station.site_id !== order.site_id) {
      throw conflict('STATION_NOT_IN_SITE', '这个中转站不在这张订单所在的校区',
        { stationSiteId: station.site_id, orderSiteId: order.site_id });
    }

    /* 重复入站：任务已完成，什么都不再做 */
    if (t.status === 'completed') {
      return {
        task: toTaskCore((await tx.query(`${TASK_SQL} where t.id = $1`, [taskId]))[0]),
        order: await buildOrderView(tx, order, 'rider'),
        action: 'arrive', changed: false, previousStatus: order.status
      };
    }
    if (t.status !== 'picked_up' || order.status !== 'picked_up') {
      throw conflict('TASK_NOT_ARRIVABLE', '还没有从商家取餐，不能确认入站',
        { taskStatus: t.status, status: order.status });
    }

    await tx.query(
      `update delivery_tasks
          set status = 'completed', completed_at = now(), mode = 'relay',
              station_id = $2, dest_kind = 'station', dest_id = $2, dest_name = $3
        where id = $1 and status = 'picked_up'`,
      [taskId, station.id, station.name]);

    await tx.query(
      `update orders set status = 'at_station' where no = $1 and status = 'picked_up'`,
      [order.no]);

    await tx.query(
      `insert into delivery_tasks
         (order_no, segment, mode, status, station_id,
          origin_kind, origin_id, origin_name, dest_kind, dest_id, dest_name)
       values ($1, 2, 'relay', 'open', $2, 'station', $2, $3, 'student', $4, $5)
       on conflict (order_no, segment) do nothing`,
      [order.no, station.id, station.name, order.building_id, order.building_name]);

    await riderEvent(tx, order.no, 1, 'arrived_station', 'picked_up', 'at_station',
      rider, station.id);

    const fresh = (await tx.query(`select * from orders where no = $1`, [order.no]))[0];
    return {
      task: toTaskCore((await tx.query(`${TASK_SQL} where t.id = $1`, [taskId]))[0]),
      order: await buildOrderView(tx, fresh, 'rider'),
      action: 'arrive', changed: true, previousStatus: 'picked_up'
    };
  });
}

/** 送达：直送的一段、接力的二段。重复点返回 changed=false，不产生第二条完成记录。 */
export async function deliverTask(db: Db, rider: RiderInfo, taskId: number): Promise<DeliveryChange> {
  return db.withTransaction(async (tx) => {
    const t = await lockTask(tx, taskId);
    if (!t) throw notFound('TASK_NOT_FOUND', '没有这个配送任务');
    if (t.rider_id !== rider.id) {
      throw forbidden('NOT_YOUR_TASK', '这个任务不在你手上', { taskId });
    }
    const order = await lockOrderRow(tx, t.order_no);
    const segment = Number(t.segment);

    if (t.status === 'completed') {
      return {
        task: toTaskCore((await tx.query(`${TASK_SQL} where t.id = $1`, [taskId]))[0]),
        order: await buildOrderView(tx, order, 'rider'),
        action: 'deliver', changed: false, previousStatus: order.status
      };
    }

    /* 一段取餐之后，骑手自己决定送到学生手上还是送到中转站：
       「入站」是另一个动作，不在这里拦。走到这里说明他选了直送。 */
    if (t.status !== 'picked_up') {
      throw conflict('TASK_NOT_DELIVERABLE', '还没有取餐，不能确认送达', { status: t.status });
    }

    const expect = segment === 1 ? 'picked_up' : 'seg2_picked_up';
    if (order.status !== expect) {
      throw conflict('TASK_NOT_DELIVERABLE', '订单还没走到送达这一步', { status: order.status });
    }

    await tx.query(
      `update delivery_tasks set status = 'completed', completed_at = now()
        where id = $1 and status = 'picked_up'`, [taskId]);
    await tx.query(
      `update orders set status = 'delivered' where no = $1 and status = $2`, [order.no, expect]);
    await riderEvent(tx, order.no, segment, 'delivered', expect, 'delivered', rider, t.station_id || null);

    const fresh = (await tx.query(`select * from orders where no = $1`, [order.no]))[0];
    return {
      task: toTaskCore((await tx.query(`${TASK_SQL} where t.id = $1`, [taskId]))[0]),
      order: await buildOrderView(tx, fresh, 'rider'),
      action: 'deliver', changed: true, previousStatus: expect
    };
  });
}

/* ---------------- 骑手薪酬 ----------------
 *
 * 应付不落台账，而是「#24 的履约记录 × 当时生效的单价」算出来的：
 *   delivery_tasks 里每一段完成就有 rider / segment / mode / completed_at，
 *   这就是计件的唯一事实来源。所以重复核算、重复送达都不会多出一笔。
 *
 * 期间一律按北京时间（+08:00）取完成时间的年月 —— 12 月 31 日 23:59 与
 * 1 月 1 日 00:01 分属两个月，这条只在 periodOf() 里实现一次。
 */

export type PayrollPeriod = string;   // 'YYYY-MM'

/** 北京时间的年月 */
export function periodOf(at: string | Date): PayrollPeriod {
  const d = at instanceof Date ? at : new Date(at);
  return new Date(d.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 7);
}

/** 北京时间的日期（用于取「当天生效」的单价） */
function beijingDay(at: string | Date): string {
  const d = at instanceof Date ? at : new Date(at);
  return new Date(d.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

/* ---------------- 任职期间 ----------------
 *
 * 月薪不是计件的附属品：整月在职就有，跑没跑单都一样。
 * 所以判断依据必须是任职期间，不能是「这个月有没有完成的段」。
 *
 *   covered  整月在职        → 出月薪
 *   partial  月中入职 / 离职 → 折算规则未定，不出账，只在明细里标注
 *   outside  入职前 / 离职后 → 不出账
 */

export type EmploymentMonth = 'covered' | 'partial' | 'outside';

const DAY_MS = 24 * 3600 * 1000;

/** 这个月的第一天与最后一天（北京时间日期串） */
export function monthBounds(period: PayrollPeriod): { start: string; end: string } {
  const [y, m] = period.split('-').map(Number);
  const start = `${period}-01`;
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();   // 下个月的第 0 天 = 本月最后一天
  const end = `${period}-${String(lastDay).padStart(2, '0')}`;
  return { start, end };
}

export function employmentMonthOf(
  hiredOn: string, leftOn: string | null, period: PayrollPeriod
): EmploymentMonth {
  const { start, end } = monthBounds(period);
  const hired = hiredOn.slice(0, 10);
  const left = leftOn ? leftOn.slice(0, 10) : null;

  /* 整段覆盖：入职不晚于月初、且（未离职或离职不早于月末） */
  if (hired <= start && (left === null || left >= end)) return 'covered';

  /* 完全不相交：还没入职，或者已经离职（离职日早于月初） */
  if (hired > end) return 'outside';
  if (left !== null && left < start) return 'outside';

  /* 有交集但不覆盖整月：月中入职或月中离职 */
  return 'partial';
}

/** 两位日期之间差多少天（用于说明部分覆盖有多长，不做金额折算） */
function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);
}

export type PayRateKind = 'direct' | 'seg1' | 'seg2' | 'monthly';

export interface PayRate {
  id: string; kind: PayRateKind; amountCents: number; effectiveFrom: string; note: string;
}

/** date 列在 PGlite 与 pg 两种驱动下回来的是 Date 或 'YYYY-MM-DD' 字符串，
 *  统一成北京时间口径的日期字符串。别让 String(Date) 变成 'Fri Jan 01 …'。 */
export function asDay(v: any): string | null {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return new Date(v.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  return String(v).slice(0, 10);
}

export async function listPayRates(db: Db | Tx): Promise<PayRate[]> {
  const rows = await db.query(
    `select id, kind, amount_cents, effective_from, note
       from pay_rates order by kind, effective_from`);
  return rows.map((r: any) => ({
    id: r.id, kind: r.kind, amountCents: Number(r.amount_cents),
    effectiveFrom: asDay(r.effective_from)!, note: r.note
  }));
}

/** 取「这一天生效」的那一版单价：生效日 <= 当天里最晚的一条 */
function rateAt(rates: PayRate[], kind: PayRateKind, day: string): PayRate | null {
  let picked: PayRate | null = null;
  for (const r of rates) {
    if (r.kind !== kind) continue;
    if (r.effectiveFrom <= day && (!picked || r.effectiveFrom > picked.effectiveFrom)) picked = r;
  }
  return picked;
}

const PIECE_LABEL: Record<'direct' | 'seg1' | 'seg2', string> = {
  direct: '直送', seg1: '一段', seg2: '二段'
};

export interface PayrollLine {
  kind: 'direct' | 'seg1' | 'seg2' | 'monthly';
  label: string;
  orderNo: string | null;
  segment: 1 | 2 | null;
  completedAt: string | null;
  /** 这一笔用的是哪一条单价（能追到版本与生效日） */
  rateId: string;
  rateEffectiveFrom: string;
  unitCents: number;
  amountCents: number;
  period: PayrollPeriod;
}

export interface PayrollWorkload {
  direct: number; seg1: number; seg2: number;
}

export interface PayrollPayout {
  id: number;
  amountCents: number;
  paidAt: string;
  handlerId: string;
  handlerName: string;
  stationId: string;
  voucherNo: string;
  note: string;
}

/** 这个月的任职情况：月薪出不出账由它决定，不由「有没有跑单」决定 */
export interface PayrollEmployment {
  hiredOn: string;
  leftOn: string | null;
  monthStatus: EmploymentMonth;
  /** 月中入职/离职：折算规则未定，本月不出基本工资，只标注 */
  prorationPending: boolean;
  /** 这个月被任职期间覆盖的天数（partial 时有值，不参与金额） */
  coveredDays: number | null;
  monthDays: number;
}

export interface PayrollDetail {
  rider: { id: string; name: string; employment: Employment; stationId: string; stationName: string; active: boolean };
  period: PayrollPeriod;
  employment: PayrollEmployment;
  lines: PayrollLine[];
  workload: PayrollWorkload;
  payableCents: number;
  paidCents: number;
  balanceCents: number;
  payouts: PayrollPayout[];
}

const toPayout = (r: any): PayrollPayout => ({
  id: Number(r.id),
  amountCents: Number(r.amount_cents),
  paidAt: new Date(r.paid_at).toISOString(),
  handlerId: r.handler_id,
  handlerName: r.handler_name,
  stationId: r.station_id,
  voucherNo: r.voucher_no,
  note: r.note || ''
});

/** 对外：没有这个骑手时的统一错误（站点明细接口先查归属再查明细） */
export function notFoundRider(riderId: string): ApiError {
  return notFound('RIDER_NOT_FOUND', `没有这个骑手：${riderId}`);
}

async function riderRow(db: Db | Tx, riderId: string) {
  const rows = await db.query(
    `select r.id, r.name, r.employment, r.station_id, r.hired_on, r.left_on, r.active,
            st.name as station_name
       from riders r join stations st on st.id = r.station_id
      where r.id = $1`, [riderId]);
  if (!rows[0]) throw notFound('RIDER_NOT_FOUND', `没有这个骑手：${riderId}`);
  return rows[0];
}

/** 这个骑手在这个月完成的所有段（按段展开，不合并） */
async function completedSegments(db: Db | Tx, riderId: string, period: PayrollPeriod) {
  const rows = await db.query(
    `select t.order_no, t.segment, t.mode, t.completed_at
       from delivery_tasks t
      where t.rider_id = $1 and t.status = 'completed' and t.completed_at is not null
      order by t.completed_at, t.segment`, [riderId]);
  return rows.filter((r: any) => periodOf(r.completed_at) === period);
}

/** 兼职计件：一段 / 二段 / 直送，各按完成当天生效的单价 */
function pieceLines(
  segs: any[], rates: PayRate[], period: PayrollPeriod
): { lines: PayrollLine[]; workload: PayrollWorkload } {
  const lines: PayrollLine[] = [];
  const workload: PayrollWorkload = { direct: 0, seg1: 0, seg2: 0 };

  for (const s of segs) {
    const segment = Number(s.segment) === 2 ? 2 : 1;
    const kind: 'direct' | 'seg1' | 'seg2' =
      segment === 2 ? 'seg2' : (s.mode === 'direct' ? 'direct' : 'seg1');
    workload[kind] += 1;

    const completedAt = new Date(s.completed_at).toISOString();
    const rate = rateAt(rates, kind, beijingDay(completedAt));
    if (!rate) {
      throw conflict('RATE_MISSING', `这一天没有生效的单价：${kind}`,
        { kind, day: beijingDay(completedAt) });
    }
    lines.push({
      kind, label: PIECE_LABEL[kind],
      orderNo: s.order_no, segment,
      completedAt,
      rateId: rate.id, rateEffectiveFrom: rate.effectiveFrom,
      unitCents: rate.amountCents, amountCents: rate.amountCents,
      period
    });
  }
  return { lines, workload };
}

/**
 * 某个骑手某个月的账。
 *
 * 兼职：每完成一段一行，按段计件；零单就是 0 元。
 * 全职：整月在职就一笔月薪（单价取该月 1 号生效的那一版），
 *       同月的段数作为工作量记在旁边，不参与金额。
 *
 * 月薪出不出账只看任职期间，不看有没有跑单 —— 整月在职、一单没跑的月份
 * 依然是 4,500 元。入职前与离职后的整月不出账。
 * 月中入职/离职的折算规则未定，这里不猜：既不出账，也不四舍五入，
 * 只在 employment 里标 prorationPending，由业务方定规则后再补。
 */
export async function payrollDetail(
  db: Db | Tx, riderId: string, period: PayrollPeriod
): Promise<PayrollDetail> {
  const rider = await riderRow(db, riderId);
  const rates = await listPayRates(db);
  const segs = await completedSegments(db, riderId, period);
  const payouts = (await db.query(
    `select * from payroll_payouts where rider_id = $1 and period = $2 order by paid_at, id`,
    [riderId, period])).map(toPayout);

  const hiredOn = asDay(rider.hired_on) || '2026-01-01';
  const leftOn = asDay(rider.left_on);
  const monthStatus = employmentMonthOf(hiredOn, leftOn, period);
  const { start, end } = monthBounds(period);
  const monthDays = daysBetween(start, end) + 1;

  let coveredDays: number | null = null;
  if (monthStatus === 'partial') {
    const from = hiredOn > start ? hiredOn : start;
    const to = leftOn !== null && leftOn < end ? leftOn : end;
    coveredDays = Math.max(0, daysBetween(from, to) + 1);
  }

  let lines: PayrollLine[] = [];
  let workload: PayrollWorkload = { direct: 0, seg1: 0, seg2: 0 };

  if (rider.employment === 'part_time') {
    ({ lines, workload } = pieceLines(segs, rates, period));
  } else {
    for (const s of segs) {
      const segment = Number(s.segment) === 2 ? 2 : 1;
      workload[segment === 2 ? 'seg2' : (s.mode === 'direct' ? 'direct' : 'seg1')] += 1;
    }
    if (monthStatus === 'covered') {
      const rate = rateAt(rates, 'monthly', `${period}-01`);
      if (!rate) {
        throw conflict('RATE_MISSING', `这个月没有生效的全职月薪单价`, { period });
      }
      lines = [{
        kind: 'monthly', label: '全职月薪',
        orderNo: null, segment: null, completedAt: null,
        rateId: rate.id, rateEffectiveFrom: rate.effectiveFrom,
        unitCents: rate.amountCents, amountCents: rate.amountCents,
        period
      }];
    }
  }

  const payableCents = lines.reduce((a, l) => a + l.amountCents, 0);
  const paidCents = payouts.reduce((a, p) => a + p.amountCents, 0);

  return {
    rider: {
      id: rider.id, name: rider.name, employment: rider.employment,
      stationId: rider.station_id, stationName: rider.station_name,
      active: rider.active === true || rider.active === 't'
    },
    period,
    employment: {
      hiredOn, leftOn, monthStatus,
      prorationPending: monthStatus === 'partial',
      coveredDays, monthDays
    },
    lines, workload,
    payableCents, paidCents, balanceCents: payableCents - paidCents,
    payouts
  };
}

/* ---------------- 站长身份 ---------------- */

export interface StationManagerInfo {
  id: string; name: string; stationId: string; stationName: string;
  siteId: string; siteName: string;
}

export type ManagerSessionInfo = StationManagerInfo & { sessionId: string };

const MANAGER_SQL = `
  select m.id, m.name, m.station_id, st.name as station_name, st.site_id, si.name as site_name
    from station_managers m
    join stations st on st.id = m.station_id
    join sites si on si.id = st.site_id`;

const toManager = (r: any): StationManagerInfo => ({
  id: r.id, name: r.name, stationId: r.station_id, stationName: r.station_name,
  siteId: r.site_id, siteName: r.site_name
});

export async function listStationManagers(db: Db): Promise<StationManagerInfo[]> {
  return (await db.query(`${MANAGER_SQL} order by st.sort, m.id`)).map(toManager);
}

export async function createManagerSession(db: Db, managerId: string): Promise<ManagerSessionInfo> {
  const rows = await db.query(`${MANAGER_SQL} where m.id = $1`, [managerId]);
  if (!rows[0]) {
    throw new ApiError(401, 'MANAGER_UNKNOWN', `没有这个本地测试站长：${managerId}`);
  }
  const id = randomBytes(24).toString('hex');
  await db.query(`insert into manager_sessions (id, manager_id) values ($1, $2)`, [id, managerId]);
  return { ...toManager(rows[0]), sessionId: id };
}

export async function managerSession(db: Db, sessionId: string): Promise<ManagerSessionInfo | null> {
  if (!sessionId) return null;
  const rows = await db.query(
    `${MANAGER_SQL} where m.id = (select manager_id from manager_sessions where id = $1)`,
    [sessionId]);
  if (!rows[0]) return null;
  await db.query(`update manager_sessions set last_seen_at = now() where id = $1`, [sessionId]);
  return { ...toManager(rows[0]), sessionId };
}

export async function dropManagerSession(db: Db, sessionId: string): Promise<void> {
  await db.query(`delete from manager_sessions where id = $1`, [sessionId]);
}

/* ---------------- 演示：把某一段的完成时间挪到指定时刻 ----------------
 *
 * 跨年归期这类场景必须能「造出 12 月 31 日完成、1 月 1 日完成」的真实数据，
 * 否则只能在测试里直接改库。这一段挂在演示闸门后面，只在本机验收可用，
 * 不是产品功能：真实系统里完成时间由骑手点击那一刻决定。
 * 相对顺序保留：同段的事件与时间戳整体平移同样的间隔。
 */
export async function shiftSegmentCompletion(
  db: Db, orderNo: string, segment: 1 | 2, at: string
): Promise<{ orderNo: string; segment: number; completedAt: string; shiftedMs: number }> {
  const when = new Date(at);
  const task = (await db.query(
    `select id, claimed_at, picked_up_at, completed_at from delivery_tasks
      where order_no = $1 and segment = $2`, [orderNo, segment]))[0];
  if (!task) throw notFound('TASK_NOT_FOUND', `这一单没有第 ${segment} 段`);
  if (!task.completed_at) throw conflict('TASK_NOT_COMPLETED', '这一段还没完成，改不了完成时间');

  const delta = when.getTime() - new Date(task.completed_at).getTime();
  const shift = (v: any) => (v ? new Date(new Date(v).getTime() + delta).toISOString() : null);

  await db.query(
    `update delivery_tasks
        set claimed_at = $2, picked_up_at = $3, completed_at = $4
      where id = $1`,
    [task.id, shift(task.claimed_at), shift(task.picked_up_at), when.toISOString()]);

  await db.query(
    `update delivery_events
        set created_at = created_at + ($3 * interval '1 millisecond')
      where order_no = $1 and segment = $2`,
    [orderNo, segment, delta]);

  return {
    orderNo, segment,
    completedAt: when.toISOString(),
    shiftedMs: delta
  };
}

/* ---------------- 站点的薪资总览 ---------------- */

export interface StationPayrollRow {
  rider: { id: string; name: string; employment: Employment; active: boolean };
  employment: PayrollEmployment;
  workload: PayrollWorkload;
  payableCents: number;
  paidCents: number;
  balanceCents: number;
}

export interface StationPayroll {
  manager: { id: string; name: string };
  station: { id: string; name: string; siteId: string; siteName: string };
  period: PayrollPeriod;
  rows: StationPayrollRow[];
  totals: { payableCents: number; paidCents: number; balanceCents: number };
}

/** 站长只看自己站点的人：站点来自会话，不接受查询参数。
 *  不按 active 过滤（#42 验收退回修复）：停用/离职骑手的历史应付、
 *  实付与余额照样在总览里，行的 active 标记供页面区分在册状态。 */
export async function stationPayroll(
  db: Db, manager: ManagerSessionInfo, period: PayrollPeriod
): Promise<StationPayroll> {
  const riders = await db.query(
    `select id, name, employment, active from riders where station_id = $1
      order by active desc, employment desc, id`,
    [manager.stationId]);

  const rows: StationPayrollRow[] = [];
  for (const r of riders) {
    const d = await payrollDetail(db, r.id, period);
    rows.push({
      rider: { id: r.id, name: r.name, employment: r.employment, active: r.active === true },
      employment: d.employment,
      workload: d.workload,
      payableCents: d.payableCents, paidCents: d.paidCents, balanceCents: d.balanceCents
    });
  }

  return {
    manager: { id: manager.id, name: manager.name },
    station: {
      id: manager.stationId, name: manager.stationName,
      siteId: manager.siteId, siteName: manager.siteName
    },
    period, rows,
    totals: {
      payableCents: rows.reduce((a, r) => a + r.payableCents, 0),
      paidCents: rows.reduce((a, r) => a + r.paidCents, 0),
      balanceCents: rows.reduce((a, r) => a + r.balanceCents, 0)
    }
  };
}

/* ---------------- 站长工资单导出（只读，#42） ----------------
 *
 * 导出是站长的对账文件，不是新的核算口径：
 *   · 每个骑手的应付/实付/余额直接复用 payrollDetail —— 页面、JSON 导出、
 *     CSV 三处看到的数字来自同一次计算，逐分一致是结构保证，不是碰巧。
 *   · 站点只由站长会话推出；riderId 是可选过滤，不是本站的人一律 403。
 *   · **不按 active 过滤**（#42 验收退回修复）：历史应付、实付与余额不因
 *     骑手后来停用/离职而消失 —— 对账文件必须能回溯到人。
 *   · 快照：整个导出跑在 repeatable read 只读事务里，多个 SQL 与多个骑手
 *     看到的是同一个时间点；业务内容带内容指纹（snapshot），页面下载
 *     CSV 时携带它做一致性核对（见 app.ts 的 EXPORT_STALE）。
 *   · 只读指业务账目：不写工资/订单/付款任何表；会话鉴权仍会刷新会话活跃时间。
 */

export interface PayrollExportDoc {
  station: { id: string; name: string; siteId: string; siteName: string };
  manager: { id: string; name: string };
  period: PayrollPeriod;
  generatedAt: string;
  /** 本次导出业务内容的指纹（sha256 前 16 位），页面与 CSV 一致性核对用 */
  snapshot: string;
  riders: PayrollDetail[];
  totals: { payableCents: number; paidCents: number; balanceCents: number };
}

/** 导出业务内容的稳定指纹：与键序无关、与生成时间无关。
 *  必须覆盖 CSV/打印版会展示的**全部**业务字段（#42 第二轮复验退回）：
 *  站点/站长名称、骑手姓名与任职期间、每笔应付的类别/订单/段次/完成时间/
 *  单价版本、每笔实付的凭证/经办人/付款时间/备注 —— 任何一处被改，
 *  指纹必须变化，旧快照下载一律 409。生成时间等操作性元数据不参与。 */
function exportFingerprint(doc: Omit<PayrollExportDoc, 'snapshot' | 'generatedAt'>): string {
  const canon = {
    station: {
      id: doc.station.id, name: doc.station.name,
      siteId: doc.station.siteId, siteName: doc.station.siteName
    },
    manager: doc.manager,
    period: doc.period,
    riders: doc.riders.map(d => ({
      id: d.rider.id,
      name: d.rider.name,
      employment: d.rider.employment,
      active: d.rider.active,
      stationId: d.rider.stationId,
      hiredOn: d.employment.hiredOn,
      leftOn: d.employment.leftOn,
      monthStatus: d.employment.monthStatus,
      prorationPending: d.employment.prorationPending,
      coveredDays: d.employment.coveredDays,
      monthDays: d.employment.monthDays,
      workload: d.workload,
      lines: d.lines.map(l =>
        [l.kind, l.label, l.orderNo, l.segment, l.completedAt,
          l.rateId, l.rateEffectiveFrom, l.unitCents, l.amountCents]),
      payouts: d.payouts.map(p =>
        [p.id, p.voucherNo, p.handlerId, p.handlerName, p.paidAt, p.amountCents, p.note]),
      payable: d.payableCents, paid: d.paidCents, balance: d.balanceCents
    })),
    totals: doc.totals
  };
  return createHash('sha256').update(JSON.stringify(canon)).digest('hex').slice(0, 16);
}

export async function stationPayrollExport(
  db: Db, manager: ManagerSessionInfo, period: PayrollPeriod,
  riderId: string | null = null
): Promise<PayrollExportDoc> {
  /* 指定 riderId 时先判归属：别的站的人连明细都不给看（与明细接口同一道闸） */
  if (riderId) {
    const rows = await db.query(`select station_id from riders where id = $1`, [riderId]);
    if (!rows[0]) throw notFoundRider(riderId);
    if (rows[0].station_id !== manager.stationId) {
      throw forbidden('NOT_YOUR_STATION', '这位骑手不在你负责的站点',
        { riderStationId: rows[0].station_id, managerStationId: manager.stationId });
    }
  }

  /* repeatable read 只读事务：快照内的所有读共享同一时间点（#42 验收补充） */
  const doc = await db.withTransaction(async tx => {
    await tx.exec('set transaction isolation level repeatable read, read only');

    const riders = await tx.query(
      `select id, name, employment from riders where station_id = $1
        order by active desc, employment desc, id`,
      [manager.stationId]);
    const scoped = riderId ? riders.filter((r: any) => r.id === riderId) : riders;

    const details: PayrollDetail[] = [];
    for (const r of scoped) {
      details.push(await payrollDetail(tx, r.id, period));
    }

    return {
      station: {
        id: manager.stationId, name: manager.stationName,
        siteId: manager.siteId, siteName: manager.siteName
      },
      manager: { id: manager.id, name: manager.name },
      period,
      riders: details,
      totals: {
        payableCents: details.reduce((a, d) => a + d.payableCents, 0),
        paidCents: details.reduce((a, d) => a + d.paidCents, 0),
        balanceCents: details.reduce((a, d) => a + d.balanceCents, 0)
      }
    } as Omit<PayrollExportDoc, 'snapshot' | 'generatedAt'>;
  });

  return {
    ...doc,
    generatedAt: new Date().toISOString(),
    snapshot: exportFingerprint(doc)
  };
}

/* ---------------- CSV ----------------
 *
 * 目标：Excel / WPS / Numbers 直接打开不乱码、不串列、不执行公式。
 *   · UTF-8 带 BOM：没有 BOM 时 Excel 按 ANSI 读，中文必乱。
 *   · RFC 4180：含逗号 / 引号 / 换行的字段整体加引号，内部引号翻倍。
 *   · 公式注入防护：文本字段以 = + - @ 或制表符开头时加前缀 '
 *     （表格软件会把它当文字而不是公式执行）。金额列是纯数字，
 *     走专用格式化，不过这一道 —— 负余额是合法对账值，不能被改写。
 *   · CSV 里不放生成时间：同一份数据重复导出逐字节一致，
 *     重启后同样成立（页面打印版才显示生成时间）。
 */

const EMP_LABEL: Record<Employment, string> = { part_time: '兼职', full_time: '全职' };
const MONTH_LABEL: Record<EmploymentMonth, string> = {
  covered: '整月在职', partial: '月中入职或离职', outside: '不在职'
};

/** 文本字段：公式防护 + 按需加引号。 */
function csvCell(raw: unknown): string {
  let s = raw === null || raw === undefined ? '' : String(raw);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;   // 防止被表格软件当公式执行
  if (/[",\n\r]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
  return s;
}

/** 金额字段：分 → 纯数字字符串。不过公式防护道，负数照写。 */
function csvMoney(cents: number): string {
  return String(Math.round(cents));
}

function csvRow(cells: unknown[]): string {
  return cells.map(c => (typeof c === 'number' ? csvMoney(c) : csvCell(c))).join(',');
}

const BEIJING_CLOCK = (iso: string | null): string => {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return new Date(d.getTime() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 16);
};

export function payrollCsv(doc: PayrollExportDoc): string {
  const L: string[] = [];
  const seg = (title: string) => { L.push(''); L.push('## ' + csvCell(title)); };

  L.push('站点工资单（金额单位：分）');
  L.push(csvRow(['站点', doc.station.name, '站点编号', doc.station.id]));
  L.push(csvRow(['校区', doc.station.siteName, '站长', doc.manager.name]));
  L.push(csvRow(['期间', doc.period, '生成方式', '按履约记录与当时生效单价核算']));
  /* 快照行是业务内容的指纹：同一份数据它不变（页面用它核对下载一致性） */
  L.push(csvRow(['导出快照', doc.snapshot]));

  /* 一、应付明细：兼职每段一行、全职一笔月薪 */
  seg('一、应付明细');
  L.push(csvRow(['骑手编号', '姓名', '用工性质', '期间', '任职状态', '折算',
    '订单号', '段次', '类别', '完成时间（北京时间）', '单价生效日', '单价（分）', '金额（分）']));
  for (const d of doc.riders) {
    if (!d.lines.length) {
      L.push(csvRow([d.rider.id, d.rider.name, EMP_LABEL[d.rider.employment], d.period,
        MONTH_LABEL[d.employment.monthStatus],
        d.employment.prorationPending ? '折算待定' : '',
        '（本月没有应付行）', '', '', '', '', 0, 0]));
      continue;
    }
    for (const l of d.lines) {
      L.push(csvRow([d.rider.id, d.rider.name, EMP_LABEL[d.rider.employment], l.period,
        MONTH_LABEL[d.employment.monthStatus],
        d.employment.prorationPending ? '折算待定' : '',
        l.orderNo || '（固定月薪）',
        l.segment ?? '',
        l.label,
        l.kind === 'monthly' ? '按月计发' : BEIJING_CLOCK(l.completedAt),
        l.rateEffectiveFrom, l.unitCents, l.amountCents]));
    }
  }

  /* 二、线下实付明细：凭证号、经办人、付款时间逐笔列 */
  seg('二、线下实付明细');
  L.push(csvRow(['骑手编号', '姓名', '期间', '凭证号', '经办人', '付款时间（北京时间）',
    '金额（分）', '备注']));
  const payoutRows: Array<{ id: string; name: string; d: PayrollDetail; p: PayrollPayout }> = [];
  for (const d of doc.riders) {
    for (const p of d.payouts) {
      payoutRows.push({ id: d.rider.id, name: d.rider.name, d, p });
      L.push(csvRow([d.rider.id, d.rider.name, d.period, p.voucherNo,
        p.handlerName, BEIJING_CLOCK(p.paidAt), p.amountCents, p.note]));
    }
  }
  if (!payoutRows.length) L.push(csvRow(['（本月没有实付记录）', '', '', '', '', '', 0, '']));

  /* 三、逐人汇总：应付、已付、余额 + 工作量与任职说明 */
  seg('三、逐人汇总');
  L.push(csvRow(['骑手编号', '姓名', '用工性质', '任职状态', '折算待定', '覆盖天数', '月天数',
    '一段', '二段', '直送', '应付（分）', '已付（分）', '余额（分）']));
  for (const d of doc.riders) {
    L.push(csvRow([d.rider.id, d.rider.name, EMP_LABEL[d.rider.employment],
      MONTH_LABEL[d.employment.monthStatus],
      d.employment.prorationPending ? '是（折算规则未定，本月不出基本工资）' : '否',
      d.employment.coveredDays ?? '', d.employment.monthDays,
      d.workload.seg1, d.workload.seg2, d.workload.direct,
      d.payableCents, d.paidCents, d.balanceCents]));
  }

  /* 四、合计：三项合计是逐人小计之和，不是重算 */
  seg('四、合计');
  L.push(csvRow(['应付（分）', '已付（分）', '余额（分）',
    doc.totals.payableCents, doc.totals.paidCents, doc.totals.balanceCents]));
  L.push(csvRow(['骑手数', doc.riders.length]));

  /* 结尾换行由 join 补：内容里没有生成时间，重复导出逐字节一致 */
  return '\uFEFF' + L.join('\r\n') + '\r\n';
}

/* ---------------- 线下发薪登记 ---------------- */

export interface PayoutInput {
  riderId: string;
  period: PayrollPeriod;
  amountCents: number;
  voucherNo: string;
  paidAt?: string;
  note?: string;
}

export interface PayoutResult {
  payout: PayrollPayout;
  changed: boolean;
  /** 同一张凭证之前已经登记过：这次没有新增，余额也没变 */
  duplicate: boolean;
  detail: PayrollDetail;
}

/**
 * 登记一笔线下实付。
 *
 * 顺序是这套规则的关键（退回项 2）：
 *   1. 先按**目标骑手**做站点授权 —— 新建和凭证重试走同一道门。
 *      无权的站长即使报出一张已存在的凭证，也拿不到明细、原实付或他站人员信息。
 *   2. 再看凭证。已存在时分三种情况：同一骑手同期间同金额 → 幂等返回原记录
 *      （保留首次实际登记人）；同凭证改金额/改期间 → 409 明确冲突，账目不动；
 *      同一张凭证登记给另一位骑手 → 409，且不返回那位骑手的任何信息。
 *   3. 锁骑手行再算余额：同一骑手的并发登记在这里排队，余额不会两个人各算一遍。
 *   4. 插入用 `on conflict (voucher_no) do nothing`。原来靠捕获 23505 再读回，
 *      但在 PostgreSQL 里一条语句失败就把整个事务置为 aborted，后面那句 select
 *      直接 25P02 —— 真并发下「同一张凭证」的重试会变成 500。
 *      改成 do nothing 就不会有错误状态，并发那一笔提交后直接读回即可。
 *
 * 幂等只对「业务事实完全一致」成立：骑手、期间、金额任一不同都不是重试。
 */
export async function registerPayout(
  db: Db, manager: ManagerSessionInfo, input: PayoutInput
): Promise<PayoutResult> {
  const period = input.period;
  if (!/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(period)) {
    throw bad('BAD_PERIOD', `工资期间要写成 YYYY-MM，收到 ${period}`);
  }
  if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
    throw bad('BAD_AMOUNT', `实付金额必须是正整数分，收到 ${input.amountCents}`);
  }
  const voucher = (input.voucherNo || '').trim();
  if (voucher.length < 1 || voucher.length > 64) {
    throw bad('BAD_VOUCHER', '凭证编号必填，最长 64 个字符');
  }

  /** 已经存在同一张凭证时怎么办：一致就幂等，不一致就明确冲突 */
  const settleExisting = async (
    tx: Tx, existing: any
  ): Promise<PayoutResult> => {
    /* 别人的凭证：连那位骑手的 id 都不给 —— 否则无权站长能靠试凭证号
       推出他站有哪些骑手、谁在什么时候领了多少钱。 */
    if (existing.rider_id !== input.riderId) {
      throw conflict('VOUCHER_USED', '这张凭证已经登记给另一位骑手', { voucherNo: voucher });
    }
    if (existing.period !== period) {
      throw conflict('VOUCHER_CONFLICT', '这张凭证登记过，但工资期间与本次不一致', {
        voucherNo: voucher, field: 'period',
        existing: existing.period, incoming: period
      });
    }
    if (Number(existing.amount_cents) !== input.amountCents) {
      throw conflict('VOUCHER_CONFLICT', '这张凭证登记过，但金额与本次不一致', {
        voucherNo: voucher, field: 'amountCents',
        existing: Number(existing.amount_cents), incoming: input.amountCents
      });
    }
    return {
      payout: toPayout(existing), changed: false, duplicate: true,
      detail: await payrollDetail(tx, input.riderId, period)
    };
  };

  return db.withTransaction(async (tx) => {

    /* 1. 先授权：锁骑手行 + 比对站长站点。凭证重试也要走这一步。 */
    const rider = (await tx.query(
      `select id, station_id from riders where id = $1 for update`, [input.riderId]))[0];
    if (!rider) throw notFoundRider(input.riderId);
    if (rider.station_id !== manager.stationId) {
      throw forbidden('NOT_YOUR_STATION', '这位骑手不在你负责的站点',
        { riderStationId: rider.station_id, managerStationId: manager.stationId });
    }

    /* 2. 锁内看凭证：前一笔已提交在这里就能读到 */
    const existing = (await tx.query(
      `select * from payroll_payouts where voucher_no = $1`, [voucher]))[0];
    if (existing) return settleExisting(tx, existing);

    /* 3. 余额 */
    const before = await payrollDetail(tx, input.riderId, period);
    if (input.amountCents > before.balanceCents) {
      throw conflict('PAYOUT_OVER_BALANCE', '实付金额超过了待付余额', {
        amountCents: input.amountCents,
        balanceCents: before.balanceCents,
        payableCents: before.payableCents,
        paidCents: before.paidCents
      });
    }

    const paidAt = input.paidAt ? new Date(input.paidAt) : new Date();
    if (isNaN(paidAt.getTime())) throw bad('BAD_PARAM', 'paidAt 不是合法时间');

    /* 4. 插入：撞凭证不报错，交给下面读回 */
    const inserted = (await tx.query(
      `insert into payroll_payouts
         (rider_id, period, amount_cents, paid_at, handler_id, handler_name, station_id, voucher_no, note)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       on conflict (voucher_no) do nothing
       returning *`,
      [input.riderId, period, input.amountCents, paidAt.toISOString(),
        manager.id, manager.name, manager.stationId, voucher, (input.note || '').trim()]))[0];

    if (!inserted) {
      /* 另一条连接先提交了同一张凭证：这条语句会等它提交再返回空行，
         所以这里读得到它。读不到就是数据库层面出了别的事，不能假装成功。 */
      const winner = (await tx.query(
        `select * from payroll_payouts where voucher_no = $1`, [voucher]))[0];
      if (!winner) {
        throw conflict('VOUCHER_CONFLICT', '凭证号已被占用，但读不到原记录', { voucherNo: voucher });
      }
      return settleExisting(tx, winner);
    }

    return {
      payout: toPayout(inserted), changed: true, duplicate: false,
      detail: await payrollDetail(tx, input.riderId, period)
    };
  });
}

/* ---------------- 站长：日终收退款对账（只读） ----------------
 *
 * 归日规则只有一条：**按资金动作确认成功的时刻**归日。
 *   收款 → payment_transactions.succeeded_at
 *   整单退款 → refunds.succeeded_at
 *   部分退款 → after_sales_refunds.succeeded_at
 * 下单时间、售后申请时间、updated_at 都不参与归日 —— 后者会被查询渠道、
 * 改证据标记刷新，拿它归日等于「按最近一次操作算账」。
 *
 * 没有可靠成功时间的单据不猜日期：进 open 列表，完全不参与净收。
 *
 * 站点归属：订单 → 楼栋 → 站点（station_buildings）。站点来自站长会话，
 * 请求里带的 stationId 一律不读，所以跨站既进不了汇总，也读不到明细。
 */

export interface CloseEntry {
  orderNo: string;
  amountCents: number;
  /** 资金动作确认成功的时刻（ISO，UTC 表示，展示时转北京时间） */
  at: string;
  txnNo?: string;
  refundNo?: string;
  requestNo?: string;
}

export interface CloseGroup {
  totalCents: number;
  count: number;
  entries: CloseEntry[];
}

export type CloseOpenStatus = 'processing' | 'failed' | 'succeeded';

export interface CloseOpenItem {
  kind: 'full' | 'partial';
  orderNo: string;
  refundNo: string;
  requestNo?: string;
  amountCents: number;
  status: CloseOpenStatus;
  statusLabel: string;
  /** 为什么没进净收（给人看的短句） */
  reason: string;
  evidenceIssue: string;
  requestedAt: string;
}

export interface StationDailyClose {
  manager: { id: string; name: string };
  station: { id: string; name: string; siteId: string; siteName: string };
  date: string;
  window: { startIso: string; endIso: string; tz: string; label: string };
  received: CloseGroup;
  fullRefunds: CloseGroup;
  partialRefunds: CloseGroup;
  /** 收款 − 整单退款 − 部分退款；可以是负数，不截零 */
  netCents: number;
  /** 不计入净收的单据（处理中 / 失败 / 证据待核实 / 缺成功时间） */
  open: CloseOpenItem[];
  /** 本站所在校区、但楼栋没有站点归属的当日收款（映射缺口，不该悄悄消失） */
  unattributed: CloseGroup;
}

const BEIJING_OFFSET_MS = 8 * 3600 * 1000;

/** 把 YYYY-MM-DD（北京时间）换成 UTC 瞬时窗口 [start, end)；不依赖数据库时区表 */
export function beijingDayWindow(date: string): { startIso: string; endIso: string; label: string } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) {
    throw bad('BAD_DATE', `date 要写成 YYYY-MM-DD，收到 ${date}`);
  }
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const startUtc = Date.UTC(y, mo - 1, d) - BEIJING_OFFSET_MS;
  /* Date.UTC 会把 2 月 30 日进位成 3 月 2 日，这里用回算过一遍，挡住不存在的日期 */
  const back = new Date(startUtc + BEIJING_OFFSET_MS);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) {
    throw bad('BAD_DATE', `没有这一天：${date}`);
  }
  return {
    startIso: new Date(startUtc).toISOString(),
    endIso: new Date(startUtc + 24 * 3600 * 1000).toISOString(),
    label: `${date} 00:00–24:00（北京时间 UTC+8）`
  };
}

const stationOrderJoin = `
  join orders o on o.no = %ALIAS%.order_no
  join station_buildings sb
    on sb.building_id = o.building_id
   and sb.site_id = o.site_id
   and sb.station_id = $1`;

const sumOf = (entries: CloseEntry[]) => entries.reduce((s, e) => s + e.amountCents, 0);

const iso = (v: any): string => (v ? new Date(v).toISOString() : '');

const OPEN_REASON: Record<string, string> = {
  'processing:': '退款处理中，渠道还没确认成功',
  'failed:': '退款明确失败，资金没有动',
  'succeeded:evidence': '已成功但渠道证据待核实',
  'succeeded:time': '已成功但缺少可靠的成功时间（历史数据）'
};

const STATUS_LABEL: Record<CloseOpenStatus, string> = {
  processing: '处理中',
  failed: '退款失败',
  succeeded: '已成功'
};

export async function stationDailyClose(
  db: Db, manager: ManagerSessionInfo, date: string
): Promise<StationDailyClose> {
  const win = beijingDayWindow(date);
  const params = [manager.stationId, win.startIso, win.endIso];

  const payRows = await db.query(
    `select p.txn_no, p.order_no, p.amount_cents, p.succeeded_at
       from payment_transactions p
       ${stationOrderJoin.replace('%ALIAS%', 'p')}
      where p.succeeded_at >= $2::timestamptz and p.succeeded_at < $3::timestamptz
      order by p.succeeded_at, p.txn_no`, params);

  const fullRows = await db.query(
    `select r.refund_no, r.order_no, r.amount_cents, r.succeeded_at, p.txn_no
       from refunds r
       ${stationOrderJoin.replace('%ALIAS%', 'r')}
       join payment_transactions p on p.id = r.txn_id
      where r.status = 'succeeded'
        and r.evidence_issue = ''
        and r.succeeded_at >= $2::timestamptz and r.succeeded_at < $3::timestamptz
      order by r.succeeded_at, r.refund_no`, params);

  const partRows = await db.query(
    `select ar.refund_no, ar.order_no, ar.amount_cents, ar.succeeded_at, rq.request_no
       from after_sales_refunds ar
       ${stationOrderJoin.replace('%ALIAS%', 'ar')}
       join after_sales_requests rq on rq.id = ar.request_id
      where ar.status = 'succeeded'
        and ar.evidence_issue = ''
        and ar.succeeded_at >= $2::timestamptz and ar.succeeded_at < $3::timestamptz
      order by ar.succeeded_at, ar.refund_no`, params);

  const receivedEntries: CloseEntry[] = payRows.map((r: any) => ({
    orderNo: r.order_no, txnNo: r.txn_no,
    amountCents: Number(r.amount_cents), at: iso(r.succeeded_at)
  }));
  const fullEntries: CloseEntry[] = fullRows.map((r: any) => ({
    orderNo: r.order_no, refundNo: r.refund_no, txnNo: r.txn_no,
    amountCents: Number(r.amount_cents), at: iso(r.succeeded_at)
  }));
  const partEntries: CloseEntry[] = partRows.map((r: any) => ({
    orderNo: r.order_no, refundNo: r.refund_no, requestNo: r.request_no,
    amountCents: Number(r.amount_cents), at: iso(r.succeeded_at)
  }));

  /* 不计入净收的单据：不按日期切 —— 它们没有可靠的成功时间，
     一旦按 created_at 塞进某一天，就等于又用申请日归了一次日。 */
  const openRows = await db.query(
    `select 'full' as kind, r.refund_no, r.order_no, null::text as request_no,
            r.amount_cents, r.status, r.evidence_issue, r.created_at, r.succeeded_at
       from refunds r
       ${stationOrderJoin.replace('%ALIAS%', 'r')}
      where r.status <> 'succeeded' or r.evidence_issue <> '' or r.succeeded_at is null
      union all
     select 'partial', ar.refund_no, ar.order_no, rq.request_no,
            ar.amount_cents, ar.status, ar.evidence_issue, ar.created_at, ar.succeeded_at
       from after_sales_refunds ar
       ${stationOrderJoin.replace('%ALIAS%', 'ar')}
       join after_sales_requests rq on rq.id = ar.request_id
      where ar.status <> 'succeeded' or ar.evidence_issue <> '' or ar.succeeded_at is null
      order by created_at desc
      limit 200`, [manager.stationId]);

  const open: CloseOpenItem[] = openRows.map((r: any) => {
    const status = r.status as CloseOpenStatus;
    const evidence = String(r.evidence_issue || '');
    let reason: string;
    if (status === 'succeeded' && r.succeeded_at === null) reason = OPEN_REASON['succeeded:time'];
    else if (status === 'succeeded' && evidence) reason = OPEN_REASON['succeeded:evidence'];
    else reason = OPEN_REASON[`${status}:`] || '未确认成功';
    return {
      kind: r.kind === 'partial' ? 'partial' as const : 'full' as const,
      orderNo: r.order_no, refundNo: r.refund_no,
      requestNo: r.request_no || undefined,
      amountCents: Number(r.amount_cents),
      status, statusLabel: STATUS_LABEL[status] || status,
      reason, evidenceIssue: evidence,
      requestedAt: iso(r.created_at)
    };
  });

  /* 映射缺口：本校区的收款里，楼栋没有任何站点负责的那些 */
  const unRows = await db.query(
    `select p.txn_no, p.order_no, p.amount_cents, p.succeeded_at
       from payment_transactions p
       join orders o on o.no = p.order_no
      where o.site_id = $1
        and p.succeeded_at >= $2::timestamptz and p.succeeded_at < $3::timestamptz
        and not exists (
          select 1 from station_buildings sb
           where sb.building_id = o.building_id and sb.site_id = o.site_id)
      order by p.succeeded_at, p.txn_no`,
    [manager.siteId, win.startIso, win.endIso]);

  const unEntries: CloseEntry[] = unRows.map((r: any) => ({
    orderNo: r.order_no, txnNo: r.txn_no,
    amountCents: Number(r.amount_cents), at: iso(r.succeeded_at)
  }));

  const received = { totalCents: sumOf(receivedEntries), count: receivedEntries.length, entries: receivedEntries };
  const fullRefunds = { totalCents: sumOf(fullEntries), count: fullEntries.length, entries: fullEntries };
  const partialRefunds = { totalCents: sumOf(partEntries), count: partEntries.length, entries: partEntries };

  return {
    manager: { id: manager.id, name: manager.name },
    station: {
      id: manager.stationId, name: manager.stationName,
      siteId: manager.siteId, siteName: manager.siteName
    },
    date,
    window: { startIso: win.startIso, endIso: win.endIso, tz: '+08:00', label: win.label },
    received, fullRefunds, partialRefunds,
    /* 允许为负：跨日退款当天会把净收打穿，截成 0 就成了「没这回事」 */
    netCents: received.totalCents - fullRefunds.totalCents - partialRefunds.totalCents,
    open,
    unattributed: { totalCents: sumOf(unEntries), count: unEntries.length, entries: unEntries }
  };
}

/* 明细入口：点某一笔单据时看这一单的全部资金动作。
 * 站点校验在这里做：不是本站的订单返回 404（不告诉调用方「这单在别站存在」）。 */
export interface OrderMoneyDetail {
  order: {
    no: string; status: string; buildingId: string; buildingName: string;
    shopId: string; shopName: string; totalCents: number; createdAt: string;
  };
  payments: { txnNo: string; amountCents: number; succeededAt: string; gateway: string; gatewayRef: string }[];
  fullRefunds: {
    refundNo: string; amountCents: number; status: string;
    succeededAt: string; requestedAt: string; evidenceIssue: string; viaTxnNo: string;
  }[];
  partialRefunds: {
    refundNo: string; requestNo: string; amountCents: number; status: string;
    succeededAt: string; requestedAt: string; evidenceIssue: string;
  }[];
}

export async function stationOrderMoney(
  db: Db, manager: ManagerSessionInfo, orderNo: string
): Promise<OrderMoneyDetail> {
  const rows = await db.query(
    `select o.no, o.status, o.building_id, o.building_name, o.shop_id, o.shop_name,
            o.total_cents, o.created_at
       from orders o
       join station_buildings sb
         on sb.building_id = o.building_id
        and sb.site_id = o.site_id
        and sb.station_id = $1
      where o.no = $2`, [manager.stationId, orderNo]);
  const order = rows[0];
  if (!order) {
    throw notFound('ORDER_NOT_IN_STATION', '这一单不在你负责的站点，不能查看明细', { orderNo });
  }

  const pays = await db.query(
    `select p.txn_no, p.amount_cents, p.succeeded_at, p.gateway, a.gateway_ref
       from payment_transactions p
       left join payment_attempts a on a.id = p.attempt_id
      where p.order_no = $1 order by p.succeeded_at`, [orderNo]);
  const fulls = await db.query(
    `select r.refund_no, r.amount_cents, r.status, r.succeeded_at, r.created_at,
            r.evidence_issue, p.txn_no
       from refunds r left join payment_transactions p on p.id = r.txn_id
      where r.order_no = $1 order by r.created_at`, [orderNo]);
  const parts = await db.query(
    `select ar.refund_no, rq.request_no, ar.amount_cents, ar.status, ar.succeeded_at,
            ar.created_at, ar.evidence_issue
       from after_sales_refunds ar
       join after_sales_requests rq on rq.id = ar.request_id
      where ar.order_no = $1 order by ar.created_at`, [orderNo]);

  return {
    order: {
      no: order.no, status: order.status,
      buildingId: order.building_id, buildingName: order.building_name,
      shopId: order.shop_id, shopName: order.shop_name,
      totalCents: Number(order.total_cents), createdAt: iso(order.created_at)
    },
    payments: pays.map((r: any) => ({
      txnNo: r.txn_no, amountCents: Number(r.amount_cents),
      succeededAt: iso(r.succeeded_at), gateway: r.gateway, gatewayRef: r.gateway_ref || ''
    })),
    fullRefunds: fulls.map((r: any) => ({
      refundNo: r.refund_no, amountCents: Number(r.amount_cents), status: r.status,
      succeededAt: iso(r.succeeded_at), requestedAt: iso(r.created_at),
      evidenceIssue: r.evidence_issue || '', viaTxnNo: r.txn_no || ''
    })),
    partialRefunds: parts.map((r: any) => ({
      refundNo: r.refund_no, requestNo: r.request_no,
      amountCents: Number(r.amount_cents), status: r.status,
      succeededAt: iso(r.succeeded_at), requestedAt: iso(r.created_at),
      evidenceIssue: r.evidence_issue || ''
    }))
  };
}

export async function listStations(db: Db, siteId?: string): Promise<{ id: string; name: string; siteId: string }[]> {
  const rows = siteId
    ? await db.query(`select id, name, site_id from stations where site_id = $1 order by sort`, [siteId])
    : await db.query(`select id, name, site_id from stations order by site_id, sort`);
  return rows.map((r: any) => ({ id: r.id, name: r.name, siteId: r.site_id }));
}


/* 北京时间，订单号里的日期按校区所在时区走 */
function beijingDate(): string {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10).replace(/-/g, '');
}

export async function createOrder(
  db: Db, studentId: string, input: CreateOrderInput
): Promise<{ order: OrderView; idempotent: boolean }> {
  /* 1. 重新报价：营业状态、归属、可送范围、售罄、库存、起送都在这一步重查，
        任何一项不成立都会抛出对应的 4xx，订单不会产生 */
  const q = await quote(db, {
    siteId: input.siteId,
    buildingId: input.buildingId,
    shopId: input.shopId,
    items: input.items
  });

  /* 2. 与学生对过的价对比：变了就把新金额和变化点交回去，让他重新确认 */
  const changes = diffQuote(input.expected, q);
  if (changes.length || input.expected.totalCents !== q.amounts.totalCents) {
    throw new ApiError(409, 'QUOTE_CHANGED', '价格有变化，请重新确认', {
      expectedTotalCents: input.expected.totalCents,
      actualTotalCents: q.amounts.totalCents,
      changes: changes.length ? changes : [{
        field: 'subtotal', from: input.expected.totalCents, to: q.amounts.totalCents
      }]
    });
  }

  /* 3. 落库。唯一约束 (student_id, client_token) 保证重复提交只有一笔。 */
  return db.withTransaction(async (tx) => {
    const seqRows = await tx.query(`select nextval('order_no_seq')::int as n`);
    const no = `SO${beijingDate()}-${String(seqRows[0].n).padStart(4, '0')}`;

    const inserted = await tx.query(
      `insert into orders (
         no, student_id, client_token, status,
         site_id, site_name, building_id, building_name, shop_id, shop_name,
         subtotal_cents, packing_cents, delivery_cents, discount_cents, total_cents,
         discount_rule_id, discount_rule_name, quote_snapshot, note
       ) values ($1,$2,$3,'pending_payment',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
       on conflict (student_id, client_token) do nothing
       returning id, no`,
      [
        no, studentId, input.clientToken,
        q.site.id, q.site.name,
        q.building.id, q.building.name, q.shop.id, q.shop.name,
        q.amounts.subtotalCents, q.amounts.packingCents, q.amounts.deliveryCents,
        q.amounts.discountCents, q.amounts.totalCents,
        q.discount.applied ? q.discount.applied.id : null,
        q.discount.applied ? q.discount.applied.name : null,
        JSON.stringify(q),
        (input.note || '').trim()
      ]);

    /* 撞上幂等键：把已有那一笔原样返回，不新建 */
    if (!inserted[0]) {
      const existing = await tx.query(
        `select * from orders where student_id = $1 and client_token = $2`,
        [studentId, input.clientToken]);
      const row = existing[0];
      return { order: await buildOrderView(tx, row, 'student'), idempotent: true };
    }

    const orderId = inserted[0].id;
    for (let i = 0; i < q.items.length; i++) {
      const it = q.items[i];
      await tx.query(
        `insert into order_items
           (order_id, dish_id, name, spec, qty, unit_price_cents, line_total_cents, sort)
         values ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [orderId, it.dishId, it.name, it.spec, it.qty, it.unitPriceCents, it.lineTotalCents, i]);
    }

    const row = (await tx.query(`select * from orders where id = $1`, [orderId]))[0];
    return { order: await buildOrderView(tx, row, 'student'), idempotent: false };
  });
}

/** 只按「这个学生」查，别人的订单一律当作不存在（不泄露有没有这个号） */
export async function getOrder(db: Db, studentId: string, no: string): Promise<OrderView> {
  const rows = await db.query(
    `select * from orders where no = $1 and student_id = $2`, [no, studentId]);
  if (!rows[0]) throw notFound('ORDER_NOT_FOUND', '订单不存在，或者不属于当前学生');
  return buildOrderView(db, rows[0], 'student');
}

export async function listOrders(db: Db, studentId: string): Promise<OrderView[]> {
  const rows = await db.query(
    `select * from orders where student_id = $1 order by created_at desc, id desc limit 20`,
    [studentId]);
  const out: OrderView[] = [];
  for (const r of rows) out.push(await buildOrderView(db, r, 'student'));
  return out;
}

/* ---------------- 本地模拟支付 ----------------
 *
 * 支付尝试（payment_attempts）与有效成功流水（payment_transactions）分开存，
 * 订单状态另存。三条不变量：
 *   1. 金额只来自订单快照（orders.total_cents），客户端传什么都不看；
 *   2. 一个订单最多一条成功流水 —— 靠 payment_transactions.order_no 唯一约束；
 *   3. 成功流水、订单推进、尝试标记在同一个事务里落库，不会一半一半。
 */

export interface PaymentAttemptView {
  clientToken: string;
  status: 'processing' | 'succeeded' | 'failed';
  amountCents: number;
  failureCode: string | null;
  failureMessage: string | null;
  /** 真正向渠道发起扣款的次数（一条尝试最多 1 次） */
  gatewayCalls: number;
  /** 向渠道查询既有结果的次数（不产生新扣款） */
  gatewayQueries: number;
  /** 有多少次请求被指回这条正在确认的尝试 */
  reusedCount: number;
  createdAt: string;
}

export interface PaymentTxnView {
  txnNo: string;
  amountCents: number;
  gateway: string;
  createdAt: string;
}

export interface PaymentsView {
  orderNo: string;
  orderStatus: string;
  /** 应付金额：取自订单快照 */
  amountCents: number;
  attempts: PaymentAttemptView[];
  transaction: PaymentTxnView | null;
  /** 这一单的退款（只有商家拒单才会产生）。学生与商家都按自己的权限看 */
  refund: RefundView | null;
  /** 对账口径：收款 / 退款 / 净收 / 剩余可退，一律按原金额算，不重算标价 */
  reconciliation: Reconciliation;
}

/* ---------------- 退款（商家拒单后的全额模拟退款） ---------------- */

export type RefundStatus = 'processing' | 'succeeded' | 'failed';

const REFUND_LABEL: Record<RefundStatus, string> = {
  processing: '退款处理中',
  succeeded: '已退款',
  failed: '退款失败'
};

export interface RefundView {
  refundNo: string;
  orderNo: string;
  status: RefundStatus;
  statusLabel: string;
  /** 只有 succeeded 才是「已退款」：处理中与失败都不许显示已到账 */
  settled: boolean;
  amountCents: number;
  gateway: string;
  gatewayRef: string | null;
  failureCode: string | null;
  failureMessage: string | null;
  /** 真正向渠道发起退款的次数（一条退款最多 1 次） */
  gatewayCalls: number;
  /** 结果未知时查询原退款的次数（查询不产生新退款） */
  gatewayQueries: number;
  reusedCount: number;
  requestedBy: { id: string; name: string };
  /** 关联的原成功支付流水，对账时直接对着它看 */
  originTxnNo: string;
  /** 渠道证据不可用时的代号（空 = 证据正常）。给了它就不是成功，只是「待核实」 */
  evidenceIssue: string;
  createdAt: string;
  updatedAt: string;
}

export interface Reconciliation {
  /** 收款：原成功支付流水金额（学生实际支付的） */
  paidCents: number;
  /** 退款：只有确认成功的退款才算 */
  refundedCents: number;
  /** 净收 = 收款 − 退款 */
  netCents: number;
  /** 剩余可退 = 收款 − 已成功退款 */
  refundableCents: number;
  /** 还有一笔退款在处理中：此时不许再发起第二笔 */
  refundPending: boolean;
}

/** 钱已经收下的全部状态：从这里再发起支付，一律回「已支付」，不会产生新流水 */
export const SETTLED_STATUSES = [
  'pending_acceptance', 'preparing', 'ready',
  /* 履约后的每一站都算「钱已经收下」：骑手取餐、入站、送达都不会让订单退回可支付 */
  'rider_assigned', 'picked_up', 'at_station', 'seg2_assigned', 'seg2_picked_up',
  'delivered',
  /* 商家拒单后钱也已经收过了：退款是另一件事，不能因为拒单就让订单退回可支付 */
  'rejected',
  'paid'
];

export type PayOutcome = 'succeeded' | 'failed' | 'pending' | 'already-paid';

export interface PayResult {
  order: OrderView;
  payment: PaymentsView;
  outcome: PayOutcome;
  /** 本次请求被指回已有的「确认中」尝试：没有新建，也没有扣款 */
  reused: boolean;
}

const toAttemptView = (r: any): PaymentAttemptView => ({
  clientToken: r.client_token,
  status: r.status,
  amountCents: Number(r.amount_cents),
  failureCode: r.failure_code ?? null,
  failureMessage: r.failure_message ?? null,
  gatewayCalls: Number(r.gateway_calls ?? 0),
  gatewayQueries: Number(r.gateway_queries ?? 0),
  reusedCount: Number(r.reused_count ?? 0),
  createdAt: new Date(r.created_at).toISOString()
});

const toTxnView = (r: any): PaymentTxnView => ({
  txnNo: r.txn_no,
  amountCents: Number(r.amount_cents),
  gateway: r.gateway,
  createdAt: new Date(r.created_at).toISOString()
});

const toRefundView = (r: any): RefundView => ({
  refundNo: r.refund_no,
  orderNo: r.order_no,
  status: r.status,
  statusLabel: REFUND_LABEL[r.status as RefundStatus],
  settled: r.status === 'succeeded',
  amountCents: Number(r.amount_cents),
  gateway: r.gateway,
  gatewayRef: r.gateway_ref ?? null,
  failureCode: r.failure_code ?? null,
  failureMessage: r.failure_message ?? null,
  gatewayCalls: Number(r.gateway_calls ?? 0),
  gatewayQueries: Number(r.gateway_queries ?? 0),
  reusedCount: Number(r.reused_count ?? 0),
  requestedBy: { id: r.requested_by, name: r.requested_name },
  originTxnNo: r.origin_txn_no || '',
  evidenceIssue: r.evidence_issue || '',
  createdAt: new Date(r.created_at).toISOString(),
  updatedAt: new Date(r.updated_at).toISOString()
});

/** 退款行 + 原流水号：对账要能顺着退款找到那一笔收款 */
const REFUND_SQL = `
  select rf.*, pt.txn_no as origin_txn_no
    from refunds rf join payment_transactions pt on pt.id = rf.txn_id`;

export async function refundOf(db: Db | Tx, orderNo: string): Promise<RefundView | null> {
  const row = (await db.query(`${REFUND_SQL} where rf.order_no = $1`, [orderNo]))[0];
  return row ? toRefundView(row) : null;
}

/**
 * 订单级对账：把「整单退款」与「少餐部分退款」按同一笔原收款聚合。
 *
 *   refundedCents  只算渠道确认成功的：整单退款 + 所有成功的售后部分退款
 *   netCents       原收款 − 累计已退（包装费/配送费不退，自然留在净收里）
 *   refundableCents 原收款 − 累计已退（整单全退的场景恒为 0）
 */
function reconciliationOf(
  txn: any, refund: RefundView | null, afterSalesRefundedCents = 0, afterSalesPending = false
): Reconciliation {
  const paidCents = txn ? Number(txn.amount_cents) : 0;
  const full = refund && refund.status === 'succeeded' ? refund.amountCents : 0;
  const refundedCents = full + afterSalesRefundedCents;
  return {
    paidCents,
    refundedCents,
    netCents: paidCents - refundedCents,
    refundableCents: paidCents - refundedCents,
    refundPending: (!!refund && refund.status === 'processing') || afterSalesPending
  };
}

async function loadOwnedOrder(db: Db | Tx, studentId: string, orderNo: string) {
  const rows = await db.query(
    `select * from orders where no = $1 and student_id = $2`, [orderNo, studentId]);
  if (!rows[0]) throw notFound('ORDER_NOT_FOUND', '订单不存在，或者不属于当前学生');
  return rows[0];
}

export async function paymentsOf(db: Db, studentId: string, orderNo: string): Promise<PaymentsView> {
  const order = await loadOwnedOrder(db, studentId, orderNo);
  const attempts = await db.query(
    `select * from payment_attempts where order_no = $1 order by created_at, id`, [orderNo]);
  const txns = await db.query(
    `select * from payment_transactions where order_no = $1`, [orderNo]);
  const refund = await refundOf(db, orderNo);
  /* 部分退款要算进同一笔原收款的对账里，否则「已退」永远显示 0 */
  const asAgg = (await db.query(
    `select coalesce(sum(case when status = 'succeeded' then amount_cents else 0 end), 0)::int as refunded,
            count(*) filter (where status = 'processing')::int as pending
       from after_sales_refunds where order_no = $1`, [orderNo]))[0];

  return {
    orderNo: order.no,
    /* 支付查询也是学生接口：这里给公开状态，别让 orderStatus 把
       at_station / seg2_assigned 这类内部值漏出去。 */
    orderStatus: publicStatusOf(order.status),
    amountCents: Number(order.total_cents),
    attempts: attempts.map(toAttemptView),
    transaction: txns[0] ? toTxnView(txns[0]) : null,
    refund,
    reconciliation: reconciliationOf(
      txns[0], refund, Number(asAgg.refunded), Number(asAgg.pending) > 0)
  };
}

export interface PayInput {
  clientToken: string;
  simulate?: MockOutcome;
}

function txnNo(seq: number): string {
  return `PT${beijingDate()}-${String(seq).padStart(4, '0')}`;
}

function isUniqueViolation(e: unknown): boolean {
  return (e as any)?.code === '23505';
}

async function resultOf(
  db: Db, studentId: string, orderId: number, outcome: PayOutcome, reused = false
): Promise<PayResult> {
  const row = (await db.query(`select * from orders where id = $1`, [orderId]))[0];
  return {
    order: await buildOrderView(db, row, 'student'),
    payment: await paymentsOf(db, studentId, row.no),
    outcome,
    reused
  };
}

/* ---------------- 渠道结论落库：状态约束（#39 验收退回修复） ----------------
 *
 * 哪些渠道结论足以解除一笔「确认中」的在途支付：
 *   1. 原扣款自己的返回（charge 的结论本身就是对那笔扣款的回答）；
 *   2. 渠道侧可核实的受理记录（查询读到记录、订单与金额对得上）。
 * 其余一律「结果未知」：查询凭接口回话给的失败（proven=false）、渠道没查到、
 * 台账读不出 —— 都不许把尝试从「确认中」改成「失败」，因为原扣款仍可能成功。
 * （实测退回场景：在途 → 查询先失败 → 学生按未支付取消 → 原扣款随后成功，
 *   留下「已取消 + 收款 2500 + 无退款」。）
 *
 * 迟到的结论不许改写已经落账的事实：
 *   成功已确认（尝试 succeeded + 流水在案）后，迟到的失败/处理中只改「确认中」
 *   的尝试，成功与原流水原样保留。
 * 已取消的订单收到可核实的成功：
 *   订单不复活（已取消是终态），但收款事实保留，同一事务里按原流水建一条
 *   可恢复的退款请求（一单至多一条），事务外立即驱动；驱动失败留在处理中，
 *   学生再点一次取消即按原退款号核对收敛。重复收到结果时收款、退款各至多一笔
 *   （流水与退款都是 on conflict do nothing）。
 */

/** 渠道给了结论之后统一落库：失败只改确认中的尝试，成功走事务 */
async function applyChargeResult(
  db: Db, studentId: string, order: any, attempt: any, res: ChargeResult,
  refundGateway: RefundGateway = localMockRefundGateway
): Promise<PayResult> {
  if (res.kind === 'failed') {
    /* 查询给的失败没有渠道受理凭据：结果未知，尝试保持确认中 */
    if (res.proven === false) {
      return resultOf(db, studentId, order.id, 'pending');
    }
    /* 只允许从「确认中」落到失败：成功已落账的尝试不被迟到的失败改写 */
    const moved = await db.query(
      `update payment_attempts
          set status = 'failed', failure_code = $2, failure_message = $3, updated_at = now()
        where id = $1 and status = 'processing'
        returning id`, [attempt.id, res.code, res.message]);
    if (!moved[0]) {
      /* 尝试已经不是确认中 —— 多半是成功已落账。以库内现状为准回答。 */
      return resultOf(db, studentId, order.id, 'already-paid');
    }
    return resultOf(db, studentId, order.id, 'failed');
  }

  if (res.kind === 'pending') {
    const moved = await db.query(
      `update payment_attempts set gateway_ref = $2, updated_at = now()
        where id = $1 and status = 'processing'
        returning id`, [attempt.id, res.gatewayRef]);
    return resultOf(db, studentId, order.id, moved[0] ? 'pending' : 'already-paid');
  }

  /* 成功：流水 + 订单推进 + 尝试标记，同一个事务。
     订单已经不在「待支付」（典型：学生已在渠道报失败后取消）时流水照落 ——
     收款事实以渠道可核实的结论为准；并按原流水补一条可恢复的退款请求。 */
  const paid = await db.withTransaction(async (tx) => {
    const seq = await tx.query(`select nextval('payment_txn_seq')::int as n`);
    const inserted = await tx.query(
      `insert into payment_transactions
         (txn_no, order_no, student_id, amount_cents, attempt_id, gateway, succeeded_at)
       values ($1, $2, $3, $4, $5, $6, now())
       on conflict (order_no) do nothing
       returning *`,
      [txnNo(seq[0].n), order.no, studentId, Number(order.total_cents), attempt.id, attempt.gateway]);

    if (!inserted[0]) {
      /* 并发下别人先落了成功：读到那一笔，本次不重复记账 */
      const winner = (await tx.query(
        `select * from payment_transactions where order_no = $1`, [order.no]))[0];
      if (winner && Number(winner.attempt_id) !== Number(attempt.id)) {
        await tx.query(
          `update payment_attempts
              set status = 'failed', failure_code = 'DUPLICATE_SUCCESS',
                  failure_message = '该订单已有成功支付，本次未重复扣款', updated_at = now()
            where id = $1 and status = 'processing'`, [attempt.id]);
      }
      return winner;
    }

    const moved = await tx.query(
      `update orders set status = 'pending_acceptance'
        where no = $1 and status = 'pending_payment'
        returning id`, [order.no]);

    if (!moved[0]) {
      const cur = (await tx.query(
        `select status from orders where no = $1`, [order.no]))[0];
      if (cur && cur.status === 'cancelled') {
        const rseq = (await tx.query(`select nextval('refund_seq')::int as n`))[0].n;
        const refundNo = `RF${beijingDate()}-${String(rseq).padStart(4, '0')}`;
        const stu = (await tx.query(
          `select name from students where id = $1`, [studentId]))[0];
        await tx.query(
          `insert into refunds
             (refund_no, order_no, txn_id, amount_cents, status, gateway, requested_by, requested_name)
           values ($1,$2,$3,$4,'processing',$5,$6,$7)
           on conflict (order_no) do nothing`,
          [refundNo, order.no, inserted[0].id, Number(order.total_cents), refundGateway.name,
           studentId, stu ? stu.name : '']);
      }
      /* 其它状态（不该发生）：流水照留，不加退款 —— 状态机外的组合显式留给排查 */
    }

    await tx.query(
      `update payment_attempts
          set status = 'succeeded', gateway_ref = $2, updated_at = now()
        where id = $1`, [attempt.id, res.gatewayRef]);
    return inserted[0];
  });

  const ownsTxn = paid && Number(paid.attempt_id) === Number(attempt.id);
  if (ownsTxn) {
    /* 迟到成功建出的退款：事务外立即驱动（first）。渠道抛错或证据不可用
       都不静默吞掉退款 —— 状态留在处理中，学生再点一次取消即按原号核对。 */
    const rf = await refundOf(db, order.no);
    if (rf && rf.status === 'processing') {
      await driveRefund(db, order.no, rf, 'first', undefined, refundGateway);
    }
  }
  return resultOf(db, studentId, order.id, ownsTxn ? 'succeeded' : 'already-paid');
}

/**
 * 支付。
 *
 * 「同一订单同时只能有一条确认中的尝试」由部分唯一索引兜底；
 * 不同请求号打进来时，一律指回那条尝试（只增加 reused 计数），
 * 既不新建尝试，也不向渠道发起扣款。
 * 同一个请求号再次提交，才是「查询原支付」——只 query，不再 charge。
 */
export async function payOrder(
  db: Db,
  studentId: string,
  orderNo: string,
  input: PayInput,
  gateway: PaymentGateway = localMockGateway,
  /* 迟到成功落在已取消订单上时，按原流水建退款并立即驱动用的网关 */
  refundGateway: RefundGateway = localMockRefundGateway
): Promise<PayResult> {
  /* 第一步：锁住订单行，在同一把锁下判断「已有尝试 / 正在确认 / 新建」。
     不锁的话，A 刚从确认中变成成功的瞬间，B 可能读到旧的 pending_payment
     并再插一条尝试 —— 那就是重复扣款的窗口。 */
  const prep = await db.withTransaction(async (tx) => {
    const row = (await tx.query(
      `select * from orders where no = $1 and student_id = $2 for update`,
      [orderNo, studentId]))[0];
    if (!row) throw notFound('ORDER_NOT_FOUND', '订单不存在，或者不属于当前学生');

    /* 已支付：待接单、制作中、已出餐都算「这一单的钱已经收过了」。
       商家推进履约不会改变金额，更不会把订单退回可支付状态。 */
    if (SETTLED_STATUSES.includes(row.status)) {
      return { kind: 'settled' as const, row };
    }
    if (row.status !== 'pending_payment') {
      throw conflict('ORDER_NOT_PAYABLE', `订单当前状态是 ${row.status}，不能支付`);
    }

    const mine = (await tx.query(
      `select * from payment_attempts where order_no = $1 and client_token = $2`,
      [orderNo, input.clientToken]))[0];
    if (mine) return { kind: 'existing' as const, row, attempt: mine };

    /* 别的请求号正在确认：指回它，既不新建也不扣款 */
    const active = (await tx.query(
      `select * from payment_attempts
        where order_no = $1 and status = 'processing' order by id limit 1`, [orderNo]))[0];
    if (active) {
      await tx.query(
        `update payment_attempts set reused_count = reused_count + 1 where id = $1`, [active.id]);
      return { kind: 'reused' as const, row, attempt: active };
    }

    /* 新尝试：部分唯一索引兜底并发 */
    const created = (await tx.query(
      `insert into payment_attempts (order_no, student_id, client_token, status, amount_cents, gateway)
       values ($1, $2, $3, 'processing', $4, $5)
       returning *`,
      [orderNo, studentId, input.clientToken, Number(row.total_cents), gateway.name]))[0];
    return { kind: 'new' as const, row, attempt: created };
  });

  const order = prep.row;
  const intent: ChargeIntent = {
    orderNo,
    amountCents: Number(order.total_cents),   // 金额只认快照
    attemptToken: input.clientToken,
    simulate: input.simulate
  };

  if (prep.kind === 'settled') {
    return resultOf(db, studentId, order.id, 'already-paid');
  }
  if (prep.kind === 'reused') {
    return resultOf(db, studentId, order.id, 'pending', true);
  }
  if (prep.kind === 'existing') {
    return settleExisting(db, studentId, order, prep.attempt, intent, gateway, refundGateway);
  }

  /* 走到这里才是真正「这一次扣款」，且整个订单同时只有这一条尝试会进来 */
  await db.query(
    `update payment_attempts set gateway_calls = gateway_calls + 1 where id = $1`,
    [prep.attempt.id]);
  const res = await gateway.charge(intent);
  return applyChargeResult(db, studentId, order, prep.attempt, res, refundGateway);
}

/** 本 token 已有尝试：已出结果就返回；还在确认中就是「查询原支付」 */
async function settleExisting(
  db: Db, studentId: string, order: any, attempt: any, intent: ChargeIntent,
  gateway: PaymentGateway, refundGateway: RefundGateway
): Promise<PayResult> {
  if (attempt.status === 'succeeded') {
    return resultOf(db, studentId, order.id, 'already-paid');
  }
  if (attempt.status === 'failed') {
    return resultOf(db, studentId, order.id, 'failed');
  }

  await db.query(
    `update payment_attempts set gateway_queries = gateway_queries + 1 where id = $1`,
    [attempt.id]);
  const res = await gateway.query(intent);
  return applyChargeResult(db, studentId, order, attempt, res, refundGateway);
}

/* ---------------- 商家工作台：身份、队列、接单与出餐 ----------------
 *
 * 门店的唯一来源是「会话 → 员工 → 门店」这条链：
 *   merchant_sessions.staff_id → merchant_staff.shop_id
 * 任何接口都不读客户端传来的 shopId。换一个人的会话就是换一家店，
 * 换 URL、换请求体都改不了这件事。
 *
 * 状态推进只有两条，方向单一、可重复请求：
 *   pending_acceptance --接单--> preparing --出餐--> ready
 * 重复请求返回「已经在这里了」（changed=false），不写第二条事件；
 * 跳过接单直接出餐则拒绝，不是静默补一步。
 */

export interface MerchantStaffInfo {
  id: string; name: string; role: string; shopId: string; shopName: string;
}

export interface MerchantSessionInfo extends MerchantStaffInfo {
  /** 会话 id 本身不对外暴露，只在服务端用来查身份 */
  sessionId: string;
}

export async function listMerchantStaff(db: Db): Promise<MerchantStaffInfo[]> {
  const rows = await db.query(
    `select ms.id, ms.name, ms.role, ms.shop_id, sh.name as shop_name
       from merchant_staff ms join shops sh on sh.id = ms.shop_id
      order by sh.name, ms.id`);
  return rows.map(r => ({
    id: r.id, name: r.name, role: r.role, shopId: r.shop_id, shopName: r.shop_name
  }));
}

async function requireMerchantStaff(db: Db, staffId: string): Promise<MerchantStaffInfo> {
  const rows = await db.query(
    `select ms.id, ms.name, ms.role, ms.shop_id, sh.name as shop_name
       from merchant_staff ms join shops sh on sh.id = ms.shop_id
      where ms.id = $1`, [staffId]);
  const r = rows[0];
  if (!r) {
    throw new ApiError(401, 'MERCHANT_UNKNOWN', `没有这个本地测试商家员工：${staffId}`);
  }
  return { id: r.id, name: r.name, role: r.role, shopId: r.shop_id, shopName: r.shop_name };
}

export async function createMerchantSession(db: Db, staffId: string): Promise<MerchantSessionInfo> {
  const staff = await requireMerchantStaff(db, staffId);
  const id = randomBytes(24).toString('hex');
  await db.query(
    `insert into merchant_sessions (id, staff_id) values ($1, $2)`, [id, staffId]);
  return { ...staff, sessionId: id };
}

/** 会话有效就返回「这个员工属于哪家店」；无效返回 null，由路由决定报什么 */
export async function merchantSession(db: Db, sessionId: string): Promise<MerchantSessionInfo | null> {
  if (!sessionId) return null;
  const rows = await db.query(
    `select s.id as session_id, ms.id, ms.name, ms.role, ms.shop_id, sh.name as shop_name
       from merchant_sessions s
       join merchant_staff ms on ms.id = s.staff_id
       join shops sh on sh.id = ms.shop_id
      where s.id = $1`, [sessionId]);
  const r = rows[0];
  if (!r) return null;
  await db.query(`update merchant_sessions set last_seen_at = now() where id = $1`, [sessionId]);
  return {
    sessionId: r.session_id,
    id: r.id, name: r.name, role: r.role, shopId: r.shop_id, shopName: r.shop_name
  };
}

export async function dropMerchantSession(db: Db, sessionId: string): Promise<void> {
  await db.query(`delete from merchant_sessions where id = $1`, [sessionId]);
}

/**
 * 接单台的四个阶段。前三个是商家自己的动作，第四个是「已出餐、正在送到学生手上」。
 * 送达之后离开接单台 —— 商家的在办清单里不该再堆着已完成的单。
 */
export const QUEUE_STATUSES = ['pending_acceptance', 'preparing', 'ready', 'delivering'] as const;
export type QueueStatus = typeof QUEUE_STATUSES[number];

/** 落到每个分段里的内部状态 */
const QUEUE_BUCKET: Record<string, QueueStatus> = {
  pending_acceptance: 'pending_acceptance',
  preparing: 'preparing',
  ready: 'ready',
  rider_assigned: 'delivering',
  picked_up: 'delivering',
  at_station: 'delivering',
  seg2_assigned: 'delivering',
  seg2_picked_up: 'delivering'
};

export interface MerchantQueue {
  shop: { id: string; name: string };
  staff: { id: string; name: string; role: string };
  buckets: Record<QueueStatus, OrderView[]>;
  /** 已拒单的单：单列出来，商家要能看到退款结果（不会出现在四个在办分段里） */
  rejected: OrderView[];
  counts: Record<QueueStatus, number>;
  rejectedCount: number;
}

/** 本店队列：只按会话推出的 shop_id 过滤，未支付 / 已取消 / 已送达的单不会出现 */
export async function merchantQueue(db: Db, sess: MerchantSessionInfo): Promise<MerchantQueue> {
  const rows = await db.query(
    `select * from orders
      where shop_id = $1 and status in (
        'pending_acceptance', 'preparing', 'ready',
        'rider_assigned', 'picked_up', 'at_station', 'seg2_assigned', 'seg2_picked_up',
        'rejected')
      order by created_at, id`, [sess.shopId]);

  const buckets = {
    pending_acceptance: [] as OrderView[],
    preparing: [] as OrderView[],
    ready: [] as OrderView[],
    delivering: [] as OrderView[]
  };
  const rejected: OrderView[] = [];

  for (const row of rows) {
    const view = await buildOrderView(db, row, 'merchant');
    if (row.status === 'rejected') rejected.push(view);
    else buckets[QUEUE_BUCKET[row.status] || 'ready'].push(view);
  }

  return {
    shop: { id: sess.shopId, name: sess.shopName },
    staff: { id: sess.id, name: sess.name, role: sess.role },
    buckets,
    rejected,
    counts: {
      pending_acceptance: buckets.pending_acceptance.length,
      preparing: buckets.preparing.length,
      ready: buckets.ready.length,
      delivering: buckets.delivering.length
    },
    rejectedCount: rejected.length
  };
}

export type MerchantAction = 'accept' | 'serve';

const ACTIONS: Record<MerchantAction, {
  event: 'accepted' | 'served';
  from: QueueStatus; to: QueueStatus;
  /** 用一句话说明「上一次推进是谁做的」，重复操作时页面直接显示 */
  verb: string;
}> = {
  accept: { event: 'accepted', from: 'pending_acceptance', to: 'preparing', verb: '接单' },
  serve: { event: 'served', from: 'preparing', to: 'ready', verb: '出餐' }
};

export interface MerchantTransitionResult {
  order: OrderView;
  action: MerchantAction;
  /** true 只在「这一次真的推进了」时为真：事件表里恰好对应一行 */
  changed: boolean;
  /** 这一单在本次操作前的状态，便于页面说清「已经推进过了」 */
  previousStatus: string;
}

/**
 * 接单 / 出餐。
 *
 * 三步都在同一个事务里，并先锁住订单行：
 *   1. 按「订单号 + 会话推出的门店」取单，别家店看到的是 404（不泄露存在性）；
 *   2. 条件更新（where status = 期望旧值），抢不到的人影响 0 行 → 不写事件；
 *   3. 写入 order_events，(order_no, event) 唯一索引兜底。
 * 因此两名员工同时点接单、同一人重复点出餐、操作后刷新或重启，
 * 都只会留下一条状态变更和一条事件。
 */
export async function merchantTransition(
  db: Db, sess: MerchantSessionInfo, orderNo: string, action: MerchantAction
): Promise<MerchantTransitionResult> {
  const spec = ACTIONS[action];
  if (!spec) throw bad('BAD_PARAM', `不认识的操作：${action}`);

  return db.withTransaction(async (tx) => {
    const row = (await tx.query(
      `select * from orders where no = $1 and shop_id = $2 for update`,
      [orderNo, sess.shopId]))[0];

    /* 别家店的单：当作不存在。不能区分「没这单」与「不是你的单」 */
    if (!row) throw notFound('ORDER_NOT_FOUND', '订单不存在，或者不属于本店');

    const previousStatus = row.status;

    /* 已经在目标状态、或已经走到更后面：这次请求什么都不做。
       页面据此说「这一单已经推进过了」，而不是报错让人以为失败。 */
    const done = previousStatus === spec.to ||
      (action === 'accept' && previousStatus === 'ready');

    if (!done) {
      if (previousStatus === 'pending_payment') {
        throw conflict('ORDER_NOT_PAID', '这一单还没有支付成功，不能接单或出餐',
          { orderNo: row.no, status: previousStatus });
      }
      if (action === 'serve' && previousStatus === 'pending_acceptance') {
        throw conflict('ORDER_NOT_ACCEPTED', '这一单还没有接单，不能直接出餐',
          { orderNo: row.no, status: previousStatus });
      }
      if (previousStatus !== spec.from) {
        throw conflict('ORDER_STATE_CONFLICT',
          `订单当前状态是 ${previousStatus}，不能${spec.verb}`,
          { orderNo: row.no, status: previousStatus, action });
      }

      /* 条件更新：并发下只有一个请求能把行从旧状态推到新状态 */
      const moved = await tx.query(
        `update orders set status = $2
          where no = $1 and status = $3
          returning id`, [row.no, spec.to, spec.from]);

      if (moved[0]) {
        await tx.query(
          `insert into order_events
             (order_no, event, from_status, to_status, actor_type, actor_id, actor_name, shop_id)
           values ($1,$2,$3,$4,'merchant',$5,$6,$7)
           on conflict (order_no, event) do nothing`,
          [row.no, spec.event, spec.from, spec.to, sess.id, sess.name, sess.shopId]);

        /* 出餐的同一步开放一段任务：默认按「直送」开，骑手若选择送中转站，
           入站时再把这一段改成 relay 并生成二段。任务与出餐同一事务，
           不会出现「已出餐但没有任务可接」的空窗。 */
        if (action === 'serve') {
          await tx.query(
            `insert into delivery_tasks
               (order_no, segment, mode, status,
                origin_kind, origin_id, origin_name, dest_kind, dest_id, dest_name)
             values ($1, 1, 'direct', 'open', 'shop', $2, $3, 'student', $4, $5)
             on conflict (order_no, segment) do nothing`,
            [row.no, row.shop_id, row.shop_name, row.building_id, row.building_name]);
        }
      }
    }

    const fresh = (await tx.query(`select * from orders where no = $1`, [row.no]))[0];
    return {
      order: await buildOrderView(tx, fresh, 'merchant'),
      action,
      changed: !done && fresh.status === spec.to && previousStatus === spec.from,
      previousStatus
    };
  });
}

/* ---------------- 商家拒单与本地模拟全额退款 ----------------
 *
 * 拒单只发生在「已支付、待商家接单」：钱已经收了、餐还没做。
 * 所以拒单必须连带发起全额退款 —— 拒单事件与退款请求在同一个事务里落库，
 * 不会出现「订单已拒，但没有退款记录」。
 *
 * 三条不变量：
 *   1. 接单与拒单互斥：都走「where status = 'pending_acceptance'」的条件更新，
 *      并发下只有一个能改到行，另一个读到已推进的状态；
 *   2. 退款金额只认原成功流水（学生实际付了多少退多少），不用菜单标价重算，
 *      也不改写原收款记录；
 *   3. 一个订单最多一条退款（refunds.order_no 唯一）：重复拒单、丢响应重试、
 *      两人同时拒单都不会多退。
 *
 * 订单状态（rejected）与退款结果（processing / succeeded / failed）分开存：
 * 合并成一个值就必然出现「已拒单，但没人知道钱退没退」。
 */

export interface RejectInput {
  reason: string;
  /** 仅本地模拟渠道：让演示能稳定复现「明确失败」与「结果未知」 */
  simulate?: MockOutcome;
}

export interface RejectResult {
  order: OrderView;
  action: 'reject';
  /** true 只在「这一次真的把订单拒掉了」时为真 */
  changed: boolean;
  previousStatus: string;
  refund: RefundView | null;
  /** 结果未知的退款又查了一次原尝试（没有发起第二笔退款） */
  queried: boolean;
  /** 查了之后发现渠道从没受理，用原退款号补发了首次请求 */
  initiatedAfterQuery: boolean;
  /** 这次查询的结论是「渠道没收到」（仍留在处理中，不算已退） */
  notAccepted: boolean;
  /** 渠道证据不可用的代号；非空表示「待核实」，没有发起也没有判成功 */
  evidenceIssue: string | null;
}

/** 渠道给了结论之后落库：只动 refunds，不动原收款流水。
 *
 * 返回「证据问题」的代号（null 表示拿到了可信结论）：
 *   · not_accepted —— 可信台账里确实没有这一笔，属于正常状态，不是证据问题
 *   · unavailable  —— 台账读不出 / 记录不完整或对不上，业务必须留在处理中
 */
async function applyRefundResult(
  db: Db, orderNo: string, res: RefundResult
): Promise<string | null> {
  if (res.kind === 'not_accepted') return null;

  if (res.kind === 'unavailable') {
    /* 证据不可用：不改状态、不记成功，只留一个「待核实」标记给经办人 */
    await db.query(
      `update refunds set evidence_issue = $2, updated_at = now()
        where order_no = $1 and status = 'processing'`, [orderNo, res.reason]);
    return res.reason;
  }

  /* 拿到可信结论就把待核实标记清掉 */
  await db.query(
    `update refunds set evidence_issue = '', updated_at = now() where order_no = $1`, [orderNo]);

  if (res.kind === 'succeeded') {
    await db.query(
      `update refunds
          set status = 'succeeded', gateway_ref = $2,
              succeeded_at = now(),
              failure_code = null, failure_message = null, updated_at = now()
        where order_no = $1 and status = 'processing'`, [orderNo, res.gatewayRef]);
    return null;
  }
  if (res.kind === 'failed') {
    await db.query(
      `update refunds
          set status = 'failed', failure_code = $2, failure_message = $3, updated_at = now()
        where order_no = $1 and status = 'processing'`,
      [orderNo, res.code, res.message]);
    return null;
  }
  await db.query(
    `update refunds set gateway_ref = $2, updated_at = now()
      where order_no = $1 and status = 'processing'`, [orderNo, res.gatewayRef]);
  return null;
}

/** 把渠道实际收到过的退款请求次数补记到业务侧，便于两边对账（只增不减） */
async function noteChannelCalls(db: Db, orderNo: string, res: RefundResult) {
  const n = (res as any).channelCalls;
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return;
  await db.query(
    `update refunds set gateway_calls = greatest(gateway_calls, $2), updated_at = now()
      where order_no = $1`, [orderNo, Math.floor(n)]);
}

/**
 * 推进一条「处理中」的退款。
 *
 *   first  —— 这次拒单刚落下退款行，直接发起：refund(同一退款号)
 *   retry  —— 已有退款行但状态还是处理中：先 query(同一退款号)
 *              · 可信台账证明「从没受理」→ 用同一个退款号补发
 *              · 证据不可用（读不出 / 记录不完整 / 对不上）→ 什么都不做，留待核实
 *              · 有可信结论 → 落库，绝不二次发起
 *
 * 三种「查不到」必须分开：只有「可信台账里确实没有」才允许补发。
 */
async function driveRefund(
  db: Db, orderNo: string, refund: RefundView, mode: 'first' | 'retry',
  simulate: MockOutcome | undefined, gateway: RefundGateway
): Promise<{
  refund: RefundView | null; queried: boolean; initiatedAfterQuery: boolean;
  notAccepted: boolean; evidenceIssue: string | null;
}> {
  const intent: RefundIntent = {
    orderNo,
    amountCents: refund.amountCents,
    refundToken: refund.refundNo,
    originTxnNo: refund.originTxnNo,
    simulate
  };

  if (mode === 'first') {
    const res = await gateway.refund(intent);
    /* 渠道真的受理了才记一次「发起」：抛错或证据不可用都不算 */
    if (res.kind !== 'not_accepted' && res.kind !== 'unavailable' && !res.replayed) {
      await db.query(
        `update refunds set gateway_calls = gateway_calls + 1, updated_at = now()
          where order_no = $1`, [orderNo]);
    }
    await noteChannelCalls(db, orderNo, res);
    const issue = await applyRefundResult(db, orderNo, res);
    return {
      refund: await refundOf(db, orderNo), queried: false,
      initiatedAfterQuery: false, notAccepted: false, evidenceIssue: issue
    };
  }

  await db.query(
    `update refunds
        set gateway_queries = gateway_queries + 1,
            reused_count = reused_count + 1, updated_at = now()
      where order_no = $1`, [orderNo]);

  const seen = await gateway.queryRefund(intent);
  if (seen.kind === 'unavailable') {
    const issue = await applyRefundResult(db, orderNo, seen);
    return {
      refund: await refundOf(db, orderNo), queried: true,
      initiatedAfterQuery: false, notAccepted: false, evidenceIssue: issue
    };
  }
  if (seen.kind !== 'not_accepted') {
    await noteChannelCalls(db, orderNo, seen);
    const issue = await applyRefundResult(db, orderNo, seen);
    return {
      refund: await refundOf(db, orderNo), queried: true,
      initiatedAfterQuery: false, notAccepted: false, evidenceIssue: issue
    };
  }

  /* 可信台账证明渠道从没收到（发送前中断）：用原退款号补发 */
  const res = await gateway.refund(intent);
  if (res.kind !== 'not_accepted' && res.kind !== 'unavailable' && !res.replayed) {
    await db.query(
      `update refunds set gateway_calls = gateway_calls + 1, updated_at = now()
        where order_no = $1`, [orderNo]);
  }
  await noteChannelCalls(db, orderNo, res);
  const issue = await applyRefundResult(db, orderNo, res);
  return {
    refund: await refundOf(db, orderNo), queried: true,
    initiatedAfterQuery: true, notAccepted: true, evidenceIssue: issue
  };
}

export async function rejectOrder(
  db: Db, sess: MerchantSessionInfo, orderNo: string, input: RejectInput,
  gateway: RefundGateway = localMockRefundGateway
): Promise<RejectResult> {
  const reason = (input.reason || '').trim();
  if (!reason) throw bad('REJECT_REASON_REQUIRED', '拒单必须写原因');
  if (reason.length > 100) throw bad('BAD_REASON', '拒单原因最多 100 个字');

  /* 第一步：锁订单行，把「状态推进 + 拒单事件 + 退款请求」放进同一个事务 */
  const prep = await db.withTransaction(async (tx) => {
    const row = (await tx.query(
      `select * from orders where no = $1 and shop_id = $2 for update`,
      [orderNo, sess.shopId]))[0];

    /* 别家店的单当作不存在：不区分「没这单」与「不是你的单」 */
    if (!row) throw notFound('ORDER_NOT_FOUND', '订单不存在，或者不属于本店');

    const previousStatus = row.status;
    const existing = await refundOf(tx, row.no);

    /* 已经拒过：这是重试（丢响应 / 双击 / 并发落后者），不再碰订单，
       只把当前退款状况返回；若还在处理中，下面会去查原尝试而不是再退一次。 */
    if (previousStatus === 'rejected') {
      return { kind: 'already' as const, previousStatus, refund: existing, created: false };
    }

    if (previousStatus === 'pending_payment') {
      throw conflict('ORDER_NOT_PAID', '这一单还没有支付成功，不能拒单退款',
        { orderNo: row.no, status: previousStatus });
    }
    if (previousStatus !== 'pending_acceptance') {
      throw conflict('ORDER_NOT_REJECTABLE',
        `订单当前状态是 ${previousStatus}，只有「已支付 · 待商家接单」才能拒单`,
        { orderNo: row.no, status: previousStatus });
    }

    /* 退款金额的唯一来源：原成功支付流水 */
    const txn = (await tx.query(
      `select * from payment_transactions where order_no = $1`, [row.no]))[0];
    if (!txn) {
      throw conflict('ORDER_NOT_PAID', '这一单没有成功支付流水，不能拒单退款',
        { orderNo: row.no });
    }

    const moved = await tx.query(
      `update orders set status = 'rejected'
        where no = $1 and status = 'pending_acceptance'
        returning id`, [row.no]);

    if (!moved[0]) {
      /* 锁内不该发生；真发生了说明有别处绕过了条件更新，按冲突处理 */
      throw conflict('ORDER_STATE_CONFLICT', '订单状态已经变化，请刷新后重试',
        { orderNo: row.no });
    }

    await tx.query(
      `insert into order_events
         (order_no, event, from_status, to_status, actor_type, actor_id, actor_name, shop_id, reason)
       values ($1,'rejected','pending_acceptance','rejected','merchant',$2,$3,$4,$5)
       on conflict (order_no, event) do nothing`,
      [row.no, sess.id, sess.name, sess.shopId, reason]);

    /* 退款请求与拒单同一事务：这里只落「处理中」，钱的动作在事务外做 */
    const seq = (await tx.query(`select nextval('refund_seq')::int as n`))[0].n;
    const refundNo = `RF${beijingDate()}-${String(seq).padStart(4, '0')}`;
    const inserted = (await tx.query(
      `insert into refunds
         (refund_no, order_no, txn_id, amount_cents, status, gateway, requested_by, requested_name)
       values ($1,$2,$3,$4,'processing',$5,$6,$7)
       on conflict (order_no) do nothing
       returning *`,
      [refundNo, row.no, txn.id, Number(txn.amount_cents), gateway.name,
        sess.id, sess.name]))[0];

    /* 一定要带 origin_txn_no 回读：`insert ... returning *` 只回 refunds 那一行，
       没有关联的原支付流水号，把它当成完整视图会让后续渠道校验对不上账。 */
    const refundRow = (await tx.query(
      `${REFUND_SQL} where rf.order_no = $1`, [row.no]))[0];

    return {
      kind: 'created' as const, previousStatus,
      refund: toRefundView(refundRow), created: !!inserted
    };
  });

  /* 第二步：资金动作在事务外
   *
   *   这一次刚落下退款行 → first：发起退款（同一个退款号）
   *   已有退款行且仍在处理 → retry：先查；渠道说「没收到」才补发
   * 渠道抛错不静默：状态留在处理中，由下一次查询/重试收敛。 */
  let refund = prep.refund;
  let queried = false;
  let initiatedAfterQuery = false;
  let notAccepted = false;
  let evidenceIssue: string | null = null;

  if (refund && refund.status === 'processing') {
    const r = await driveRefund(
      db, orderNo, refund, prep.created ? 'first' : 'retry', input.simulate, gateway);
    refund = r.refund;
    queried = r.queried;
    initiatedAfterQuery = r.initiatedAfterQuery;
    notAccepted = r.notAccepted;
    evidenceIssue = r.evidenceIssue;
  }

  const fresh = (await db.query(`select * from orders where no = $1`, [orderNo]))[0];
  return {
    order: await buildOrderView(db, fresh, 'merchant'),
    action: 'reject',
    changed: prep.kind === 'created',
    previousStatus: prep.previousStatus,
    refund,
    queried,
    initiatedAfterQuery,
    notAccepted,
    evidenceIssue
  };
}

/**
 * 已有拒单单据的恢复入口：不改订单、不重写事件，只把那条退款往前推。
 * 用于「服务在发起渠道之前 / 之后中断」的两种情况：
 *   · 渠道从没收到 → 用原退款号补发
 *   · 渠道已受理 → 查回既有结论，不再发第二笔
 */
export async function retryRefund(
  db: Db, sess: MerchantSessionInfo, orderNo: string,
  gateway: RefundGateway = localMockRefundGateway
): Promise<{
  refund: RefundView; order: OrderView;
  queried: boolean; initiatedAfterQuery: boolean; evidenceIssue: string | null;
}> {
  const row = (await db.query(
    `select * from orders where no = $1 and shop_id = $2`, [orderNo, sess.shopId]))[0];
  if (!row) throw notFound('ORDER_NOT_FOUND', '订单不存在，或者不属于本店');
  if (row.status !== 'rejected') {
    throw conflict('ORDER_NOT_REJECTABLE', '这一单还没有拒单，没有可恢复的退款',
      { orderNo, status: row.status });
  }

  const before = await refundOf(db, orderNo);
  if (!before) {
    throw conflict('REFUND_NOT_FOUND', '这一单没有退款记录', { orderNo });
  }

  /* 已经有结论（成功/失败）就不再打渠道：重试不是重开 */
  if (before.status !== 'processing') {
    return {
      refund: before, order: await buildOrderView(db, row, 'merchant'),
      queried: false, initiatedAfterQuery: false, evidenceIssue: null
    };
  }

  const r = await driveRefund(db, orderNo, before, 'retry', undefined, gateway);
  return {
    refund: r.refund!, order: await buildOrderView(db, row, 'merchant'),
    queried: r.queried, initiatedAfterQuery: r.initiatedAfterQuery,
    evidenceIssue: r.evidenceIssue
  };
}

/* ---------------- 学生取消：未支付 / 已支付未接单 ----------------
 *
 * 两种订单都能由学生本人取消，钱的路数完全不同：
 *
 *   pending_payment（未支付）—— 还没有收过钱：
 *     · 没有发起过支付、或已有尝试都**明确失败**时才允许取消；
 *     · 有任何一条「确认中」的尝试（结果未知）时**不许抢先取消**：
 *       渠道可能已经扣款，这时取消订单等于把一笔在途的钱丢在半空，
 *       必须 409 提示先核对原尝试，订单保持可恢复；
 *     · 取消不产生任何资金记录：无收款流水、无退款行、无渠道调用，
 *       已有的失败尝试按「支付留痕」原样保留；
 *     · 取消后不能再支付（ORDER_NOT_PAYABLE）。
 *
 *   pending_acceptance（已支付、商家未接单）—— 走 #36 的全额退款流程。
 *
 * 共同的不变量：
 *   1. 取消与接单/支付互斥：先锁订单行，再用条件更新推进；
 *   2. 取消事件与（已支付时的）退款请求同一事务落库；
 *   3. 一单最多一条退款、一个取消事件（(order_no, event) 唯一）。
 */

export interface CancelInput {
  /** 给商家看的说明，可以没有 */
  reason?: string;
  /** 仅本地模拟渠道：让演示能稳定复现「明确失败」与「结果未知」 */
  simulate?: MockOutcome;
}

export interface CancelResult {
  order: OrderView;
  action: 'cancel';
  /** true 只在「这一次真的把订单取消了」时为真 */
  changed: boolean;
  previousStatus: string;
  /** 已支付取消才有：未支付取消一分钱没动，恒为 null */
  refund: RefundView | null;
  /** 结果未知的退款又查了一次原尝试（没有发起第二笔退款） */
  queried: boolean;
  /** 查了之后发现渠道从没受理，用原退款号补发了首次请求 */
  initiatedAfterQuery: boolean;
  /** 这次查询的结论是「渠道没收到」（仍留在处理中，不算已退） */
  notAccepted: boolean;
  /** 渠道证据不可用的代号；非空表示「待核实」，没有发起也没有判成功 */
  evidenceIssue: string | null;
}

export async function cancelOrder(
  db: Db, studentId: string, orderNo: string, input: CancelInput,
  gateway: RefundGateway = localMockRefundGateway
): Promise<CancelResult> {
  const reason = (input.reason || '').trim();
  if (reason.length > 100) throw bad('BAD_REASON', '取消说明最多 100 个字');

  /* 身份只来自会话推出的学生；请求体里的 studentId 一概不读 */
  const student = await requireStudent(db, studentId);

  /* 第一步：锁订单行，把「状态推进 + 取消事件 + 退款请求」放进同一个事务 */
  const prep = await db.withTransaction(async (tx) => {
    const row = (await tx.query(
      `select * from orders where no = $1 and student_id = $2 for update`,
      [orderNo, studentId]))[0];

    /* 别人的单当作不存在：不区分「没这单」与「不是你的单」 */
    if (!row) throw notFound('ORDER_NOT_FOUND', '订单不存在，或者不属于当前学生');

    const previousStatus = row.status;
    const existing = await refundOf(tx, row.no);

    /* 已经取消过：这是重试（丢响应 / 双击 / 重启后再点），不再碰订单。
       已支付的取消把当前退款状况返回（还在处理中就去查原尝试）；
       未支付的取消没有退款可查，直接幂等返回。 */
    if (previousStatus === 'cancelled') {
      return { kind: 'already' as const, previousStatus, refund: existing, created: false };
    }

    if (previousStatus === 'pending_payment') {
      /* 渠道可能已经扣款的在途尝试：不许抢先取消，提示先核对原尝试。
         订单一个字段都不动，保持可恢复 —— 核对出失败后可以再来取消。 */
      const pending = (await tx.query(
        `select id from payment_attempts
          where order_no = $1 and status = 'processing'
          order by id limit 1`, [row.no]))[0];
      if (pending) {
        throw conflict('PAYMENT_RESULT_UNKNOWN',
          '这笔支付还没有结果，先核对原支付尝试再取消',
          { orderNo: row.no, status: previousStatus });
      }

      /* 没发起过支付、或已有尝试都明确失败：允许取消。
         未支付取消不产生任何资金记录 —— 不查原流水、不建退款行。 */
      const moved = await tx.query(
        `update orders set status = 'cancelled'
          where no = $1 and status = 'pending_payment'
          returning id`, [row.no]);
      if (!moved[0]) {
        throw conflict('ORDER_STATE_CONFLICT', '订单状态已经变化，请刷新后重试',
          { orderNo: row.no });
      }

      await tx.query(
        `insert into order_events
           (order_no, event, from_status, to_status, actor_type, actor_id, actor_name, shop_id, reason)
         values ($1,'cancelled','pending_payment','cancelled','student',$2,$3,$4,$5)
         on conflict (order_no, event) do nothing`,
        [row.no, student.id, student.name, row.shop_id, reason]);

      return { kind: 'unpaid' as const, previousStatus, refund: null, created: true };
    }

    if (previousStatus !== 'pending_acceptance') {
      throw conflict('ORDER_NOT_CANCELLABLE',
        `订单当前状态是 ${previousStatus}，只有「待支付」或「已支付 · 待商家接单」才能取消`,
        { orderNo: row.no, status: previousStatus });
    }

    /* ---- 以下为 #36 的已支付取消：退款金额的唯一来源是原成功支付流水 ---- */
    const txn = (await tx.query(
      `select * from payment_transactions where order_no = $1`, [row.no]))[0];
    if (!txn) {
      throw conflict('ORDER_NOT_PAID', '这一单没有成功支付流水，不能取消退款',
        { orderNo: row.no });
    }

    const moved = await tx.query(
      `update orders set status = 'cancelled'
        where no = $1 and status = 'pending_acceptance'
        returning id`, [row.no]);

    if (!moved[0]) {
      /* 锁内不该发生；真发生了说明有别处绕过了条件更新，按冲突处理 */
      throw conflict('ORDER_STATE_CONFLICT', '订单状态已经变化，请刷新后重试',
        { orderNo: row.no });
    }

    await tx.query(
      `insert into order_events
         (order_no, event, from_status, to_status, actor_type, actor_id, actor_name, shop_id, reason)
       values ($1,'cancelled','pending_acceptance','cancelled','student',$2,$3,$4,$5)
       on conflict (order_no, event) do nothing`,
      [row.no, student.id, student.name, row.shop_id, reason]);

    /* 退款请求与取消同一事务：这里只落「处理中」，钱的动作在事务外做 */
    const seq = (await tx.query(`select nextval('refund_seq')::int as n`))[0].n;
    const refundNo = `RF${beijingDate()}-${String(seq).padStart(4, '0')}`;
    const inserted = (await tx.query(
      `insert into refunds
         (refund_no, order_no, txn_id, amount_cents, status, gateway, requested_by, requested_name)
       values ($1,$2,$3,$4,'processing',$5,$6,$7)
       on conflict (order_no) do nothing
       returning *`,
      [refundNo, row.no, txn.id, Number(txn.amount_cents), gateway.name,
        student.id, student.name]))[0];

    /* 一定要带 origin_txn_no 回读：`insert ... returning *` 只回 refunds 那一行 */
    const refundRow = (await tx.query(
      `${REFUND_SQL} where rf.order_no = $1`, [row.no]))[0];

    return {
      kind: 'paid' as const, previousStatus,
      refund: toRefundView(refundRow), created: !!inserted
    };
  });

  /* 第二步：资金动作在事务外（仅已支付取消；与 #28 同一条 driveRefund）
   *
   *   刚落下退款行        → first：发起退款（同一个退款号）
   *   已有退款行且仍处理中 → retry：先查；可信台账说「没收到」才补发
   * 渠道抛错或证据不可用都不静默：状态留在处理中，等下一次查询收敛。
   * 未支付取消没有退款，直接跳过。 */
  let refund = prep.refund;
  let queried = false;
  let initiatedAfterQuery = false;
  let notAccepted = false;
  let evidenceIssue: string | null = null;

  if (refund && refund.status === 'processing') {
    const r = await driveRefund(
      db, orderNo, refund, prep.created ? 'first' : 'retry', input.simulate, gateway);
    refund = r.refund;
    queried = r.queried;
    initiatedAfterQuery = r.initiatedAfterQuery;
    notAccepted = r.notAccepted;
    evidenceIssue = r.evidenceIssue;
  }

  const fresh = (await db.query(`select * from orders where no = $1`, [orderNo]))[0];
  return {
    order: await buildOrderView(db, fresh, 'student'),
    action: 'cancel',
    changed: prep.kind !== 'already',
    previousStatus: prep.previousStatus,
    refund,
    queried,
    initiatedAfterQuery,
    notAccepted,
    evidenceIssue
  };
}

/* ---------------- 已送达订单的少餐售后（部分退款） ----------------
 *
 * 与拒单全退是两条独立链路：这里的订单仍然是 delivered，不改履约状态、
 * 不动 delivery_tasks，因此骑手已完成的那一段应付一分不减。
 *
 * 钱的算法（全部基于下单快照，与现菜单无关）：
 *   1. 商品实付池 = subtotal_cents − discount_cents（包装费与配送费不退）
 *   2. 用最大余数法把池子分到各行：按 line_total_cents 占比取整，
 *      余下的分依次给小数部分最大的行；小数部分相同时行号小的优先
 *   3. 每行的份额再用同一个办法分到每一份：先取整，余下的分给编号小的份
 *   4. 一次申请消耗「最前面的若干份」，金额就是这几份的和
 * 于是「三份各 10 元、整单优惠 1 元」时：池 29 元 → 每份 967/967/966 分，
 * 分三次退分别得 9.67 / 9.67 / 9.66，合计恰好 29.00 元。
 *
 * 占用与并发：
 *   after_sales_units 以 (line_id, unit_index) 为主键，先插先得；
 *   同一订单的创建一律先锁订单行，再算可用份数 —— 两个人抢最后一份时，
 *   一个成功、另一个拿到 409，不存在「都成功、都退款」。
 *   驳回会删掉占用行（额度释放），退款失败不释放（钱没回来，仍需跟进）。
 */

export type AfterSalesStatus = 'pending' | 'rejected' | 'processing' | 'succeeded' | 'failed';

const AS_LABEL: Record<AfterSalesStatus, string> = {
  pending: '待商家审核',
  rejected: '已驳回',
  processing: '退款处理中',
  succeeded: '已退款',
  failed: '退款失败'
};

/** 最大余数法：结果的每一项都是整数，且合计恰好等于 total */
export function allocateCents(total: number, weights: number[]): number[] {
  const n = weights.length;
  if (!n) return [];
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum <= 0) {
    /* 没有权重（理论上级别不会发生）：均分，余数给前面的项 */
    const base = Math.floor(total / n);
    const out = new Array(n).fill(base);
    for (let i = 0; i < total - base * n; i++) out[i] += 1;
    return out;
  }
  const raw = weights.map(w => (total * w) / sum);
  const out = raw.map(v => Math.floor(v));
  let left = total - out.reduce((a, b) => a + b, 0);
  const order = raw
    .map((v, i) => ({ i, frac: v - Math.floor(v) }))
    .sort((a, b) => (b.frac - a.frac) || (a.i - b.i));
  for (let k = 0; left > 0; k++, left--) out[order[k % n].i] += 1;
  return out;
}

/** 把一行的份额分到每一份：先取整，余下的分给编号小的份 */
export function unitSplit(amount: number, qty: number): number[] {
  const base = Math.floor(amount / qty);
  const extra = amount - base * qty;
  return Array.from({ length: qty }, (_, i) => base + (i < extra ? 1 : 0));
}

export interface AfterSalesLineView {
  lineId: number;
  dishId: string;
  name: string;
  qty: number;
  unitPriceCents: number;
  lineTotalCents: number;
  /** 这一行分到的商品实付 */
  allocatedCents: number;
  /** 每一份各应退多少（编号 1 起的顺序） */
  unitAmounts: number[];
  refundedQty: number;
  occupiedQty: number;
  refundableQty: number;
  refundedCents: number;
  occupiedCents: number;
  refundableCents: number;
}

export interface AfterSalesSummary {
  orderNo: string;
  /** 商品实付 = 商品小计 − 整单优惠（包装费、配送费不含） */
  itemPaidCents: number;
  refundedCents: number;
  occupiedCents: number;
  remainingCents: number;
  lines: AfterSalesLineView[];
}

export interface AfterSalesItemView {
  lineId: number; dishId: string; name: string; qty: number;
  units: number[]; amountCents: number;
}

export interface AfterSalesRefundView {
  refundNo: string;
  status: 'processing' | 'succeeded' | 'failed';
  statusLabel: string;
  amountCents: number;
  gatewayRef: string | null;
  failureMessage: string | null;
  gatewayCalls: number;
  gatewayQueries: number;
  evidenceIssue: string;
  settled: boolean;
}

export interface AfterSalesRequestView {
  requestNo: string;
  orderNo: string;
  status: AfterSalesStatus;
  statusLabel: string;
  reason: string;
  amountCents: number;
  qtyTotal: number;
  createdAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  decidedName: string | null;
  items: AfterSalesItemView[];
  refund: AfterSalesRefundView | null;
}

export interface AfterSalesView {
  summary: AfterSalesSummary;
  requests: AfterSalesRequestView[];
}

const AS_REFUND_SQL = `
  select ar.*, pt.txn_no as origin_txn_no
    from after_sales_refunds ar join payment_transactions pt on pt.id = ar.txn_id`;

const toAsRefundView = (r: any): AfterSalesRefundView => ({
  refundNo: r.refund_no,
  status: r.status,
  statusLabel: r.status === 'succeeded' ? '已退款' : r.status === 'failed' ? '退款失败' : '退款处理中',
  amountCents: Number(r.amount_cents),
  gatewayRef: r.gateway_ref ?? null,
  failureMessage: r.failure_message ?? null,
  gatewayCalls: Number(r.gateway_calls ?? 0),
  gatewayQueries: Number(r.gateway_queries ?? 0),
  evidenceIssue: r.evidence_issue || '',
  settled: r.status === 'succeeded'
});

/** 一行明细的份额与单元金额，以及哪些单元已经被占用 */
async function afterSalesLines(db: Db | Tx, order: any): Promise<AfterSalesLineView[]> {
  const lines = await db.query(
    `select id, dish_id, name, qty, unit_price_cents, line_total_cents
       from order_items where order_id = $1 order by sort, id`, [order.id]);

  const pool = Math.max(0, Number(order.subtotal_cents) - Number(order.discount_cents));
  const alloc = allocateCents(pool, lines.map((l: any) => Number(l.line_total_cents)));

  const claims = await db.query(
    `select u.line_id, u.unit_index, r.status
       from after_sales_units u
       join after_sales_requests r on r.id = u.request_id
      where r.order_no = $1`, [order.no]);

  return lines.map((l: any, idx: number) => {
    const qty = Number(l.qty);
    const units = unitSplit(alloc[idx], qty);
    const mine = claims.filter((c: any) => Number(c.line_id) === Number(l.id));
    /* 已成功退款的那部分算「已退」，不再算占用；占用只包括还没退成的
       （待审核 / 处理中 / 退款失败——失败的钱没回来，额度不能放） */
    const occupied = mine.filter((c: any) =>
      c.status === 'pending' || c.status === 'processing' || c.status === 'failed');
    const refunded = mine.filter((c: any) => c.status === 'succeeded');
    const sumUnits = (rows: any[]) => rows.reduce(
      (a: number, c: any) => a + (units[Number(c.unit_index) - 1] || 0), 0);
    return {
      lineId: Number(l.id),
      dishId: l.dish_id,
      name: l.name,
      qty,
      unitPriceCents: Number(l.unit_price_cents),
      lineTotalCents: Number(l.line_total_cents),
      allocatedCents: alloc[idx],
      unitAmounts: units,
      refundedQty: refunded.length,
      occupiedQty: occupied.length,
      refundableQty: qty - refunded.length - occupied.length,
      refundedCents: sumUnits(refunded),
      occupiedCents: sumUnits(occupied),
      /* 可申请 = 这一行的商品实付 − 已退成 − 仍被占用（失败也占） */
      refundableCents: alloc[idx] - sumUnits(refunded) - sumUnits(occupied)
    };
  });
}

function summaryOf(order: any, lines: AfterSalesLineView[]): AfterSalesSummary {
  const itemPaidCents = lines.reduce((a, l) => a + l.allocatedCents, 0);
  const refundedCents = lines.reduce((a, l) => a + l.refundedCents, 0);
  const occupiedCents = lines.reduce((a, l) => a + l.occupiedCents, 0);
  return {
    orderNo: order.no,
    itemPaidCents,
    refundedCents,
    occupiedCents,
    remainingCents: itemPaidCents - refundedCents - occupiedCents,
    lines
  };
}

async function requestsOf(db: Db | Tx, orderNo: string): Promise<AfterSalesRequestView[]> {
  const rows = await db.query(
    `select * from after_sales_requests where order_no = $1 order by created_at, id`, [orderNo]);
  const out: AfterSalesRequestView[] = [];
  for (const r of rows) {
    const items = await db.query(
      `select line_id, dish_id, dish_name, qty, units, amount_cents
         from after_sales_items where request_id = $1 order by id`, [r.id]);
    const refund = (await db.query(`${AS_REFUND_SQL} where ar.request_id = $1`, [r.id]))[0];
    out.push({
      requestNo: r.request_no,
      orderNo: r.order_no,
      status: r.status,
      statusLabel: AS_LABEL[r.status as AfterSalesStatus],
      reason: r.reason,
      amountCents: Number(r.amount_cents),
      qtyTotal: Number(r.qty_total),
      createdAt: new Date(r.created_at).toISOString(),
      decidedAt: r.decided_at ? new Date(r.decided_at).toISOString() : null,
      decidedBy: r.decided_by || null,
      decidedName: r.decided_name || null,
      items: items.map((i: any) => ({
        lineId: Number(i.line_id), dishId: i.dish_id,
        name: i.dish_name, qty: Number(i.qty),
        units: Array.isArray(i.units) ? i.units.map(Number) : JSON.parse(i.units || '[]'),
        amountCents: Number(i.amount_cents)
      })),
      refund: refund ? toAsRefundView(refund) : null
    });
  }
  return out;
}

export interface AfterSalesInput {
  items: { lineId: number; qty: number }[];
  reason: string;
}

/** 学生提交售后申请。金额当场按下单快照算好并冻结。 */
export async function createAfterSales(
  db: Db, studentId: string, orderNo: string, input: AfterSalesInput
): Promise<AfterSalesView> {
  const reason = (input.reason || '').trim();
  if (!reason) throw bad('AFTER_SALES_REASON_REQUIRED', '请写一句售后原因');
  if (reason.length > 200) throw bad('BAD_REASON', '售后原因最多 200 个字');

  const wanted = new Map<number, number>();
  for (const it of input.items || []) {
    const lineId = Number(it?.lineId);
    const qty = Number(it?.qty);
    if (!Number.isInteger(lineId) || lineId <= 0) throw bad('BAD_PARAM', 'lineId 必须是正整数');
    if (!Number.isInteger(qty) || qty <= 0) throw bad('BAD_QTY', '数量必须是正整数');
    wanted.set(lineId, (wanted.get(lineId) || 0) + qty);
  }
  if (!wanted.size) throw bad('AFTER_SALES_EMPTY', '至少选择一件商品');

  const created = await db.withTransaction(async (tx) => {
    const order = (await tx.query(
      `select * from orders where no = $1 and student_id = $2 for update`,
      [orderNo, studentId]))[0];
    if (!order) throw notFound('ORDER_NOT_FOUND', '订单不存在，或者不属于当前学生');
    if (order.status !== 'delivered') {
      throw conflict('AFTER_SALES_NOT_DELIVERED', '只有已送达的订单可以申请少餐售后',
        { orderNo, status: order.status });
    }

    const lines = await afterSalesLines(tx, order);
    const chosen: { line: AfterSalesLineView; units: number[]; amount: number }[] = [];

    for (const [lineId, qty] of wanted) {
      const line = lines.find(l => l.lineId === lineId);
      if (!line) throw bad('AFTER_SALES_LINE_NOT_FOUND', '这三件商品里没有这一行', { lineId });

      const taken = await tx.query(
        `select u.unit_index from after_sales_units u
           join after_sales_requests r on r.id = u.request_id
          where u.line_id = $1 and r.status <> 'rejected'`, [lineId]);
      const takenSet = new Set(taken.map((t: any) => Number(t.unit_index)));
      const free: number[] = [];
      for (let i = 1; i <= line.qty; i++) if (!takenSet.has(i)) free.push(i);
      if (qty > free.length) {
        throw conflict('AFTER_SALES_QTY_TAKEN', '这一行的可退份数不够了',
          { lineId, want: qty, available: free.length });
      }
      const units = free.slice(0, qty);
      const amount = units.reduce((a, u) => a + line.unitAmounts[u - 1], 0);
      chosen.push({ line, units, amount });
    }

    const amountCents = chosen.reduce((a, c) => a + c.amount, 0);
    if (amountCents <= 0) throw conflict('AFTER_SALES_ZERO_AMOUNT', '这几份分摊到的商品实付为 0');

    const seq = (await tx.query(`select nextval('after_sales_seq')::int as n`))[0].n;
    const requestNo = `AS${beijingDate()}-${String(seq).padStart(4, '0')}`;
    const qtyTotal = chosen.reduce((a, c) => a + c.units.length, 0);

    const row = (await tx.query(
      `insert into after_sales_requests
         (request_no, order_no, student_id, shop_id, status, reason, amount_cents, qty_total)
       values ($1,$2,$3,$4,'pending',$5,$6,$7) returning *`,
      [requestNo, order.no, studentId, order.shop_id, reason, amountCents, qtyTotal]))[0];

    for (const c of chosen) {
      await tx.query(
        `insert into after_sales_items
           (request_id, line_id, dish_id, dish_name, qty, units, amount_cents)
         values ($1,$2,$3,$4,$5,$6,$7)`,
        [row.id, c.line.lineId, c.line.dishId, c.line.name, c.units.length,
          JSON.stringify(c.units), c.amount]);
      for (const u of c.units) {
        await tx.query(
          `insert into after_sales_units (line_id, unit_index, request_id)
           values ($1,$2,$3)`, [c.line.lineId, u, row.id]);
      }
    }

    return { orderId: row.id, orderNo: order.no };
  });

  return afterSalesForStudent(db, studentId, orderNo);
}

/** 学生看自己的售后：摘要 + 全部申请 */
export async function afterSalesForStudent(
  db: Db, studentId: string, orderNo: string
): Promise<AfterSalesView> {
  /* 授权先于写入：不属于这个学生的单，连校正都不做，直接 404 */
  const order = (await db.query(
    `select * from orders where no = $1 and student_id = $2`, [orderNo, studentId]))[0];
  if (!order) throw notFound('ORDER_NOT_FOUND', '订单不存在，或者不属于当前学生');
  await healAfterSalesState(db, { orderNo });
  const lines = await afterSalesLines(db, order);
  return {
    summary: summaryOf(order, lines),
    requests: await requestsOf(db, orderNo)
  };
}

/** 本店看某一单的售后（别家店 404） */
export async function merchantAfterSales(
  db: Db, sess: MerchantSessionInfo, orderNo: string
): Promise<AfterSalesView> {
  const order = (await db.query(
    `select * from orders where no = $1 and shop_id = $2`, [orderNo, sess.shopId]))[0];
  if (!order) throw notFound('ORDER_NOT_FOUND', '订单不存在，或者不属于本店');
  await healAfterSalesState(db, { orderNo, shopId: sess.shopId });
  const lines = await afterSalesLines(db, order);
  return { summary: summaryOf(order, lines), requests: await requestsOf(db, orderNo) };
}

/** 本店待处理与处理中的售后（接单台用） */
export async function merchantAfterSalesInbox(db: Db, sess: MerchantSessionInfo) {
  /* 列表的校正范围就是这家店 —— 别家店的旧记录不允许被这里的任何一次访问改到 */
  await healAfterSalesState(db, { shopId: sess.shopId });
  const rows = await db.query(
    `select * from after_sales_requests
      where shop_id = $1
        and status in ('pending','processing','succeeded','failed','rejected')
      order by created_at desc limit 50`, [sess.shopId]);
  const out = [];
  for (const r of rows) {
    const order = (await db.query(`select * from orders where no = $1`, [r.order_no]))[0];
    const all = await requestsOf(db, r.order_no);
    out.push({
      request: all.find(x => x.requestNo === r.request_no)!,
      order: {
        no: order.no,
        status: order.status,
        statusLabel: publicStatusLabel(order.status),
        buildingName: order.building_name,
        totalCents: Number(order.total_cents),
        createdAt: new Date(order.created_at).toISOString()
      }
    });
  }
  return { shop: { id: sess.shopId, name: sess.shopName }, items: out };
}

/** 渠道结论落到部分退款上（不碰订单状态、不碰其它退款） */
/* 仅测试用：在「写退款结果」与「写申请状态」之间注入一次故障，
   用来证明这两步在同一个事务里，不会出现「退款成功、申请还处理中」。 */
export type AfterSalesWriteStage = 'refund' | 'request';
let afterSalesWriteHook: ((stage: AfterSalesWriteStage) => void) | null = null;
export function setAfterSalesWriteHook(fn: ((stage: AfterSalesWriteStage) => void) | null) {
  afterSalesWriteHook = fn;
}

/** 渠道结论落到部分退款上：退款行与申请状态在同一个事务里改 */
async function applyAsRefundResult(db: Db, requestId: number, res: RefundResult): Promise<string | null> {
  if (res.kind === 'not_accepted') return null;

  if (res.kind === 'unavailable') {
    await db.query(
      `update after_sales_refunds set evidence_issue = $2, updated_at = now()
        where request_id = $1 and status = 'processing'`, [requestId, res.reason]);
    return res.reason;
  }

  await db.withTransaction(async (tx) => {
    await tx.query(
      `update after_sales_refunds set evidence_issue = '', updated_at = now() where request_id = $1`,
      [requestId]);

    if (res.kind === 'succeeded') {
      await tx.query(
        `update after_sales_refunds
            set status = 'succeeded', gateway_ref = $2,
                succeeded_at = now(),
                failure_code = null, failure_message = null, updated_at = now()
          where request_id = $1 and status = 'processing'`, [requestId, res.gatewayRef]);
      afterSalesWriteHook?.('refund');
      await tx.query(
        `update after_sales_requests set status = 'succeeded', updated_at = now()
          where id = $1 and status = 'processing'`, [requestId]);
      afterSalesWriteHook?.('request');
      return;
    }

    if (res.kind === 'failed') {
      await tx.query(
        `update after_sales_refunds
            set status = 'failed', failure_code = $2, failure_message = $3, updated_at = now()
          where request_id = $1 and status = 'processing'`,
        [requestId, res.code, res.message]);
      afterSalesWriteHook?.('refund');
      await tx.query(
        `update after_sales_requests set status = 'failed', updated_at = now()
          where id = $1 and status = 'processing'`, [requestId]);
      afterSalesWriteHook?.('request');
      return;
    }

    await tx.query(
      `update after_sales_refunds set gateway_ref = $2, updated_at = now()
        where request_id = $1 and status = 'processing'`, [requestId, res.gatewayRef]);
  });
  return null;
}

/**
 * 修复「退款已成功/失败、申请还停在处理中」的分歧记录。
 *
 * 这是**写操作**，必须与调用方已通过授权的那一次读取同域：
 *   · 学生看自己的单 → 只能修这一张单（orderNo）
 *   · 商家看本店的单 → 只能修这一张单（orderNo，且已确认属于本店）
 *   · 商家看售后列表 → 只能修本店的单（shopId）
 *   · 审批重试 → 只能修本店这一条申请（requestNo + shopId）
 *
 * 因此这里**不接受「什么都不传」**：没有明确范围时一行都不改。
 * 否则一个越权请求在返回 404 之前就把别人家的数据修正了 —— 状态看起来没差，
 * 但更新时间与渠道计数会被改，属于越权写入。
 */
export async function healAfterSalesState(
  db: Db, scope: { orderNo?: string; shopId?: string; requestNo?: string }
): Promise<number> {
  const { orderNo, shopId, requestNo } = scope || {};
  const where: string[] = [
    `ar.request_id = r.id`,
    `r.status = 'processing'`,
    `ar.status in ('succeeded','failed')`
  ];
  const params: any[] = [];

  if (orderNo) { params.push(orderNo); where.push(`r.order_no = $${params.length}`); }
  if (shopId) {
    params.push(shopId);
    where.push(`exists (select 1 from orders o where o.no = r.order_no and o.shop_id = $${params.length})`);
  }
  if (requestNo) { params.push(requestNo); where.push(`r.request_no = $${params.length}`); }

  /* 没有任何限定条件就什么都不做：修复必须落在已授权的范围内 */
  if (!orderNo && !shopId && !requestNo) return 0;

  const rows = await db.withTransaction(async (tx) => tx.query(
    `update after_sales_requests r
        set status = ar.status, updated_at = now()
       from after_sales_refunds ar
      where ${where.join(' and ')}
     returning r.id`, params));
  return rows.length;
}

async function noteAsChannelCalls(db: Db, requestId: number, res: RefundResult) {
  const n = (res as any).channelCalls;
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return;
  await db.query(
    `update after_sales_refunds set gateway_calls = greatest(gateway_calls, $2), updated_at = now()
      where request_id = $1`, [requestId, Math.floor(n)]);
}

/** 推进一笔部分退款：首次直发；重复则先查，只有可信台账说「没收到」才补发 */
async function driveAsRefund(
  db: Db, requestId: number, mode: 'first' | 'retry',
  simulate: MockOutcome | undefined, gateway: RefundGateway
): Promise<{ refund: AfterSalesRefundView | null; evidenceIssue: string | null }> {
  const row = (await db.query(`${AS_REFUND_SQL} where ar.request_id = $1`, [requestId]))[0];
  if (!row || row.status !== 'processing') {
    return { refund: row ? toAsRefundView(row) : null, evidenceIssue: null };
  }

  const intent: RefundIntent = {
    orderNo: row.order_no,
    amountCents: Number(row.amount_cents),
    refundToken: row.refund_no,
    originTxnNo: row.origin_txn_no,
    simulate
  };

  const record = async (res: RefundResult, counted: boolean) => {
    if (counted && res.kind !== 'not_accepted' && res.kind !== 'unavailable' && !res.replayed) {
      await db.query(
        `update after_sales_refunds set gateway_calls = gateway_calls + 1, updated_at = now()
          where request_id = $1`, [requestId]);
    }
    await noteAsChannelCalls(db, requestId, res);
    const issue = await applyAsRefundResult(db, requestId, res);
    return {
      refund: toAsRefundView((await db.query(`${AS_REFUND_SQL} where ar.request_id = $1`, [requestId]))[0]),
      evidenceIssue: issue
    };
  };

  if (mode === 'first') {
    return record(await gateway.refund(intent), true);
  }

  await db.query(
    `update after_sales_refunds
        set gateway_queries = gateway_queries + 1, reused_count = reused_count + 1, updated_at = now()
      where request_id = $1`, [requestId]);

  const seen = await gateway.queryRefund(intent);
  if (seen.kind === 'unavailable') {
    const issue = await applyAsRefundResult(db, requestId, seen);
    return {
      refund: toAsRefundView((await db.query(`${AS_REFUND_SQL} where ar.request_id = $1`, [requestId]))[0]),
      evidenceIssue: issue
    };
  }
  if (seen.kind !== 'not_accepted') {
    await noteAsChannelCalls(db, requestId, seen);
    const issue = await applyAsRefundResult(db, requestId, seen);
    return {
      refund: toAsRefundView((await db.query(`${AS_REFUND_SQL} where ar.request_id = $1`, [requestId]))[0]),
      evidenceIssue: issue
    };
  }
  return record(await gateway.refund(intent), true);
}

export interface AfterSalesDecisionResult {
  request: AfterSalesRequestView;
  changed: boolean;
  evidenceIssue: string | null;
}

/** 商家同意或驳回。同意后立即发起部分退款；重复请求幂等，不会退第二笔。 */
export async function decideAfterSales(
  db: Db, sess: MerchantSessionInfo, requestNo: string,
  decision: 'approve' | 'reject', gateway: RefundGateway = localMockRefundGateway
): Promise<AfterSalesDecisionResult> {
  const prep = await db.withTransaction(async (tx) => {
    /* 旧的「退款成功、申请还处理中」记录先按退款行对齐，再决定这次该做什么 */
    await tx.query(
      `update after_sales_requests r
          set status = ar.status, updated_at = now()
         from after_sales_refunds ar
        where ar.request_id = r.id and r.request_no = $1
          and r.status = 'processing' and ar.status in ('succeeded','failed')
          and exists (select 1 from orders o where o.no = r.order_no and o.shop_id = $2)`,
      [requestNo, sess.shopId]);

    const row = (await tx.query(
      `select r.* from after_sales_requests r
         join orders o on o.no = r.order_no
        where r.request_no = $1 and o.shop_id = $2
        for update of r`, [requestNo, sess.shopId]))[0];
    if (!row) throw notFound('AFTER_SALES_NOT_FOUND', '售后申请不存在，或者不属于本店');

    if (decision === 'reject') {
      if (row.status === 'rejected') {
        return { id: row.id, orderNo: row.order_no, changed: false, action: 'reject' as const };
      }
      if (row.status !== 'pending') {
        throw conflict('AFTER_SALES_NOT_PENDING', '这一笔售后已经处理过，不能驳回',
          { status: row.status });
      }
      await tx.query(
        `update after_sales_requests
            set status = 'rejected', decided_by = $2, decided_name = $3, decided_at = now(), updated_at = now()
          where id = $1`, [row.id, sess.id, sess.name]);
      /* 驳回即释放占用 */
      await tx.query(`delete from after_sales_units where request_id = $1`, [row.id]);
      return { id: row.id, orderNo: row.order_no, changed: true, action: 'reject' as const };
    }

    if (row.status === 'pending') {
      const txn = (await tx.query(
        `select * from payment_transactions where order_no = $1`, [row.order_no]))[0];
      if (!txn) throw conflict('ORDER_NOT_PAID', '这一单没有成功支付流水，无法退款', { orderNo: row.order_no });

      await tx.query(
        `update after_sales_requests
            set status = 'processing', decided_by = $2, decided_name = $3, decided_at = now(), updated_at = now()
          where id = $1`, [row.id, sess.id, sess.name]);

      const seq = (await tx.query(`select nextval('after_sales_refund_seq')::int as n`))[0].n;
      const refundNo = `ASR${beijingDate()}-${String(seq).padStart(4, '0')}`;
      await tx.query(
        `insert into after_sales_refunds
           (refund_no, request_id, order_no, txn_id, amount_cents, status, gateway)
         values ($1,$2,$3,$4,$5,'processing',$6)
         on conflict (request_id) do nothing`,
        [refundNo, row.id, row.order_no, txn.id, Number(row.amount_cents), gateway.name]);
      return { id: row.id, orderNo: row.order_no, changed: true, action: 'approve' as const };
    }

    if (row.status === 'rejected') {
      throw conflict('AFTER_SALES_NOT_PENDING', '这一笔售后已经驳回，不能再同意',
        { status: row.status });
    }

    /* 已经同意过：只把当前退款状态读回去；仍是处理中就走查询（不再发一笔） */
    return { id: row.id, orderNo: row.order_no, changed: false, action: 'approve' as const };
  });

  let evidenceIssue: string | null = null;
  if (prep.action === 'approve') {
    const current = (await db.query(
      `select status from after_sales_refunds where request_id = $1`, [prep.id]))[0];
    if (current && current.status === 'processing') {
      const r = await driveAsRefund(db, prep.id, prep.changed ? 'first' : 'retry', undefined, gateway);
      evidenceIssue = r.evidenceIssue;
    }
  }

  const all = await requestsOf(db, prep.orderNo);
  return {
    request: all.find(x => x.requestNo === requestNo)!,
    changed: prep.changed,
    evidenceIssue
  };
}

/* ---------------- 演示数据操作（仅供验收，不含权限体系） ---------------- */

export async function setShopStatus(db: Db, shopId: string, status: string): Promise<{ id: string; status: ShopStatus }> {
  if (!['open', 'paused', 'closed'].includes(status)) {
    throw bad('BAD_STATUS', `营业状态只能是 open / paused / closed，收到 ${status}`);
  }
  const rows = await db.query(
    `update shops set status = $2 where id = $1 returning id, status`, [shopId, status]);
  if (!rows[0]) throw notFound('SHOP_NOT_FOUND', `没有这家店：${shopId}`);
  return { id: rows[0].id, status: rows[0].status };
}

export async function setDishPrice(db: Db, dishId: string, priceCents: number): Promise<Dish & { shopId: string }> {
  if (!Number.isInteger(priceCents) || priceCents <= 0) {
    throw bad('BAD_PARAM', `价格必须是正整数分，收到 ${priceCents}`);
  }
  const rows = await db.query(
    `update dishes set price_cents = $2 where id = $1
      returning id, shop_id, name, category, spec, price_cents, sold_out, stock`,
    [dishId, priceCents]);
  const d = rows[0];
  if (!d) throw notFound('DISH_NOT_FOUND', `没有这道菜：${dishId}`);
  return {
    id: d.id, shopId: d.shop_id, name: d.name, category: d.category, spec: d.spec,
    priceCents: Number(d.price_cents), soldOut: !!d.sold_out, stock: Number(d.stock)
  };
}

export async function setDishSoldOut(db: Db, dishId: string, soldOut: boolean): Promise<Dish & { shopId: string }> {
  const rows = await db.query(
    `update dishes set sold_out = $2 where id = $1
      returning id, shop_id, name, category, spec, price_cents, sold_out, stock`,
    [dishId, !!soldOut]);
  const d = rows[0];
  if (!d) throw notFound('DISH_NOT_FOUND', `没有这道菜：${dishId}`);
  return {
    id: d.id, shopId: d.shop_id, name: d.name, category: d.category, spec: d.spec,
    priceCents: Number(d.price_cents), soldOut: !!d.sold_out, stock: Number(d.stock)
  };
}

export async function demoOverview(db: Db): Promise<unknown> {
  const rows = await db.query(
    `select s.id as site_id, s.name as site_name,
            b.id as building_id, b.name as building_name, b.short_name,
            sh.id as shop_id, sh.name as shop_name, sh.status,
            sb.delivery_fee_cents, sb.eta_minutes,
            (select count(*) from dishes d where d.shop_id = sh.id)::int as dish_count
       from sites s
       join buildings b on b.site_id = s.id
       left join shop_buildings sb on sb.building_id = b.id
       left join shops sh on sh.id = sb.shop_id
      order by s.name, b.sort, sh.name`);

  const dishes = await db.query(
    `select d.id, d.shop_id, d.name, d.price_cents, d.sold_out, d.stock
       from dishes d order by d.shop_id, d.sort`);

  return {
    rows: rows.map(r => ({
      siteId: r.site_id, siteName: r.site_name,
      buildingId: r.building_id, buildingName: r.building_name,
      shopId: r.shop_id, shopName: r.shop_name, status: r.status,
      deliveryFeeCents: r.delivery_fee_cents == null ? null : Number(r.delivery_fee_cents),
      etaMinutes: r.eta_minutes == null ? null : Number(r.eta_minutes),
      dishCount: Number(r.dish_count ?? 0)
    })),
    dishes: dishes.map(d => ({
      id: d.id, shopId: d.shop_id, name: d.name,
      priceCents: Number(d.price_cents), soldOut: !!d.sold_out, stock: Number(d.stock)
    }))
  };
}
