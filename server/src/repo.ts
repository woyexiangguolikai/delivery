/* 查询层：所有「按楼栋取门店 / 取菜单」的 SQL 都在这里。
 *
 * 归属校验放在这一层而不是路由层，因为路由只负责取参数，
 * 而「这个楼栋属不属于这个校区」「这家店送不送这栋楼」是数据问题。
 */
import { randomBytes } from 'node:crypto';
import type { Db, Tx } from './db.ts';
import { ApiError, bad, conflict, notFound } from './errors.ts';
import {
  localMockGateway, type ChargeIntent, type ChargeResult, type MockOutcome, type PaymentGateway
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
  event: 'accepted' | 'served';
  fromStatus: string;
  toStatus: string;
  actorType: 'merchant';
  actorId: string;
  actorName: string;
  at: string;
}

export interface OrderView {
  no: string;
  status: string;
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

function toOrderView(row: any, items: any[], events: any[] = []): OrderView {
  return {
    no: row.no,
    status: row.status,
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
    `select event, from_status, to_status, actor_type, actor_id, actor_name, created_at
       from order_events where order_no = $1 order by created_at, id`, [orderNo]);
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
      return { order: toOrderView(row, await itemsOf(tx, row.id)), idempotent: true };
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
    return { order: toOrderView(row, await itemsOf(tx, orderId)), idempotent: false };
  });
}

/** 只按「这个学生」查，别人的订单一律当作不存在（不泄露有没有这个号） */
export async function getOrder(db: Db, studentId: string, no: string): Promise<OrderView> {
  const rows = await db.query(
    `select * from orders where no = $1 and student_id = $2`, [no, studentId]);
  if (!rows[0]) throw notFound('ORDER_NOT_FOUND', '订单不存在，或者不属于当前学生');
  return toOrderView(rows[0], await itemsOf(db, rows[0].id), await eventsOf(db, no));
}

export async function listOrders(db: Db, studentId: string): Promise<OrderView[]> {
  const rows = await db.query(
    `select * from orders where student_id = $1 order by created_at desc, id desc limit 20`,
    [studentId]);
  const out: OrderView[] = [];
  for (const r of rows) out.push(toOrderView(r, await itemsOf(db, r.id), await eventsOf(db, r.no)));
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
}

/** 钱已经收下的全部状态：从这里再发起支付，一律回「已支付」，不会产生新流水 */
export const SETTLED_STATUSES = ['pending_acceptance', 'preparing', 'ready', 'paid'];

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

  return {
    orderNo: order.no,
    orderStatus: order.status,
    amountCents: Number(order.total_cents),
    attempts: attempts.map(toAttemptView),
    transaction: txns[0] ? toTxnView(txns[0]) : null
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
    order: toOrderView(row, await itemsOf(db, orderId)),
    payment: await paymentsOf(db, studentId, row.no),
    outcome,
    reused
  };
}

/** 渠道给了结论之后统一落库：失败只改尝试，成功走事务 */
async function applyChargeResult(
  db: Db, studentId: string, order: any, attempt: any, res: ChargeResult
): Promise<PayResult> {
  if (res.kind === 'failed') {
    await db.query(
      `update payment_attempts
          set status = 'failed', failure_code = $2, failure_message = $3, updated_at = now()
        where id = $1`, [attempt.id, res.code, res.message]);
    return resultOf(db, studentId, order.id, 'failed');
  }

  if (res.kind === 'pending') {
    await db.query(
      `update payment_attempts set gateway_ref = $2, updated_at = now() where id = $1`,
      [attempt.id, res.gatewayRef]);
    return resultOf(db, studentId, order.id, 'pending');
  }

  /* 成功：流水 + 订单推进 + 尝试标记，同一个事务 */
  const paid = await db.withTransaction(async (tx) => {
    const seq = await tx.query(`select nextval('payment_txn_seq')::int as n`);
    const inserted = await tx.query(
      `insert into payment_transactions (txn_no, order_no, student_id, amount_cents, attempt_id, gateway)
       values ($1, $2, $3, $4, $5, $6)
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
            where id = $1`, [attempt.id]);
      }
      return winner;
    }

    await tx.query(
      `update orders set status = 'pending_acceptance'
        where no = $1 and status = 'pending_payment'`, [order.no]);
    await tx.query(
      `update payment_attempts
          set status = 'succeeded', gateway_ref = $2, updated_at = now()
        where id = $1`, [attempt.id, res.gatewayRef]);
    return inserted[0];
  });

  const ownsTxn = paid && Number(paid.attempt_id) === Number(attempt.id);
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
  gateway: PaymentGateway = localMockGateway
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
    return settleExisting(db, studentId, order, prep.attempt, intent, gateway);
  }

  /* 走到这里才是真正「这一次扣款」，且整个订单同时只有这一条尝试会进来 */
  await db.query(
    `update payment_attempts set gateway_calls = gateway_calls + 1 where id = $1`,
    [prep.attempt.id]);
  const res = await gateway.charge(intent);
  return applyChargeResult(db, studentId, order, prep.attempt, res);
}

/** 本 token 已有尝试：已出结果就返回；还在确认中就是「查询原支付」 */
async function settleExisting(
  db: Db, studentId: string, order: any, attempt: any, intent: ChargeIntent, gateway: PaymentGateway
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
  return applyChargeResult(db, studentId, order, attempt, res);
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

/** 接单台上的三个阶段。顺序即页面上分段的顺序。 */
export const QUEUE_STATUSES = ['pending_acceptance', 'preparing', 'ready'] as const;
export type QueueStatus = typeof QUEUE_STATUSES[number];

export interface MerchantQueue {
  shop: { id: string; name: string };
  staff: { id: string; name: string; role: string };
  buckets: Record<QueueStatus, OrderView[]>;
  counts: Record<QueueStatus, number>;
}

/** 本店队列：只按会话推出的 shop_id 过滤，未支付 / 已取消的单不会出现 */
export async function merchantQueue(db: Db, sess: MerchantSessionInfo): Promise<MerchantQueue> {
  const rows = await db.query(
    `select * from orders
      where shop_id = $1 and status in ('pending_acceptance', 'preparing', 'ready')
      order by created_at, id`, [sess.shopId]);

  const buckets = {
    pending_acceptance: [] as OrderView[],
    preparing: [] as OrderView[],
    ready: [] as OrderView[]
  };

  for (const row of rows) {
    const view = toOrderView(
      row, await itemsOf(db, row.id), await eventsOf(db, row.no));
    (buckets as any)[row.status].push(view);
  }

  return {
    shop: { id: sess.shopId, name: sess.shopName },
    staff: { id: sess.id, name: sess.name, role: sess.role },
    buckets,
    counts: {
      pending_acceptance: buckets.pending_acceptance.length,
      preparing: buckets.preparing.length,
      ready: buckets.ready.length
    }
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
      }
    }

    const fresh = (await tx.query(`select * from orders where no = $1`, [row.no]))[0];
    return {
      order: toOrderView(fresh, await itemsOf(tx, fresh.id), await eventsOf(tx, fresh.no)),
      action,
      changed: !done && fresh.status === spec.to && previousStatus === spec.from,
      previousStatus
    };
  });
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
