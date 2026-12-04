/* 集成测试：从一个空数据库开始，跑迁移 → 导入演示数据 → 起 HTTP 服务 → 逐个校验接口。
 *
 * 不依赖本机已有的 data/pg：每次都在系统临时目录里新建一份 PGlite，
 * 跑完删掉。所以「结果可重复」不靠手工清库，靠测试自己隔离。
 *
 *   npm test
 *
 * 任何一条不过，进程退出码为 1。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import { openDb } from '../src/db.ts';
import { migrate } from '../src/migrate.ts';
import { seed } from '../src/seed.ts';
import { createApp } from '../src/app.ts';
import { resolveMode } from '../src/mode.ts';
import type { Db } from '../src/db.ts';
import type { ShopCard } from '../src/repo.ts';

const CHECKS: { name: string; ok: boolean; detail?: string }[] = [];

function check(name: string, cond: boolean, detail = ''): boolean {
  CHECKS.push({ name, ok: !!cond, detail: cond ? '' : detail });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : '  ← ' + detail}`);
  return !!cond;
}

function eq(name: string, want: unknown, got: unknown): boolean {
  const ok = JSON.stringify(want) === JSON.stringify(got);
  check(name, ok, `预期 ${JSON.stringify(want)} / 实际 ${JSON.stringify(got)}`);
  return ok;
}

/* ---------------- 起环境 ---------------- */

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-issue6-'));
const db = await openDb({ dataDir: tmpDir });

const mig1 = await migrate(db);
const s1 = await seed(db);
const mig2 = await migrate(db);   // 再跑一次，验证幂等

/* 三个模式各起一个实例，共用同一份数据库。
   这样「默认模式没写进去」这类结论才是真的对同一份数据说的。 */
const MODE_DEFAULT = resolveMode({ nodeEnv: 'development', demoOps: '' });
const MODE_DEMO = resolveMode({ nodeEnv: 'development', demoOps: '1' });
const MODE_PROD = resolveMode({ nodeEnv: 'production', demoOps: '1' });

function listen(app: ReturnType<typeof createApp>) {
  const s = app.listen(0, '127.0.0.1');
  return s;
}
async function baseOf(s: ReturnType<typeof listen>) {
  await new Promise<void>(r => s.once('listening', () => r()));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

/* 一～八节沿用 #6 的验收口径，跑在本机演示模式下（原来的 59 项原样保留） */
const server = listen(createApp(db, {
  demoEnabled: MODE_DEMO.demoEnabled, isProd: MODE_DEMO.isProd, serveStatic: true
}));
const BASE = await baseOf(server);

const serverDefault = listen(createApp(db, {
  demoEnabled: MODE_DEFAULT.demoEnabled, isProd: MODE_DEFAULT.isProd, serveStatic: true
}));
const BASE_DEFAULT = await baseOf(serverDefault);

/* 生产模式 + 误把演示开关打开：isProd 为真，demoEnabled 也照传 true，
   要验证的就是「服务端仍然关掉」 */
const serverProd = listen(createApp(db, {
  demoEnabled: true, isProd: true, serveStatic: true, allowLoopbackOrigin: false
}));
const BASE_PROD = await baseOf(serverProd);

type Res<T> = { status: number; body: T };

async function get<T = any>(p: string): Promise<Res<T>> {
  const r = await fetch(BASE + p);
  return { status: r.status, body: (await r.json()) as T };
}
async function post<T = any>(p: string, payload: unknown): Promise<Res<T>> {
  const r = await fetch(BASE + p, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
  });
  return { status: r.status, body: (await r.json()) as T };
}

/* 指定 base 的同名辅助，用于另外两个模式 */
async function getAt<T = any>(base: string, p: string, headers: Record<string, string> = {}): Promise<Res<T>> {
  const r = await fetch(base + p, { headers });
  const text = await r.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* 非 JSON 就保留原文 */ }
  return { status: r.status, body };
}
async function postAt<T = any>(base: string, p: string, payload: unknown, headers: Record<string, string> = {}): Promise<Res<T>> {
  const r = await fetch(base + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(payload)
  });
  const text = await r.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* 非 JSON 就保留原文 */ }
  return { status: r.status, body };
}
async function headersAt(base: string, p: string, headers: Record<string, string>) {
  const r = await fetch(base + p, { headers });
  return r.headers;
}

try {
  /* ---------------- 一、迁移与演示数据 ---------------- */

  console.log('\n一、从空数据库迁移 + 导入演示数据');
  eq('1.1 首次迁移执行 2 个文件', 2, mig1.applied.length);
  eq('1.2 再次迁移全部跳过（幂等）', { applied: 0, skipped: 2 }, { applied: mig2.applied.length, skipped: mig2.skipped.length });
  eq('1.3 演示数据 2 份', 2, s1.length);

  const health = await get('/api/health');
  check('1.4 健康检查可用', health.status === 200 && health.body.ok === true);
  check('1.5 驱动为 PGlite（本地）', health.body.driver === 'pglite', String(health.body.driver));

  const counts = (await db.query(`
    select (select count(*) from sites)::int s, (select count(*) from buildings)::int b,
           (select count(*) from shops)::int sh, (select count(*) from shop_buildings)::int sb,
           (select count(*) from dishes)::int d`))[0];
  eq('1.6 校区 2 / 楼栋 6 / 门店 8 / 配送关系 13 / 菜品 18',
    { s: 2, b: 6, sh: 8, sb: 13, d: 18 },
    { s: counts.s, b: counts.b, sh: counts.sh, sb: counts.sb, d: counts.d });

  const sevens = await db.query(`select id, site_id from buildings where name = '7 号楼' order by site_id`);
  eq('1.7 两个校区各有一栋「7 号楼」', 2, sevens.length);
  eq('1.8 两栋 7 号楼是不同 id', ['xh-b7', 'yg-b7'], sevens.map(r => r.id));
  const sevensPerSite = await db.query(`select site_id, count(*)::int c from buildings where name='7 号楼' group by site_id`);
  check('1.9 同一校区内「7 号楼」唯一', sevensPerSite.every(r => r.c === 1));

  /* #10 起 002 迁移把包装费与优惠落成数据 */
  const pack = await db.query(`select count(*)::int c from shops where packing_fee_cents is null`);
  eq('1.10 每家门店都有包装费', 0, pack[0].c);
  const promo = await db.query(`select count(*)::int c from promotions`);
  const promoActive = await db.query(`select count(*)::int c from promotions where active`);
  eq('1.11 优惠规则 5 条（其中 1 条停用）', { all: 5, active: 4 }, { all: promo[0].c, active: promoActive[0].c });

  /* ---------------- 二、按楼栋查询门店 ---------------- */

  console.log('\n二、按楼栋查询门店');
  const xh = await get(`/api/shops?siteId=xh&buildingId=xh-b7`);
  eq('2.1 星湖 7 号楼 HTTP 200', 200, xh.status);
  eq('2.2 星湖 7 号楼可送 3 家', 3, xh.body.deliverableCount);
  eq('2.3 星湖 7 号楼暂停 1 家', ['xh-zhou'], xh.body.closedShops.map((s: ShopCard) => s.id));
  const xhIds: string[] = xh.body.openShops.map((s: ShopCard) => s.id);
  eq('2.4 星湖 7 号楼可送门店', ['xh-nai', 'xh-mai', 'xh-xiang'], xhIds);

  const yg = await get(`/api/shops?siteId=yg&buildingId=yg-b7`);
  const ygIds: string[] = yg.body.openShops.map((s: ShopCard) => s.id);
  eq('2.5 云谷 7 号楼可送 3 家', 3, yg.body.deliverableCount);
  eq('2.6 云谷 7 号楼可送门店', ['yg-jian', 'yg-kafei', 'yg-mixian'], ygIds);
  check('2.7 两校 7 号楼门店集合无交集', xhIds.every(id => !ygIds.includes(id)));
  check('2.8 星湖结果里的门店都属星湖', xh.body.openShops.every((s: ShopCard) => s.id.startsWith('xh-')));

  /* ---------------- 三、归属校验 ---------------- */

  console.log('\n三、跨校混用必须被服务端拦住');
  const mix1 = await get(`/api/shops?siteId=xh&buildingId=yg-b7`);
  eq('3.1 星湖校区 + 云谷楼栋 → 409', 409, mix1.status);
  eq('3.2 错误码 BUILDING_SITE_MISMATCH', 'BUILDING_SITE_MISMATCH', mix1.body.error.code);
  check('3.3 没有返回任何门店数据', !mix1.body.openShops);

  const mix2 = await get(`/api/shops/yg-mixian?siteId=xh&buildingId=xh-b7`);
  eq('3.4 星湖楼栋 + 云谷门店 → 409', 409, mix2.status);
  eq('3.5 错误码 SHOP_SITE_MISMATCH', 'SHOP_SITE_MISMATCH', mix2.body.error.code);

  const mix3 = await get(`/api/shops/xh-xiang?siteId=xh&buildingId=yg-b7`);
  eq('3.6 云谷楼栋 + 星湖门店 → 409（先拦楼栋）', 'BUILDING_SITE_MISMATCH', mix3.body.error.code);

  const noParam = await get(`/api/shops?siteId=xh`);
  eq('3.7 缺 buildingId → 400', 400, noParam.status);
  eq('3.8 错误码 MISSING_PARAM', 'MISSING_PARAM', noParam.body.error.code);

  const missShop = await get(`/api/shops/nope?siteId=xh&buildingId=xh-b7`);
  eq('3.9 未知门店 → 404 SHOP_NOT_FOUND', 'SHOP_NOT_FOUND', missShop.body.error.code);

  /* ---------------- 四、免配送费 vs 不可送 ---------------- */

  console.log('\n四、同一家店：一处免配送费，另一处不可送');
  const free = await get(`/api/shops/xh-xiang?siteId=xh&buildingId=xh-b7`);
  eq('4.1 湘里小炒 @ 7 号楼 HTTP 200', 200, free.status);
  eq('4.2 配送费 0 分', 0, free.body.delivery.deliveryFeeCents);
  eq('4.3 标记为免配送费', true, free.body.delivery.freeDelivery);
  eq('4.4 预计 15 分钟', 15, free.body.delivery.etaMinutes);

  const paid = await get(`/api/shops/xh-xiang?siteId=xh&buildingId=xh-b3`);
  eq('4.5 同一店 @ 3 号楼配送 2 元', 200, paid.body.delivery.deliveryFeeCents);
  eq('4.6 同一店 @ 3 号楼不是免配送费', false, paid.body.delivery.freeDelivery);

  const nowhere = await get(`/api/shops/xh-xiang?siteId=xh&buildingId=xh-b11`);
  eq('4.7 同一店 @ 11 号楼 → 409', 409, nowhere.status);
  eq('4.8 错误码 NOT_DELIVERABLE', 'NOT_DELIVERABLE', nowhere.body.error.code);
  eq('4.9 明确区分：0 元是可送，409 是不可送',
    ['xh-b3', 'xh-b7'], nowhere.body.error.details.deliverableBuildings.map((b: any) => b.id).sort());

  /* ---------------- 五、首页与店内数字一致 ---------------- */

  console.log('\n五、首页卡片与门店页的三个数字必须一致');
  for (const card of xh.body.openShops as ShopCard[]) {
    const detail = await get(`/api/shops/${card.id}?siteId=xh&buildingId=xh-b7`);
    const same = card.minOrderCents === detail.body.shop.minOrderCents
      && card.deliveryFeeCents === detail.body.shop.deliveryFeeCents
      && card.etaMinutes === detail.body.shop.etaMinutes;
    eq(`5.x ${card.name} 起送/配送/时效一致`,
      [card.minOrderCents, card.deliveryFeeCents, card.etaMinutes],
      [detail.body.shop.minOrderCents, detail.body.shop.deliveryFeeCents, detail.body.shop.etaMinutes]);
    check(`5.x ${card.name} 三项全等`, same);
  }

  const menu = await get(`/api/shops/xh-xiang?siteId=xh&buildingId=xh-b7`);
  eq('5.1 湘里小炒 3 道菜', 3, menu.body.dishes.length);
  eq('5.2 小炒黄牛肉 26.00', 2600, menu.body.dishes[0].priceCents);
  eq('5.3 辣椒炒肉标记售罄', true, menu.body.dishes.find((d: any) => d.id === 'xh-xiang-jut').soldOut);

  /* ---------------- 六、暂停营业 ---------------- */

  console.log('\n六、商家暂停营业：可送店数与店内状态同步');
  const before = (await get(`/api/shops?siteId=xh&buildingId=xh-b7`)).body.deliverableCount;
  const paused = await post(`/api/demo/shops/xh-mai/status`, { status: 'paused' });
  eq('6.1 暂停接口返回 paused', 'paused', paused.body.status);

  const after = await get(`/api/shops?siteId=xh&buildingId=xh-b7`);
  eq('6.2 可送店数 3 → 2', before - 1, after.body.deliverableCount);
  check('6.3 麦香面馆从可送列表移除', !after.body.openShops.some((s: ShopCard) => s.id === 'xh-mai'));
  eq('6.4 麦香面馆出现在「暂不可接单」', ['xh-mai'], after.body.closedShops.filter((s: ShopCard) => s.id === 'xh-mai').map((s: ShopCard) => s.id));

  const pausedDetail = await get(`/api/shops/xh-mai?siteId=xh&buildingId=xh-b7`);
  eq('6.5 店内状态同步为 paused', 'paused', pausedDetail.body.shop.status);
  check('6.6 暂停后菜单仍可读（只是不能下单）', pausedDetail.body.dishes.length > 0);

  await post(`/api/demo/shops/xh-mai/status`, { status: 'open' });
  const restored = await get(`/api/shops?siteId=xh&buildingId=xh-b7`);
  eq('6.7 恢复营业后回到 3 家', 3, restored.body.deliverableCount);

  const badStatus = await post(`/api/demo/shops/xh-mai/status`, { status: 'sleeping' });
  eq('6.8 非法营业状态 → 400', 400, badStatus.status);

  /* ---------------- 七、改价 ---------------- */

  console.log('\n七、改数据库里的菜价，查询结果跟着变');
  const p0 = (await get(`/api/shops/xh-xiang?siteId=xh&buildingId=xh-b7`)).body.dishes[0];
  eq('7.1 改价前 26.00', 2600, p0.priceCents);

  const changed = await post(`/api/demo/dishes/xh-xiang-beef/price`, { priceCents: 2800 });
  eq('7.2 改价接口返回 28.00', 2800, changed.body.priceCents);

  const p1 = (await get(`/api/shops/xh-xiang?siteId=xh&buildingId=xh-b7`)).body.dishes[0];
  eq('7.3 重新查询拿到 28.00', 2800, p1.priceCents);

  const badPrice = await post(`/api/demo/dishes/xh-xiang-beef/price`, { priceCents: -100 });
  eq('7.4 负价格被拒 → 400', 400, badPrice.status);

  await post(`/api/demo/dishes/xh-xiang-beef/price`, { priceCents: 2600 });
  eq('7.5 已复原为 26.00', 2600, (await get(`/api/shops/xh-xiang?siteId=xh&buildingId=xh-b7`)).body.dishes[0].priceCents);

  /* ---------------- 八、库级保险 ---------------- */

  console.log('\n八、数据库自身也拦住跨校配送关系');
  let triggerBlocked = false;
  let sqlState = '';
  try {
    await db.query(
      `insert into shop_buildings (shop_id, building_id, delivery_fee_cents, eta_minutes)
       values ('xh-xiang', 'yg-b9', 100, 20)`);
  } catch (e: any) {
    triggerBlocked = true;
    sqlState = String(e.code || '');
  }
  check('8.1 跨校 shop_buildings 插入被拒', triggerBlocked);
  eq('8.2 SQLSTATE 23514（CHECK 约束）', '23514', sqlState);

  /* ================= Issue #8：模式隔离 ================= */

  const priceOf = async () =>
    Number((await db.query(`select price_cents from dishes where id = 'xh-xiang-beef'`))[0].price_cents);
  const statusOf = async (id: string) =>
    String((await db.query(`select status from shops where id = $1`, [id]))[0].status);

  /* ---------------- 九、模式判定 ---------------- */

  console.log('\n九、模式判定的唯一规则');
  eq('9.1 什么都不设 → 演示能力关闭',
    { demoEnabled: false, reason: 'not-requested' },
    { demoEnabled: MODE_DEFAULT.demoEnabled, reason: MODE_DEFAULT.reason });
  eq('9.2 DEMO_OPS=1 → 显式开启',
    { demoEnabled: true, reason: 'explicit' },
    { demoEnabled: MODE_DEMO.demoEnabled, reason: MODE_DEMO.reason });
  eq('9.3 生产模式 + DEMO_OPS=1 → 仍然关闭',
    { demoEnabled: false, reason: 'production' },
    { demoEnabled: MODE_PROD.demoEnabled, reason: MODE_PROD.reason });
  eq('9.4 生产模式未开开关 → 关闭',
    { demoEnabled: false, isProd: true },
    { demoEnabled: resolveMode({ nodeEnv: 'production', demoOps: '' }).demoEnabled, isProd: MODE_PROD.isProd });

  /* ---------------- 十、默认模式 ---------------- */

  console.log('\n十、默认模式：公开查询可用，演示入口关闭且写不进去');
  const dShops = await getAt(BASE_DEFAULT, '/api/shops?siteId=xh&buildingId=xh-b7');
  eq('10.1 默认模式仍能查门店', 200, dShops.status);
  eq('10.2 门店数与演示模式一致', 3, dShops.body.deliverableCount);

  const dMenu = await getAt(BASE_DEFAULT, '/api/shops/xh-xiang?siteId=xh&buildingId=xh-b7');
  eq('10.3 默认模式仍能查菜单', 200, dMenu.status);
  eq('10.4 菜单价格正常返回', 2600, dMenu.body.dishes[0].priceCents);

  const dHealth = await getAt(BASE_DEFAULT, '/api/health');
  eq('10.5 健康检查自报演示能力关闭', false, dHealth.body.mode.demoEnabled);

  const dOverview = await getAt(BASE_DEFAULT, '/api/demo/overview');
  eq('10.6 演示总览 → 403', 403, dOverview.status);
  eq('10.7 错误码 DEMO_DISABLED', 'DEMO_DISABLED', dOverview.body.error.code);

  const dStatus = await postAt(BASE_DEFAULT, '/api/demo/shops/xh-mai/status', { status: 'paused' });
  eq('10.8 暂停营业接口 → 403', 403, dStatus.status);
  eq('10.9 错误码 DEMO_DISABLED', 'DEMO_DISABLED', dStatus.body.error.code);

  const dPrice = await postAt(BASE_DEFAULT, '/api/demo/dishes/xh-xiang-beef/price', { priceCents: 9900 });
  eq('10.10 改价接口 → 403', 403, dPrice.status);
  eq('10.11 错误码 DEMO_DISABLED', 'DEMO_DISABLED', dPrice.body.error.code);

  eq('10.12 库里的价格没被改动', 2600, await priceOf());
  eq('10.13 库里的营业状态没被改动', 'open', await statusOf('xh-mai'));

  const dConsole = await getAt(BASE_DEFAULT, '/console.html');
  eq('10.14 演示控制台不对外提供 → 404', 404, dConsole.status);
  check('10.15 返回的是说明文字而不是页面',
    typeof dConsole.body === 'string' && !dConsole.body.includes('<!DOCTYPE'), typeof dConsole.body);

  const dHome = await getAt(BASE_DEFAULT, '/');
  eq('10.16 学生首页照常可访问', 200, dHome.status);

  const dQuote = await postAt(BASE_DEFAULT, '/api/quote', {
    siteId: 'xh', buildingId: 'xh-b7', shopId: 'xh-xiang',
    items: [{ dishId: 'xh-xiang-beef', qty: 1 }]
  });
  eq('10.17 默认模式下报价接口可用（只读，不属于演示能力）', 200, dQuote.status);

  /* ---------------- 十一、生产模式误开演示开关 ---------------- */

  console.log('\n十一、生产模式即使误设 DEMO_OPS=1 也必须关闭');
  const pHealth = await getAt(BASE_PROD, '/api/health');
  eq('11.1 自报生产模式', true, pHealth.body.mode.prod);
  eq('11.2 演示能力仍为关闭', false, pHealth.body.mode.demoEnabled);
  eq('11.3 原因是生产模式', 'production', pHealth.body.mode.reason);

  eq('11.4 演示总览 → 403', 403, (await getAt(BASE_PROD, '/api/demo/overview')).status);
  eq('11.5 暂停营业 → 403',
    403, (await postAt(BASE_PROD, '/api/demo/shops/xh-mai/status', { status: 'paused' })).status);
  eq('11.6 改价 → 403',
    403, (await postAt(BASE_PROD, '/api/demo/dishes/xh-xiang-beef/price', { priceCents: 9900 })).status);

  eq('11.7 库里的价格仍是 2600', 2600, await priceOf());
  eq('11.8 库里的营业状态仍是 open', 'open', await statusOf('xh-mai'));
  eq('11.9 演示控制台不对外提供 → 404', 404, (await getAt(BASE_PROD, '/console.html')).status);
  eq('11.10 公开查询仍然正常', 200, (await getAt(BASE_PROD, '/api/shops?siteId=xh&buildingId=xh-b7')).status);

  /* ---------------- 十二、本机演示模式 ---------------- */

  console.log('\n十二、显式开启本机演示模式后，写接口可用');
  const demoHealth = await get('/api/health');
  eq('12.1 自报演示能力开启', true, demoHealth.body.mode.demoEnabled);

  eq('12.2 演示总览可用', 200, (await get('/api/demo/overview')).status);
  eq('12.3 演示控制台可访问', 200, (await getAt(BASE, '/console.html')).status);

  const priceBefore = await get(`/api/shops/xh-xiang?siteId=xh&buildingId=xh-b7`);
  const priceRes = await post(`/api/demo/dishes/xh-xiang-beef/price`, { priceCents: 2900 });
  eq('12.4 改价接口返回 29.00', 2900, priceRes.body.priceCents);

  const afterChange = await get(`/api/shops/xh-xiang?siteId=xh&buildingId=xh-b7`);
  eq('12.5 公开查询读到新价', 2900, afterChange.body.dishes[0].priceCents);
  check('12.6 改价前是 26.00', priceBefore.body.dishes[0].priceCents === 2600);

  await post(`/api/demo/shops/xh-mai/status`, { status: 'paused' });
  eq('12.7 暂停营业生效', 2, (await get(`/api/shops?siteId=xh&buildingId=xh-b7`)).body.deliverableCount);
  await post(`/api/demo/shops/xh-mai/status`, { status: 'open' });
  eq('12.8 恢复营业生效', 3, (await get(`/api/shops?siteId=xh&buildingId=xh-b7`)).body.deliverableCount);

  await post(`/api/demo/dishes/xh-xiang-beef/price`, { priceCents: 2600 });
  eq('12.9 已复原 26.00', 2600, await priceOf());

  /* ---------------- 十三、跨域来源 ---------------- */

  console.log('\n十三、跨域来源只放行本机与白名单');
  const loop = await headersAt(BASE_DEFAULT, '/api/sites', { Origin: 'http://127.0.0.1:4321' });
  eq('13.1 127.0.0.1 任意端口被回写', 'http://127.0.0.1:4321', loop.get('access-control-allow-origin'));

  const local = await headersAt(BASE_DEFAULT, '/api/sites', { Origin: 'http://localhost:4321' });
  eq('13.2 localhost 任意端口被回写', 'http://localhost:4321', local.get('access-control-allow-origin'));

  const evil = await headersAt(BASE_DEFAULT, '/api/sites', { Origin: 'https://evil.example' });
  eq('13.3 外站来源不回写', null, evil.get('access-control-allow-origin'));
  eq('13.4 但仍然 Vary: Origin', 'Origin', evil.get('vary'));

  const prodLoop = await headersAt(BASE_PROD, '/api/sites', { Origin: 'http://127.0.0.1:4321' });
  eq('13.5 生产模式不放行回环来源', null, prodLoop.get('access-control-allow-origin'));

  const preOk = await fetch(BASE_DEFAULT + '/api/sites', {
    method: 'OPTIONS', headers: { Origin: 'http://127.0.0.1:4321', 'Access-Control-Request-Method': 'GET' }
  });
  eq('13.6 允许来源的预检 → 204', 204, preOk.status);

  const preBad = await fetch(BASE_DEFAULT + '/api/sites', {
    method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'GET' }
  });
  eq('13.7 外站预检 → 403', 403, preBad.status);
  eq('13.8 预检错误码 ORIGIN_NOT_ALLOWED', 'ORIGIN_NOT_ALLOWED',
    ((await preBad.json()) as any).error.code);

  /* 生产模式可以显式写白名单，写进去的才放行 */
  const whitelistServer = listen(createApp(db, {
    demoEnabled: false, isProd: true, serveStatic: false, corsOrigins: ['https://ops.example']
  }));
  const BASE_WHITE = await baseOf(whitelistServer);
  eq('13.9 生产模式显式白名单被放行', 'https://ops.example',
    (await headersAt(BASE_WHITE, '/api/sites', { Origin: 'https://ops.example' })).get('access-control-allow-origin'));
  eq('13.10 白名单之外的仍然不放行', null,
    (await headersAt(BASE_WHITE, '/api/sites', { Origin: 'https://other.example' })).get('access-control-allow-origin'));

  /* ---------------- 十四、错误响应 ---------------- */

  console.log('\n十四、对外错误只说人话，数据库细节留在日志');
  const unknownApi = await getAt(BASE_DEFAULT, '/api/nope');
  eq('14.1 未知接口 → 404 NOT_FOUND', { s: 404, c: 'NOT_FOUND' },
    { s: unknownApi.status, c: unknownApi.body.error.code });

  const badJson = await fetch(BASE_DEFAULT + '/api/demo/dishes/x1/price', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{oops'
  });
  eq('14.2 非法 JSON → 400 BAD_JSON', 400, badJson.status);
  eq('14.3 错误码 BAD_JSON', 'BAD_JSON', ((await badJson.json()) as any).error.code);

  /* 造一个「数据库炸了」的实例：只换 db，别的都一样 */
  const boom = new Error('relation "sites" does not exist');
  (boom as any).code = '42P01';
  const brokenDb = {
    driver: 'pglite' as const,
    query: async () => { throw boom; },
    exec: async () => { throw boom; },
    withTransaction: async () => { throw boom; },
    serverVersion: async () => { throw boom; },
    close: async () => {}
  } as unknown as Db;
  const brokenServer = listen(createApp(brokenDb, { demoEnabled: false, isProd: false, serveStatic: false }));
  const BASE_BROKEN = await baseOf(brokenServer);

  const logged: string[] = [];
  const origError = console.error;
  console.error = (...args: any[]) => { logged.push(args.map(String).join(' ')); };
  let boomRes: { status: number; body: any } = { status: 0, body: null };
  try {
    boomRes = await getAt(BASE_BROKEN, '/api/sites');
  } finally {
    console.error = origError;
  }

  eq('14.4 数据库异常 → 500', 500, boomRes!.status);
  eq('14.5 稳定错误码 INTERNAL', 'INTERNAL', boomRes!.body.error.code);
  check('14.6 带 requestId 便于对日志', typeof boomRes!.body.error.requestId === 'string'
    && boomRes!.body.error.requestId.length === 8, String(boomRes!.body.error.requestId));
  const bodyText = JSON.stringify(boomRes!.body);
  check('14.7 响应体不含表名与 SQL 原文',
    !/relation|sites|does not exist|42P01/i.test(bodyText), bodyText);
  check('14.8 响应体给的是用户能看懂的一句话',
    boomRes!.body.error.message === '服务暂时不可用，请稍后重试', boomRes!.body.error.message);
  check('14.9 数据库细节写进了服务端日志',
    logged.some(l => l.includes('42P01') || l.includes('relation "sites"')),
    logged.join(' | ').slice(0, 200));

  /* ================= Issue #10：购物车报价 ================= */

  const quoteOf = (body: unknown) => postAt(BASE_DEFAULT, '/api/quote', body);
  const q1 = await quoteOf({
    siteId: 'xh', buildingId: 'xh-b7', shopId: 'xh-xiang',
    items: [{ dishId: 'xh-xiang-beef', qty: 1 }]
  });

  console.log('\n十五、报价金额与规则可追溯');
  eq('15.1 报价成功', 200, q1.status);
  const Q1 = q1.body.quote;
  eq('15.2 商品小计 26.00', 2600, Q1.amounts.subtotalCents);
  eq('15.3 包装费 2.00（门店配置）', 200, Q1.amounts.packingCents);
  eq('15.4 7 号楼免配送费', 0, Q1.amounts.deliveryCents);
  eq('15.5 优惠 3.00（校区券满 25 减 3）', 300, Q1.amounts.discountCents);
  eq('15.6 合计 = 26 + 2 + 0 − 3', 2500, Q1.amounts.totalCents);
  eq('15.7 合计等于四项相加', Q1.amounts.subtotalCents + Q1.amounts.packingCents
    + Q1.amounts.deliveryCents - Q1.amounts.discountCents, Q1.amounts.totalCents);
  eq('15.8 免配送费被单独标出来', true, Q1.delivery.freeDelivery);
  eq('15.9 明细单价取数据库当前值', 2600, Q1.items[0].unitPriceCents);
  eq('15.10 明细行小计 = 单价 × 数量', 2600, Q1.items[0].lineTotalCents);
  check('15.11 rules 写清了算法', Array.isArray(Q1.rules) && Q1.rules.length === 6, String(Q1.rules && Q1.rules.length));
  check('15.12 rules 里能读到包装费与起送价的口径',
    Q1.rules.some((r: string) => r.includes('包装费')) &&
    Q1.rules.some((r: string) => r.includes('起送')),
    Q1.rules.join(' | '));

  const q2 = await quoteOf({
    siteId: 'xh', buildingId: 'xh-b7', shopId: 'xh-xiang',
    items: [{ dishId: 'xh-xiang-beef', qty: 2 }]
  });
  eq('15.13 两份时门店券胜出（减 5）', 500, q2.body.quote.amounts.discountCents);
  eq('15.14 两份合计 52 + 2 + 0 − 5', 4900, q2.body.quote.amounts.totalCents);
  const cands = q2.body.quote.discount.candidates as any[];
  eq('15.15 未被选中的规则写明原因',
    { applied: 'p-xiang-30-5', superseded: 'p-xh-2500-3' },
    {
      applied: cands.find(c => c.applied)?.id,
      superseded: cands.find(c => c.reason === 'superseded')?.id
    });
  check('15.16 未达门槛的规则也给出原因',
    cands.every(c => c.reason === 'applied' || c.reason === 'threshold-not-met' || c.reason === 'superseded'));
  eq('15.17 停用的活动不参与报价', 0, cands.filter(c => c.id === 'p-old-9999').length);

  /* 客户端自己写的单价与合计一律不看 */
  const forged = await postAt(BASE_DEFAULT, '/api/quote', {
    siteId: 'xh', buildingId: 'xh-b7', shopId: 'xh-xiang',
    items: [{ dishId: 'xh-xiang-beef', qty: 1, priceCents: 1, lineTotalCents: 1 }],
    subtotalCents: 1, totalCents: 1, discountCents: 9900
  });
  eq('15.18 伪造单价不影响结果', 2600, forged.body.quote.items[0].unitPriceCents);
  eq('15.19 伪造合计不影响结果', 2500, forged.body.quote.amounts.totalCents);

  console.log('\n十六、换楼与不可送');
  const q3 = await quoteOf({
    siteId: 'xh', buildingId: 'xh-b3', shopId: 'xh-xiang',
    items: [{ dishId: 'xh-xiang-beef', qty: 1 }]
  });
  eq('16.1 3 号楼配送费 2.00', 200, q3.body.quote.amounts.deliveryCents);
  eq('16.2 3 号楼合计 26 + 2 + 2 − 3', 2700, q3.body.quote.amounts.totalCents);
  eq('16.3 3 号楼不是免配送费', false, q3.body.quote.delivery.freeDelivery);

  const q4 = await quoteOf({
    siteId: 'xh', buildingId: 'xh-b11', shopId: 'xh-xiang',
    items: [{ dishId: 'xh-xiang-beef', qty: 1 }]
  });
  eq('16.4 11 号楼不可送 → 409', 409, q4.status);
  eq('16.5 错误码 NOT_DELIVERABLE', 'NOT_DELIVERABLE', q4.body.error.code);
  eq('16.6 报错里列出它实际送的楼',
    ['xh-b3', 'xh-b7'], q4.body.error.details.deliverableBuildings.map((b: any) => b.id).sort());

  const q5 = await quoteOf({
    siteId: 'xh', buildingId: 'yg-b7', shopId: 'xh-xiang',
    items: [{ dishId: 'xh-xiang-beef', qty: 1 }]
  });
  eq('16.7 混用两校楼栋 → BUILDING_SITE_MISMATCH', 'BUILDING_SITE_MISMATCH', q5.body.error.code);

  const q6 = await quoteOf({
    siteId: 'xh', buildingId: 'xh-b7', shopId: 'yg-mixian',
    items: [{ dishId: 'yg-mixian-suan', qty: 1 }]
  });
  eq('16.8 混用两校门店 → SHOP_SITE_MISMATCH', 'SHOP_SITE_MISMATCH', q6.body.error.code);

  console.log('\n十七、售罄、暂停、起送、跨店与库存');
  const qSold = await quoteOf({
    siteId: 'xh', buildingId: 'xh-b7', shopId: 'xh-xiang',
    items: [{ dishId: 'xh-xiang-jut', qty: 1 }]
  });
  eq('17.1 售罄菜 → 409 DISH_SOLD_OUT', 'DISH_SOLD_OUT', qSold.body.error.code);
  eq('17.2 指出是哪道菜', ['xh-xiang-jut'],
    qSold.body.error.details.dishes.map((d: any) => d.dishId));

  await post('/api/demo/shops/xh-mai/status', { status: 'paused' });
  const qPaused = await quoteOf({
    siteId: 'xh', buildingId: 'xh-b7', shopId: 'xh-mai',
    items: [{ dishId: 'xh-mai-niu', qty: 1 }]
  });
  eq('17.3 暂停营业 → 409 SHOP_PAUSED', 'SHOP_PAUSED', qPaused.body.error.code);
  eq('17.4 带上营业状态', 'paused', qPaused.body.error.details.status);
  await post('/api/demo/shops/xh-mai/status', { status: 'open' });

  const qLow = await quoteOf({
    siteId: 'xh', buildingId: 'xh-b7', shopId: 'xh-xiang',
    items: [{ dishId: 'xh-xiang-rice', qty: 1 }]
  });
  eq('17.5 不足起送 → 409 BELOW_MIN_ORDER', 'BELOW_MIN_ORDER', qLow.body.error.code);
  eq('17.6 算出还差 18.00', 1800, qLow.body.error.details.gapCents);
  eq('17.7 起送判断用的是商品小计', 200, qLow.body.error.details.subtotalCents);

  const qCross = await quoteOf({
    siteId: 'xh', buildingId: 'xh-b7', shopId: 'xh-xiang',
    items: [{ dishId: 'xh-xiang-beef', qty: 1 }, { dishId: 'yg-mixian-suan', qty: 1 }]
  });
  eq('17.8 跨店菜品 → 409 DISH_NOT_IN_SHOP', 'DISH_NOT_IN_SHOP', qCross.body.error.code);
  eq('17.9 指出这道菜属于哪家店', 'yg-mixian', qCross.body.error.details.dishShopId);

  const qGhost = await quoteOf({
    siteId: 'xh', buildingId: 'xh-b7', shopId: 'xh-xiang',
    items: [{ dishId: 'nope-dish', qty: 1 }]
  });
  eq('17.10 不存在的菜 → 404 DISH_NOT_FOUND', 'DISH_NOT_FOUND', qGhost.body.error.code);

  const qStock = await quoteOf({
    siteId: 'xh', buildingId: 'xh-b7', shopId: 'xh-nai',
    items: [{ dishId: 'xh-nai-zhen', qty: 5 }]
  });
  eq('17.11 超过库存 → 409 DISH_STOCK_SHORT', 'DISH_STOCK_SHORT', qStock.body.error.code);
  eq('17.12 指出剩余份数', 3, qStock.body.error.details.dishes[0].stock);

  console.log('\n十八、数量与参数');
  const badQtys: [string, unknown][] = [
    ['18.1 零数', 0],
    ['18.2 负数', -1],
    ['18.3 小数', 1.5],
    ['18.4 非数字字符串', 'abc']
  ];
  for (const [name, qty] of badQtys) {
    const r = await quoteOf({
      siteId: 'xh', buildingId: 'xh-b7', shopId: 'xh-xiang',
      items: [{ dishId: 'xh-xiang-beef', qty }]
    });
    eq(`${name} → 400 BAD_QTY`, 'BAD_QTY', r.body.error.code);
    eq(`${name} 的状态码`, 400, r.status);
  }

  const empty = await quoteOf({
    siteId: 'xh', buildingId: 'xh-b7', shopId: 'xh-xiang', items: []
  });
  eq('18.5 空购物车 → 400 EMPTY_CART', 'EMPTY_CART', empty.body.error.code);

  const noShop = await quoteOf({ siteId: 'xh', buildingId: 'xh-b7', items: [{ dishId: 'x', qty: 1 }] });
  eq('18.6 缺 shopId → 400 MISSING_PARAM', 'MISSING_PARAM', noShop.body.error.code);

  const noQty = await quoteOf({
    siteId: 'xh', buildingId: 'xh-b7', shopId: 'xh-xiang', items: [{ dishId: 'xh-xiang-beef' }]
  });
  eq('18.7 缺 qty → 400 BAD_QTY', 'BAD_QTY', noQty.body.error.code);

  const strQty = await quoteOf({
    siteId: 'xh', buildingId: 'xh-b7', shopId: 'xh-xiang',
    items: [{ dishId: 'xh-xiang-beef', qty: '2' }]
  });
  eq('18.8 整数写法 "2" 也接受', 2, strQty.body.quote.items[0].qty);

  const tooMany = await quoteOf({
    siteId: 'xh', buildingId: 'xh-b7', shopId: 'xh-xiang',
    items: [{ dishId: 'xh-xiang-beef', qty: 100 }]
  });
  eq('18.9 超过 99 份 → 400 BAD_QTY', 'BAD_QTY', tooMany.body.error.code);

  const dup = await quoteOf({
    siteId: 'xh', buildingId: 'xh-b7', shopId: 'xh-xiang',
    items: [{ dishId: 'xh-xiang-beef', qty: 1 }, { dishId: 'xh-xiang-beef', qty: 2 }]
  });
  eq('18.10 同一道菜两行会合并数量', 3, dup.body.quote.items[0].qty);
  eq('18.11 合并后仍按单价 × 数量算', 7800, dup.body.quote.amounts.subtotalCents);

  /* ---------------- 汇总 ---------------- */
  const failed = CHECKS.filter(c => !c.ok);
  console.log(`\n${CHECKS.length - failed.length}/${CHECKS.length} 通过`);
  if (failed.length) {
    console.log('失败：\n' + failed.map(f => ' - ' + f.name + (f.detail ? ' :: ' + f.detail : '')).join('\n'));
  }

  for (const s of [server, serverDefault, serverProd, whitelistServer, brokenServer]) {
    await new Promise<void>(r => s.close(() => r()));
  }
  await db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });

  process.exit(failed.length ? 1 : 0);
} catch (e) {
  console.error('\n[致命] 测试中断：', e);
  try { server.close(); } catch {}
  try { serverDefault.close(); } catch {}
  try { serverProd.close(); } catch {}
  try { await db.close(); } catch {}
  fs.rmSync(tmpDir, { recursive: true, force: true });
  process.exit(1);
}
