/* 查询层：所有「按楼栋取门店 / 取菜单」的 SQL 都在这里。
 *
 * 归属校验放在这一层而不是路由层，因为路由只负责取参数，
 * 而「这个楼栋属不属于这个校区」「这家店送不送这栋楼」是数据问题。
 */
import type { Db } from './db.ts';
import { bad, conflict, notFound } from './errors.ts';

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
    const reach = await db.query(
      `select b.id, b.name, b.short_name, b.site_id, sb.delivery_fee_cents, sb.eta_minutes
         from shop_buildings sb join buildings b on b.id = sb.building_id
        where sb.shop_id = $1 order by b.sort`, [shopId]);
    throw conflict('NOT_DELIVERABLE',
      `「${s.name}」不配送到「${building.name}」`,
      {
        shopId: s.id, shopName: s.name, siteId,
        buildingId, buildingName: building.name,
        deliverableBuildings: reach.map(r => ({
          id: r.id, name: r.name, shortName: r.short_name,
          deliveryFeeCents: Number(r.delivery_fee_cents), etaMinutes: Number(r.eta_minutes)
        }))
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
