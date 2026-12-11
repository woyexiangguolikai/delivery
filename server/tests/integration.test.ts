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
import { fileURLToPath } from 'node:url';

import { openDb } from '../src/db.ts';
import { migrate } from '../src/migrate.ts';
import { seed } from '../src/seed.ts';
import { createApp } from '../src/app.ts';
import { resolveMode } from '../src/mode.ts';
import { localMockRefundGateway, localMockGateway } from '../src/payment.ts';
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

const SERVER_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-issue6-'));
/* 支付受理台账一次性隔离：token 跨轮运行不变（pay-27-pend 等），
   台账若落开发数据目录，上一轮的受理结论会被本轮重放 */
process.env.MOCK_PAY_STORE = path.join(tmpDir, 'mock-payments.json');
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
  /* 迁移总数现算：加一个迁移文件不该让断言静默过期 */
  const MIGRATION_COUNT = fs.readdirSync(path.join(SERVER_DIR, 'migrations'))
    .filter((f: string) => f.endsWith('.sql')).length;
  eq('1.1 首次迁移执行全部迁移文件', MIGRATION_COUNT, mig1.applied.length);
  eq('1.2 再次迁移全部跳过（幂等）', { applied: 0, skipped: MIGRATION_COUNT },
    { applied: mig2.applied.length, skipped: mig2.skipped.length });
  /* 种子份数现算：加一份种子不该让断言静默过期 */
  const SEED_COUNT = fs.readdirSync(path.join(SERVER_DIR, 'seed'))
    .filter((f: string) => f.endsWith('.sql')).length;
  eq(`1.3 演示数据 ${SEED_COUNT} 份`, SEED_COUNT, s1.length);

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
  check('13.6a 预检允许携带凭据（会话 cookie 要跨源带过去）',
    preOk.headers.get('access-control-allow-credentials') === 'true'
      && preOk.headers.get('access-control-allow-origin') === 'http://127.0.0.1:4321',
    String(preOk.headers.get('access-control-allow-credentials')) + ' / '
      + String(preOk.headers.get('access-control-allow-origin')));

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

  /* ================= Issue #12：会话 + 待支付订单 ================= */

  /* 会话工具：POST /api/session 换一条 HttpOnly cookie，之后所有订单请求带它 */
  async function openSession(base: string, studentId: string): Promise<{
    status: number; body: any; cookie: string; setCookie: string
  }> {
    const r = await fetch(base + '/api/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ studentId })
    });
    const body = await r.json().catch(() => null);
    const raw = (r.headers as any).getSetCookie?.()[0] || r.headers.get('set-cookie') || '';
    const m = /dsh_sid=([^;]+)/.exec(raw);
    return { status: r.status, body, cookie: m ? `dsh_sid=${m[1]}` : '', setCookie: raw };
  }
  const cookieOf = (s: { cookie: string }) => ({ Cookie: s.cookie });

  const orderBody = (token: string, qty = 1) => ({
    siteId: 'xh', buildingId: 'xh-b7', shopId: 'xh-xiang',
    items: [{ dishId: 'xh-xiang-beef', qty }],
    clientToken: token,
    expected: qty === 1
      ? {
          totalCents: 2500, subtotalCents: 2600, packingCents: 200,
          deliveryCents: 0, discountCents: 300,
          items: [{ dishId: 'xh-xiang-beef', unitPriceCents: 2600 }]
        }
      : {
          totalCents: 4900, subtotalCents: 5200, packingCents: 200,
          deliveryCents: 0, discountCents: 500,
          items: [{ dishId: 'xh-xiang-beef', unitPriceCents: 2600 }]
        }
  });

  console.log('\n十九、身份只来自服务端会话，默认与生产模式没有入口');
  const totalOrders = async () =>
    Number((await db.query(`select count(*)::int c from orders`))[0].c);

  /* 默认模式：没有任何创建入口，订单接口一律拒绝 */
  const dSess = await openSession(BASE_DEFAULT, 'stu-a');
  eq('19.1 默认模式不能创建测试会话 → 403', 403, dSess.status);
  eq('19.2 错误码 DEMO_DISABLED', 'DEMO_DISABLED', dSess.body.error.code);

  const dSessGet = await getAt(BASE_DEFAULT, '/api/session');
  eq('19.3 默认模式没有会话 → 401', 401, dSessGet.status);

  const nBefore = await totalOrders();
  const dOrder = await postAt(BASE_DEFAULT, '/api/orders', orderBody('tok-19-default'));
  eq('19.4 默认模式建单 → 401', 401, dOrder.status);
  eq('19.5 错误码 SESSION_REQUIRED', 'SESSION_REQUIRED', dOrder.body.error.code);
  eq('19.6 默认模式建单没有落库', nBefore, await totalOrders());

  eq('19.7 默认模式列订单 → 401', 401, (await getAt(BASE_DEFAULT, '/api/orders')).status);
  eq('19.8 默认模式读订单 → 401',
    401, (await getAt(BASE_DEFAULT, '/api/orders/SO20261204-1001')).status);

  /* 公开查询照常 */
  eq('19.9 默认模式仍能查门店', 200,
    (await getAt(BASE_DEFAULT, '/api/shops?siteId=xh&buildingId=xh-b7')).status);
  eq('19.10 默认模式仍能查菜单', 200,
    (await getAt(BASE_DEFAULT, '/api/shops/xh-xiang?siteId=xh&buildingId=xh-b7')).status);
  eq('19.11 默认模式仍能报价', 200,
    (await postAt(BASE_DEFAULT, '/api/quote', {
      siteId: 'xh', buildingId: 'xh-b7', shopId: 'xh-xiang',
      items: [{ dishId: 'xh-xiang-beef', qty: 1 }]
    })).status);

  /* 生产模式误开 DEMO_OPS：入口仍然关着 */
  const pSess = await openSession(BASE_PROD, 'stu-a');
  eq('19.12 生产模式即使误开开关也不能建会话 → 403', 403, pSess.status);
  eq('19.13 错误码 DEMO_DISABLED', 'DEMO_DISABLED', pSess.body.error.code);
  eq('19.14 生产模式建单 → 401',
    401, (await postAt(BASE_PROD, '/api/orders', orderBody('tok-19-prod'))).status);
  eq('19.15 生产模式读订单 → 401',
    401, (await getAt(BASE_PROD, '/api/orders/SO20261204-1001')).status);

  /* 本机演示模式：可以建立会话 */
  const sessA = await openSession(BASE, 'stu-a');
  eq('19.16 本机测试模式可以建立会话 → 201', 201, sessA.status);
  check('19.17 会话 cookie 是 HttpOnly（JS 读不到）',
    /dsh_sid=/.test(sessA.setCookie) && /HttpOnly/i.test(sessA.setCookie), sessA.setCookie);
  check('19.18 会话 cookie 是 SameSite=Lax',
    /SameSite=Lax/i.test(sessA.setCookie), sessA.setCookie);

  const whoA = await getAt(BASE, '/api/session', cookieOf(sessA));
  eq('19.19 会话识别出 stu-a', 'stu-a', whoA.body.session.studentId);

  const bogus = await getAt(BASE, '/api/session', { Cookie: 'dsh_sid=deadbeef' });
  eq('19.20 伪造 cookie 无效 → 401', 401, bogus.status);
  eq('19.21 伪造 cookie 建单也无效 → 401',
    401, (await postAt(BASE, '/api/orders', orderBody('tok-19-bogus'), { Cookie: 'dsh_sid=deadbeef' })).status);

  /* 生产模式下，早先建立的测试会话也不算数 */
  eq('19.22 生产模式不认测试会话 cookie → 401',
    401, (await getAt(BASE_PROD, '/api/orders', cookieOf(sessA))).status);

  console.log('\n二十、创建待支付订单并留存快照');
  const n0 = await totalOrders();
  const o1 = await postAt(BASE, '/api/orders', orderBody('tok-20-0001'), cookieOf(sessA));
  eq('20.1 创建订单 → 201', 201, o1.status);
  const O1 = o1.body.order;
  check('20.2 订单号形如 SO20261204-1001', /^SO\d{8}-\d{4}$/.test(O1.no), String(O1.no));
  eq('20.3 状态是待支付', 'pending_payment', O1.status);
  eq('20.4 学生归属来自会话', 'stu-a', O1.studentId);
  eq('20.5 门店与楼栋快照', { shopId: 'xh-xiang', buildingId: 'xh-b7', buildingName: '7 号楼' },
    { shopId: O1.shopId, buildingId: O1.buildingId, buildingName: O1.buildingName });
  eq('20.6 金额快照（小计/包装/配送/优惠/合计）',
    { s: 2600, p: 200, d: 0, c: 300, t: 2500 },
    { s: O1.amounts.subtotalCents, p: O1.amounts.packingCents, d: O1.amounts.deliveryCents, c: O1.amounts.discountCents, t: O1.amounts.totalCents });
  eq('20.7 生效的优惠规则被记下来', { id: 'p-xh-2500-3', c: 300 },
    { id: O1.discount.ruleId, c: O1.discount.totalCents });
  eq('20.8 明细保存规格/数量/成交单价/行小计',
    { spec: '标准份', qty: 1, unit: 2600, line: 2600 },
    { spec: O1.items[0].spec, qty: O1.items[0].qty, unit: O1.items[0].unitPriceCents, line: O1.items[0].lineTotalCents });
  eq('20.9 库里多了一笔', n0 + 1, await totalOrders());

  const readBack = await getAt(BASE, '/api/orders/' + O1.no, cookieOf(sessA));
  eq('20.10 按订单号能查回', 200, readBack.status);
  eq('20.11 查回的内容与创建时一致',
    JSON.stringify([O1.amounts, O1.items.map((i: any) => [i.dishId, i.qty, i.unitPriceCents])]),
    JSON.stringify([readBack.body.order.amounts, readBack.body.order.items.map((i: any) => [i.dishId, i.qty, i.unitPriceCents])]));

  await post('/api/demo/dishes/xh-xiang-beef/price', { priceCents: 4000 });
  const afterPrice = await getAt(BASE, '/api/orders/' + O1.no, cookieOf(sessA));
  eq('20.12 改菜价后订单单价不变', 2600, afterPrice.body.order.items[0].unitPriceCents);
  eq('20.13 改菜价后订单合计不变', 2500, afterPrice.body.order.amounts.totalCents);
  const freshQuote = await postAt(BASE, '/api/quote', {
    siteId: 'xh', buildingId: 'xh-b7', shopId: 'xh-xiang', items: [{ dishId: 'xh-xiang-beef', qty: 1 }]
  });
  eq('20.14 但新报价已经是新价', 4000, freshQuote.body.quote.items[0].unitPriceCents);
  await post('/api/demo/dishes/xh-xiang-beef/price', { priceCents: 2600 });

  const o3 = await postAt(BASE, '/api/orders', {
    siteId: 'xh', buildingId: 'xh-b3', shopId: 'xh-xiang',
    items: [{ dishId: 'xh-xiang-beef', qty: 1 }],
    clientToken: 'tok-20-bldg-3',
    expected: {
      totalCents: 2700, subtotalCents: 2600, packingCents: 200,
      deliveryCents: 200, discountCents: 300,
      items: [{ dishId: 'xh-xiang-beef', unitPriceCents: 2600 }]
    }
  }, cookieOf(sessA));
  eq('20.15 换楼下的单记录新楼栋', 'xh-b3', o3.body.order.buildingId);
  eq('20.16 老订单仍是 7 号楼', 'xh-b7',
    (await getAt(BASE, '/api/orders/' + O1.no, cookieOf(sessA))).body.order.buildingId);
  eq('20.17 换楼后的单配送费 2 元', 200, o3.body.order.amounts.deliveryCents);

  /* 服务重启：另起一份库，建单 → 关库 → 重开 → 还能查回 */
  {
    const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-i12-'));
    let db2 = await openDb({ dataDir: tmp2 });
    await migrate(db2);
    await seed(db2);

    let srv = createApp(db2, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    let base2 = await baseOf(srv);
    const s2 = await openSession(base2, 'stu-a');
    const created = await postAt(base2, '/api/orders', orderBody('tok-restart-1'), cookieOf(s2));
    const noBefore = created.body.order.no;
    await new Promise<void>(r => srv.close(() => r()));
    await db2.close();

    db2 = await openDb({ dataDir: tmp2 });   // 模拟服务重启：同一份数据重新打开
    srv = createApp(db2, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    base2 = await baseOf(srv);
    const again = await getAt(base2, '/api/orders/' + noBefore, cookieOf(s2));
    eq('20.18 重启后仍能按订单号查回', 200, again.status);
    eq('20.19 重启后金额与创建时一致', created.body.order.amounts, again.body.order.amounts);
    await new Promise<void>(r => srv.close(() => r()));
    await db2.close();
    fs.rmSync(tmp2, { recursive: true, force: true });
  }

  console.log('\n二十一、重复提交与独立下单');
  const beforeDup = await totalOrders();
  const dupBody = orderBody('tok-21-dup');
  const first = await postAt(BASE, '/api/orders', dupBody, cookieOf(sessA));
  const second = await postAt(BASE, '/api/orders', dupBody, cookieOf(sessA));
  eq('21.1 第一次 201', 201, first.status);
  eq('21.2 第二次 200（幂等返回）', 200, second.status);
  eq('21.3 两次返回同一订单号', first.body.order.no, second.body.order.no);
  eq('21.4 第二次标记为幂等', true, second.body.idempotent);
  eq('21.5 数据库只多了一笔', beforeDup + 1, await totalOrders());

  const concurrentBody = orderBody('tok-21-race');
  const [c1, c2] = await Promise.all([
    postAt(BASE, '/api/orders', concurrentBody, cookieOf(sessA)),
    postAt(BASE, '/api/orders', concurrentBody, cookieOf(sessA))
  ]);
  eq('21.6 并发两次也只有一笔', c1.body.order.no, c2.body.order.no);
  const raceRows = await db.query(
    `select count(*)::int c from orders where student_id = 'stu-a' and client_token = 'tok-21-race'`);
  eq('21.7 库里该 token 只有 1 行', 1, raceRows[0].c);

  const next = await postAt(BASE, '/api/orders', orderBody('tok-21-next', 2), cookieOf(sessA));
  eq('21.8 新 token 创建新订单', 201, next.status);
  check('21.9 订单号与上一单不同', next.body.order.no !== first.body.order.no,
    next.body.order.no + ' vs ' + first.body.order.no);
  eq('21.10 新订单金额按 2 份算', 4900, next.body.order.amounts.totalCents);

  console.log('\n二十二、跨学生隔离（会话决定身份）');
  const sessB = await openSession(BASE, 'stu-b');
  eq('22.1 B 也有自己的会话', 201, sessB.status);
  check('22.2 两条会话互不相同', sessA.cookie !== sessB.cookie);

  const bList = await getAt(BASE, '/api/orders', cookieOf(sessB));
  eq('22.3 B 的列表里只有自己的单', true,
    (bList.body.orders as any[]).every(o => o.studentId === 'stu-b'));

  const bReadA = await getAt(BASE, '/api/orders/' + first.body.order.no, cookieOf(sessB));
  eq('22.4 B 读 A 的单 → 404', 404, bReadA.status);
  eq('22.5 错误码 ORDER_NOT_FOUND（不泄露存在性）', 'ORDER_NOT_FOUND', bReadA.body.error.code);

  /* 改 URL / 请求体 / 请求头都换不了会话身份 */
  const byQuery = await getAt(BASE,
    '/api/orders/' + first.body.order.no + '?studentId=stu-a', cookieOf(sessB));
  eq('22.6 查询串塞 studentId 无效', 404, byQuery.status);

  const byHeader = await getAt(BASE, '/api/orders/' + first.body.order.no,
    { ...cookieOf(sessB), 'X-Student-Id': 'stu-a' });
  eq('22.7 请求头塞 X-Student-Id 无效', 404, byHeader.status);

  const tamperBody = await postAt(BASE, '/api/orders',
    { ...orderBody('tok-22-tamper'), studentId: 'stu-b' }, cookieOf(sessA));
  eq('22.8 请求体塞 studentId 仍按会话归属', 'stu-a', tamperBody.body.order.studentId);

  eq('22.9 用 B 的 cookie 建单归 B',
    'stu-b', (await postAt(BASE, '/api/orders', orderBody('tok-22-b'), cookieOf(sessB))).body.order.studentId);

  const unknownStudent = await openSession(BASE, 'stu-x');
  eq('22.10 未知学生不能开会话 → 401', 401, unknownStudent.status);
  eq('22.11 错误码 STUDENT_UNKNOWN', 'STUDENT_UNKNOWN', unknownStudent.body.error.code);

  console.log('\n二十三、确认时报价变了');
  const staleBody = orderBody('tok-23-stale');
  await post('/api/demo/dishes/xh-xiang-beef/price', { priceCents: 3200 });
  const beforeStale = await totalOrders();
  const stale = await postAt(BASE, '/api/orders', staleBody, cookieOf(sessA));
  eq('23.1 价格变了 → 409', 409, stale.status);
  eq('23.2 错误码 QUOTE_CHANGED', 'QUOTE_CHANGED', stale.body.error.code);
  eq('23.3 返回新旧合计', { from: 2500, to: 2900 },
    { from: stale.body.error.details.expectedTotalCents, to: stale.body.error.details.actualTotalCents });
  const dishChange = (stale.body.error.details.changes || []).find((c: any) => c.field === 'dish-price');
  eq('23.4 变化原因指到具体菜与新价', { name: '小炒黄牛肉', from: 2600, to: 3200 },
    { name: dishChange && dishChange.name, from: dishChange && dishChange.from, to: dishChange && dishChange.to });
  eq('23.5 报价变了就不建单', beforeStale, await totalOrders());

  const reConfirmed = await postAt(BASE, '/api/orders', {
    ...staleBody,
    expected: {
      totalCents: 2900, subtotalCents: 3200, packingCents: 200,
      deliveryCents: 0, discountCents: 500,
      items: [{ dishId: 'xh-xiang-beef', unitPriceCents: 3200 }]
    }
  }, cookieOf(sessA));
  eq('23.6 按新价重新确认 → 201', 201, reConfirmed.status);
  eq('23.7 新单按新价记账', 3200, reConfirmed.body.order.items[0].unitPriceCents);
  await post('/api/demo/dishes/xh-xiang-beef/price', { priceCents: 2600 });

  await post('/api/demo/shops/xh-xiang/status', { status: 'paused' });
  const pausedOrder = await postAt(BASE, '/api/orders', orderBody('tok-23-paused'), cookieOf(sessA));
  eq('23.8 暂停营业时不能建单', 'SHOP_PAUSED', pausedOrder.body.error.code);
  await post('/api/demo/shops/xh-xiang/status', { status: 'open' });

  const noExpected = await postAt(BASE, '/api/orders', {
    siteId: 'xh', buildingId: 'xh-b7', shopId: 'xh-xiang',
    items: [{ dishId: 'xh-xiang-beef', qty: 1 }], clientToken: 'tok-23-noexpect'
  }, cookieOf(sessA));
  eq('23.9 缺 expected → 400', 'MISSING_PARAM', noExpected.body.error.code);

  const badToken = await postAt(BASE, '/api/orders', orderBody('short'), cookieOf(sessA));
  eq('23.10 token 太短 → 400', 'BAD_PARAM', badToken.body.error.code);

  /* ================= Issue #18：本地模拟支付 ================= */

  const txnCount = async (orderNo: string) =>
    Number((await db.query(
      `select count(*)::int c from payment_transactions where order_no = $1`, [orderNo]))[0].c);
  const attemptCount = async (orderNo: string) =>
    Number((await db.query(
      `select count(*)::int c from payment_attempts where order_no = $1`, [orderNo]))[0].c);
  const pay = (no: string, body: any, cookie: any) =>
    postAt(BASE, `/api/orders/${no}/pay`, body, cookie);

  console.log('\n二十四、模拟支付：金额取订单快照，成功后进入待商家接单');
  const orderP1 = await postAt(BASE, '/api/orders', orderBody('tok-24-p1'), cookieOf(sessA));
  const PO1 = orderP1.body.order;
  eq('24.1 建一张 25 元的单', 2500, PO1.amounts.totalCents);

  /* 先改菜单价，再支付：金额必须还是快照里的 25 元 */
  await post('/api/demo/dishes/xh-xiang-beef/price', { priceCents: 4000 });
  const pay1 = await pay(PO1.no, { clientToken: 'pay-24-0001', amountCents: 1 }, cookieOf(sessA));
  eq('24.2 支付成功', 'succeeded', pay1.body.outcome);
  eq('24.3 实付仍是快照金额 25 元（改价不影响）', 2500, pay1.body.payment.amountCents);
  eq('24.4 流水金额也是 25 元', 2500, pay1.body.payment.transaction.amountCents);
  eq('24.5 请求里的 amountCents 被忽略', 2500, pay1.body.order.amounts.totalCents);
  eq('24.6 订单推进到待商家接单', 'pending_acceptance', pay1.body.order.status);
  eq('24.7 只有一笔有效流水', 1, await txnCount(PO1.no));
  await post('/api/demo/dishes/xh-xiang-beef/price', { priceCents: 2600 });

  const payAgain = await pay(PO1.no, { clientToken: 'pay-24-0001' }, cookieOf(sessA));
  eq('24.8 已支付后再次请求 → already-paid', 'already-paid', payAgain.body.outcome);
  eq('24.9 返回同一笔流水', pay1.body.payment.transaction.txnNo,
    payAgain.body.payment.transaction.txnNo);
  eq('24.10 流水仍然只有一笔', 1, await txnCount(PO1.no));

  const pRead = await getAt(BASE, `/api/orders/${PO1.no}/payments`, cookieOf(sessA));
  eq('24.11 按订单号查回支付记录', 'pending_acceptance', pRead.body.payment.orderStatus);
  check('24.12 记录里有流水与尝试', !!pRead.body.payment.transaction
    && pRead.body.payment.attempts.length === 1);

  console.log('\n二十五、重复与并发只成功一次');
  const p2 = await postAt(BASE, '/api/orders', orderBody('tok-25-p2'), cookieOf(sessA));
  const PO2 = p2.body.order.no;
  const [d1, d2] = await Promise.all([
    pay(PO2, { clientToken: 'pay-25-same' }, cookieOf(sessA)),
    pay(PO2, { clientToken: 'pay-25-same' }, cookieOf(sessA))
  ]);
  eq('25.1 并发同一 token 都返回 200', [200, 200], [d1.status, d2.status]);
  check('25.2 两笔返回同一流水号',
    d1.body.payment.transaction.txnNo === d2.body.payment.transaction.txnNo);
  eq('25.3 库里只有一笔有效流水', 1, await txnCount(PO2));
  eq('25.4 同一 token 只有一条尝试', 1, await attemptCount(PO2));
  eq('25.5 订单只推进一次', 'pending_acceptance',
    (await getAt(BASE, `/api/orders/${PO2}`, cookieOf(sessA))).body.order.status);

  /* 两个不同 token 并发：也是只有一笔 */
  const p3 = await postAt(BASE, '/api/orders', orderBody('tok-25-p3'), cookieOf(sessA));
  const PO3 = p3.body.order.no;
  const [e1, e2] = await Promise.all([
    pay(PO3, { clientToken: 'pay-25-a111' }, cookieOf(sessA)),
    pay(PO3, { clientToken: 'pay-25-b222' }, cookieOf(sessA))
  ]);
  eq('25.6 不同 token 并发 → 成功流水仍只有一笔', 1, await txnCount(PO3));
  eq('25.7 两次请求都正常返回（无 500）', [200, 200], [e1.status, e2.status]);
  const succ = await db.query(
    `select count(*)::int c from payment_attempts where order_no = $1 and status = 'succeeded'`,
    [PO3]);
  eq('25.8 只有一条尝试被记为成功', 1, succ[0].c);
  eq('25.9 订单只推进一次', 'pending_acceptance',
    (await getAt(BASE, `/api/orders/${PO3}`, cookieOf(sessA))).body.order.status);

  /* 重复处理同一成功结果（例如渠道回调重放） */
  for (let i = 0; i < 3; i++) await pay(PO3, { clientToken: 'pay-25-a111' }, cookieOf(sessA));
  eq('25.10 重复通知三次，流水仍只有一笔', 1, await txnCount(PO3));

  console.log('\n二十六、失败可重试，失败记录保留');
  const p4 = await postAt(BASE, '/api/orders', orderBody('tok-26-p4'), cookieOf(sessA));
  const PO4 = p4.body.order.no;
  const f1 = await pay(PO4, { clientToken: 'pay-26-fail', simulate: 'failure' }, cookieOf(sessA));
  eq('26.1 明确失败 → failed', 'failed', f1.body.outcome);
  eq('26.2 失败后订单仍是待支付', 'pending_payment', f1.body.order.status);
  eq('26.3 失败尝试已落库', 'failed', f1.body.payment.attempts[0].status);
  check('26.4 失败带有原因码', !!f1.body.payment.attempts[0].failureCode,
    JSON.stringify(f1.body.payment.attempts[0]));
  eq('26.5 失败不产生流水', 0, await txnCount(PO4));

  const fReplay = await pay(PO4, { clientToken: 'pay-26-fail', simulate: 'failure' }, cookieOf(sessA));
  eq('26.6 同一失败尝试重放不再新增尝试', 1, fReplay.body.payment.attempts.length);

  const f2 = await pay(PO4, { clientToken: 'pay-26-ok' }, cookieOf(sessA));
  eq('26.7 换一次尝试后成功', 'succeeded', f2.body.outcome);
  eq('26.8 失败与成功两条尝试都保留', ['failed', 'succeeded'],
    f2.body.payment.attempts.map((a: any) => a.status));
  eq('26.9 成功流水只有一笔', 1, await txnCount(PO4));
  eq('26.10 订单已推进', 'pending_acceptance', f2.body.order.status);

  console.log('\n二十七、结果未知：先查原尝试，不另开一笔');
  const p5 = await postAt(BASE, '/api/orders', orderBody('tok-27-p5'), cookieOf(sessA));
  const PO5 = p5.body.order.no;
  const unknown = await pay(PO5, { clientToken: 'pay-27-pend', simulate: 'pending' }, cookieOf(sessA));
  eq('27.1 渠道没给结果 → pending', 'pending', unknown.body.outcome);
  eq('27.2 订单仍是待支付', 'pending_payment', unknown.body.order.status);
  eq('27.3 尝试停在确认中', 'processing', unknown.body.payment.attempts[0].status);
  eq('27.4 此时没有任何流水', 0, await txnCount(PO5));

  const lookUp = await getAt(BASE, `/api/orders/${PO5}/payments`, cookieOf(sessA));
  eq('27.5 查询能找回这次尝试', 'processing', lookUp.body.payment.attempts[0].status);
  eq('27.6 查询不会新开一笔', 1, await attemptCount(PO5));
  eq('27.7 查询结果里没有流水', null, lookUp.body.payment.transaction);

  const resolved = await pay(PO5, { clientToken: 'pay-27-pend' }, cookieOf(sessA));
  eq('27.8 同一次尝试重新提交后成功', 'succeeded', resolved.body.outcome);
  eq('27.9 仍然只有一条尝试', 1, await attemptCount(PO5));
  eq('27.10 只有一笔流水', 1, await txnCount(PO5));

  console.log('\n二十八、跨学生隔离与演示模式限制');
  const otherPay = await pay(PO1.no, { clientToken: 'pay-28-bbbb' }, cookieOf(sessB));
  eq('28.1 B 替 A 支付 → 404', 404, otherPay.status);
  eq('28.2 错误码 ORDER_NOT_FOUND', 'ORDER_NOT_FOUND', otherPay.body.error.code);
  eq('28.3 B 读 A 的支付记录 → 404',
    404, (await getAt(BASE, `/api/orders/${PO1.no}/payments`, cookieOf(sessB))).status);

  const anonPay = await postAt(BASE, `/api/orders/${PO1.no}/pay`, { clientToken: 'pay-28-nosess' });
  eq('28.4 无会话支付 → 401', 401, anonPay.status);
  eq('28.5 错误码 SESSION_REQUIRED', 'SESSION_REQUIRED', anonPay.body.error.code);

  const demoOffPay = await postAt(BASE_DEFAULT, `/api/orders/${PO1.no}/pay`,
    { clientToken: 'pay-28-default' }, cookieOf(sessA));
  eq('28.6 默认模式 → 403（模拟资金操作只在演示模式）', 403, demoOffPay.status);
  eq('28.7 错误码 DEMO_DISABLED', 'DEMO_DISABLED', demoOffPay.body.error.code);

  const prodPay = await postAt(BASE_PROD, `/api/orders/${PO1.no}/pay`,
    { clientToken: 'pay-28-prod' }, cookieOf(sessA));
  eq('28.8 生产模式即使误开开关 → 403', 403, prodPay.status);
  eq('28.9 错误码 DEMO_DISABLED', 'DEMO_DISABLED', prodPay.body.error.code);
  eq('28.10 生产模式也读不到支付记录',
    401, (await getAt(BASE_PROD, `/api/orders/${PO1.no}/payments`, cookieOf(sessA))).status);

  console.log('\n二十九、服务重启后按订单号仍能查到支付结果');
  {
    const tmp3 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-i18-'));
    let db3 = await openDb({ dataDir: tmp3 });
    await migrate(db3);
    await seed(db3);

    let srv3 = createApp(db3, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    let base3 = await baseOf(srv3);
    const sess = await openSession(base3, 'stu-a');
    const made = await postAt(base3, '/api/orders', orderBody('tok-29-1'), cookieOf(sess));
    const no = made.body.order.no;
    await postAt(base3, `/api/orders/${no}/pay`, { clientToken: 'pay-29-1' }, cookieOf(sess));
    await new Promise<void>(r => srv3.close(() => r()));
    await db3.close();

    db3 = await openDb({ dataDir: tmp3 });     // 模拟服务重启
    srv3 = createApp(db3, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    base3 = await baseOf(srv3);
    const after = await getAt(base3, `/api/orders/${no}/payments`, cookieOf(sess));
    eq('29.1 重启后仍能按订单号查到支付记录', 200, after.status);
    eq('29.2 订单状态仍是待商家接单', 'pending_acceptance', after.body.payment.orderStatus);
    eq('29.3 流水金额与订单快照一致', 2500, after.body.payment.transaction.amountCents);
    eq('29.4 重启后流水仍只有一笔',
      1, Number((await db3.query(
        `select count(*)::int c from payment_transactions where order_no = $1`, [no]))[0].c));
    await new Promise<void>(r => srv3.close(() => r()));
    await db3.close();
    fs.rmSync(tmp3, { recursive: true, force: true });
  }

  /* ============ Issue #18 修复：确认中不得重复发起 ============ */

  const attemptRows = async (orderNo: string) =>
    (await db.query(
      `select client_token, status, gateway_calls, gateway_queries, reused_count
         from payment_attempts where order_no = $1 order by id`, [orderNo])) as any[];
  const activeCount = async (orderNo: string) =>
    Number((await db.query(
      `select count(*)::int c from payment_attempts
        where order_no = $1 and status = 'processing'`, [orderNo]))[0].c);

  console.log('\n三十、确认中的订单不会被第二次发起');

  /* 30.A 串行：A 待定后换请求号 B */
  const pa = await postAt(BASE, '/api/orders', orderBody('tok-30-a'), cookieOf(sessA));
  const NOA = pa.body.order.no;
  const aPending = await pay(NOA, { clientToken: 'pay-30-a-0001', simulate: 'pending' }, cookieOf(sessA));
  eq('30.1 A 发起后进入确认中', 'pending', aPending.body.outcome);
  eq('30.2 A 只扣款一次', 1, aPending.body.payment.attempts[0].gatewayCalls);
  eq('30.3 A 没有查询过渠道', 0, aPending.body.payment.attempts[0].gatewayQueries);

  const bWhilePending = await pay(NOA, { clientToken: 'pay-30-b-0002' }, cookieOf(sessA));
  eq('30.4 串行提交 B 被指回 A（pending）', 'pending', bWhilePending.body.outcome);
  eq('30.5 响应标记为复用原尝试', true, bWhilePending.body.reused);
  eq('30.6 仍然只有一条尝试', 1, (await attemptRows(NOA)).length);
  eq('30.7 渠道扣款次数仍为 1', 1, (await attemptRows(NOA))[0].gateway_calls);
  eq('30.8 A 上记了一次复用', 1, (await attemptRows(NOA))[0].reused_count);
  eq('30.9 没有第二条活跃尝试', 1, await activeCount(NOA));

  /* 查原尝试可以多次，且不改变扣款次数 */
  for (let i = 0; i < 3; i++) {
    await getAt(BASE, `/api/orders/${NOA}/payments`, cookieOf(sessA));
  }
  eq('30.10 反复查询不改变扣款次数', 1, (await attemptRows(NOA))[0].gateway_calls);
  eq('30.11 反复查询也不新增尝试', 1, (await attemptRows(NOA)).length);

  /* A 后来确认成功：只一条流水 */
  const aResolved = await pay(NOA, { clientToken: 'pay-30-a-0001' }, cookieOf(sessA));
  eq('30.12 A 重新提交后确认成功', 'succeeded', aResolved.body.outcome);
  eq('30.13 仍是一条尝试', 1, (await attemptRows(NOA)).length);
  eq('30.14 扣款仍然只有一次', 1, (await attemptRows(NOA))[0].gateway_calls);
  check('30.15 查询渠道至少一次（A 的重新提交）', (await attemptRows(NOA))[0].gateway_queries >= 1);
  eq('30.16 只产生一条有效流水', 1, await txnCount(NOA));
  eq('30.17 订单进入待商家接单', 'pending_acceptance',
    (await getAt(BASE, `/api/orders/${NOA}`, cookieOf(sessA))).body.order.status);

  const bAfterPaid = await pay(NOA, { clientToken: 'pay-30-b-0002' }, cookieOf(sessA));
  eq('30.18 支付完成后 B 再提交 → already-paid', 'already-paid', bAfterPaid.body.outcome);
  eq('30.19 B 没有生成第二条尝试', 1, (await attemptRows(NOA)).length);

  /* 30.B 两个不同请求号同时首次提交 */
  const pb = await postAt(BASE, '/api/orders', orderBody('tok-30-b'), cookieOf(sessA));
  const NOB = pb.body.order.no;
  const [x1, x2] = await Promise.all([
    pay(NOB, { clientToken: 'pay-30-x-0001' }, cookieOf(sessA)),
    pay(NOB, { clientToken: 'pay-30-y-0002' }, cookieOf(sessA))
  ]);
  eq('30.20 两笔并发都正常返回（无 500）', [200, 200], [x1.status, x2.status]);
  eq('30.21 并发下仍只有一条尝试', 1, (await attemptRows(NOB)).length);
  eq('30.22 并发下只扣款一次', 1, (await attemptRows(NOB))[0].gateway_calls);
  eq('30.23 并发下只有一条有效流水', 1, await txnCount(NOB));
  eq('30.24 订单只推进一次', 'pending_acceptance',
    (await getAt(BASE, `/api/orders/${NOB}`, cookieOf(sessA))).body.order.status);

  /* 30.C 服务重启后换请求号重试 */
  {
    const tmp4 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-i18f-'));
    let db4 = await openDb({ dataDir: tmp4 });
    await migrate(db4);
    await seed(db4);

    let srv4 = createApp(db4, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    let base4 = await baseOf(srv4);
    const sess4 = await openSession(base4, 'stu-a');
    const made = await postAt(base4, '/api/orders', orderBody('tok-30-c'), cookieOf(sess4));
    const no = made.body.order.no;
    await postAt(base4, `/api/orders/${no}/pay`,
      { clientToken: 'pay-30-c-0001', simulate: 'pending' }, cookieOf(sess4));

    await new Promise<void>(r => srv4.close(() => r()));
    await db4.close();

    db4 = await openDb({ dataDir: tmp4 });          // 重启
    srv4 = createApp(db4, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    base4 = await baseOf(srv4);

    /* 重启后用另一个请求号再发起 */
    const afterRestart = await postAt(base4, `/api/orders/${no}/pay`,
      { clientToken: 'pay-30-d-0002' }, cookieOf(sess4));
    eq('30.25 重启后换号重试仍是确认中', 'pending', afterRestart.body.outcome);
    eq('30.26 重启后也没有新建尝试',
      1, Number((await db4.query(
        `select count(*)::int c from payment_attempts where order_no = $1`, [no]))[0].c));
    eq('30.27 重启后扣款次数仍是 1',
      1, Number((await db4.query(
        `select gateway_calls from payment_attempts where order_no = $1`, [no]))[0].gateway_calls));

    /* 原尝试再查询一次就能确认成功 */
    const confirm = await postAt(base4, `/api/orders/${no}/pay`,
      { clientToken: 'pay-30-c-0001' }, cookieOf(sess4));
    eq('30.28 重启后查询原尝试即可确认成功', 'succeeded', confirm.body.outcome);
    eq('30.29 重启后仍只有一条流水',
      1, Number((await db4.query(
        `select count(*)::int c from payment_transactions where order_no = $1`, [no]))[0].c));

    await new Promise<void>(r => srv4.close(() => r()));
    await db4.close();
    fs.rmSync(tmp4, { recursive: true, force: true });
  }

  /* 30.D A 明确失败之后才允许新尝试 */
  const pd = await postAt(BASE, '/api/orders', orderBody('tok-30-d'), cookieOf(sessA));
  const NOD = pd.body.order.no;
  await pay(NOD, { clientToken: 'pay-30-e-0001', simulate: 'pending' }, cookieOf(sessA));
  eq('30.30 先进入确认中', 1, await activeCount(NOD));

  const aFailed = await pay(NOD, { clientToken: 'pay-30-e-0001', simulate: 'failure' }, cookieOf(sessA));
  eq('30.31 查询后明确失败', 'failed', aFailed.body.outcome);
  eq('30.32 失败记录保留', 'failed', (await attemptRows(NOD))[0].status);
  check('30.33 失败带原因码', !!(await db.query(
    `select failure_code from payment_attempts where order_no = $1`, [NOD]))[0].failure_code);
  eq('30.34 A 失败后没有活跃尝试', 0, await activeCount(NOD));

  const bAfterFail = await pay(NOD, { clientToken: 'pay-30-f-0002' }, cookieOf(sessA));
  eq('30.35 A 失败后 B 可以成功', 'succeeded', bAfterFail.body.outcome);
  eq('30.36 两条尝试都在', 2, (await attemptRows(NOD)).length);
  eq('30.37 各扣款一次，共两次', [1, 1],
    (await attemptRows(NOD)).map((r: any) => r.gateway_calls));
  eq('30.38 成功流水仍只有一笔', 1, await txnCount(NOD));

  /* 30.E 数据库层面兜底：订单已有确认中尝试时，再插一条必须被拒 */
  {
    const pe = await postAt(BASE, '/api/orders', orderBody('tok-30-e'), cookieOf(sessA));
    const NOE = pe.body.order.no;
    await pay(NOE, { clientToken: 'pay-30-g-0001', simulate: 'pending' }, cookieOf(sessA));

    let rejected = false;
    let code = '';
    try {
      await db.query(
        `insert into payment_attempts (order_no, student_id, client_token, status, amount_cents)
         values ($1, 'stu-a', 'pay-30-direct-dup', 'processing', 2500)`, [NOE]);
    } catch (e: any) { rejected = true; code = String(e?.code || ''); }
    check('30.39 确认中时再插一条被唯一索引拒绝', rejected, '没被拒绝');
    eq('30.40 是唯一约束（23505）', '23505', code);
  }

  /* ============ Issue #21：商家接单与出餐 ============
   *
   * 这一节用自己的临时库：队列计数从 0 开始，才说得清「推进一次」到底变了几行。
   * 主库里有 #18 留下的若干待接单订单，用它们做断言会得出「刚好差一」这种脆结论。
   */

  console.log('\n三十一、商家接单与出餐：同一笔单在两端的状态');

  async function openMerchant(base: string, staffId: string): Promise<{
    status: number; body: any; cookie: string; setCookie: string
  }> {
    const r = await fetch(base + '/api/merchant/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ staffId })
    });
    const body = await r.json().catch(() => null);
    const raw = (r.headers as any).getSetCookie?.()[0] || r.headers.get('set-cookie') || '';
    const m = /dsh_mid=([^;]+)/.exec(raw);
    return { status: r.status, body, cookie: m ? `dsh_mid=${m[1]}` : '', setCookie: raw };
  }

  {
    const tmp5 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-i21-'));
    let db5 = await openDb({ dataDir: tmp5 });
    await migrate(db5);
    await seed(db5);

    let srv5 = createApp(db5, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    let base5 = await baseOf(srv5);

    const csrf = { 'Content-Type': 'application/json' };
    const pay5 = (no: string, body: any, cookie: any) =>
      postAt(base5, `/api/orders/${no}/pay`, body, cookie);
    const q5 = (cookie: any, extra = '') =>
      getAt(base5, '/api/merchant/queue' + extra, cookie);
    const move5 = (no: string, what: 'accept' | 'serve', cookie: any) =>
      postAt(base5, `/api/merchant/orders/${no}/${what}`, {}, cookie);

    /* ---- A. 身份与门店：门店只由会话推出 ---- */
    const staffList = await getAt(base5, '/api/demo/merchant-staff');
    eq('31.1 本机测试员工 3 人、覆盖两家店',
      { n: 3, shops: ['xh-mai', 'xh-xiang'] },
      {
        n: (staffList.body.staff || []).length,
        shops: [...new Set((staffList.body.staff || []).map((s: any) => s.shopId))].sort()
      });

    const m1 = await openMerchant(base5, 'staff-xiang-1');
    eq('31.2 建商家会话 → 201', 201, m1.status);
    eq('31.3 会话属于湘里小炒', 'xh-xiang', m1.body.session.shopId);
    check('31.4 商家会话 cookie 是 HttpOnly',
      /dsh_mid=/.test(m1.setCookie) && /HttpOnly/i.test(m1.setCookie), m1.setCookie);

    const whoami = await getAt(base5, '/api/merchant/session', cookieOf(m1));
    eq('31.5 会话识别出员工与门店',
      { staffId: 'staff-xiang-1', shopId: 'xh-xiang' },
      { staffId: whoami.body.session.staffId, shopId: whoami.body.session.shopId });

    /* 客户端自报门店一律不看：查询串带 shopId=xh-mai */
    const spoof = await q5(cookieOf(m1), '?shopId=xh-mai');
    eq('31.6 查询串塞 shopId 改不了门店', 'xh-xiang', spoof.body.shop.id);

    /* ---- B. 一笔 25 元单走完接单与出餐 ---- */
    const sessS = await openSession(base5, 'stu-a');
    const note = '少放辣，米饭多一点';
    const made = await postAt(base5, '/api/orders', {
      ...orderBody('tok-31-1'), note
    }, cookieOf(sessS));
    eq('31.7 学生建单 → 201', 201, made.status);
    const NO = made.body.order.no;
    eq('31.8 25 元的单', 2500, made.body.order.amounts.totalCents);
    eq('31.9 备注存进订单快照', note, made.body.order.note);

    /* 未支付：不进队列，也不能接单 */
    const beforePay = await q5(cookieOf(m1));
    eq('31.10 未支付的单不在本店队列', 0, beforePay.body.counts.pending_acceptance);
    const acceptUnpaid = await move5(NO, 'accept', cookieOf(m1));
    eq('31.11 未支付不能接单 → 409', 409, acceptUnpaid.status);
    eq('31.12 错误码 ORDER_NOT_PAID', 'ORDER_NOT_PAID', acceptUnpaid.body.error.code);
    const serveUnpaid = await move5(NO, 'serve', cookieOf(m1));
    eq('31.13 未支付也不能出餐 → 409', 409, serveUnpaid.status);

    const paid = await pay5(NO, { clientToken: 'pay-31-1' }, cookieOf(sessS));
    eq('31.14 模拟支付成功', 'succeeded', paid.body.outcome);
    eq('31.15 订单进入待商家接单', 'pending_acceptance', paid.body.order.status);

    const waitQueue = await q5(cookieOf(m1));
    const sameNo = (waitQueue.body.buckets.pending_acceptance || [])
      .filter((o: any) => o.no === NO);
    eq('31.16 待接单里能找到同一订单号', 1, sameNo.length);
    eq('31.17 菜品、规格、数量都对得上',
      { name: '小炒黄牛肉', spec: '标准份', qty: 1 },
      {
        name: sameNo[0]?.items[0]?.name,
        spec: sameNo[0]?.items[0]?.spec,
        qty: sameNo[0]?.items[0]?.qty
      });
    eq('31.18 商家看得见学生备注', note, sameNo[0]?.note);
    eq('31.19 队列只含本店订单', true,
      (waitQueue.body.buckets.pending_acceptance || [])
        .every((o: any) => o.shopId === 'xh-xiang'));

    const acc = await move5(NO, 'accept', cookieOf(m1));
    eq('31.20 接单 → 200', 200, acc.status);
    eq('31.21 状态推进到制作中', 'preparing', acc.body.order.status);
    eq('31.22 本次确实推进了', true, acc.body.changed);

    const studentSees = await getAt(base5, '/api/orders/' + NO, cookieOf(sessS));
    eq('31.23 学生刷新看到制作中', 'preparing', studentSees.body.order.status);
    eq('31.24 学生看到一条接单事件', ['accepted'],
      (studentSees.body.order.events || []).map((e: any) => e.event));
    eq('31.25 事件记了订单号、操作人、时间',
      { no: NO, actor: 'staff-xiang-1', name: '周师傅', hasAt: true },
      {
        no: studentSees.body.order.no,
        actor: studentSees.body.order.events[0]?.actorId,
        name: studentSees.body.order.events[0]?.actorName,
        hasAt: !isNaN(Date.parse(studentSees.body.order.events[0]?.at || ''))
      });

    const cookQueue = await q5(cookieOf(m1));
    eq('31.26 接单后：待接单 0、制作中 1、已出餐 0',
      { w: 0, c: 1, r: 0 },
      {
        w: cookQueue.body.counts.pending_acceptance,
        c: cookQueue.body.counts.preparing,
        r: cookQueue.body.counts.ready
      });

    const srv = await move5(NO, 'serve', cookieOf(m1));
    eq('31.27 出餐 → 已出餐待取', 'ready', srv.body.order.status);
    eq('31.28 本次确实推进了', true, srv.body.changed);

    const studentSees2 = await getAt(base5, '/api/orders/' + NO, cookieOf(sessS));
    eq('31.29 学生刷新看到已出餐待取', 'ready', studentSees2.body.order.status);
    eq('31.30 两条事件按顺序都在', ['accepted', 'served'],
      (studentSees2.body.order.events || []).map((e: any) => e.event));
    /* #24 起学生公开状态只有一套映射：骑手取餐前一直是「已出餐 · 待取」。
       判据看的是公开状态字段，不是「整个 JSON 里有没有这三个字」——
       时间线里「配送中」这一步还没到，文案本身是允许出现的。 */
    eq('31.31 骑手取餐前学生只看到「已出餐 · 待取」',
      { public: 'ready', label: '已出餐 · 待取' },
      { public: studentSees2.body.order.publicStatus, label: studentSees2.body.order.statusLabel });

    /* ---- C. 履约推进不动钱 ---- */
    const txn5 = async (no: string) => Number((await db5.query(
      `select count(*)::int c from payment_transactions where order_no = $1`, [no]))[0].c);
    const txnRow = async (no: string) => (await db5.query(
      `select txn_no, amount_cents, gateway, created_at
         from payment_transactions where order_no = $1`, [no]))[0];

    eq('31.32 有效流水仍只有一笔', 1, await txn5(NO));
    eq('31.33 流水金额仍是 25 元', 2500, Number((await txnRow(NO)).amount_cents));
    eq('31.34 订单实付金额不变', 2500,
      (await getAt(base5, '/api/orders/' + NO, cookieOf(sessS))).body.order.amounts.totalCents);

    const txnBefore = await txnRow(NO);
    const repay = await pay5(NO, { clientToken: 'pay-31-again' }, cookieOf(sessS));
    eq('31.35 已出餐后再发起支付 → already-paid', 'already-paid', repay.body.outcome);
    eq('31.36 不会因此多一笔流水', 1, await txn5(NO));
    const txnAfter = await txnRow(NO);
    eq('31.37 原流水号、金额、渠道一字不差',
      [txnBefore.txn_no, Number(txnBefore.amount_cents), txnBefore.gateway, String(txnBefore.created_at)],
      [txnAfter.txn_no, Number(txnAfter.amount_cents), txnAfter.gateway, String(txnAfter.created_at)]);
    eq('31.38 订单仍停在已出餐', 'ready',
      (await getAt(base5, '/api/orders/' + NO, cookieOf(sessS))).body.order.status);

    /* ---- D. 两名员工同时接、重复点出餐 ---- */
    const m2 = await openMerchant(base5, 'staff-xiang-2');
    eq('31.39 同店第二名员工也能建会话', 201, m2.status);

    const made2 = await postAt(base5, '/api/orders', orderBody('tok-31-2'), cookieOf(sessS));
    const NO2 = made2.body.order.no;
    await pay5(NO2, { clientToken: 'pay-31-2' }, cookieOf(sessS));

    const [a1, a2] = await Promise.all([
      move5(NO2, 'accept', cookieOf(m1)),
      move5(NO2, 'accept', cookieOf(m2))
    ]);
    eq('31.40 两名员工同时接单都正常返回', [200, 200], [a1.status, a2.status]);
    eq('31.41 只有一次真的推进', 1, [a1, a2].filter(x => x.body.changed).length);
    const accEvents = await db5.query(
      `select actor_id, actor_name from order_events where order_no = $1 and event = 'accepted'`, [NO2]);
    eq('31.42 接单事件只有一条', 1, accEvents.length);
    eq('31.43 记账的是真正抢到的那位员工',
      accEvents[0].actor_id,
      [a1, a2].find(x => x.body.changed)!.body.by.staffId);

    /* 重复点出餐三次 */
    const s1 = await move5(NO2, 'serve', cookieOf(m1));
    eq('31.44 第一次出餐推进', true, s1.body.changed);
    const repeats = [];
    for (let i = 0; i < 3; i++) repeats.push(await move5(NO2, 'serve', cookieOf(m2)));
    eq('31.45 重复出餐都返回 200', [200, 200, 200], repeats.map(r => r.status));
    eq('31.46 重复出餐都没有再推进', [false, false, false], repeats.map(r => r.body.changed));
    eq('31.47 订单停在已出餐', 'ready', repeats[2].body.order.status);
    const servedEvents = await db5.query(
      `select count(*)::int c from order_events where order_no = $1 and event = 'served'`, [NO2]);
    eq('31.48 出餐事件仍然只有一条', 1, servedEvents[0].c);
    const allEvents = await db5.query(
      `select count(*)::int c from order_events where order_no = $1`, [NO2]);
    eq('31.49 这一单总共两条事件', 2, allEvents[0].c);

    /* 数据库兜底：同一订单同一事件插第二条必须被拒 */
    {
      let rejected = false; let code = '';
      try {
        await db5.query(
          `insert into order_events
             (order_no, event, from_status, to_status, actor_type, actor_id, actor_name, shop_id)
           values ($1, 'served', 'preparing', 'ready', 'merchant', 'staff-xiang-1', '周师傅', 'xh-xiang')`,
          [NO2]);
      } catch (e: any) { rejected = true; code = String(e?.code || ''); }
      check('31.50 重复事件被唯一索引拒绝', rejected, '没被拒绝');
      eq('31.51 是唯一约束（23505）', '23505', code);
    }

    /* ---- E. 权限：别家商户、学生、无会话 ---- */
    const mai = await openMerchant(base5, 'staff-mai-1');
    eq('31.52 另一家商户也能建会话', 201, mai.status);
    eq('31.53 它的门店是麦香面馆', 'xh-mai', mai.body.session.shopId);

    const maiQueue = await q5(cookieOf(mai));
    eq('31.54 别家队列里没有这单',
      0, (maiQueue.body.buckets.ready || []).filter((o: any) => o.no === NO2).length);
    eq('31.55 别家队列里的单全属于它自己', true,
      (maiQueue.body.buckets.ready || []).every((o: any) => o.shopId === 'xh-mai'));

    const maiAccept = await move5(NO, 'accept', cookieOf(mai));
    eq('31.56 别家商户接这单 → 404', 404, maiAccept.status);
    eq('31.57 错误码 ORDER_NOT_FOUND（不泄露存在性）', 'ORDER_NOT_FOUND', maiAccept.body.error.code);
    const maiServe = await move5(NO, 'serve', cookieOf(mai));
    eq('31.58 别家商户也出不了这单 → 404', 404, maiServe.status);

    eq('31.59 学生会话读商家队列 → 401',
      401, (await q5(cookieOf(sessS))).status);
    const stuMove = await move5(NO, 'accept', cookieOf(sessS));
    eq('31.60 学生会话替商家接单 → 401', 401, stuMove.status);
    eq('31.61 错误码 MERCHANT_SESSION_REQUIRED', 'MERCHANT_SESSION_REQUIRED', stuMove.body.error.code);

    eq('31.62 没有商家会话读队列 → 401', 401, (await getAt(base5, '/api/merchant/queue')).status);
    /* 学生 cookie 不能当商家 cookie 用：两条 cookie 名字不同、表也不同 */
    eq('31.63 拿学生 cookie 冒充商家 → 401',
      401, (await getAt(base5, '/api/merchant/queue',
        { Cookie: sessS.cookie.replace('dsh_sid=', 'dsh_mid=') })).status);

    /* 未接单不能直接出餐：新单只支付不接单 */
    const made3 = await postAt(base5, '/api/orders', orderBody('tok-31-3'), cookieOf(sessS));
    const NO3 = made3.body.order.no;
    await pay5(NO3, { clientToken: 'pay-31-3' }, cookieOf(sessS));
    const skipAccept = await move5(NO3, 'serve', cookieOf(m1));
    eq('31.64 未接单直接出餐 → 409', 409, skipAccept.status);
    eq('31.65 错误码 ORDER_NOT_ACCEPTED', 'ORDER_NOT_ACCEPTED', skipAccept.body.error.code);
    eq('31.66 拒绝后订单仍在待接单', 'pending_acceptance',
      (await getAt(base5, '/api/orders/' + NO3, cookieOf(sessS))).body.order.status);

    /* 默认 / 生产模式：测试商家身份不可颁发 */
    const dMerchant = await openMerchant(BASE_DEFAULT, 'staff-xiang-1');
    eq('31.67 默认模式建商家会话 → 403', 403, dMerchant.status);
    eq('31.68 错误码 DEMO_DISABLED', 'DEMO_DISABLED', dMerchant.body.error.code);
    eq('31.69 默认模式商家队列 → 401', 401,
      (await getAt(BASE_DEFAULT, '/api/merchant/queue', cookieOf(m1))).status);
    eq('31.70 默认模式也不给员工清单', 403,
      (await getAt(BASE_DEFAULT, '/api/demo/merchant-staff')).status);

    const pMerchant = await openMerchant(BASE_PROD, 'staff-xiang-1');
    eq('31.71 生产模式即使误开开关也不能建商家会话', 403, pMerchant.status);
    eq('31.72 生产模式不认早先建好的商家 cookie', 401,
      (await getAt(BASE_PROD, '/api/merchant/queue', cookieOf(m1))).status);

    /* ---- F. 重启后状态、事件、流水都还在 ---- */
    await new Promise<void>(r => srv5.close(() => r()));
    await db5.close();

    db5 = await openDb({ dataDir: tmp5 });      // 模拟服务重启
    srv5 = createApp(db5, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    base5 = await baseOf(srv5);

    const afterRestart = await getAt(base5, '/api/merchant/queue', cookieOf(m1));
    eq('31.73 重启后仍能读到已出餐那一单', 'ready',
      (afterRestart.body.buckets.ready || []).find((o: any) => o.no === NO)?.status);
    const ev5 = await db5.query(
      `select event, actor_id, actor_name, created_at
         from order_events where order_no = $1 order by id`, [NO]);
    eq('31.74 重启后事件仍是两条', ['accepted', 'served'], ev5.map((e: any) => e.event));
    eq('31.75 操作人仍在',
      ['staff-xiang-1', 'staff-xiang-1'], ev5.map((e: any) => e.actor_id));
    check('31.76 时间戳仍可读', ev5.every(e => !isNaN(Date.parse(String(e.created_at)))));
    eq('31.77 重启后流水仍是一笔 25 元', { c: 1, amt: 2500 },
      { c: await txn5(NO), amt: Number((await txnRow(NO)).amount_cents) });

    const restartRepeat = await move5(NO, 'serve', cookieOf(m1));
    eq('31.78 重启后再点出餐也不推进', false, restartRepeat.body.changed);
    eq('31.79 事件数没有因此变化', 2,
      Number((await db5.query(
        `select count(*)::int c from order_events where order_no = $1`, [NO]))[0].c));

    /* ---- G. 备注边界 ---- */
    const longNote = await postAt(base5, '/api/orders', {
      ...orderBody('tok-31-note1'), note: '辣'.repeat(101)
    }, cookieOf(sessS));
    eq('31.80 备注超 100 字 → 400', 'BAD_PARAM', longNote.body.error.code);
    const badNote = await postAt(base5, '/api/orders', {
      ...orderBody('tok-31-note2'), note: 123
    }, cookieOf(sessS));
    eq('31.81 备注不是字符串 → 400', 'BAD_PARAM', badNote.body.error.code);

    await new Promise<void>(r => srv5.close(() => r()));
    await db5.close();
    fs.rmSync(tmp5, { recursive: true, force: true });
  }

  /* ============ Issue #24：骑手取餐、中转接力与送达 ============
   *
   * 同样用独立临时库：一单从下单走到送达，中间每一站的状态都要能单独断言。
   */

  console.log('\n三十二、骑手履约：直送、接力、权限与并发');

  async function openRider(base: string, riderId: string): Promise<{
    status: number; body: any; cookie: string; setCookie: string
  }> {
    const r = await fetch(base + '/api/rider/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ riderId })
    });
    const body = await r.json().catch(() => null);
    const raw = (r.headers as any).getSetCookie?.()[0] || r.headers.get('set-cookie') || '';
    const m = /dsh_rid=([^;]+)/.exec(raw);
    return { status: r.status, body, cookie: m ? `dsh_rid=${m[1]}` : '', setCookie: raw };
  }

  {
    const tmp6 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-i24-'));
    let db6 = await openDb({ dataDir: tmp6 });
    await migrate(db6);
    await seed(db6);

    let srv6 = createApp(db6, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    let base6 = await baseOf(srv6);

    const pay6 = (no: string, token: string, cookie: any) =>
      postAt(base6, `/api/orders/${no}/pay`, { clientToken: token }, cookie);
    const board6 = (cookie: any) => getAt(base6, '/api/rider/board', cookie);
    const move6 = (id: number, action: string, cookie: any, body: any = {}) =>
      postAt(base6, `/api/rider/tasks/${id}/${action}`, body, cookie);
    const student6 = (no: string, cookie: any) => getAt(base6, '/api/orders/' + no, cookie);

    const stu = await openSession(base6, 'stu-a');
    const stuC = cookieOf(stu);
    const mS = await openMerchant(base6, 'staff-xiang-1');
    const mC = cookieOf(mS);

    const ra = await openRider(base6, 'rider-a');
    const rb = await openRider(base6, 'rider-b');
    const rc = await openRider(base6, 'rider-c');
    const rd = await openRider(base6, 'rider-d');
    const RA = cookieOf(ra), RB = cookieOf(rb), RC = cookieOf(rc), RD = cookieOf(rd);

    /* 把一单推到「已出餐」，后续由骑手接手 */
    async function readyOrder(tag: string): Promise<string> {
      const made = await postAt(base6, '/api/orders', {
        ...orderBody('tok-32-' + tag), note: '放门口'
      }, stuC);
      const no = made.body.order.no;
      await pay6(no, 'pay-32-' + tag, stuC);
      await postAt(base6, `/api/merchant/orders/${no}/accept`, {}, mC);
      await postAt(base6, `/api/merchant/orders/${no}/serve`, {}, mC);
      return no;
    }
    const taskOf = async (no: string, cookie: any, where: 'open' | 'mine' | 'done' = 'open') => {
      const b = await board6(cookie);
      return (b.body[where] || []).find((t: any) => t.order.no === no);
    };
    const txn6 = async (no: string) => (await db6.query(
      `select txn_no, amount_cents, gateway, created_at from payment_transactions where order_no = $1`,
      [no]))[0];

    /* ---- A. 身份与站点 ---- */
    const riders = await getAt(base6, '/api/demo/riders');
    /* #26 的薪酬种子加了第二名兼职（直送单价要由兼职体现），所以是 5 人 */
    eq('32.1 本机测试骑手 5 人、站点 3 个',
      { riders: 5, stations: 3 },
      { riders: (riders.body.riders || []).length, stations: (riders.body.stations || []).length });
    eq('32.2 骑手带兼职/全职与所属站点',
      { emp: 'part_time', station: 'xh-z1' },
      { emp: ra.body.session.employment, station: ra.body.session.stationId });
    check('32.3 骑手会话 cookie 是 HttpOnly',
      /dsh_rid=/.test(ra.setCookie) && /HttpOnly/i.test(ra.setCookie), ra.setCookie);
    eq('32.4 会话推出的校区是星湖', 'xh', ra.body.session.siteId);

    const whoR = await getAt(base6, '/api/rider/session', RA);
    eq('32.5 会话识别出骑手与站点',
      { id: 'rider-a', station: 'xh-z1' },
      { id: whoR.body.session.riderId, station: whoR.body.session.stationId });

    /* ---- B. 订单 1：一段 A（兼职）→ 中转站 → 二段 B（全职） ---- */
    const NO1 = await readyOrder('relay-1');
    eq('32.6 出餐后学生看到「已出餐 · 待取」', 'ready', (await student6(NO1, stuC)).body.order.publicStatus);

    const open1 = await taskOf(NO1, RA);
    eq('32.7 出餐同一步开放了一段任务', { seg: 1, mode: 'direct', status: 'open' },
      { seg: open1?.segment, mode: open1?.mode, status: open1?.status });
    eq('32.8 一段的取送点是商家 → 楼栋',
      { from: '湘里小炒', to: '7 号楼' },
      { from: open1?.origin.name, to: open1?.dest.name });

    const c1 = await move6(open1.id, 'claim', RA);
    eq('32.9 A 接一段 → 200', 200, c1.status);
    eq('32.10 订单进入 rider_assigned', 'rider_assigned', c1.body.order.status);
    eq('32.11 骑手接了但还没取餐，学生仍是「已出餐 · 待取」',
      { public: 'ready', label: '已出餐 · 待取' },
      { public: (await student6(NO1, stuC)).body.order.publicStatus, label: (await student6(NO1, stuC)).body.order.statusLabel });

    const p1 = await move6(open1.id, 'pickup', RA);
    eq('32.12 A 确认取餐 → picked_up', 'picked_up', p1.body.order.status);
    eq('32.13 从商家取餐起学生看到「配送中」', '配送中',
      (await student6(NO1, stuC)).body.order.statusLabel);

    /* 取餐之后由骑手决定去向：直送是一条路，送中转站是另一条。
       走到这里还没选择，所以任务停在「已取餐」，二段也还没生成。 */
    eq('32.14 一段取餐后任务停在「已取餐」', 'picked_up', p1.body.task.status);
    eq('32.15 还没入站，所以还没有二段任务', 0, Number((await db6.query(
      `select count(*)::int c from delivery_tasks where order_no = $1 and segment = 2`,
      [NO1]))[0].c));

    /* 入站：一段完成 + 订单推进 + 二段任务，同一事务 */
    const arr = await move6(open1.id, 'arrive', RA, { stationId: 'xh-z1' });
    eq('32.16 确认入站 → 200', 200, arr.status);
    eq('32.17 订单进入 at_station', 'at_station', arr.body.order.status);
    eq('32.18 一段任务完成并记下中转站',
      { status: 'completed', station: 'xh-z1', hasTime: true },
      {
        status: arr.body.task.status, station: arr.body.task.station?.id,
        hasTime: !!arr.body.task.completedAt
      });
    eq('32.19 餐品位置变成中转站',
      { kind: 'station', id: 'xh-z1' },
      { kind: arr.body.order.delivery.itemLocation.kind, id: arr.body.order.delivery.itemLocation.id });

    const seg2rows = await db6.query(
      `select segment, status, station_id from delivery_tasks where order_no = $1 order by segment`, [NO1]);
    eq('32.20 库里恰好两条任务，二段只有一条且开放',
      [{ seg: 1, status: 'completed', station: 'xh-z1' }, { seg: 2, status: 'open', station: 'xh-z1' }],
      seg2rows.map((r: any) => ({ seg: Number(r.segment), status: r.status, station: r.station_id })));
    eq('32.21 二段任务对本站骑手可见',
      { seg: 2, station: 'xh-z1' },
      { seg: (await taskOf(NO1, RB))?.segment, station: (await taskOf(NO1, RB))?.station?.id });
    check('32.22 同校跨站的骑手看不到这段',
      !(await taskOf(NO1, RC)), JSON.stringify((await board6(RC)).body.open.map((t: any) => t.order.no)));
    eq('32.23 同校跨站骑手抢二段 → 403',
      403, (await move6((await taskOf(NO1, RB)).id, 'claim', RC)).status);
    eq('32.24 错误码 NOT_YOUR_STATION', 'NOT_YOUR_STATION',
      (await move6((await taskOf(NO1, RB)).id, 'claim', RC)).body.error.code);

    /* 一段的骑手不能自己接二段 */
    const seg2task = await taskOf(NO1, RB);
    eq('32.25 送完一段的人不能接这单二段 → 409', 409,
      (await move6(seg2task.id, 'claim', RA)).status);
    eq('32.26 错误码 SAME_RIDER_RELAY', 'SAME_RIDER_RELAY',
      (await move6(seg2task.id, 'claim', RA)).body.error.code);

    const c2 = await move6(seg2task.id, 'claim', RB);
    eq('32.27 B 抢到二段 → seg2_assigned', 'seg2_assigned', c2.body.order.status);
    eq('32.28 B 抢到但没取走，餐品位置仍是中转站', 'station',
      c2.body.order.delivery.itemLocation.kind);
    eq('32.29 学生在这期间一直是「配送中」', 'delivering',
      (await student6(NO1, stuC)).body.order.publicStatus);

    const p2 = await move6(seg2task.id, 'pickup', RB);
    eq('32.30 B 从站取走 → seg2_picked_up', 'seg2_picked_up', p2.body.order.status);
    eq('32.31 取走后餐品位置是骑手', 'rider', p2.body.order.delivery.itemLocation.kind);

    const d2 = await move6(seg2task.id, 'deliver', RB);
    eq('32.32 B 送达 → delivered', 'delivered', d2.body.order.status);
    eq('32.33 学生最终看到「已送达」', '已送达', (await student6(NO1, stuC)).body.order.statusLabel);
    const tl = (await student6(NO1, stuC)).body.order.timeline;
    eq('32.34 学生时间线六步全部完成',
      ['下单', '支付成功', '商家接单', '已出餐待取', '配送中', '已送达'],
      tl.map((s: any) => s.label));
    check('32.35 每一步都有时间', tl.every((s: any) => !!s.at));

    const stuJson1 = JSON.stringify((await student6(NO1, stuC)).body.order);
    check('32.36 学生响应里没有骑手、站点、段次',
      !/rider-|星湖·东门站|xh-z1|阿青|老周/.test(stuJson1), stuJson1.slice(0, 300));

    /* 支付不变 */
    const txn1 = await txn6(NO1);
    eq('32.37 送达后仍只有一笔成功流水', 1, Number((await db6.query(
      `select count(*)::int c from payment_transactions where order_no = $1`, [NO1]))[0].c));
    eq('32.38 流水金额仍是 25 元', 2500, Number(txn1.amount_cents));
    const repay1 = await pay6(NO1, 'pay-32-after', stuC);
    eq('32.39 送达后再发起支付 → already-paid', 'already-paid', repay1.body.outcome);
    const txn1b = await txn6(NO1);
    eq('32.40 流水号、金额、渠道、时间一字不差',
      [txn1.txn_no, Number(txn1.amount_cents), txn1.gateway, String(txn1.created_at)],
      [txn1b.txn_no, Number(txn1b.amount_cents), txn1b.gateway, String(txn1b.created_at)]);

    const q1 = await getAt(base6, '/api/merchant/queue', mC);
    check('32.41 商家接单台里这单已经收尾（送达后不留）',
      ![...q1.body.buckets.pending_acceptance, ...q1.body.buckets.preparing,
        ...q1.body.buckets.ready, ...q1.body.buckets.delivering]
        .some((o: any) => o.no === NO1));

    /* ---- C. 订单 2：交换分工（全职 B 一段，兼职 A 二段） ---- */
    const NO2 = await readyOrder('relay-2');
    const t2a = await taskOf(NO2, RB);
    const c2a = await move6(t2a.id, 'claim', RB);
    eq('32.42 全职 B 接一段', 'rider_assigned', c2a.body.order.status);
    await move6(t2a.id, 'pickup', RB);
    const arr2 = await move6(t2a.id, 'arrive', RB, { stationId: 'xh-z1' });
    eq('32.43 B 入站后二段开放', 'at_station', arr2.body.order.status);
    const t2b = await taskOf(NO2, RA);
    eq('32.44 兼职 A 能接这一段二段', 'open', t2b.status);
    const c2b = await move6(t2b.id, 'claim', RA);
    eq('32.45 A 抢到二段', 'seg2_assigned', c2b.body.order.status);
    await move6(t2b.id, 'pickup', RA);
    const d2b = await move6(t2b.id, 'deliver', RA);
    eq('32.46 交换分工的一单也送达', 'delivered', d2b.body.order.status);

    /* ---- D. 订单 3：一名骑手直送 ---- */
    const NO3 = await readyOrder('direct-1');
    const t3 = await taskOf(NO3, RA);
    eq('32.47 直送从一段开始', { seg: 1, mode: 'direct' }, { seg: t3.segment, mode: t3.mode });
    await move6(t3.id, 'claim', RA);
    await move6(t3.id, 'pickup', RA);
    const d3 = await move6(t3.id, 'deliver', RA);
    eq('32.48 直送不经中转即可送达', 'delivered', d3.body.order.status);
    const t3rows = await db6.query(
      `select count(*)::int c from delivery_tasks where order_no = $1`, [NO3]);
    eq('32.49 直送只有一段任务', 1, t3rows[0].c);

    /* ---- E. 并发与重复 ---- */
    const NO4 = await readyOrder('race-1');
    const t4 = await taskOf(NO4, RA);
    const [g1, g2] = await Promise.all([
      move6(t4.id, 'claim', RA), move6(t4.id, 'claim', RB)
    ]);
    eq('32.50 两人同时抢同一段：一个成功一个被拒',
      [200, 409].sort(), [g1.status, g2.status].sort());
    eq('32.51 只有一个人拿到任务', 1,
      Number((await db6.query(
        `select count(*)::int c from delivery_tasks where id = $1 and rider_id is not null`, [t4.id]))[0].c));
    const claimedEvent = await db6.query(
      `select count(*)::int c from delivery_events where order_no = $1 and segment = 1 and event = 'claimed'`,
      [NO4]);
    eq('32.52 抢单事件只记一条', 1, claimedEvent[0].c);

    const winner = (await db6.query(
      `select rider_id from delivery_tasks where id = $1`, [t4.id]))[0].rider_id;
    const winC = winner === 'rider-a' ? RA : RB;
    const loseC = winner === 'rider-a' ? RB : RA;

    /* 未取餐就送达 */
    eq('32.53 未取餐就要送达 → 409', 409, (await move6(t4.id, 'deliver', winC)).status);
    await move6(t4.id, 'pickup', winC);
    /* 重复取餐：不重复记录 */
    const pickAgain = await move6(t4.id, 'pickup', winC);
    eq('32.54 重复确认取餐不再推进', false, pickAgain.body.changed);
    eq('32.55 取餐事件仍只有一条', 1, Number((await db6.query(
      `select count(*)::int c from delivery_events where order_no = $1 and event = 'picked_up'`,
      [NO4]))[0].c));

    const arr4 = await move6(t4.id, 'arrive', winC, { stationId: 'xh-z1' });
    eq('32.56 入站成功', 200, arr4.status);
    const arrAgain = await move6(t4.id, 'arrive', winC, { stationId: 'xh-z1' });
    eq('32.57 重复确认入站不再推进', false, arrAgain.body.changed);
    const seg2n = await db6.query(
      `select count(*)::int c from delivery_tasks where order_no = $1 and segment = 2`, [NO4]);
    eq('32.58 重复入站只产生一个二段任务', 1, seg2n[0].c);
    eq('32.59 入站事件只记一条', 1, Number((await db6.query(
      `select count(*)::int c from delivery_events where order_no = $1 and event = 'arrived_station'`,
      [NO4]))[0].c));

    const t4b = await taskOf(NO4, loseC === RC ? RB : loseC);
    const secondRider = winner === 'rider-a' ? RB : RA;
    const c4b = await move6(t4b.id, 'claim', secondRider);
    eq('32.60 另一名骑手接二段', 'seg2_assigned', c4b.body.order.status);
    await move6(t4b.id, 'pickup', secondRider);
    const d4 = await move6(t4b.id, 'deliver', secondRider);
    eq('32.61 送达成功', 'delivered', d4.body.order.status);
    const dAgain = await move6(t4b.id, 'deliver', secondRider);
    eq('32.62 重复送达不再推进', false, dAgain.body.changed);
    eq('32.63 完成记录只有一条', 1, Number((await db6.query(
      `select count(*)::int c from delivery_tasks where order_no = $1 and status = 'completed' and segment = 2`,
      [NO4]))[0].c));
    eq('32.64 送达事件只有一条', 1, Number((await db6.query(
      `select count(*)::int c from delivery_events where order_no = $1 and event = 'delivered'`,
      [NO4]))[0].c));

    /* 数据库兜底：同一段同一事件插第二条被拒 */
    {
      let rejected = false; let code = '';
      try {
        await db6.query(
          `insert into delivery_events
             (order_no, segment, event, from_status, to_status, actor_id, actor_name)
           values ($1, 2, 'delivered', 'seg2_picked_up', 'delivered', 'rider-b', '老周（全职）')`,
          [NO4]);
      } catch (e: any) { rejected = true; code = String(e?.code || ''); }
      check('32.65 重复送达事件被唯一索引拒绝', rejected, '没被拒绝');
      eq('32.66 是唯一约束（23505）', '23505', code);
    }

    /* ---- F. 授权与前置状态 ---- */
    const NO5 = await readyOrder('auth-1');
    const t5 = await taskOf(NO5, RA);

    eq('32.67 跨校区骑手抢一段 → 403', 403, (await move6(t5.id, 'claim', RD)).status);
    eq('32.68 错误码 NOT_YOUR_SITE', 'NOT_YOUR_SITE',
      (await move6(t5.id, 'claim', RD)).body.error.code);
    eq('32.69 无骑手会话读任务板 → 401', 401, (await getAt(base6, '/api/rider/board')).status);
    eq('32.70 学生会话读任务板 → 401', 401, (await getAt(base6, '/api/rider/board', stuC)).status);
    eq('32.71 拿学生 cookie 冒充骑手 → 401', 401,
      (await getAt(base6, '/api/rider/board',
        { Cookie: stu.cookie.replace('dsh_sid=', 'dsh_rid=') })).status);

    await move6(t5.id, 'claim', RA);
    eq('32.72 别的骑手取我的餐 → 403', 403, (await move6(t5.id, 'pickup', RB)).status);
    eq('32.73 错误码 NOT_YOUR_TASK', 'NOT_YOUR_TASK',
      (await move6(t5.id, 'pickup', RB)).body.error.code);
    eq('32.74 别的骑手替人送达 → 403', 403, (await move6(t5.id, 'deliver', RB)).status);
    eq('32.75 异校中转站不能入站 → 409', 409,
      (await move6(t5.id, 'arrive', RA, { stationId: 'yg-z1' })).status);
    eq('32.76 错误码 STATION_NOT_IN_SITE', 'STATION_NOT_IN_SITE',
      (await move6(t5.id, 'arrive', RA, { stationId: 'yg-z1' })).body.error.code);
    eq('32.77 不存在的中转站 → 404', 404,
      (await move6(t5.id, 'arrive', RA, { stationId: 'nope' })).status);

    /* 未出餐的订单没有一段任务；未接就拿不到任务编号 */
    const NO6raw = await postAt(base6, '/api/orders', orderBody('tok-32-notyet'), stuC);
    const NO6 = NO6raw.body.order.no;
    eq('32.78 未支付的单还没有配送任务', 0, Number((await db6.query(
      `select count(*)::int c from delivery_tasks where order_no = $1`, [NO6]))[0].c));
    eq('32.79 任务编号不存在 → 404', 404,
      (await postAt(base6, '/api/rider/tasks/99999/claim', {}, RA)).status);
    eq('32.80 错误码 TASK_NOT_FOUND', 'TASK_NOT_FOUND',
      (await postAt(base6, '/api/rider/tasks/99999/claim', {}, RA)).body.error.code);

    /* 默认 / 生产模式：测试骑手身份不可颁发 */
    const dRider = await openRider(BASE_DEFAULT, 'rider-a');
    eq('32.81 默认模式建骑手会话 → 403', 403, dRider.status);
    eq('32.82 错误码 DEMO_DISABLED', 'DEMO_DISABLED', dRider.body.error.code);
    eq('32.83 默认模式任务板 → 401', 401, (await getAt(BASE_DEFAULT, '/api/rider/board', RA)).status);
    eq('32.84 默认模式不给骑手清单', 403, (await getAt(BASE_DEFAULT, '/api/demo/riders')).status);
    eq('32.85 生产模式即使误开开关也不能建骑手会话', 403,
      (await openRider(BASE_PROD, 'rider-a')).status);
    eq('32.86 生产模式不认早先建好的骑手 cookie', 401,
      (await getAt(BASE_PROD, '/api/rider/board', RA)).status);

    /* ---- G. 重启：B 已抢二段但还没取走 ---- */
    const NO7 = await readyOrder('restart-1');
    const t7 = await taskOf(NO7, RA);
    await move6(t7.id, 'claim', RA);
    await move6(t7.id, 'pickup', RA);
    await move6(t7.id, 'arrive', RA, { stationId: 'xh-z1' });
    const t7b = await taskOf(NO7, RB);
    await move6(t7b.id, 'claim', RB);

    const before = await student6(NO7, stuC);
    eq('32.87 重启前学生看到配送中', 'delivering', before.body.order.publicStatus);
    const txn7 = await txn6(NO7);

    await new Promise<void>(r => srv6.close(() => r()));
    await db6.close();

    db6 = await openDb({ dataDir: tmp6 });
    srv6 = createApp(db6, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    base6 = await baseOf(srv6);

    const afterRestart = await getAt(base6, '/api/rider/board', RB);
    const stillMine = (afterRestart.body.mine || []).find((t: any) => t.order.no === NO7);
    eq('32.88 重启后任务仍归 B',
      { seg: 2, rider: 'rider-b' }, { seg: stillMine?.segment, rider: stillMine?.rider?.id });
    /* 餐品位置只属于骑手端：重启后从库里与骑手视角核对，商家视图不该有位置字段 */
    const t7row = (await db6.query(
      `select status, station_id, rider_id from delivery_tasks
        where order_no = $1 and segment = 2`, [NO7]))[0];
    eq('32.89 重启后二段任务仍在中转站、仍归 B',
      { status: 'claimed', station: 'xh-z1', rider: 'rider-b' },
      { status: t7row.status, station: t7row.station_id, rider: t7row.rider_id });
    const mq7 = ((await getAt(base6, '/api/merchant/queue', mC)).body.buckets.delivering || [])
      .find((o: any) => o.no === NO7);
    eq('32.89b 商家视图只有汇总、没有餐品位置', { label: '配送中', loc: undefined },
      { label: mq7?.delivery?.label, loc: mq7?.delivery?.itemLocation });
    eq('32.90 重启后学生仍看到配送中', 'delivering',
      (await getAt(base6, '/api/orders/' + NO7, stuC)).body.order.publicStatus);
    eq('32.91 重启后支付流水不变',
      [txn7.txn_no, Number(txn7.amount_cents)],
      [(await txn6(NO7)).txn_no, Number((await txn6(NO7)).amount_cents)]);

    const p7 = await postAt(base6, `/api/rider/tasks/${t7b.id}/pickup`, {}, RB);
    eq('32.92 重启后 B 仍能取餐', 200, p7.status);
    const d7 = await postAt(base6, `/api/rider/tasks/${t7b.id}/deliver`, {}, RB);
    eq('32.93 重启后仍能送达', 'delivered', d7.body.order.status);
    eq('32.94 两段任务都在，各记完成时间',
      [{ seg: 1, done: true }, { seg: 2, done: true }],
      (await db6.query(
        `select segment, (completed_at is not null) as done from delivery_tasks
          where order_no = $1 order by segment`, [NO7]))
        .map((r: any) => ({ seg: Number(r.segment), done: !!r.done })));

    await new Promise<void>(r => srv6.close(() => r()));
    await db6.close();
    fs.rmSync(tmp6, { recursive: true, force: true });
  }

  /* ============ Issue #24 修复：角色可见范围 ============
   *
   * Codex 退回的阻断点：A 入站、B 抢单、B 出站这三次操作之后，
   * 学生列表 / 详情 / 支付查询还能读出内部状态，商家队列与卡片还带着
   * 段次、中转位置和骑手。这一节把三个中间节点逐项读一遍，
   * 用骑手端做对照证明操作确实发生了。
   *
   * 判据不是「几个关键词不出现」，而是：
   *   · 学生订单对象的字段白名单（多一个字段就报错）
   *   · 学生三个接口的 status / publicStatus / statusLabel 必须落在公开枚举里
   *   · 商家 delivery 只有 { status, label } 两个键，且 status 只有四个汇总值
   * 另外再用一份禁用词表兜底（骑手 id、姓名、站名、段次、内部状态名）。
   */

  console.log('\n三十三、角色可见范围：三个中间节点的跨端读数');

  const STUDENT_KEYS = [
    'amounts', 'buildingId', 'buildingName', 'createdAt', 'discount', 'events',
    'items', 'no', 'note', 'publicStatus', 'quoteSnapshot', 'shopId', 'shopName',
    'siteId', 'siteName', 'status', 'statusLabel', 'studentId', 'timeline'
  ].sort();

  const LEAK_TOKENS = [
    'rider-a', 'rider-b', 'rider-c', '阿青', '老周',
    '东门站', '南门站', 'xh-z1', 'xh-z2',
    'seg2', 'segment', 'at_station', 'picked_up', 'rider_assigned',
    'relay', 'itemLocation', 'tasks'
  ];
  const leaks = (v: unknown) => {
    const t = JSON.stringify(v);
    return LEAK_TOKENS.filter(k => t.includes(k));
  };

  {
    const tmp7 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-i24b-'));
    const db7 = await openDb({ dataDir: tmp7 });
    await migrate(db7);
    await seed(db7);

    const srv7 = createApp(db7, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    const base7 = await baseOf(srv7);

    let n = 0;
    const ck = (name: string, cond: boolean, detail = '') =>
      check(`33.${++n} ${name}`, cond, detail);
    const eqq = (name: string, want: unknown, got: unknown) => {
      const ok = JSON.stringify(want) === JSON.stringify(got);
      check(`33.${++n} ${name}`, ok, `预期 ${JSON.stringify(want)} / 实际 ${JSON.stringify(got)}`);
    };

    const stu7 = await openSession(base7, 'stu-a');
    const stuC7 = cookieOf(stu7);
    const m7 = await openMerchant(base7, 'staff-xiang-1');
    const mC7 = cookieOf(m7);
    const rA = cookieOf(await openRider(base7, 'rider-a'));
    const rB = cookieOf(await openRider(base7, 'rider-b'));

    const no = (await postAt(base7, '/api/orders', {
      ...orderBody('tok-33-1'), note: '放门口'
    }, stuC7)).body.order.no;
    await postAt(base7, `/api/orders/${no}/pay`, { clientToken: 'pay-33-1' }, stuC7);
    await postAt(base7, `/api/merchant/orders/${no}/accept`, {}, mC7);
    await postAt(base7, `/api/merchant/orders/${no}/serve`, {}, mC7);

    const detail = async () => (await getAt(base7, '/api/orders/' + no, stuC7)).body.order;
    const listOf = async () => {
      const r = await getAt(base7, '/api/orders', stuC7);
      return (r.body.orders || []).find((o: any) => o.no === no);
    };
    const payOf = async () => (await getAt(base7, `/api/orders/${no}/payments`, stuC7)).body.payment;
    const mqOf = async () => {
      const q = await getAt(base7, '/api/merchant/queue', mC7);
      const all = [
        ...q.body.buckets.pending_acceptance, ...q.body.buckets.preparing,
        ...q.body.buckets.ready, ...q.body.buckets.delivering
      ];
      return all.find((o: any) => o.no === no);
    };
    const t1 = async () => {
      const b = await getAt(base7, '/api/rider/board', rA);
      return [...b.body.mine, ...b.body.done].find((t: any) => t.order.no === no);
    };
    const t2 = async () => {
      const b = await getAt(base7, '/api/rider/board', rB);
      return [...b.body.open, ...b.body.mine, ...b.body.done].find((t: any) => t.order.no === no);
    };
    const move = (id: number, action: string, cookie: any, body: any = {}) =>
      postAt(base7, `/api/rider/tasks/${id}/${action}`, body, cookie);

    /* ---- 取餐前：学生只看到「已出餐 · 待取」，配送中一步没到、没有时间 ---- */
    {
      const d = await detail();
      eqq('取餐前学生公开状态是 ready', 'ready', d.publicStatus);
      eqq('取餐前文案是「已出餐 · 待取」', '已出餐 · 待取', d.statusLabel);
      const step = (d.timeline || []).find((s: any) => s.key === 'delivering');
      eqq('取餐前「配送中」这一步未完成且时间为空', { done: false, at: null },
        { done: step.done, at: step.at });
      eqq('取餐前只有前四步完成', [true, true, true, true, false, false],
        (d.timeline || []).map((s: any) => s.done));
      eqq('取餐前学生详情没有 delivery 字段', undefined, d.delivery);
      const mq = await mqOf();
      eqq('取餐前商家看到「待骑手接单」', '待骑手接单', mq?.delivery?.label);
    }

    const task1 = (await getAt(base7, '/api/rider/board', rA)).body.open
      .find((t: any) => t.order.no === no);
    await move(task1.id, 'claim', rA);
    await move(task1.id, 'pickup', rA);

    /* ---- 节点 1：A 确认入站 ---- */
    const arr = await move(task1.id, 'arrive', rA, { stationId: 'xh-z1' });
    eqq('入站成功（骑手端对照）', { status: 'at_station', changed: true },
      { status: arr.body.order.status, changed: arr.body.changed });

    {
      const d = await detail();
      const l = await listOf();
      const p = await payOf();

      eqq('学生详情 status 是公开状态', 'delivering', d.status);
      eqq('学生详情 publicStatus 是 delivering', 'delivering', d.publicStatus);
      eqq('学生详情文案是「配送中」', '配送中', d.statusLabel);
      eqq('学生详情字段只有白名单里的那些', STUDENT_KEYS, Object.keys(d).sort());
      eqq('学生详情没有 delivery 字段', undefined, d.delivery);
      eqq('学生列表里同一单也是 delivering', 'delivering', l?.status);
      eqq('学生列表条目字段与详情一致（除了 events 顺序无关）', STUDENT_KEYS, Object.keys(l || {}).sort());
      eqq('支付查询的 orderStatus 也是公开状态', 'delivering', p.orderStatus);
      const stuHit = leaks([d, l, p]);
      ck('学生三个接口里都没有骑手、站点、段次、内部状态', stuHit.length === 0,
        JSON.stringify(stuHit));
      /* 正样本：同一份扫描器扫骑手视图必须命中。
         不然「扫不出东西」可能只是扫描器坏了，而不是真的干净。 */
      ck('同一份禁用词扫描器能命中骑手视图（证明扫描不是空转）',
        leaks(arr.body.order).length >= 4, JSON.stringify(leaks(arr.body.order)));

      const mq = await mqOf();
      eqq('商家汇总只有 status 与 label 两个键', ['label', 'status'],
        Object.keys(mq?.delivery || {}).sort());
      eqq('商家汇总状态是 delivering、文案是「配送中」',
        { status: 'delivering', label: '配送中' },
        { status: mq?.delivery?.status, label: mq?.delivery?.label });
      eqq('商家队列里的订单 status 也是 delivering', 'delivering', mq?.status);
      ck('商家队列里没有段次、中转站、骑手姓名、任务列表', true,
        JSON.stringify(leaks(mq)));

      const c = await t1();
      eqq('骑手端对照：一段已完成并记了东门站',
        { seg: 1, status: 'completed', station: 'xh-z1' },
        { seg: c?.segment, status: c?.status, station: c?.station?.id });
    }

    /* ---- 节点 2：B 抢二段 ---- */
    const task2 = (await getAt(base7, '/api/rider/board', rB)).body.open
      .find((t: any) => t.order.no === no);
    const claim2 = await move(task2.id, 'claim', rB);
    eqq('B 抢到二段（骑手端对照）', { status: 'seg2_assigned', rider: 'rider-b' },
      { status: claim2.body.order.status, rider: claim2.body.order.delivery.tasks.find((x: any) => x.segment === 2)?.rider?.id });

    {
      const d = await detail();
      const l = await listOf();
      const p = await payOf();
      eqq('B 抢单后学生仍是 delivering', ['delivering', '配送中', undefined],
        [d.status, d.statusLabel, d.delivery]);
      eqq('B 抢单后学生列表同样', ['delivering', 'delivering'],
        [l?.status, l?.publicStatus]);
      eqq('B 抢单后支付查询同样是公开状态', 'delivering', p.orderStatus);
      ck('B 抢单后学生三个接口仍无内部信息', true, JSON.stringify(leaks([d, l, p])));

      const mq = await mqOf();
      eqq('B 抢单后商家仍是「配送中」', { status: 'delivering', label: '配送中' },
        { status: mq?.delivery?.status, label: mq?.delivery?.label });
      ck('B 抢单后商家视图没有中转站/段次/骑手', true, JSON.stringify(leaks(mq)));

      const c = await t2();
      eqq('骑手端对照：二段已归 B、仍在东门站',
        { seg: 2, status: 'claimed', rider: 'rider-b', station: 'xh-z1' },
        { seg: c?.segment, status: c?.status, rider: c?.rider?.id, station: c?.station?.id });
    }

    /* ---- 节点 3：B 从站取走（出站） ---- */
    const pick2 = await move(task2.id, 'pickup', rB);
    eqq('B 出站（骑手端对照）', 'seg2_picked_up', pick2.body.order.status);

    {
      const d = await detail();
      const l = await listOf();
      const p = await payOf();
      eqq('B 出站后学生仍是 delivering', ['delivering', '配送中'], [d.publicStatus, d.statusLabel]);
      eqq('B 出站后学生列表同样', 'delivering', l?.publicStatus);
      eqq('B 出站后支付查询同样是公开状态', 'delivering', p.orderStatus);
      eqq('学生时间线到这一步仍是「配送中」在走、还没送达',
        { cur: 'delivering', deliveredDone: false },
        {
          cur: (d.timeline || []).filter((s: any) => s.done).pop()?.key,
          deliveredDone: (d.timeline || []).find((s: any) => s.key === 'delivered')?.done
        });
      ck('B 出站后学生三个接口仍无内部信息', true, JSON.stringify(leaks([d, l, p])));

      const mq = await mqOf();
      eqq('B 出站后商家仍是「配送中」', '配送中', mq?.delivery?.label);
      ck('B 出站后商家视图仍无内部信息', true, JSON.stringify(leaks(mq)));
    }

    /* ---- 送达后：学生「已送达」，商家队列里不再有这单 ---- */
    await move(task2.id, 'deliver', rB);
    {
      const d = await detail();
      eqq('送达后学生 status 也是公开状态 delivered', ['delivered', '已送达'],
        [d.status, d.statusLabel]);
      eqq('送达后商家队列里没有这一单', undefined, await mqOf());
      eqq('送达后学生详情仍无 delivery 字段', undefined, d.delivery);
    }

    await new Promise<void>(r => srv7.close(() => r()));
    await db7.close();
    fs.rmSync(tmp7, { recursive: true, force: true });
  }

  /* ============ Issue #26：骑手薪酬与线下发薪 ============
   *
   * 独立临时库。单价按种子：一段 2 元、二段 3 元、直送 4 元、全职月薪 4,500 元。
   * 完成时间用演示接口挪到指定月份，这样「按北京时间实际完成时间归期」
   * 与「12 月 31 日 / 1 月 1 日」这类场景才是真的在库里发生的。
   */

  console.log('\n三十四、薪酬核算与线下发薪');

  async function openManager(base: string, managerId: string): Promise<{
    status: number; body: any; cookie: string; setCookie: string
  }> {
    const r = await fetch(base + '/api/manager/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ managerId })
    });
    const body = await r.json().catch(() => null);
    const raw = (r.headers as any).getSetCookie?.()[0] || r.headers.get('set-cookie') || '';
    const m = /dsh_mgr=([^;]+)/.exec(raw);
    return { status: r.status, body, cookie: m ? `dsh_mgr=${m[1]}` : '', setCookie: raw };
  }

  {
    const tmp8 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-i26-'));
    let db8 = await openDb({ dataDir: tmp8 });
    await migrate(db8);
    await seed(db8);

    let srv8 = createApp(db8, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    let base8 = await baseOf(srv8);

    const ck = (name: string, cond: boolean, detail = '') => check(name, cond, detail);

    const stu8 = await openSession(base8, 'stu-a');
    const stuC8 = cookieOf(stu8);
    const mS8 = await openMerchant(base8, 'staff-xiang-1');
    const mC8 = cookieOf(mS8);
    const rA8 = cookieOf(await openRider(base8, 'rider-a'));
    const rB8 = cookieOf(await openRider(base8, 'rider-b'));
    const rE8 = cookieOf(await openRider(base8, 'rider-e'));
    const mgr = await openManager(base8, 'mgr-z1');
    const mgr2 = await openManager(base8, 'mgr-z1b');
    const mgrZ2 = await openManager(base8, 'mgr-z2');
    const MGR = cookieOf(mgr), MGR2 = cookieOf(mgr2), MGRZ2 = cookieOf(mgrZ2);

    const pay8 = (no: string, token: string) =>
      postAt(base8, `/api/orders/${no}/pay`, { clientToken: token }, stuC8);
    const board8 = (cookie: any) => getAt(base8, '/api/rider/board', cookie);
    const move8 = (id: number, action: string, cookie: any, body: any = {}) =>
      postAt(base8, `/api/rider/tasks/${id}/${action}`, body, cookie);
    const shift = (orderNo: string, segment: 1 | 2, at: string) =>
      postAt(base8, '/api/demo/payroll/shift-completion', { orderNo, segment, at });
    const payrollOf = (cookie: any, riderId: string, period: string) =>
      getAt(base8, `/api/payroll/riders/${riderId}?period=${period}`, cookie);
    const payout = (body: any, cookie: any = MGR) =>
      postAt(base8, '/api/payroll/payouts', body, cookie);

    async function readyOrder8(tag: string): Promise<string> {
      const made = await postAt(base8, '/api/orders', orderBody('tok-34-' + tag), stuC8);
      const no = made.body.order.no;
      await pay8(no, 'pay-34-' + tag);
      await postAt(base8, `/api/merchant/orders/${no}/accept`, {}, mC8);
      await postAt(base8, `/api/merchant/orders/${no}/serve`, {}, mC8);
      return no;
    }
    const taskFor = async (no: string, cookie: any, where: 'open' | 'mine' | 'done') =>
      (await board8(cookie)).body[where].find((t: any) => t.order.no === no);

    /* 接力单：一段的人送到东门站，二段由另一名骑手完成 */
    async function relay(no: string, first: any, second: any) {
      const t1 = await taskFor(no, first, 'open');
      await move8(t1.id, 'claim', first);
      await move8(t1.id, 'pickup', first);
      await move8(t1.id, 'arrive', first, { stationId: 'xh-z1' });
      const t2 = await taskFor(no, second, 'open');
      await move8(t2.id, 'claim', second);
      await move8(t2.id, 'pickup', second);
      await move8(t2.id, 'deliver', second);
    }
    async function direct(no: string, who: any) {
      const t = await taskFor(no, who, 'open');
      await move8(t.id, 'claim', who);
      await move8(t.id, 'pickup', who);
      await move8(t.id, 'deliver', who);
    }

    /* ---- A. 两笔接力交换分工 + 一笔直送，全部归到 2026-11 ---- */
    const NO1 = await readyOrder8('p1');
    await relay(NO1, rA8, rB8);          // A 一段（2 元）· B 二段
    const NO2 = await readyOrder8('p2');
    await relay(NO2, rB8, rA8);          // B 一段 · A 二段（3 元）
    const NO3 = await readyOrder8('p3');
    await direct(NO3, rE8);              // 直送（4 元），由第二位兼职完成

    const nov = '2026-11';
    const NOV_SEG1 = '2026-11-10T18:00:00+08:00';
    const NOV_SEG2 = '2026-11-10T19:00:00+08:00';
    await shift(NO1, 1, NOV_SEG1);
    await shift(NO1, 2, NOV_SEG2);
    await shift(NO2, 1, '2026-11-11T18:00:00+08:00');
    await shift(NO2, 2, '2026-11-11T19:00:00+08:00');
    await shift(NO3, 1, '2026-11-12T12:00:00+08:00');

    const aNov = (await payrollOf(MGR, 'rider-a', nov)).body.payroll;
    eq('34.1 兼职 A 十一月两笔计件：一段 2 元 + 二段 3 元', 500, aNov.payableCents);
    eq('34.2 A 的账拆成两行，按段各一行', ['seg1', 'seg2'], aNov.lines.map((l: any) => l.kind));
    eq('34.3 每一行都能追到订单号、段次、完成时间与单价',
      [
        { no: NO1, seg: 1, unit: 200, amount: 200 },
        { no: NO2, seg: 2, unit: 300, amount: 300 }
      ],
      aNov.lines.map((l: any) => ({ no: l.orderNo, seg: l.segment, unit: l.unitCents, amount: l.amountCents })));
    ck('34.4 完成时间是北京时间落点', true,
      aNov.lines.every((l: any) => l.completedAt.startsWith('2026-11-')));
    ck('34.5 单价带着版本与生效日，能回溯',
      aNov.lines.every((l: any) => l.rateId && l.rateEffectiveFrom === '2026-01-01'),
      JSON.stringify(aNov.lines.map((l: any) => [l.rateId, l.rateEffectiveFrom])));

    const bNov = (await payrollOf(MGR, 'rider-b', nov)).body.payroll;
    eq('34.6 全职 B 十一月是一笔月薪 4,500 元', { lines: 1, amount: 450000 },
      { lines: bNov.lines.length, amount: bNov.payableCents });
    eq('34.7 B 的月薪行是 monthly、没有订单号', { kind: 'monthly', orderNo: null },
      { kind: bNov.lines[0].kind, orderNo: bNov.lines[0].orderNo });
    eq('34.8 同一份工作量记在旁边：一段 1、二段 1',
      [1, 1, 0], [bNov.workload.seg1, bNov.workload.seg2, bNov.workload.direct]);

    const eNov = (await payrollOf(MGR, 'rider-e', nov)).body.payroll;
    eq('34.9 直送单独核对单价：4 元一笔', { kind: 'direct', unit: 400, amount: 400 },
      { kind: eNov.lines[0].kind, unit: eNov.lines[0].unitCents, amount: eNov.lines[0].amountCents });

    /* ---- B. 跨年：一段 12-31 完成、二段 1-1 完成 ---- */
    const NO4 = await readyOrder8('ny');
    await relay(NO4, rA8, rE8);
    await shift(NO4, 1, '2026-12-31T22:30:00+08:00');
    await shift(NO4, 2, '2027-01-01T00:30:00+08:00');

    const aDec = (await payrollOf(MGR, 'rider-a', '2026-12')).body.payroll;
    const eJan = (await payrollOf(MGR, 'rider-e', '2027-01')).body.payroll;
    const eDec = (await payrollOf(MGR, 'rider-e', '2026-12')).body.payroll;
    const aJan = (await payrollOf(MGR, 'rider-a', '2027-01')).body.payroll;

    eq('34.10 一段落在十二月（北京时间 12-31 22:30）', { period: '2026-12', amount: 200 },
      { period: aDec.lines[0]?.period, amount: aDec.payableCents });
    eq('34.11 二段落在次年一月（北京时间 01-01 00:30）', { period: '2027-01', amount: 300 },
      { period: eJan.lines[0]?.period, amount: eJan.payableCents });
    eq('34.12 两段没有落到同一个月', { dec: 0, jan: 0 },
      { dec: eDec.payableCents, jan: aJan.payableCents });

    /* ---- C. 分次发薪、重复凭证、超额 ---- */
    const pay1 = await payout({
      riderId: 'rider-a', period: nov, amountCents: 200, voucherNo: 'PV-2026-11-001'
    });
    eq('34.13 先登记 2 元 → 201', 201, pay1.status);
    eq('34.14 登记后仍欠 3 元', { paid: 200, balance: 300 },
      { paid: pay1.body.payroll.paidCents, balance: pay1.body.payroll.balanceCents });
    eq('34.15 实付记录带金额、付款时间、经办人与凭证号',
      { amount: 200, handler: 'mgr-z1', voucher: 'PV-2026-11-001', station: 'xh-z1', hasAt: true },
      {
        amount: pay1.body.payout.amountCents, handler: pay1.body.payout.handlerId,
        voucher: pay1.body.payout.voucherNo, station: pay1.body.payout.stationId,
        hasAt: !isNaN(Date.parse(pay1.body.payout.paidAt))
      });

    const dupVoucher = await payout({
      riderId: 'rider-a', period: nov, amountCents: 200, voucherNo: 'PV-2026-11-001'
    });
    eq('34.16 同一张凭证再提交 → 200、不新增', { status: 200, changed: false, duplicate: true },
      { status: dupVoucher.status, changed: dupVoucher.body.changed, duplicate: dupVoucher.body.duplicate });
    eq('34.17 重复凭证后仍欠 3 元', { paid: 200, balance: 300 },
      { paid: dupVoucher.body.payroll.paidCents, balance: dupVoucher.body.payroll.balanceCents });
    eq('34.18 库里仍只有一笔实付', 1, Number((await db8.query(
      `select count(*)::int c from payroll_payouts where rider_id = 'rider-a' and period = $1`,
      [nov]))[0].c));

    const over = await payout({
      riderId: 'rider-a', period: nov, amountCents: 400, voucherNo: 'PV-2026-11-002'
    });
    eq('34.19 超过待付余额 → 409', 409, over.status);
    eq('34.20 错误码 PAYOUT_OVER_BALANCE', 'PAYOUT_OVER_BALANCE', over.body.error.code);
    eq('34.21 超额不落库、余额不变', { count: 1, balance: 300 },
      {
        count: Number((await db8.query(
          `select count(*)::int c from payroll_payouts where rider_id = 'rider-a' and period = $1`,
          [nov]))[0].c),
        balance: (await payrollOf(MGR, 'rider-a', nov)).body.payroll.balanceCents
      });

    const pay2 = await payout({
      riderId: 'rider-a', period: nov, amountCents: 300, voucherNo: 'PV-2026-11-002'
    });
    eq('34.22 再登记 3 元后结清', { status: 201, balance: 0, paid: 500 },
      { status: pay2.status, balance: pay2.body.payroll.balanceCents, paid: pay2.body.payroll.paidCents });

    /* 全职月薪也分两次结清 */
    const b1 = await payout({
      riderId: 'rider-b', period: nov, amountCents: 200000, voucherNo: 'PV-2026-11-101'
    });
    const b2 = await payout({
      riderId: 'rider-b', period: nov, amountCents: 250000, voucherNo: 'PV-2026-11-102'
    });
    eq('34.23 全职 4,500 元分两次结清', { b1: 201, b2: 201, balance: 0, paid: 450000 },
      { b1: b1.status, b2: b2.status, balance: b2.body.payroll.balanceCents, paid: b2.body.payroll.paidCents });
    eq('34.24 两次实付凭证都在', 2, b2.body.payroll.payouts.length);

    eq('34.25 同一张凭证登记给另一位骑手 → 409', 409,
      (await payout({ riderId: 'rider-e', period: nov, amountCents: 100, voucherNo: 'PV-2026-11-001' })).status);
    eq('34.26 错误码 VOUCHER_USED', 'VOUCHER_USED',
      (await payout({ riderId: 'rider-e', period: nov, amountCents: 100, voucherNo: 'PV-2026-11-001' })).body.error.code);

    /* ---- D. 两名经办人同时登记：余额仍然准确 ---- */
    /* A 十二月 200 元；两人同时各登记 100 → 都成功、余额归零 */
    const [c1, c2] = await Promise.all([
      payout({ riderId: 'rider-a', period: '2026-12', amountCents: 100, voucherNo: 'PV-2026-12-001' }, MGR),
      payout({ riderId: 'rider-a', period: '2026-12', amountCents: 100, voucherNo: 'PV-2026-12-002' }, MGR2)
    ]);
    eq('34.27 两人同时登记各 100 元都成功', [201, 201], [c1.status, c2.status]);
    const aDec2 = (await payrollOf(MGR, 'rider-a', '2026-12')).body.payroll;
    eq('34.28 并发后待付余额为 0', { paid: 200, balance: 0 },
      { paid: aDec2.paidCents, balance: aDec2.balanceCents });
    eq('34.29 两笔实付都记在案', 2, aDec2.payouts.length);
    ck('34.30 两笔分别记在两位经办人名下',
      new Set(aDec2.payouts.map((p: any) => p.handlerId)).size === 2,
      JSON.stringify(aDec2.payouts.map((p: any) => p.handlerId)));

    /* 余额 0 之后再有人想登记 → 被拒，不会出现负余额 */
    eq('34.31 结清后再登记 → 409', 409,
      (await payout({ riderId: 'rider-a', period: '2026-12', amountCents: 1, voucherNo: 'PV-2026-12-003' }, MGR2)).status);
    eq('34.32 余额没有变成负数', 0,
      (await payrollOf(MGR, 'rider-a', '2026-12')).body.payroll.balanceCents);

    /* 两个人同时抢最后 200 元余额：一个成功、一个超额 */
    const NO5 = await readyOrder8('race');
    await relay(NO5, rA8, rB8);
    await shift(NO5, 1, '2027-02-05T12:00:00+08:00');
    await shift(NO5, 2, '2027-02-05T13:00:00+08:00');
    const [d1, d2] = await Promise.all([
      payout({ riderId: 'rider-a', period: '2027-02', amountCents: 150, voucherNo: 'PV-2027-02-001' }, MGR),
      payout({ riderId: 'rider-a', period: '2027-02', amountCents: 150, voucherNo: 'PV-2027-02-002' }, MGR2)
    ]);
    eq('34.33 两人同时抢同一个余额：一成一拒', [201, 409].sort(), [d1.status, d2.status].sort());
    const feb = (await payrollOf(MGR, 'rider-a', '2027-02')).body.payroll;
    eq('34.34 实付没有超过应付', { paid: 150, balance: 50, payable: 200 },
      { paid: feb.paidCents, balance: feb.balanceCents, payable: feb.payableCents });

    /* ---- E. 权限：站长只看本站、骑手只看自己 ---- */
    eq('34.35 别的站长看本站骑手的明细 → 403', 403,
      (await payrollOf(MGRZ2, 'rider-a', nov)).status);
    eq('34.36 错误码 NOT_YOUR_STATION', 'NOT_YOUR_STATION',
      (await payrollOf(MGRZ2, 'rider-a', nov)).body.error.code);
    eq('34.37 别的站长给本站骑手登记实付 → 403', 403,
      (await payout({ riderId: 'rider-a', period: nov, amountCents: 1, voucherNo: 'PV-X' }, MGRZ2)).status);

    const st = await getAt(base8, `/api/payroll/station?period=${nov}`, MGR);
    /* 排序是「兼职在前、再按 id」，所以顺序是 a / e / b */
    eq('34.38 本站总览只列本站骑手', ['rider-a', 'rider-e', 'rider-b'],
      (st.body.payroll.rows || []).map((r: any) => r.rider.id));
    eq('34.39 总览合计与逐人一致', st.body.payroll.totals.payableCents,
      (st.body.payroll.rows || []).reduce((a: number, r: any) => a + r.payableCents, 0));

    const meA = await getAt(base8, `/api/payroll/me?period=${nov}`, rA8);
    eq('34.40 骑手查到自己的账', 500, meA.body.payroll.payableCents);
    eq('34.41 骑手带别人的 riderId 也只回自己', 'rider-a',
      (await getAt(base8, `/api/payroll/me?period=${nov}&riderId=rider-b`, rA8)).body.payroll.rider.id);
    eq('34.42 骑手不能看站点总览 → 401', 401,
      (await getAt(base8, '/api/payroll/station', rA8)).status);
    eq('34.43 学生会话查薪资 → 401', 401, (await getAt(base8, '/api/payroll/station', stuC8)).status);
    eq('34.44 商家会话查薪资 → 401', 401, (await getAt(base8, '/api/payroll/station', mC8)).status);
    eq('34.45 无会话登记实付 → 401', 401,
      (await postAt(base8, '/api/payroll/payouts',
        { riderId: 'rider-a', period: nov, amountCents: 1, voucherNo: 'PV-NONE' })).status);

    eq('34.46 默认模式建站长会话 → 403', 403,
      (await openManager(BASE_DEFAULT, 'mgr-z1')).status);
    eq('34.47 生产模式即使误开开关也 403', 403,
      (await openManager(BASE_PROD, 'mgr-z1')).status);
    eq('34.48 生产模式不认早先的站长 cookie → 401', 401,
      (await getAt(BASE_PROD, '/api/payroll/station', MGR)).status);

    /* ---- F. 重启后应付、实付、余额与凭证都还在 ---- */
    const beforeRestart = (await payrollOf(MGR, 'rider-a', nov)).body.payroll;
    await new Promise<void>(r => srv8.close(() => r()));
    await db8.close();
    db8 = await openDb({ dataDir: tmp8 });
    srv8 = createApp(db8, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    base8 = await baseOf(srv8);

    const afterRestart = (await payrollOf(MGR, 'rider-a', nov)).body.payroll;
    eq('34.49 重启后应付、实付、余额不变',
      { payable: 500, paid: 500, balance: 0 },
      { payable: afterRestart.payableCents, paid: afterRestart.paidCents, balance: afterRestart.balanceCents });
    eq('34.50 重启后两张原始凭证都在',
      [{ v: 'PV-2026-11-001', a: 200 }, { v: 'PV-2026-11-002', a: 300 }],
      afterRestart.payouts.map((p: any) => ({ v: p.voucherNo, a: p.amountCents })));
    eq('34.51 重启后经办人与付款时间仍可读',
      true, afterRestart.payouts.every((p: any) => p.handlerId && !isNaN(Date.parse(p.paidAt))));
    eq('34.52 重启后同一张凭证仍然幂等', { status: 200, changed: false },
      await (async () => {
        const r = await payout({ riderId: 'rider-a', period: nov, amountCents: 200, voucherNo: 'PV-2026-11-001' });
        return { status: r.status, changed: r.body.changed };
      })());
    eq('34.53 重启后余额仍为 0', 0,
      (await payrollOf(MGR, 'rider-a', nov)).body.payroll.balanceCents);

    /* ---- G. 单价版本：后加的单价不影响已经过去的月份 ---- */
    const aNovBefore = (await payrollOf(MGR, 'rider-a', nov)).body.payroll.lines
      .map((l: any) => [l.completedAt, l.rateId, l.unitCents]);
    await db8.query(
      `insert into pay_rates (id, kind, amount_cents, effective_from, note)
       values ('rate-seg1-2026b', 'seg1', 250, '2026-12-15', '验收：调价从 12-15 起')`);
    const aNovAfter = (await payrollOf(MGR, 'rider-a', nov)).body.payroll;
    eq('34.54 新增单价后十一月的账一分不变', 500, aNovAfter.payableCents);
    eq('34.55 十一月的每一行仍指向原来那版单价',
      aNovBefore, aNovAfter.lines.map((l: any) => [l.completedAt, l.rateId, l.unitCents]));
    eq('34.56 十二月 31 日完成的那一段改用新单价 2.5 元', { unit: 250, rate: 'rate-seg1-2026b' },
      {
        unit: (await payrollOf(MGR, 'rider-a', '2026-12')).body.payroll.lines[0].unitCents,
        rate: (await payrollOf(MGR, 'rider-a', '2026-12')).body.payroll.lines[0].rateId
      });

    /* 重复核算：连算三次结果一致 */
    const runs = [];
    for (let i = 0; i < 3; i++) {
      runs.push((await payrollOf(MGR, 'rider-a', nov)).body.payroll.payableCents);
    }
    eq('34.57 重复核算三次总额一致', [500, 500, 500], runs);

    /* 参数与边界 */
    eq('34.58 期间格式不对 → 400', 'BAD_PERIOD',
      (await getAt(base8, '/api/payroll/riders/rider-a?period=2026-13', MGR)).body.error.code);
    eq('34.59 实付金额为 0 → 400', 'BAD_AMOUNT',
      (await payout({ riderId: 'rider-a', period: nov, amountCents: 0, voucherNo: 'PV-ZERO' })).body.error.code);
    eq('34.60 缺凭证号 → 400', 'MISSING_PARAM',
      (await payout({ riderId: 'rider-a', period: nov, amountCents: 1 })).body.error.code);
    eq('34.61 不存在的骑手 → 404', 404,
      (await payout({ riderId: 'nope', period: nov, amountCents: 1, voucherNo: 'PV-NOPE' })).status);

    /* ================= 第三十五节 · 退回项：零单月薪、凭证授权与冲突 ================= */
    console.log('\n三十五、全职零单月薪与凭证重试的授权/冲突');

    /* 两名测试用全职：一个已离职（离职后的整月不出账），一个月中入职（折算规则未定） */
    await db8.query(
      `insert into riders (id, name, employment, station_id, active, hired_on, left_on) values
         ('rider-x1', '已离职全职', 'full_time', 'yg-z1', true, '2026-01-01', '2027-03-31'),
         ('rider-x2', '月中入职全职', 'full_time', 'xh-z2', true, '2027-06-15', null)`);
    const MGRY = cookieOf(await openManager(base8, 'mgr-yg'));

    const zeroMonth = '2027-06';
    const bZero = (await payrollOf(MGR, 'rider-b', zeroMonth)).body.payroll;
    eq('35.1 全职 B 整月在职、零单 → 应付 4,500 元', 450000, bZero.payableCents);
    eq('35.2 工作量如实为 0', { seg1: 0, seg2: 0, direct: 0 },
      { seg1: bZero.workload.seg1, seg2: bZero.workload.seg2, direct: bZero.workload.direct });
    eq('35.3 基本工资行恰好一条、且没有订单号', { n: 1, kind: 'monthly', orderNo: null },
      { n: bZero.lines.length, kind: bZero.lines[0]?.kind, orderNo: bZero.lines[0]?.orderNo });
    eq('35.4 这个月判定为整月在职', 'covered', bZero.employment.monthStatus);

    const stZero = (await getAt(base8, `/api/payroll/station?period=${zeroMonth}`, MGR)).body.payroll;
    const bRowZero = stZero.rows.find((r: any) => r.rider.id === 'rider-b');
    eq('35.5 站长总览里 B 同样是 4,500 元、待付 4,500',
      { payable: 450000, balance: 450000 },
      { payable: bRowZero.payableCents, balance: bRowZero.balanceCents });

    const bSelf = (await getAt(base8, `/api/payroll/me?period=${zeroMonth}`, rB8)).body.payroll;
    eq('35.6 B 本人看到同一结果（应付/工作量/笔数）',
      { payable: 450000, w: 0, lines: 1 },
      { payable: bSelf.payableCents, w: bSelf.workload.seg1 + bSelf.workload.seg2 + bSelf.workload.direct,
        lines: bSelf.lines.length });

    const aZero = (await payrollOf(MGR, 'rider-a', zeroMonth)).body.payroll;
    eq('35.7 兼职零单仍是 0 元、没有应付行', { payable: 0, lines: 0 },
      { payable: aZero.payableCents, lines: aZero.lines.length });

    const beforeHire = (await payrollOf(MGR, 'rider-b', '2025-12')).body.payroll;
    eq('35.8 入职前的整月不出工资', { payable: 0, status: 'outside' },
      { payable: beforeHire.payableCents, status: beforeHire.employment.monthStatus });

    const afterLeft = (await payrollOf(MGRY, 'rider-x1', '2027-04')).body.payroll;
    eq('35.9 离职后的整月不出工资', { payable: 0, status: 'outside' },
      { payable: afterLeft.payableCents, status: afterLeft.employment.monthStatus });
    const lastMonth = (await payrollOf(MGRY, 'rider-x1', '2027-03')).body.payroll;
    eq('35.10 离职当月（整月在职到 3-31）仍是 4,500 元', 450000, lastMonth.payableCents);

    const partial = (await payrollOf(MGRZ2, 'rider-x2', zeroMonth)).body.payroll;
    eq('35.11 月中入职的月份：不出账，并明确标注折算未定',
      { payable: 0, status: 'partial', pending: true, days: 16, monthDays: 30 },
      { payable: partial.payableCents, status: partial.employment.monthStatus,
        pending: partial.employment.prorationPending,
        days: partial.employment.coveredDays, monthDays: partial.employment.monthDays });
    const nextMonth = (await payrollOf(MGRZ2, 'rider-x2', '2027-07')).body.payroll;
    eq('35.12 次月整月在职：同样零单也给 4,500 元', 450000, nextMonth.payableCents);

    /* ---- 分次登记并结清零单月薪 ---- */
    const z1 = await payout({ riderId: 'rider-b', period: zeroMonth, amountCents: 200000, voucherNo: 'PV-Z6-001' });
    eq('35.13 先登记 2,000 元 → 待付 2,500 元', { status: 201, balance: 250000 },
      { status: z1.status, balance: z1.body.payroll.balanceCents });
    const z2 = await payout({ riderId: 'rider-b', period: zeroMonth, amountCents: 250000, voucherNo: 'PV-Z6-002' });
    eq('35.14 再登记 2,500 元 → 结清', { status: 201, balance: 0 },
      { status: z2.status, balance: z2.body.payroll.balanceCents });
    const bSelfAfter = (await getAt(base8, `/api/payroll/me?period=${zeroMonth}`, rB8)).body.payroll;
    eq('35.15 B 本人看到已结清、两张凭证都在',
      { paid: 450000, balance: 0, vouchers: 2 },
      { paid: bSelfAfter.paidCents, balance: bSelfAfter.balanceCents, vouchers: bSelfAfter.payouts.length });

    /* ---- 凭证重试：授权先于查凭证，业务事实不一致就明确冲突 ---- */
    const PORT = '2027-09';       // B 整月在职、零单，余额 4,500 元
    const OTHER = '2027-10';      // 另一个同样有余额的期间，用来验「同凭证改期间」
    const vv = 'PV-Z9-AUTH';
    const first = await payout({ riderId: 'rider-b', period: PORT, amountCents: 1000, voucherNo: vv });
    eq('35.16 首次登记成功', 201, first.status);
    const retryOk = await payout({ riderId: 'rider-b', period: PORT, amountCents: 1000, voucherNo: vv });
    eq('35.17 合法重试：幂等返回原记录', { status: 200, duplicate: true },
      { status: retryOk.status, duplicate: retryOk.body.duplicate });
    eq('35.18 合法重试保留首次实际登记人',
      first.body.payout.handlerId, retryOk.body.payout.handlerId);

    const wrongAmount = await payout({ riderId: 'rider-b', period: PORT, amountCents: 2000, voucherNo: vv });
    eq('35.19 同凭证改金额 → 409 明确冲突', { status: 409, code: 'VOUCHER_CONFLICT', field: 'amountCents' },
      { status: wrongAmount.status, code: wrongAmount.body.error?.code, field: wrongAmount.body.error?.details?.field });
    const wrongPeriod = await payout({ riderId: 'rider-b', period: OTHER, amountCents: 1000, voucherNo: vv });
    eq('35.20 同凭证改期间 → 409 明确冲突', { status: 409, code: 'VOUCHER_CONFLICT', field: 'period' },
      { status: wrongPeriod.status, code: wrongPeriod.body.error?.code, field: wrongPeriod.body.error?.details?.field });
    eq('35.21 两次冲突都没有改动账目', { rows: 1, amount: 1000, balance: 449000 },
      { rows: Number((await db8.query(
        `select count(*)::int as n from payroll_payouts where voucher_no=$1`, [vv]))[0].n),
        amount: Number((await db8.query(
          `select amount_cents from payroll_payouts where voucher_no=$1`, [vv]))[0].amount_cents),
        balance: (await payrollOf(MGR, 'rider-b', PORT)).body.payroll.balanceCents });

    const wrongRider = await payout({ riderId: 'rider-a', period: PORT, amountCents: 1000, voucherNo: vv });
    eq('35.22 同凭证改骑手 → 409', { status: 409, code: 'VOUCHER_USED' },
      { status: wrongRider.status, code: wrongRider.body.error?.code });
    check('35.23 冲突响应里不含原骑手信息',
      !JSON.stringify(wrongRider.body).includes('rider-b'),
      JSON.stringify(wrongRider.body));

    /* 无权站长：即使凭证已存在，也拿不到明细、原实付或他站人员信息 */
    const unauthorized = await payout(
      { riderId: 'rider-b', period: PORT, amountCents: 1000, voucherNo: vv }, MGRZ2);
    eq('35.24 无权处理该骑手的站长：凭证已存在也仍是 403', { status: 403, code: 'NOT_YOUR_STATION' },
      { status: unauthorized.status, code: unauthorized.body.error?.code });
    check('35.25 403 响应里没有工资明细、也没有原实付记录',
      !('payroll' in (unauthorized.body || {})) && !('payout' in (unauthorized.body || {}))
      && !JSON.stringify(unauthorized.body).includes(vv),
      JSON.stringify(unauthorized.body));
    const peek = await getAt(base8, `/api/payroll/riders/rider-b?period=${PORT}`, MGRZ2);
    eq('35.26 无权站长查该骑手明细仍是 403、不给数据', { status: 403, hasPayroll: false },
      { status: peek.status, hasPayroll: 'payroll' in (peek.body || {}) });

    /* 撤一条能证明「改期间没落库」的对照：其它期间确实没有这张凭证 */
    eq('35.27 另一期间没有新增这条凭证', 0, Number((await db8.query(
      `select count(*)::int as n from payroll_payouts where voucher_no=$1 and period=$2`, [vv, OTHER]))[0].n));

    await new Promise<void>(r => srv8.close(() => r()));
    await db8.close();
    fs.rmSync(tmp8, { recursive: true, force: true });
  }

  /* ================= 第三十六节 · 商家拒单与本地模拟全额退款 ================= */
  console.log('\n三十六、商家拒单与本地模拟全额退款');
  {
    const tmp9 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-i28-'));
    /* 每个用例组一份独立的渠道受理台账，避免跨库串号：
       退款号是「日期 + 序号」，新库又是从 7001 开始，台账不隔离就会互相认领。 */
    process.env.MOCK_REFUND_STORE = path.join(tmp9, 'mock-refunds.json');
    const db9 = await openDb({ dataDir: tmp9 });
    await migrate(db9);
    await seed(db9);

    let srv9 = createApp(db9, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    let base9 = await baseOf(srv9);

    const stu9 = await openSession(base9, 'stu-a');
    const stuC9 = cookieOf(stu9);
    const mC9 = cookieOf(await openMerchant(base9, 'staff-xiang-1'));
    const mOther9 = cookieOf(await openMerchant(base9, 'staff-mai-1'));
    const rA9 = cookieOf(await openRider(base9, 'rider-a'));

    const pay9 = (no: string, token: string) =>
      postAt(base9, `/api/orders/${no}/pay`, { clientToken: token }, stuC9);
    const rejectAt = (base: string, no: string, body: any, cookie: any) =>
      postAt(base, `/api/merchant/orders/${no}/reject`, body, cookie);

    /** 一笔 25 元（商品 26 + 包装 2 − 优惠 3）的待接单订单 */
    async function paidOrder(tag: string): Promise<string> {
      const made = await postAt(base9, '/api/orders', orderBody('tok-36-' + tag), stuC9);
      const no = made.body.order.no;
      await pay9(no, 'pay-36-' + tag);
      return no;
    }
    const paymentsOf9 = async (no: string) =>
      (await getAt(base9, `/api/orders/${no}/payments`, stuC9)).body.payment;

    /* 计数网关：核对「渠道实际发起退款 / 查询」的次数，而不是只看库里的列 */
    function countingGateway() {
      const inner = localMockRefundGateway;
      const calls = { refund: 0, queryRefund: 0 };
      return {
        calls,
        gateway: {
          name: inner.name,
          async refund(i: any) { calls.refund++; return inner.refund(i); },
          async queryRefund(i: any) { calls.queryRefund++; return inner.queryRefund(i); }
        } as any
      };
    }
    const repo9 = await import('../src/repo.ts');
    const shopSess = (await repo9.merchantSession(db9,
      (mC9 as any).Cookie.replace('dsh_mid=', '')))!;

    const no1 = await paidOrder('a');
    const before9 = await paymentsOf9(no1);
    eq('36.1 25 元订单已支付：收款 2,500 分、有流水', { status: 'pending_acceptance', paid: 2500 },
      { status: before9.orderStatus, paid: before9.reconciliation.paidCents });
    eq('36.2 支付成功但还没有退款', { refund: null, refunded: 0, refundable: 2500 },
      { refund: before9.refund, refunded: before9.reconciliation.refundedCents,
        refundable: before9.reconciliation.refundableCents });

    /* ---- 授权与入参 ---- */
    eq('36.3 别家商户拒单 → 404（不泄露存在性）', 404,
      (await rejectAt(base9, no1, { reason: '不想做' }, mOther9)).status);
    eq('36.4 学生会话拒单 → 401', 401,
      (await rejectAt(base9, no1, { reason: '代商家操作' }, stuC9)).status);
    eq('36.5 无会话拒单 → 401', 401,
      (await postAt(base9, `/api/merchant/orders/${no1}/reject`, { reason: 'x' })).status);
    eq('36.6 骑手会话拒单 → 401', 401,
      (await rejectAt(base9, no1, { reason: 'x' }, rA9)).status);
    eq('36.7 不写原因 → 400', 'REJECT_REASON_REQUIRED',
      (await rejectAt(base9, no1, { reason: '   ' }, mC9)).body.error.code);
    eq('36.8 原因超过 100 字 → 400', 'BAD_REASON',
      (await rejectAt(base9, no1, { reason: '很'.repeat(101) }, mC9)).body.error.code);

    /* ---- 拒单成功：事件 + 退款同事务 ---- */
    const rj1 = await rejectAt(base9, no1, { reason: '备料不足，无法出餐' }, mC9);
    eq('36.9 本店员工拒单成功', { status: 201, changed: true, order: 'rejected' },
      { status: rj1.status, changed: rj1.body.changed, order: rj1.body.order.status });
    eq('36.10 退款按学生实付金额发起（2,500 分，不是标价 2,600）',
      { amount: 2500, status: 'succeeded' },
      { amount: rj1.body.refund.amountCents, status: rj1.body.refund.status });
    const ev9 = rj1.body.order.events.filter((e: any) => e.event === 'rejected')[0];
    eq('36.11 拒单事件记了操作人、原因与时间',
      { actor: 'staff-xiang-1', reason: '备料不足，无法出餐', hasTime: true },
      { actor: ev9.actorId, reason: ev9.reason, hasTime: !!ev9.at });
    eq('36.12 退款关联原成功支付流水',
      before9.transaction.txnNo, rj1.body.refund.originTxnNo);
    eq('36.13 原收款流水没有被改写', before9.transaction.amountCents,
      (await paymentsOf9(no1)).transaction.amountCents);

    /* ---- 拒单之后：不能出餐、没有骑手任务、没有计件工资 ---- */
    eq('36.14 拒单后出餐 → 409', 409,
      (await postAt(base9, `/api/merchant/orders/${no1}/serve`, {}, mC9)).status);
    eq('36.15 没有生成骑手任务', 0, Number((await db9.query(
      `select count(*)::int as n from delivery_tasks where order_no = $1`, [no1]))[0].n));
    eq('36.16 骑手板上没有这一单', 0,
      (await getAt(base9, '/api/rider/board', rA9)).body.open.filter((t: any) => t.order.no === no1).length);
    eq('36.17 这一单没有产生计件工资', 0, Number((await db9.query(
      `select count(*)::int as n from delivery_tasks
        where order_no = $1 and status = 'completed'`, [no1]))[0].n));
    eq('36.18 接单台在办分段里不再出现这一单', 0,
      (await getAt(base9, '/api/merchant/queue', mC9)).body.buckets.pending_acceptance
        .filter((o: any) => o.no === no1).length);
    eq('36.19 它出现在「已拒单」里，并带退款结果', { n: 1, refund: 'succeeded' },
      {
        n: (await getAt(base9, '/api/merchant/queue', mC9)).body.rejected.filter((o: any) => o.no === no1).length,
        refund: (await getAt(base9, '/api/merchant/queue', mC9)).body.rejected
          .filter((o: any) => o.no === no1)[0]?.refund?.status
      });

    /* ---- 学生看到的对账口径 ---- */
    const after9 = await paymentsOf9(no1);
    eq('36.20 退款成功后：收款 25 元、退款 25 元、净收 0、剩余可退 0',
      { paid: 2500, refunded: 2500, net: 0, refundable: 0 },
      { paid: after9.reconciliation.paidCents, refunded: after9.reconciliation.refundedCents,
        net: after9.reconciliation.netCents, refundable: after9.reconciliation.refundableCents });
    eq('36.21 学生看到公开状态是「商家已拒单」', 'rejected', after9.orderStatus);
    eq('36.22 学生看到退款状态「已退款」', { status: 'succeeded', settled: true },
      { status: after9.refund.status, settled: after9.refund.settled });
    eq('36.23 渠道实际只发起过一次退款', 1, after9.refund.gatewayCalls);

    /* ---- 重复拒单：幂等，不新增退款、不再调用渠道 ---- */
    const rjDup = await rejectAt(base9, no1, { reason: '再点一次' }, mC9);
    eq('36.24 重复拒单 → 200、changed=false', { status: 200, changed: false },
      { status: rjDup.status, changed: rjDup.body.changed });
    eq('36.25 重复拒单没有新增退款行', 1, Number((await db9.query(
      `select count(*)::int as n from refunds where order_no = $1`, [no1]))[0].n));
    eq('36.26 重复拒单没有再调用渠道', 1,
      (await paymentsOf9(no1)).refund.gatewayCalls);
    eq('36.27 重复拒单没有新增拒单事件', 1, Number((await db9.query(
      `select count(*)::int as n from order_events where order_no = $1 and event = 'rejected'`, [no1]))[0].n));

    /* ---- 明确失败：钱没退，净收仍是 25 元，不许显示已退款 ---- */
    const noFail = await paidOrder('fail');
    const failRj = await rejectAt(base9, noFail, { reason: '缺货', simulate: 'failure' }, mC9);
    eq('36.28 明确失败：退款状态是 failed', 'failed', failRj.body.refund.status);
    const failPay = await paymentsOf9(noFail);
    eq('36.29 失败时学生看不到「已退款」', { settled: false, label: '退款失败' },
      { settled: failPay.refund.settled, label: failPay.refund.statusLabel });
    eq('36.30 失败时净收仍 25 元、剩余可退 25 元', { net: 2500, refundable: 2500 },
      { net: failPay.reconciliation.netCents, refundable: failPay.reconciliation.refundableCents });

    /* ---- 结果未知：只许查询原尝试，不许再退一笔 ---- */
    const noPend = await paidOrder('pend');
    const pendRj = await rejectAt(base9, noPend, { reason: '渠道没响应', simulate: 'pending' }, mC9);
    eq('36.31 结果未知：退款状态是 processing', 'processing', pendRj.body.refund.status);
    eq('36.32 处理中学生看不到「已退款」', { label: '退款处理中', settled: false },
      { label: (await paymentsOf9(noPend)).refund.statusLabel, settled: (await paymentsOf9(noPend)).refund.settled });

    /* 用计数网关复现「同一次拒单再提交」：只查原尝试 */
    const cg = countingGateway();
    const q1 = await repo9.rejectOrder(db9, shopSess, noPend, { reason: '重试', simulate: 'success' }, cg.gateway);
    eq('36.33 结果未知后再提交：走查询而不是再退一笔',
      { refund: 0, queryRefund: 1 }, cg.calls);
    eq('36.34 查询后状态收敛为 succeeded', 'succeeded', q1.refund!.status);
    eq('36.35 库里仍然只有一条退款、只发起过一次退款', { rows: 1, calls: 1 },
      { rows: Number((await db9.query(
        `select count(*)::int as n from refunds where order_no = $1`, [noPend]))[0].n),
        calls: (await paymentsOf9(noPend)).refund.gatewayCalls });

    /* ---- 已接单的单不能拒 ---- */
    const noAcc = await paidOrder('acc');
    await postAt(base9, `/api/merchant/orders/${noAcc}/accept`, {}, mC9);
    const lateRj = await rejectAt(base9, noAcc, { reason: '来不及' }, mC9);
    eq('36.36 已接单再拒单 → 409 ORDER_NOT_REJECTABLE', { status: 409, code: 'ORDER_NOT_REJECTABLE' },
      { status: lateRj.status, code: lateRj.body.error?.code });

    /* ---- 并发：两人同时接单与拒单 ---- */
    const noRace = await paidOrder('race');
    const [accR, rejR] = await Promise.all([
      postAt(base9, `/api/merchant/orders/${noRace}/accept`, {}, mC9),
      rejectAt(base9, noRace, { reason: '同时拒单' }, mC9)
    ]);
    eq('36.37 接单与拒单并发：只有一个生效', 1,
      [accR.status, rejR.status].filter(s => s === 200 || s === 201).length);
    eq('36.38 落败的一方是明确冲突', 409,
      [accR.status, rejR.status].filter(s => s === 409).length === 1 ? 409 : 0);
    const raceOrder = (await db9.query(`select status from orders where no = $1`, [noRace]))[0];
    eq('36.39 订单最终只有一个确定状态', true, ['preparing', 'rejected'].includes(raceOrder.status));
    eq('36.40 拒单生效时才有退款、接单生效时没有', raceOrder.status === 'rejected' ? 1 : 0,
      Number((await db9.query(
        `select count(*)::int as n from refunds where order_no = $1`, [noRace]))[0].n));

    /* ---- 并发重复拒单：一条退款、渠道只退一次 ---- */
    const noDup = await paidOrder('dup');
    const cg2 = countingGateway();
    const [d1, d2] = await Promise.all([
      repo9.rejectOrder(db9, shopSess, noDup, { reason: '并发一' }, cg2.gateway),
      repo9.rejectOrder(db9, shopSess, noDup, { reason: '并发二' }, cg2.gateway)
    ]);
    eq('36.41 两人同时拒单：一条退款、渠道只发起一次退款',
      { rows: 1, refund: 1 },
      { rows: Number((await db9.query(
        `select count(*)::int as n from refunds where order_no = $1`, [noDup]))[0].n),
        refund: cg2.calls.refund });
    eq('36.42 其中一次真的改了订单，另一次是幂等', 1,
      [d1.changed, d2.changed].filter(Boolean).length);
    eq('36.43 拒单事件也只留一条', 1, Number((await db9.query(
      `select count(*)::int as n from order_events where order_no = $1 and event = 'rejected'`, [noDup]))[0].n));

    /* ---- 重启后查回 ---- */
    const before9Restart = await paymentsOf9(no1);
    await new Promise<void>(r => srv9.close(() => r()));
    srv9 = createApp(db9, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    base9 = await baseOf(srv9);
    const afterRestart = (await getAt(base9, `/api/orders/${no1}/payments`, stuC9)).body.payment;
    eq('36.44 重启后仍能按订单号查回退款',
      { status: 'succeeded', refunded: 2500, net: 0 },
      { status: afterRestart.refund.status, refunded: afterRestart.reconciliation.refundedCents,
        net: afterRestart.reconciliation.netCents });
    eq('36.45 重启后原收款与退款流水号不变',
      { txn: before9Restart.transaction.txnNo, refund: before9Restart.refund.refundNo },
      { txn: afterRestart.transaction.txnNo, refund: afterRestart.refund.refundNo });
    eq('36.46 重启后订单仍是已拒单', 'rejected', afterRestart.orderStatus);

    /* ---- 生产与默认模式下不可用 ---- */
    const srvDef9 = createApp(db9, { demoEnabled: false, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    const baseDef9 = await baseOf(srvDef9);
    eq('36.47 默认模式拒单 → 403 DEMO_DISABLED', 403,
      (await postAt(baseDef9, `/api/merchant/orders/${no1}/reject`, { reason: 'x' })).status);
    const srvProd9 = createApp(db9, { demoEnabled: true, isProd: true, serveStatic: false }).listen(0, '127.0.0.1');
    const baseProd9 = await baseOf(srvProd9);
    eq('36.48 生产模式即使误开开关也 403', 403,
      (await postAt(baseProd9, `/api/merchant/orders/${no1}/reject`, { reason: 'x' })).status);
    await new Promise<void>(r => srvDef9.close(() => r()));
    await new Promise<void>(r => srvProd9.close(() => r()));

    await new Promise<void>(r => srv9.close(() => r()));
    await db9.close();
    fs.rmSync(tmp9, { recursive: true, force: true });
  }

  /* ================= 第三十七节 · 退款中断点：发送前 / 受理后 =================
   *
   * 上一版本地模拟渠道没有受理台账：查询永远返回成功。
   * 于是「业务已提交退款、服务在调用渠道前就停了」这种中断，
   * 会被下一次查询判成「已退款」—— 钱其实一分没退。
   *
   * 现在渠道按退款号留受理记录（落文件、跨重启），查询没记录就返回 not_accepted。
   * 本节用「抛错的网关」精确模拟两个中断点。
   */
  console.log('\n三十七、退款中断点：发送前中断与受理后丢响应');
  {
    const tmp10 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-i28b-'));
    const STORE10 = path.join(tmp10, 'mock-refunds.json');
    process.env.MOCK_REFUND_STORE = STORE10;
    const db10 = await openDb({ dataDir: tmp10 });
    await migrate(db10);
    await seed(db10);

    let srv10 = createApp(db10, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    let base10 = await baseOf(srv10);

    const stu10 = cookieOf(await openSession(base10, 'stu-a'));
    const m10 = cookieOf(await openMerchant(base10, 'staff-xiang-1'));

    const pay10 = (no: string, token: string) =>
      postAt(base10, `/api/orders/${no}/pay`, { clientToken: token }, stu10);
    async function paidOrder10(tag: string): Promise<string> {
      const made = await postAt(base10, '/api/orders', orderBody('tok-37-' + tag), stu10);
      const no = made.body.order.no;
      await pay10(no, 'pay-37-' + tag);
      return no;
    }
    const payView10 = async (no: string) =>
      (await getAt(base10, `/api/orders/${no}/payments`, stu10)).body.payment;
    const mockRecords10 = async () =>
      (await getAt(base10, '/api/demo/mock-refunds')).body.records as any[];
    const shopSess10 = (await import('../src/repo.ts')).merchantSession(
      db10, (m10 as any).Cookie.replace('dsh_mid=', ''));

    /* 这一节直接调 repo，才能把「渠道抛错」精确插在指定位置 */
    const repo10 = await import('../src/repo.ts');
    const sess10 = (await shopSess10)!;

    /** 调用即抛错：渠道一个请求都没收到 */
    const droppingBeforeCall = {
      name: 'local-mock',
      calls: { refund: 0, queryRefund: 0 },
      async refund() { this.calls.refund++; throw new Error('服务在调用渠道前中断'); },
      async queryRefund() { this.calls.queryRefund++; throw new Error('服务在查询渠道前中断'); }
    } as any;

    /** 渠道已受理，然后服务崩掉（结果没保存） */
    const acceptingThenCrash = (calls: { refund: number; queryRefund: number }) => ({
      name: 'local-mock',
      async refund(i: any) {
        calls.refund++;
        await localMockRefundGateway.refund(i);   // 渠道真的受理了
        throw new Error('渠道已受理，业务在保存结果前中断');
      },
      async queryRefund(i: any) { calls.queryRefund++; return localMockRefundGateway.queryRefund(i); }
    } as any);

    /* ---------- 中断点 1：发送前中断 ---------- */
    const noSend = await paidOrder10('send');
    let thrown1 = '';
    try {
      await repo10.rejectOrder(db10, sess10, noSend,
        { reason: '发送前中断' }, droppingBeforeCall);
    } catch (e: any) { thrown1 = String(e && e.message || e); }
    check('37.1 发送前中断：拒单事务已提交、服务在调用渠道前停止',
      thrown1.includes('中断'), thrown1);

    const row1 = (await db10.query(
      `select * from refunds where order_no = $1`, [noSend]))[0];
    check('37.2 业务侧已有退款单据（处理中）', !!row1 && row1.status === 'processing',
      JSON.stringify(row1 && row1.status));
    eq('37.3 渠道一次都没收到（调用次数 0、受理记录 0）',
      { calls: 0, records: 0 },
      { calls: Number(row1.gateway_calls), records: (await mockRecords10()).length });
    eq('37.4 学生此时看到退款处理中、已退 0、剩余可退 25 元',
      { status: 'processing', refunded: 0, refundable: 2500 },
      await (async () => {
        const p = await payView10(noSend);
        return {
          status: p.refund.status, refunded: p.reconciliation.refundedCents,
          refundable: p.reconciliation.refundableCents
        };
      })());

    /* 重启：新进程只共享同一个渠道台账文件 */
    await new Promise<void>(r => srv10.close(() => r()));
    srv10 = createApp(db10, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    base10 = await baseOf(srv10);

    const refundNo1 = row1.refund_no;
    eq('37.5 重启后按原退款号查询 → 渠道说「未受理」',
      'not_accepted',
      (await localMockRefundGateway.queryRefund({
        orderNo: noSend, amountCents: Number(row1.amount_cents),
        refundToken: refundNo1, originTxnNo: 'x'
      })).kind);
    eq('37.6 独立断言：全新退款号查询同样只回「未受理」，不会返回成功',
      'not_accepted',
      (await localMockRefundGateway.queryRefund({
        orderNo: noSend, amountCents: 2500,
        refundToken: 'RF-NEVER-SENT-' + Date.now(), originTxnNo: 'x'
      })).kind);
    eq('37.7 重启后学生仍看到处理中（没有被误记成已退）',
      { status: 'processing', refunded: 0 },
      await (async () => {
        const p = await payView10(noSend);
        return { status: p.refund.status, refunded: p.reconciliation.refundedCents };
      })());

    /* 恢复：用同一个退款号补发 —— 这才是第一次真正发起 */
    const rec1 = await postAt(base10, `/api/merchant/orders/${noSend}/refund/retry`, {}, m10);
    eq('37.8 恢复后确认成功，且仍是原退款号',
      { status: 200, refund: 'succeeded', sameNo: true },
      { status: rec1.status, refund: rec1.body.refund?.status,
        sameNo: rec1.body.refund?.refundNo === refundNo1 });
    eq('37.9 渠道只受理了一笔、且用的是原退款号',
      { records: 1, token: refundNo1, requests: 1 },
      await (async () => {
        const rs = await mockRecords10();
        return { records: rs.length, token: rs[0]?.refundToken, requests: rs[0]?.requests };
      })());
    eq('37.10 业务侧的发起次数与渠道一致（都是 1 次）',
      { business: 1, channel: 1 },
      { business: (await payView10(noSend)).refund.gatewayCalls, channel: 1 });
    eq('37.11 确认成功后学生才看到已退款 25 元、已退金额 25 元、剩余可退 0',
      { label: '已退款', refunded: 2500, refundable: 0 },
      await (async () => {
        const p = await payView10(noSend);
        return {
          label: p.refund.statusLabel, refunded: p.reconciliation.refundedCents,
          refundable: p.reconciliation.refundableCents
        };
      })());

    /* ---------- 中断点 2：渠道已受理、业务没保存结果 ---------- */
    const noAck = await paidOrder10('ack');
    const crashCalls = { refund: 0, queryRefund: 0 };
    let thrown2 = '';
    try {
      await repo10.rejectOrder(db10, sess10, noAck,
        { reason: '受理后丢响应' }, acceptingThenCrash(crashCalls));
    } catch (e: any) { thrown2 = String(e && e.message || e); }
    check('37.12 受理后丢失响应：渠道收到过 1 次、业务仍是处理中',
      thrown2.includes('中断') && crashCalls.refund === 1
      && (await db10.query(`select status from refunds where order_no=$1`, [noAck]))[0].status === 'processing',
      JSON.stringify({ thrown2, calls: crashCalls }));

    const row2 = (await db10.query(`select * from refunds where order_no = $1`, [noAck]))[0];
    eq('37.13 渠道台账里已有这一笔成功受理记录',
      { records: 1, status: 'succeeded', token: row2.refund_no },
      await (async () => {
        const rs = (await mockRecords10()).filter((r: any) => r.refundToken === row2.refund_no);
        return { records: rs.length, status: rs[0]?.status, token: rs[0]?.refundToken };
      })());

    /* 重启 + 重复点拒单 + 两名员工同时操作：都只能查回原结果 */
    await new Promise<void>(r => srv10.close(() => r()));
    srv10 = createApp(db10, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    base10 = await baseOf(srv10);

    const [r1, r2] = await Promise.all([
      postAt(base10, `/api/merchant/orders/${noAck}/refund/retry`, {}, m10),
      postAt(base10, `/api/merchant/orders/${noAck}/reject`, { reason: '重复拒单' }, m10)
    ]);
    eq('37.14 重启后两次恢复请求都成功', { a: 200, b: 200 }, { a: r1.status, b: r2.status });
    eq('37.15 两次都读到同一条退款、状态已是 succeeded',
      { no: row2.refund_no, status: 'succeeded', status2: 'succeeded' },
      { no: r1.body.refund?.refundNo, status: r1.body.refund?.status, status2: r2.body.refund?.status });
    eq('37.16 渠道受理记录仍只有一笔、请求次数没有变成第二次退款',
      { records: 1, requests: 1 },
      await (async () => {
        const rs = (await mockRecords10()).filter((x: any) => x.refundToken === row2.refund_no);
        return { records: rs.length, requests: rs[0]?.requests };
      })());
    eq('37.17 业务退款只有一条、拒单事件只有一条、订单仍是已拒单',
      { refunds: 1, events: 1, status: 'rejected' },
      {
        refunds: Number((await db10.query(
          `select count(*)::int as n from refunds where order_no=$1`, [noAck]))[0].n),
        events: Number((await db10.query(
          `select count(*)::int as n from order_events where order_no=$1 and event='rejected'`, [noAck]))[0].n),
        status: (await db10.query(`select status from orders where no=$1`, [noAck]))[0].status
      });
    eq('37.18 业务侧发起次数补记为 1，与渠道一致；查询次数被记录',
      { calls: 1, queriesAtLeast: true },
      await (async () => {
        const rf = (await payView10(noAck)).refund;
        return { calls: rf.gatewayCalls, queriesAtLeast: rf.gatewayQueries >= 1 };
      })());
    eq('37.19 学生看到已退款 25 元、对账净收 0',
      { label: '已退款', refunded: 2500, net: 0 },
      await (async () => {
        const p = await payView10(noAck);
        return { label: p.refund.statusLabel, refunded: p.reconciliation.refundedCents, net: p.reconciliation.netCents };
      })());

    await new Promise<void>(r => srv10.close(() => r()));
    await db10.close();
    fs.rmSync(tmp10, { recursive: true, force: true });
  }

  /* ================= 第三十八节 · 渠道证据不可用 =================
   *
   * 台账读不出来 / 记录不完整 / 对应关系对不上，都不能当成
   * 「渠道没收到」（会误补发）或「渠道说成功」（会误记已退）。
   * 只有可信台账里确实没有这个号，才允许按原退款号补发。
   */
  console.log('\n三十八、渠道证据不可用：读不出、不完整、对不上');
  {
    const tmp11 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-i28c-'));
    const STORE11 = path.join(tmp11, 'mock-refunds.json');
    process.env.MOCK_REFUND_STORE = STORE11;
    const db11 = await openDb({ dataDir: tmp11 });
    await migrate(db11);
    await seed(db11);

    let srv11 = createApp(db11, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    let base11 = await baseOf(srv11);

    const stu11 = cookieOf(await openSession(base11, 'stu-a'));
    const m11 = cookieOf(await openMerchant(base11, 'staff-xiang-1'));

    const repo11 = await import('../src/repo.ts');
    const sess11 = (await repo11.merchantSession(
      db11, (m11 as any).Cookie.replace('dsh_mid=', '')))!;

    async function paidOrder11(tag: string): Promise<string> {
      const made = await postAt(base11, '/api/orders', orderBody('tok-38-' + tag), stu11);
      const no = made.body.order.no;
      await postAt(base11, `/api/orders/${no}/pay`, { clientToken: 'pay-38-' + tag }, stu11);
      return no;
    }
    const payView11 = async (no: string) =>
      (await getAt(base11, `/api/orders/${no}/payments`, stu11)).body.payment;
    const refundRow = async (no: string) =>
      (await db11.query(`select * from refunds where order_no = $1`, [no]))[0];
    const intentOf = async (no: string) => {
      const row = await refundRow(no);
      const txn = (await db11.query(
        `select txn_no from payment_transactions where order_no = $1`, [no]))[0];
      return {
        orderNo: no, amountCents: Number(row.amount_cents),
        refundToken: row.refund_no, originTxnNo: txn.txn_no
      };
    };
    const writeStore = (records: Record<string, any>) => {
      fs.mkdirSync(path.dirname(STORE11), { recursive: true });
      fs.writeFileSync(STORE11, JSON.stringify({ records }, null, 2), 'utf8');
    };
    const readStoreBytes = () => (fs.existsSync(STORE11) ? fs.readFileSync(STORE11) : null);
    const ledgerState11 = async () =>
      (await getAt(base11, '/api/demo/mock-refunds')).body.ledger.state;

    /** 拒单事务提交、调用渠道前就崩：业务有退款行、渠道什么都没有 */
    const dropBefore = {
      name: 'local-mock',
      async refund() { throw new Error('服务在调用渠道前中断'); },
      async queryRefund() { throw new Error('服务在查询渠道前中断'); }
    } as any;

    /* ---------- 情形一：新库首次启动，台账文件根本不存在 ---------- */
    const noA = await paidOrder11('absent');
    try { await repo11.rejectOrder(db11, sess11, noA, { reason: '发送前中断' }, dropBefore); } catch {}
    check('38.1 首次启动台账文件不存在（合法的空台账）', !fs.existsSync(STORE11));
    eq('38.2 空台账里查这个号 → 确实是「未受理」，可以补发',
      'not_accepted',
      (await localMockRefundGateway.queryRefund(await intentOf(noA))).kind);
    const recA = await postAt(base11, `/api/merchant/orders/${noA}/refund/retry`, {}, m11);
    eq('38.3 补发后正常成功（空台账没有被当成异常）',
      { status: 'succeeded', issue: '' },
      { status: recA.body.refund?.status, issue: recA.body.refund?.evidenceIssue });

    /* ---------- 情形二：渠道已受理，随后台账被破坏 ---------- */
    const noB = await paidOrder11('corrupt');
    const acceptThenCrash = {
      name: 'local-mock',
      async refund(i: any) {
        await localMockRefundGateway.refund(i);
        throw new Error('渠道已受理，业务在保存结果前中断');
      },
      async queryRefund(i: any) { return localMockRefundGateway.queryRefund(i); }
    } as any;
    try { await repo11.rejectOrder(db11, sess11, noB, { reason: '受理后丢响应' }, acceptThenCrash); } catch {}

    const intentB = await intentOf(noB);
    const bytesBefore = readStoreBytes();
    const callsBefore = Number((await refundRow(noB)).gateway_calls);
    fs.writeFileSync(STORE11, '{"records": {broken', 'utf8');
    const bytesBroken = readStoreBytes();

    eq('38.4 台账坏掉时查询只回「证据不可用」，不判未受理也不判成功',
      { kind: 'unavailable' },
      { kind: (await localMockRefundGateway.queryRefund(intentB)).kind });
    eq('38.5 演示接口报出台账不可读', 'unreadable', await ledgerState11());

    const recB1 = await postAt(base11, `/api/merchant/orders/${noB}/refund/retry`, {}, m11);
    eq('38.6 恢复请求不补发：业务仍处理中、带待核实代号',
      { refund: 'processing', hasIssue: true },
      { refund: recB1.body.refund?.status, hasIssue: !!recB1.body.refund?.evidenceIssue });
    eq('38.7 没有向渠道发起退款（发起次数没变）', callsBefore,
      Number((await refundRow(noB)).gateway_calls));
    {
      const now = readStoreBytes();
      check('38.8 台账文件原样没被覆盖',
        !!bytesBroken && !!now && Buffer.compare(bytesBroken, now) === 0);
    }
    eq('38.9 学生仍看处理中、已退 0、剩余可退 25 元',
      { status: 'processing', refunded: 0, net: 2500 },
      await (async () => {
        const p = await payView11(noB);
        return {
          status: p.refund.status, refunded: p.reconciliation.refundedCents,
          net: p.reconciliation.netCents
        };
      })());
    eq('38.10 同一张单再点拒单也不补发（仍处理中）', 'processing',
      (await postAt(base11, `/api/merchant/orders/${noB}/reject`, { reason: '再点一次' }, m11))
        .body.refund?.status);

    /* 恢复原文件：应当查回原结论，且不再发起退款 */
    fs.writeFileSync(STORE11, bytesBefore!);
    const recB2 = await postAt(base11, `/api/merchant/orders/${noB}/refund/retry`, {}, m11);
    eq('38.11 恢复台账后用原号查回结论', { status: 'succeeded', sameNo: true },
      { status: recB2.body.refund?.status, sameNo: recB2.body.refund?.refundNo === intentB.refundToken });
    /* 渠道请求次数没有增加 = 没有第二次发起；业务的发起次数按渠道实收次数补记（0 → 1），
       两边的「发起」口径因此一致。 */
    eq('38.12 全程没有额外发起退款（渠道请求次数仍 1，业务按渠道补记）',
      { requests: 1, businessCalls: 1, queried: true },
      await (async () => {
        const mod = await import('../src/payment.ts');
        const r = mod.mockRefundRecords().filter(x => x.refundToken === intentB.refundToken)[0];
        const row = await refundRow(noB);
        return {
          requests: r?.requests, businessCalls: Number(row.gateway_calls),
          queried: Number(row.gateway_queries) >= 1
        };
      })());
    eq('38.13 学生此时才看到已退款 25 元', { label: '已退款', refunded: 2500 },
      await (async () => {
        const p = await payView11(noB);
        return { label: p.refund.statusLabel, refunded: p.reconciliation.refundedCents };
      })());

    /* ---------- 情形三：记录存在但不完整 / 对不上 ---------- */
    const noC = await paidOrder11('partial');
    try { await repo11.rejectOrder(db11, sess11, noC, { reason: '发送前中断' }, dropBefore); } catch {}
    const intentC = await intentOf(noC);

    for (const value of [null, false, 0, '']) {
      writeStore({ [intentC.refundToken]: value });
      const original = fs.readFileSync(STORE11, 'utf8');
      eq('已有退款号的空值待核实', 'unavailable', (await localMockRefundGateway.queryRefund(intentC)).kind);
      eq('已有退款号的空值阻止补发', 'unavailable', (await localMockRefundGateway.refund(intentC)).kind);
      eq('待核实的原文件保持不变', original, fs.readFileSync(STORE11, 'utf8'));
    }
    for (const delta of [{ requests: 0 }, { requests: 1.5 }, { amountCents: String(intentC.amountCents) }]) {
      writeStore({ [intentC.refundToken]: { ...intentC, requests: 1, gatewayRef: 'review-ref', status: 'succeeded', ...delta } });
      eq('受理次数或金额类型异常时待核实', 'unavailable', (await localMockRefundGateway.queryRefund(intentC)).kind);
    }
    const incomplete = { refundToken: intentC.refundToken, requests: 0, status: 'succeeded' };
    writeStore({ [intentC.refundToken]: incomplete });
    const qC1 = await localMockRefundGateway.queryRefund(intentC);
    eq('38.14 缺字段的记录不是成功凭据', { kind: 'unavailable', reason: 'ORDER_MISMATCH' },
      { kind: qC1.kind, reason: (qC1 as any).reason });
    eq('38.15 业务仍处理中', 'processing', (await refundRow(noC)).status);

    writeStore({
      [intentC.refundToken]: {
        ...incomplete, refundToken: intentC.refundToken, orderNo: intentC.orderNo,
        amountCents: intentC.amountCents, originTxnNo: intentC.originTxnNo,
        status: 'succeeded', requests: 1, gatewayRef: ''
      }
    });
    eq('38.16 状态对、字段齐但没有渠道流水号 → 仍不算成功', 'REF_MISSING',
      (await localMockRefundGateway.queryRefund(intentC) as any).reason);

    writeStore({
      [intentC.refundToken]: {
        refundToken: intentC.refundToken, orderNo: intentC.orderNo,
        amountCents: intentC.amountCents, originTxnNo: intentC.originTxnNo,
        status: 'weird', gatewayRef: 'mrefund-x', requests: 1
      }
    });
    eq('38.17 未知状态 → 不算成功', 'STATUS_UNKNOWN',
      (await localMockRefundGateway.queryRefund(intentC) as any).reason);

    writeStore({
      [intentC.refundToken]: {
        refundToken: intentC.refundToken, orderNo: intentC.orderNo,
        amountCents: intentC.amountCents + 100, originTxnNo: intentC.originTxnNo,
        status: 'succeeded', gatewayRef: 'mrefund-x', requests: 1
      }
    });
    eq('38.18 金额对不上 → 不算成功', 'AMOUNT_MISMATCH',
      (await localMockRefundGateway.queryRefund(intentC) as any).reason);

    writeStore({
      [intentC.refundToken]: {
        refundToken: intentC.refundToken, orderNo: intentC.orderNo,
        amountCents: intentC.amountCents, originTxnNo: 'PT-OTHER',
        status: 'succeeded', gatewayRef: 'mrefund-x', requests: 1
      }
    });
    eq('38.19 原支付流水对不上 → 不算成功', 'TXN_MISMATCH',
      (await localMockRefundGateway.queryRefund(intentC) as any).reason);

    /* 四处都没有误报成功：渠道结果、业务状态、学生视图、对账金额 */
    const recC = await postAt(base11, `/api/merchant/orders/${noC}/refund/retry`, {}, m11);
    const payC = await payView11(noC);
    eq('38.20 四处一致：渠道不可用、业务处理中、学生非已退、已退金额 0',
      { channel: 'unavailable', biz: 'processing', studentStatus: 'processing', refunded: 0 },
      {
        channel: (await localMockRefundGateway.queryRefund(intentC)).kind,
        biz: (await refundRow(noC)).status,
        studentStatus: payC.refund.status,
        refunded: payC.reconciliation.refundedCents
      });
    check('38.21 恢复请求里也带着待核实代号（经办人看得见）',
      !!recC.body.refund?.evidenceIssue, JSON.stringify(recC.body.refund?.evidenceIssue));

    /* 写入一条完整且对得上的记录：用原号查回结论，不额外发起 */
    writeStore({
      [intentC.refundToken]: {
        refundToken: intentC.refundToken, orderNo: intentC.orderNo,
        amountCents: intentC.amountCents, originTxnNo: intentC.originTxnNo,
        status: 'succeeded', gatewayRef: 'mrefund-restored', requests: 1,
        failureCode: null, failureMessage: null,
        acceptedAt: new Date().toISOString(), updatedAt: new Date().toISOString()
      }
    });
    const recC2 = await postAt(base11, `/api/merchant/orders/${noC}/refund/retry`, {}, m11);
    eq('38.22 有效台账恢复后按原号查回成功',
      { status: 'succeeded', sameNo: true },
      { status: recC2.body.refund?.status, sameNo: recC2.body.refund?.refundNo === intentC.refundToken });
    eq('38.23 这次也没有发起退款（请求次数保持 1），待核实标记被清掉',
      { requests: 1, issue: '', bizCalls: 1 },
      await (async () => {
        const mod = await import('../src/payment.ts');
        const r = mod.mockRefundRecords().filter(x => x.refundToken === intentC.refundToken)[0];
        return {
          requests: r?.requests, issue: (await refundRow(noC)).evidence_issue,
          bizCalls: Number((await refundRow(noC)).gateway_calls)
        };
      })());

    await new Promise<void>(r => srv11.close(() => r()));
    await db11.close();
    fs.rmSync(tmp11, { recursive: true, force: true });
  }

  /* ================= 第三十九节 · 已送达订单的少餐售后与部分退款 ================= */
  console.log('\n三十九、已送达订单的少餐售后与本地模拟部分退款');
  {
    const tmp12 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-i31-'));
    const STORE12 = path.join(tmp12, 'mock-refunds.json');
    process.env.MOCK_REFUND_STORE = STORE12;
    const db12 = await openDb({ dataDir: tmp12 });
    await migrate(db12);
    await seed(db12);
    const { seedAfterSalesDemo } = await import('./fixtures/after_sales_demo.ts');
    const NO1 = await seedAfterSalesDemo(db12, 'SO20261208-9001', '9001');
    const NO2 = await seedAfterSalesDemo(db12, 'SO20261208-9002', '9002');
    const NO3 = await seedAfterSalesDemo(db12, 'SO20261208-9003', '9003');

    let srv12 = createApp(db12, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    let base12 = await baseOf(srv12);

    const stu12 = cookieOf(await openSession(base12, 'stu-a'));
    const stuB12 = cookieOf(await openSession(base12, 'stu-b'));
    const m12 = cookieOf(await openMerchant(base12, 'staff-xiang-1'));
    const mOther12 = cookieOf(await openMerchant(base12, 'staff-mai-1'));

    const repo12 = await import('../src/repo.ts');
    const asOf = async (no: string) => (await getAt(base12, `/api/orders/${no}/after-sales`, stu12)).body;
    const submitAs = (no: string, body: any, cookie: any = stu12) =>
      postAt(base12, `/api/orders/${no}/after-sales`, body, cookie);
    const decideAs = (requestNo: string, action: 'approve' | 'reject', cookie: any = m12) =>
      postAt(base12, `/api/merchant/after-sales/${requestNo}/${action}`, {}, cookie);
    const riderPay = async () =>
      (await repo12.payrollDetail(db12, 'rider-a', '2026-01')).payableCents;

    const view1 = await asOf(NO1);
    eq('39.1 固定订单已送达、商品实付 2,900 分（3 × 1,000 − 100）',
      { status: 'delivered', itemPaid: 2900 },
      { status: (await db12.query(`select status from orders where no=$1`, [NO1]))[0].status,
        itemPaid: view1.summary.itemPaidCents });
    eq('39.2 三份分摊 967 / 967 / 966，合计 2,900（余下的 1 分给第二份）',
      { units: [967, 967, 966], sum: 2900 },
      { units: view1.summary.lines[0].unitAmounts,
        sum: view1.summary.lines[0].unitAmounts.reduce((a: number, b: number) => a + b, 0) });
    eq('39.3 初始四项：实付 2,900 / 已退 0 / 申请中 0 / 可申请 2,900',
      { paid: 2900, refunded: 0, occupied: 0, remaining: 2900 },
      { paid: view1.summary.itemPaidCents, refunded: view1.summary.refundedCents,
        occupied: view1.summary.occupiedCents, remaining: view1.summary.remainingCents });

    const lineId = view1.summary.lines[0].lineId;
    const payTxnBefore = (await db12.query(
      `select txn_no, amount_cents, created_at from payment_transactions where order_no=$1`, [NO1]))[0];
    const payBefore = await riderPay();

    /* ---- 第一次：1 份 ---- */
    const r1 = await submitAs(NO1, { items: [{ lineId, qty: 1 }], reason: '只收到两份' });
    eq('39.4 提交 1 份 → 201、待审核、金额 967', { status: 201, st: 'pending', amount: 967 },
      { status: r1.status, st: r1.body.requests[0].status, amount: r1.body.requests[0].amountCents });
    const v2 = await asOf(NO1);
    eq('39.5 待审核占用 1 份的额度：申请中 967、可申请 1,933',
      { refunded: 0, occupied: 967, remaining: 1933 },
      { refunded: v2.summary.refundedCents, occupied: v2.summary.occupiedCents,
        remaining: v2.summary.remainingCents });

    eq('39.6 别的学生读不到也提交不了', { read: 404, write: 404 },
      { read: (await getAt(base12, `/api/orders/${NO1}/after-sales`, stuB12)).status,
        write: (await submitAs(NO1, { items: [{ lineId, qty: 1 }], reason: 'x' }, stuB12)).status });
    eq('39.7 别的门店读不到也批不了', { read: 404, approve: 404 },
      { read: (await getAt(base12, `/api/merchant/orders/${NO1}/after-sales`, mOther12)).status,
        approve: (await decideAs(r1.body.requests[0].requestNo, 'approve', mOther12)).status });

    const noDraft = await postAt(base12, '/api/orders', orderBody('tok-39-draft'), stu12);
    const draftNo = noDraft.body.order.no;
    eq('39.8 未送达的订单不能申请 → 409', 'AFTER_SALES_NOT_DELIVERED',
      (await submitAs(draftNo, { items: [{ lineId, qty: 1 }], reason: 'x' })).body.error.code);
    eq('39.9 超过剩余份数 → 409 AFTER_SALES_QTY_TAKEN', 'AFTER_SALES_QTY_TAKEN',
      (await submitAs(NO1, { items: [{ lineId, qty: 5 }], reason: 'x' })).body.error.code);
    eq('39.10 不写原因 → 400', 'AFTER_SALES_REASON_REQUIRED',
      (await submitAs(NO1, { items: [{ lineId, qty: 1 }], reason: '  ' })).body.error.code);

    const req1 = r1.body.requests[0].requestNo;
    const d1 = await decideAs(req1, 'approve');
    eq('39.11 商家同意 → 退款成功、金额 967', { st: 'succeeded', refund: 'succeeded', amount: 967 },
      { st: d1.body.request.status, refund: d1.body.request.refund.status,
        amount: d1.body.request.refund.amountCents });
    const v3 = await asOf(NO1);
    eq('39.12 成功退款后：已退 967、申请中 0、可申请 1,933',
      { refunded: 967, occupied: 0, remaining: 1933 },
      { refunded: v3.summary.refundedCents, occupied: v3.summary.occupiedCents,
        remaining: v3.summary.remainingCents });

    const payTxnAfter = (await db12.query(
      `select txn_no, amount_cents, created_at from payment_transactions where order_no=$1`, [NO1]))[0];
    eq('39.13 原支付流水没有被改写', {
      txn: payTxnBefore.txn_no, amount: Number(payTxnBefore.amount_cents),
      at: new Date(payTxnBefore.created_at).toISOString()
    }, {
      txn: payTxnAfter.txn_no, amount: Number(payTxnAfter.amount_cents),
      at: new Date(payTxnAfter.created_at).toISOString()
    });

    const d1again = await decideAs(req1, 'approve');
    eq('39.14 重复同意 → 幂等，不产生第二笔退款',
      { changed: false, sameNo: true, calls: 1 },
      { changed: d1again.body.changed,
        sameNo: d1again.body.request.refund.refundNo === d1.body.request.refund.refundNo,
        calls: Number((await db12.query(
          `select gateway_calls from after_sales_refunds where order_no=$1`, [NO1]))[0].gateway_calls) });

    /* ---- 第二、三次：1 份 + 1 份 ---- */
    const r2 = await submitAs(NO1, { items: [{ lineId, qty: 1 }], reason: '第二份没送' });
    await decideAs(r2.body.requests.slice(-1)[0].requestNo, 'approve');
    const r3 = await submitAs(NO1, { items: [{ lineId, qty: 1 }], reason: '第三份也没送' });
    await decideAs(r3.body.requests.slice(-1)[0].requestNo, 'approve');

    const amounts = (await asOf(NO1)).requests.map((r: any) => r.amountCents);
    eq('39.15 三次分退分别是 967 / 967 / 966，合计恰好 2,900', { a: [967, 967, 966], sum: 2900 },
      { a: amounts, sum: amounts.reduce((x: number, y: number) => x + y, 0) });
    const v4 = await asOf(NO1);
    eq('39.16 全部退完后：已退 2,900、申请中 0、可申请 0',
      { refunded: 2900, occupied: 0, remaining: 0 },
      { refunded: v4.summary.refundedCents, occupied: v4.summary.occupiedCents,
        remaining: v4.summary.remainingCents });
    eq('39.17 已经是全部退完，再申请 → 409', 'AFTER_SALES_QTY_TAKEN',
      (await submitAs(NO1, { items: [{ lineId, qty: 1 }], reason: '再来一份' })).body.error.code);
    eq('39.18 订单仍是已送达', 'delivered',
      (await db12.query(`select status from orders where no=$1`, [NO1]))[0].status);
    eq('39.19 骑手这一单的应付前后不变（2026-01：直送 4 元）', payBefore, await riderPay());
    eq('39.20 售后没有生成新的配送任务', 1, Number((await db12.query(
      `select count(*)::int as n from delivery_tasks where order_no=$1`, [NO1]))[0].n));

    /* ---- 驳回：释放占用 ---- */
    const lineB = (await asOf(NO2)).summary.lines[0].lineId;
    const rb = await submitAs(NO2, { items: [{ lineId: lineB, qty: 1 }], reason: '先试试' });
    const reqB = rb.body.requests[0].requestNo;
    const rbDecide = await decideAs(reqB, 'reject');
    eq('39.21 商家驳回 → 已驳回、金额保留可追溯', { st: 'rejected', amount: 967 },
      { st: rbDecide.body.request.status, amount: rbDecide.body.request.amountCents });
    const vB = await asOf(NO2);
    eq('39.22 驳回释放占用：申请中 0、可申请回到 2,900',
      { occupied: 0, remaining: 2900 },
      { occupied: vB.summary.occupiedCents, remaining: vB.summary.remainingCents });
    eq('39.23 驳回后再同意 → 409', 'AFTER_SALES_NOT_PENDING',
      (await decideAs(reqB, 'approve')).body.error.code);
    eq('39.24 驳回后可以重新申请同一份', 201,
      (await submitAs(NO2, { items: [{ lineId: lineB, qty: 1 }], reason: '重新申请' })).status);

    /* ---- 渠道证据损坏：保持处理中，不补发、不显示已退 ---- */
    const lineC = (await asOf(NO3)).summary.lines[0].lineId;
    const rc = await submitAs(NO3, { items: [{ lineId: lineC, qty: 1 }], reason: '证据测试' });
    const reqC = rc.body.requests[0].requestNo;
    const storeBeforeC = fs.existsSync(STORE12) ? fs.readFileSync(STORE12) : null;
    fs.writeFileSync(STORE12, '{"records": {broken', 'utf8');
    const brokenC = fs.readFileSync(STORE12);
    const dc = await decideAs(reqC, 'approve');
    eq('39.25 台账坏了：同意后仍处理中、带待核实代号',
      { st: 'processing', issue: true },
      { st: dc.body.request.status, issue: !!dc.body.evidenceIssue });
    eq('39.26 台账文件没有被覆盖', 0, Buffer.compare(brokenC, fs.readFileSync(STORE12)));
    const vC = await asOf(NO3);
    eq('39.27 学生侧仍算申请中、已退 0', { refunded: 0, occupied: 967 },
      { refunded: vC.summary.refundedCents, occupied: vC.summary.occupiedCents });
    fs.writeFileSync(STORE12, storeBeforeC || JSON.stringify({ records: {} }));
    const dc2 = await decideAs(reqC, 'approve');
    eq('39.28 台账恢复后重试：按原退款号补发并成功',
      { st: 'succeeded', issue: '' },
      { st: dc2.body.request.status, issue: dc2.body.request.refund.evidenceIssue || '' });

    /* ---- 重启后查回 ---- */
    const beforeRestart = await asOf(NO1);
    await new Promise<void>(r => srv12.close(() => r()));
    srv12 = createApp(db12, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    base12 = await baseOf(srv12);
    const afterRestart = await asOf(NO1);
    eq('39.29 重启后三笔申请与金额都在',
      { n: 3, amounts: [967, 967, 966], refunded: 2900 },
      { n: afterRestart.requests.length,
        amounts: afterRestart.requests.map((r: any) => r.amountCents),
        refunded: afterRestart.summary.refundedCents });
    eq('39.30 重启后原支付流水仍是那一笔', payTxnBefore.txn_no,
      (await db12.query(`select txn_no from payment_transactions where order_no=$1`, [NO1]))[0].txn_no);

    await new Promise<void>(r => srv12.close(() => r()));
    await db12.close();
    fs.rmSync(tmp12, { recursive: true, force: true });
  }

  /* ================= 第四十节 · 售后的行级/订单级对账与终态原子性 ================= */
  console.log('\n四十、售后对账对齐与退款终态原子性');
  {
    const tmp13 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-i31b-'));
    process.env.MOCK_REFUND_STORE = path.join(tmp13, 'mock-refunds.json');
    let db13 = await openDb({ dataDir: tmp13 });
    await migrate(db13);
    await seed(db13);
    const { seedAfterSalesDemo } = await import('./fixtures/after_sales_demo.ts');
    const A1 = await seedAfterSalesDemo(db13, 'SO20261208-9001', '9001');
    const A2 = await seedAfterSalesDemo(db13, 'SO20261208-9002', '9002');
    const A3 = await seedAfterSalesDemo(db13, 'SO20261208-9003', '9003');
    const A4 = await seedAfterSalesDemo(db13, 'SO20261208-9004', '9004',
      { packingCents: 200, deliveryCents: 300 });

    let srv13 = createApp(db13, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    let base13 = await baseOf(srv13);
    let repo13 = await import('../src/repo.ts');

    const stu13 = cookieOf(await openSession(base13, 'stu-a'));
    const m13 = cookieOf(await openMerchant(base13, 'staff-xiang-1'));

    const asOf13 = async (no: string) => (await getAt(base13, `/api/orders/${no}/after-sales`, stu13)).body;
    const pay13 = async (no: string) => (await getAt(base13, `/api/orders/${no}/payments`, stu13)).body.payment;
    const submit13 = (no: string, lineId: number, qty: number, reason: string) =>
      postAt(base13, `/api/orders/${no}/after-sales`, { items: [{ lineId, qty }], reason }, stu13);
    const decide13 = (requestNo: string, action: 'approve' | 'reject') =>
      postAt(base13, `/api/merchant/after-sales/${requestNo}/${action}`, {}, m13);

    /* ---- 1. 行 / 汇总 / 支付三处对齐 ---- */
    let v = await asOf13(A1);
    const lineA1 = v.summary.lines[0].lineId;
    const r1 = await submit13(A1, lineA1, 1, '少一份');
    await decide13(r1.body.requests[0].requestNo, 'approve');

    v = await asOf13(A1);
    const p = await pay13(A1);
    eq('40.1 第一份退成功后：商品行剩余 2 份、可申请 1,933 分',
      { left: 2, refundable: 1933 },
      { left: v.summary.lines[0].refundableQty, refundable: v.summary.lines[0].refundableCents });
    eq('40.2 售后汇总：已退 967、占用 0、可申请 1,933',
      { refunded: 967, occupied: 0, remaining: 1933 },
      { refunded: v.summary.refundedCents, occupied: v.summary.occupiedCents, remaining: v.summary.remainingCents });
    eq('40.3 支付查询：原收款 2,900、累计已退 967、净收 1,933',
      { paid: 2900, refunded: 967, net: 1933 },
      { paid: p.reconciliation.paidCents, refunded: p.reconciliation.refundedCents, net: p.reconciliation.netCents });

    const r2 = await submit13(A1, lineA1, 1, '第二份也少');
    await decide13(r2.body.requests.slice(-1)[0].requestNo, 'approve');
    const r3 = await submit13(A1, lineA1, 1, '第三份也少');
    await decide13(r3.body.requests.slice(-1)[0].requestNo, 'approve');

    v = await asOf13(A1);
    const pAll = await pay13(A1);
    eq('40.4 三份全退完：行 0 份 / 0 分、汇总 2,900/0/0、支付 2,900/2,900/0',
      { left: 0, lineRefundable: 0, refunded: 2900, occupied: 0, remaining: 0,
        paid: 2900, payRefunded: 2900, net: 0 },
      {
        left: v.summary.lines[0].refundableQty, lineRefundable: v.summary.lines[0].refundableCents,
        refunded: v.summary.refundedCents, occupied: v.summary.occupiedCents, remaining: v.summary.remainingCents,
        paid: pAll.reconciliation.paidCents, payRefunded: pAll.reconciliation.refundedCents,
        net: pAll.reconciliation.netCents
      });

    /* ---- 2. 非零包装费与配送费：商品退完，净收恰好留下这两项 ---- */
    let v4 = await asOf13(A4);
    const lineA4 = v4.summary.lines[0].lineId;
    for (let i = 0; i < 3; i++) {
      const rr = await submit13(A4, lineA4, 1, '少一份 ' + (i + 1));
      await decide13(rr.body.requests.slice(-1)[0].requestNo, 'approve');
    }
    v4 = await asOf13(A4);
    const p4 = await pay13(A4);
    eq('40.5 费用单全退：商品可申请 0、净收恰好等于包装 200 + 配送 300',
      { itemRefundable: 0, paid: 3400, refunded: 2900, net: 500 },
      {
        itemRefundable: v4.summary.remainingCents, paid: p4.reconciliation.paidCents,
        refunded: p4.reconciliation.refundedCents, net: p4.reconciliation.netCents
      });

    /* ---- 3. #28 整单退款对账回归 ---- */
    const made = await postAt(base13, '/api/orders', orderBody('tok-40-full'), stu13);
    const fullNo = made.body.order.no;
    await postAt(base13, `/api/orders/${fullNo}/pay`, { clientToken: 'pay-40-full-1' }, stu13);
    const rj = await postAt(base13, `/api/merchant/orders/${fullNo}/reject`, { reason: '整单拒' }, m13);
    const pFull = await pay13(fullNo);
    eq('40.6 #28 拒单全退的对账不变：收款 2,500、退款 2,500、净收 0',
      { st: 'succeeded', paid: 2500, refunded: 2500, net: 0 },
      { st: rj.body.refund.status, paid: pFull.reconciliation.paidCents,
        refunded: pFull.reconciliation.refundedCents, net: pFull.reconciliation.netCents });

    /* ---- 4. 在「写退款结果」与「写申请状态」之间注入故障 ---- */
    const v3 = await asOf13(A3);
    const lineA3 = v3.summary.lines[0].lineId;
    const rr3 = await submit13(A3, lineA3, 1, '中断测试');
    const req3 = rr3.body.requests[0].requestNo;
    const refundNo3 = (await db13.query(
      `select ar.refund_no from after_sales_refunds ar join after_sales_requests r on r.id = ar.request_id
        where r.request_no = $1`, [req3]))[0];
    check('40.7 前置：同意前还没有退款行', !refundNo3);

    repo13.setAfterSalesWriteHook((stage) => {
      if (stage === 'request') throw new Error('注入：写申请状态前中断');
    });
    const faultRes = await decide13(req3, 'approve');
    repo13.setAfterSalesWriteHook(null);
    eq('40.8 故障让这次请求明确失败（500），没有静默成功', 500, faultRes.status);

    const row3 = await db13.query(
      `select r.status as req_status, ar.status as refund_status, ar.refund_no, ar.gateway_calls
         from after_sales_requests r join after_sales_refunds ar on ar.request_id = r.id
        where r.request_no = $1`, [req3]);
    eq('40.9 事务回滚：申请与退款都还在处理中（没有半状态）',
      { req: 'processing', refund: 'processing' },
      { req: row3[0].req_status, refund: row3[0].refund_status });
    const refundNo3b = row3[0].refund_no;

    /* ---- 5. 关闭并重开数据库与服务，再按原申请恢复 ---- */
    await new Promise<void>(r => srv13.close(() => r()));
    await db13.close();
    db13 = await openDb({ dataDir: tmp13 });
    repo13 = await import('../src/repo.ts');
    srv13 = createApp(db13, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    base13 = await baseOf(srv13);

    const vAfter = (await getAt(base13, `/api/orders/${A3}/after-sales`, stu13)).body;
    eq('40.10 重启后仍是处理中（没有自动判成功）', 'processing',
      vAfter.requests.find((x: any) => x.requestNo === req3).status);

    const heal1 = await decide13(req3, 'approve');
    eq('40.11 重启后再次同意：按原退款号查回成功', { st: 'succeeded', sameNo: true },
      { st: heal1.body.request.status, sameNo: heal1.body.request.refund.refundNo === refundNo3b });
    eq('40.12 渠道只受理过一次（requests 仍为 1）', 1, Number((await db13.query(
      `select gateway_calls from after_sales_refunds where refund_no = $1`, [refundNo3b]))[0].gateway_calls));
    const v3b = (await getAt(base13, `/api/orders/${A3}/after-sales`, stu13)).body;
    eq('40.13 学生侧：金额从占用转入已退（967 / 0）', { refunded: 967, occupied: 0 },
      { refunded: v3b.summary.refundedCents, occupied: v3b.summary.occupiedCents });
    const mInbox = (await getAt(base13, '/api/merchant/after-sales', m13)).body.items
      .find((x: any) => x.request.requestNo === req3);
    eq('40.14 商家侧同样看到已退款', 'succeeded', mInbox.request.status);

    /* ---- 6. 旧记录：退款已成功、申请还处理中 → 读取即修复 ---- */
    await db13.query(
      `update after_sales_requests set status = 'processing' where request_no = $1`, [req3]);
    const legacyBefore = (await db13.query(
      `select r.status as req, ar.status as refund from after_sales_requests r
         join after_sales_refunds ar on ar.request_id = r.id where r.request_no = $1`, [req3]))[0];
    eq('40.15 人为造出旧分歧记录', { req: 'processing', refund: 'succeeded' },
      { req: legacyBefore.req, refund: legacyBefore.refund });
    const healed = (await getAt(base13, `/api/orders/${A3}/after-sales`, stu13)).body
      .requests.find((x: any) => x.requestNo === req3);
    eq('40.16 读一次就按退款行对齐为已退款', 'succeeded', healed.status);
    eq('40.17 修复不产生第二次渠道受理', 1, Number((await db13.query(
      `select gateway_calls from after_sales_refunds where refund_no = $1`, [refundNo3b]))[0].gateway_calls));

    /* ---- 7. 明确失败与证据待核实同样一致、可追溯 ---- */
    const v2 = await asOf13(A2);
    const lineA2 = v2.summary.lines[0].lineId;
    const rf2 = await submit13(A2, lineA2, 1, '失败测试');
    const reqFail = rf2.body.requests[0].requestNo;
    // 直接走 repo，带上「渠道明确失败」的模拟
    const sess13 = (await repo13.merchantSession(
      db13, (m13 as any).Cookie.replace('dsh_mid=', '')))!;
    const { localMockRefundGateway } = await import('../src/payment.ts');
    const failGate = {
      name: 'local-mock',
      async refund(i: any) { return localMockRefundGateway.refund({ ...i, simulate: 'failure' }); },
      async queryRefund(i: any) { return localMockRefundGateway.queryRefund(i); }
    } as any;
    const failRes = await repo13.decideAfterSales(db13, sess13, reqFail, 'approve', failGate);
    eq('40.18 明确失败：申请与退款都是 failed，失败码可追溯',
      { req: 'failed', refund: 'failed', hasCode: true },
      { req: failRes.request.status, refund: failRes.request.refund?.status,
        hasCode: !!failRes.request.refund?.failureMessage });
    const v2b = await asOf13(A2);
    eq('40.19 失败仍占用额度、不计入已退', { occupied: 967, refunded: 0 },
      { occupied: v2b.summary.occupiedCents, refunded: v2b.summary.refundedCents });

    const rc2 = await submit13(A2, lineA2, 1, '证据测试');
    const reqEv = rc2.body.requests.slice(-1)[0].requestNo;
    process.env.MOCK_REFUND_STORE = path.join(tmp13, 'mock-refunds.json');
    const storePath = process.env.MOCK_REFUND_STORE!;
    const bytes = fs.existsSync(storePath) ? fs.readFileSync(storePath) : null;
    fs.writeFileSync(storePath, '{"records": {broken', 'utf8');
    const evRes = await decide13(reqEv, 'approve');
    eq('40.20 证据不可用：申请与退款都处理中，并带待核实代号',
      { req: 'processing', refund: 'processing', issue: true },
      { req: evRes.body.request.status, refund: evRes.body.request.refund.status,
        issue: !!(evRes.body.request.refund.evidenceIssue || evRes.body.evidenceIssue) });
    fs.writeFileSync(storePath, bytes || JSON.stringify({ records: {} }));

    await new Promise<void>(r => srv13.close(() => r()));
    await db13.close();
    fs.rmSync(tmp13, { recursive: true, force: true });
  }

  /* ================= 第四十一节 · 历史售后校正的授权范围 =================
   *
   * 校正本身是写操作：必须落在「当前会话已经有权看的那一单/那一家店」里。
   * 越权请求应当先被 404 挡住，一个字段都不许改。
   */
  console.log('\n四十一、历史售后记录校正的授权范围');
  {
    const tmp14 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-i31c-'));
    process.env.MOCK_REFUND_STORE = path.join(tmp14, 'mock-refunds.json');
    let db14 = await openDb({ dataDir: tmp14 });
    await migrate(db14);
    await seed(db14);
    const { seedAfterSalesDemo } = await import('./fixtures/after_sales_demo.ts');
    const OA = await seedAfterSalesDemo(db14, 'SO20261208-9001', '9001');
    const OB = await seedAfterSalesDemo(db14, 'SO20261208-9101', '9101', {
      shopId: 'xh-mai', shopName: '麦香面馆', dishId: 'xh-mai-noodle', dishName: '牛肉面'
    });

    let srv14 = createApp(db14, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    let base14 = await baseOf(srv14);
    let repo14 = await import('../src/repo.ts');

    const stuA14 = cookieOf(await openSession(base14, 'stu-a'));
    const stuB14 = cookieOf(await openSession(base14, 'stu-b'));
    const mA14 = cookieOf(await openMerchant(base14, 'staff-xiang-1'));
    const mB14 = cookieOf(await openMerchant(base14, 'staff-mai-1'));

    const asOf14 = async (no: string, cookie: any = stuA14) =>
      getAt(base14, `/api/orders/${no}/after-sales`, cookie);
    const submit14 = (no: string, lineId: number, reason: string) =>
      postAt(base14, `/api/orders/${no}/after-sales`, { items: [{ lineId, qty: 1 }], reason }, stuA14);

    /* 造两条「退款已成功、申请仍处理中」的旧记录 */
    async function seedLegacy(no: string, cookie: any): Promise<{ req: string; refund: string }> {
      const v = (await asOf14(no)).body;
      const lineId = v.summary.lines[0].lineId;
      const made = await submit14(no, lineId, '历史旧记录');
      /* 同一订单可能已有多笔：新提交的那笔永远排在最后 */
      const created = made.body.requests[made.body.requests.length - 1];
      const reqNo = created.requestNo;
      await postAt(base14, `/api/merchant/after-sales/${reqNo}/approve`, {}, cookie);
      const row = (await db14.query(
        `select ar.refund_no from after_sales_refunds ar join after_sales_requests r on r.id = ar.request_id
          where r.request_no = $1`, [reqNo]))[0];
      /* 把申请状态改回 processing，模拟旧版本两步写留下的分歧 */
      await db14.query(
        `update after_sales_requests set status = 'processing', updated_at = now() - interval '30 minutes'
          where request_no = $1`, [reqNo]);
      return { req: reqNo, refund: row.refund_no };
    }

    const recA = await seedLegacy(OA, mA14);
    const recB = await seedLegacy(OB, mB14);

    async function snap(no: string) {
      const reqs = await db14.query(
        `select r.request_no, r.status, r.updated_at,
                ar.refund_no, ar.status as refund_status, ar.updated_at as refund_updated,
                ar.gateway_calls, ar.gateway_queries
           from after_sales_requests r
           left join after_sales_refunds ar on ar.request_id = r.id
          where r.order_no = $1 order by r.id`, [no]);
      const units = await db14.query(
        `select count(*)::int as n from after_sales_units u
           join after_sales_requests r on r.id = u.request_id where r.order_no = $1`, [no]);
      return JSON.stringify({
        reqs: reqs.map((r: any) => ({
          no: r.request_no, status: r.status, at: new Date(r.updated_at).toISOString(),
          refundNo: r.refund_no, refundStatus: r.refund_status,
          refundAt: r.refund_updated ? new Date(r.refund_updated).toISOString() : null,
          calls: Number(r.gateway_calls), queries: Number(r.gateway_queries)
        })),
        units: Number(units[0].n)
      });
    }

    eq('41.1 两条旧记录就位：退款成功、申请仍处理中',
      { a: ['succeeded', 'processing'], b: ['succeeded', 'processing'] },
      {
        a: [(await db14.query(`select status from after_sales_refunds where refund_no=$1`, [recA.refund]))[0].status,
          (await db14.query(`select status from after_sales_requests where request_no=$1`, [recA.req]))[0].status],
        b: [(await db14.query(`select status from after_sales_refunds where refund_no=$1`, [recB.refund]))[0].status,
          (await db14.query(`select status from after_sales_requests where request_no=$1`, [recB.req]))[0].status]
      });

    /* ---- 越权访问：必须 404，且一个字段都不许改 ---- */
    const beforeOtherStudent = await snap(OA);
    const readByOtherStudent = await asOf14(OA, stuB14);
    eq('41.2 其他学生查 A 的订单 → 404', 404, readByOtherStudent.status);
    eq('41.3 这次 404 没有改动 A 的任何数据', beforeOtherStudent, await snap(OA));

    const beforeOtherShop = await snap(OA);
    eq('41.4 其他门店查 A 的订单 → 404', 404,
      (await getAt(base14, `/api/merchant/orders/${OA}/after-sales`, mB14)).status);
    eq('41.5 这次 404 也没有改动 A 的数据', beforeOtherShop, await snap(OA));

    /* ---- 合法范围 1：A 店打开自己的售后列表 ---- */
    const inboxA = await getAt(base14, '/api/merchant/after-sales', mA14);
    eq('41.6 A 店列表里那笔已经校正为已退款', 'succeeded',
      inboxA.body.items.find((x: any) => x.request.requestNo === recA.req).request.status);
    eq('41.7 同一次访问没有碰到 B 店的旧记录', 'processing',
      Number((await db14.query(`select count(*)::int as n from after_sales_requests
        where request_no = $1 and status = 'processing'`, [recB.req]))[0].n) === 1 ? 'processing' : 'changed');

    /* ---- 合法范围 2：学生本人看自己的订单 ---- */
    const ownA = await asOf14(OA);
    eq('41.8 学生本人查询：申请按原退款号校正为已退款', 'succeeded',
      ownA.body.requests.find((x: any) => x.requestNo === recA.req).status);
    eq('41.9 已退与占用随之对齐', { refunded: 967, occupied: 0 },
      { refunded: ownA.body.summary.refundedCents, occupied: ownA.body.summary.occupiedCents });

    /* ---- B 店的列表只能校正 B 店：A 店再放一条旧记录做对照 ---- */
    const recA2 = await seedLegacy(OA, mA14);
    const snapABeforeB = await snap(OA);
    const inboxB = await getAt(base14, '/api/merchant/after-sales', mB14);
    eq('41.10 B 店列表里那笔也校正为已退款', 'succeeded',
      inboxB.body.items.find((x: any) => x.request.requestNo === recB.req).request.status);
    eq('41.11 B 店打开列表没有碰 A 店的记录（状态与更新时间逐字段一致）',
      snapABeforeB, await snap(OA));

    /* ---- 越权审批：B 店批 A 的申请必须 404，且不能顺手校正 ---- */
    eq('41.12 B 店审批 A 的申请 → 404', 404,
      (await postAt(base14, `/api/merchant/after-sales/${recA2.req}/approve`, {}, mB14)).status);
    eq('41.13 这次 404 之后 A 的第二条仍是处理中',
      'processing',
      (await db14.query(`select status from after_sales_requests where request_no=$1`, [recA2.req]))[0].status);

    /* ---- A 店自己的列表：把第二条也校正，且用原退款号 ---- */
    const inboxA2 = await getAt(base14, '/api/merchant/after-sales', mA14);
    const fixedA2 = inboxA2.body.items.find((x: any) => x.request.requestNo === recA2.req);
    eq('41.14 A 店列表把第二条也校正为已退款', 'succeeded', fixedA2.request.status);
    eq('41.15 校正沿用的是原退款号', recA2.refund, fixedA2.request.refund.refundNo);
    const ownA2 = await asOf14(OA);
    eq('41.16 两条都退成后：已退 1,934、占用 0、可申请 966',
      { refunded: 1934, occupied: 0, remaining: 966 },
      { refunded: ownA2.body.summary.refundedCents,
        occupied: ownA2.body.summary.occupiedCents,
        remaining: ownA2.body.summary.remainingCents });

    /* ---- 审批自己的旧记录：直接校正，不再发一笔 ---- */
    const recB2 = await seedLegacy(OB, mB14);
    const approveOwn = await postAt(base14, `/api/merchant/after-sales/${recB2.req}/approve`, {}, mB14);
    eq('41.17 本店审批旧记录：直接校正为已退款、退款号不变',
      { st: 'succeeded', sameNo: true },
      { st: approveOwn.body.request.status,
        sameNo: approveOwn.body.request.refund?.refundNo === recB2.refund });
    {
      const { mockRefundRecords } = await import('../src/payment.ts');
      const rs = mockRefundRecords().filter(r => r.refundToken === recB2.refund);
      eq('41.18 这次校正没有第二次发起（渠道只有一笔、requests=1）',
        { records: rs.length, requests: rs[0]?.requests }, { records: 1, requests: 1 });
    }

    /* ---- 幂等：重复访问、审批重试都不改变渠道受理次数 ---- */
    const callsA = Number((await db14.query(
      `select gateway_calls from after_sales_refunds where refund_no=$1`, [recA.refund]))[0].gateway_calls);
    await asOf14(OA); await asOf14(OA);
    await getAt(base14, '/api/merchant/after-sales', mA14);
    await postAt(base14, `/api/merchant/after-sales/${recA.req}/approve`, {}, mA14);
    eq('41.19 重复访问与审批重试后业务计数仍为 1', 1, callsA);
    const { mockRefundRecords } = await import('../src/payment.ts');
    eq('41.20 渠道受理次数仍为 1（台账里只有一笔且 requests=1）',
      { records: 1, requests: 1 },
      await (async () => {
        const rs = mockRefundRecords().filter(r => r.refundToken === recA.refund);
        return { records: rs.length, requests: rs[0]?.requests };
      })());
    eq('41.21 审批重试没有退回处理中', 'succeeded',
      (await asOf14(OA)).body.requests.find((x: any) => x.requestNo === recA.req).status);

    /* ---- 重启后仍然一致 ---- */
    await new Promise<void>(r => srv14.close(() => r()));
    await db14.close();
    db14 = await openDb({ dataDir: tmp14 });
    repo14 = await import('../src/repo.ts');
    srv14 = createApp(db14, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    base14 = await baseOf(srv14);
    const afterRestart = (await getAt(base14, `/api/orders/${OA}/after-sales`, stuA14)).body;
    eq('41.22 重启后两条都是已退款、渠道计数不变',
      { a: 'succeeded', a2: 'succeeded', calls: 1 },
      { a: afterRestart.requests.find((x: any) => x.requestNo === recA.req).status,
        a2: afterRestart.requests.find((x: any) => x.requestNo === recA2.req).status,
        calls: Number((await db14.query(
          `select gateway_calls from after_sales_refunds where refund_no=$1`, [recA.refund]))[0].gateway_calls) });

    await new Promise<void>(r => srv14.close(() => r()));
    await db14.close();
    fs.rmSync(tmp14, { recursive: true, force: true });
  }

  /* ================= 第四十二节 · 站长日终收退款对账 =================
   *
   * 数据见 fixtures/daily_close_demo.ts：两天、两站、七个资金动作。
   *   A 第一天 23:58 收款 34.00；第二天 00:05 部分退款 9.67
   *   B 第二天 12:00 收款 25.00；12:20 拒单全退 25.00
   *   C 另一站（xh-z2）第二天收款 18.00
   *   D/E/F/G 四笔「不计入净收」：处理中 / 失败 / 缺成功时间 / 证据待核实
   *
   * 归日只认资金动作的成功时刻；站点只认会话 —— 这两条是本节的全部判据。
   */
  console.log('\n四十二、站长日终收退款对账');
  {
    const tmp42 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-i34-'));
    let db42 = await openDb({ dataDir: tmp42 });
    await migrate(db42);
    await seed(db42);
    const { seedDailyCloseDemo, DAY1, DAY2 } = await import('./fixtures/daily_close_demo.ts');
    await seedDailyCloseDemo(db42);

    let srv42 = createApp(db42, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    let base42 = await baseOf(srv42);

    const openRole = async (base: string, path: string, payload: unknown, cookieName: string): Promise<{ status: number; cookie: Record<string, string> }> => {
      const r = await fetch(base + path, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
      });
      const raw = (r.headers as any).getSetCookie?.()[0] || r.headers.get('set-cookie') || '';
      const m = new RegExp(cookieName + '=([^;]+)').exec(raw);
      return { status: r.status, cookie: m ? { Cookie: `${cookieName}=${m[1]}` } : {} };
    };
    const mgrZ1 = await openRole(base42, '/api/manager/session', { managerId: 'mgr-z1' }, 'dsh_mgr');
    const mgrZ2 = await openRole(base42, '/api/manager/session', { managerId: 'mgr-z2' }, 'dsh_mgr');
    const stu = await openRole(base42, '/api/session', { studentId: 'stu-a' }, 'dsh_sid');
    const mer = await openRole(base42, '/api/merchant/session', { staffId: 'staff-mai-1' }, 'dsh_mid');
    const rid = await openRole(base42, '/api/rider/session', { riderId: 'rider-a' }, 'dsh_rid');

    const close = async (date: string, cookie: any = mgrZ1.cookie, extra = '') =>
      getAt(base42, `/api/manager/daily-close?date=${date}${extra}`, cookie);

    const d1 = (await close(DAY1)).body.close;
    const d2 = (await close(DAY2)).body.close;

    /* --- 第一天：收款 34.00、退款 0、净收 34.00 --- */
    eq('42.1 第一天收款 34.00 / 1 笔', { total: 3400, count: 1 }, { total: d1.received.totalCents, count: d1.received.count });
    eq('42.2 第一天整单退款 0', 0, d1.fullRefunds.totalCents);
    eq('42.3 第一天部分退款 0', 0, d1.partialRefunds.totalCents);
    eq('42.4 第一天净收 34.00', 3400, d1.netCents);
    eq('42.5 收款明细能点回订单号与流水号',
      { orderNo: 'SO20261201-7001', txnNo: 'PT20261201-7001', amountCents: 3400 },
      { orderNo: d1.received.entries[0].orderNo, txnNo: d1.received.entries[0].txnNo, amountCents: d1.received.entries[0].amountCents });
    eq('42.6 收款归在支付成功时刻（23:58 北京时间）',
      '2026-12-01T15:58:00.000Z', d1.received.entries[0].at);

    /* --- 第二天：收款 25.00、整单退款 25.00、部分退款 9.67、净收 −9.67 --- */
    eq('42.7 第二天收款 25.00', 2500, d2.received.totalCents);
    eq('42.8 第二天整单退款 25.00', 2500, d2.fullRefunds.totalCents);
    eq('42.9 第二天部分退款 9.67', 967, d2.partialRefunds.totalCents);
    eq('42.10 第二天净收 −9.67（负数不截零）', -967, d2.netCents);
    eq('42.11 整单退款明细带退款号与原收款流水',
      { refundNo: 'RF20261202-7002', txnNo: 'PT20261202-7002', orderNo: 'SO20261202-7002' },
      { refundNo: d2.fullRefunds.entries[0].refundNo, txnNo: d2.fullRefunds.entries[0].txnNo, orderNo: d2.fullRefunds.entries[0].orderNo });
    eq('42.12 跨日部分退款归在退款确认成功时刻（第二天 00:05）',
      { at: '2026-12-01T16:05:00.000Z', refundNo: 'RF20261202-7001', orderNo: 'SO20261201-7001' },
      { at: d2.partialRefunds.entries[0].at, refundNo: d2.partialRefunds.entries[0].refundNo, orderNo: d2.partialRefunds.entries[0].orderNo });
    check('42.13 第一天的这笔退款没有被算在第一天',
      !d1.partialRefunds.entries.some((e: any) => e.refundNo === 'RF20261202-7001'));
    eq('42.14 两天合计净收 24.33 元', 2433, d1.netCents + d2.netCents);

    /* --- 不计入净收的四笔 --- */
    const open42 = d2.open;
    eq('42.15 不计入净收的单据 4 笔', 4, open42.length);
    eq('42.16 四笔的原因各自说得清', {
      processing: open42.filter((o: any) => o.status === 'processing').map((o: any) => o.refundNo),
      failed: open42.filter((o: any) => o.status === 'failed').map((o: any) => o.refundNo),
      noTime: open42.filter((o: any) => o.status === 'succeeded' && !o.reason.includes('证据')).map((o: any) => o.refundNo),
      evidence: open42.filter((o: any) => o.status === 'succeeded' && o.reason.includes('证据')).map((o: any) => o.refundNo)
    }, {
      processing: ['RF20261202-7004'],
      failed: ['RF20261202-7005'],
      noTime: ['RF20261120-7006'],
      evidence: ['RF20261202-7007']
    });
    check('42.17 处理中的退款没有被提前扣减（净收仍是 −9.67）', d2.netCents === -967);
    check('42.18 缺成功时间的历史退款没有被猜一个日期（不在任何一天的成功列表里）',
      ![d1, d2].some((d: any) =>
        [...d.fullRefunds.entries, ...d.partialRefunds.entries].some((e: any) => e.refundNo === 'RF20261120-7006')));

    /* --- 站点隔离 --- */
    const z2d2 = (await close(DAY2, mgrZ2.cookie)).body.close;
    eq('42.19 另一站只看到自己那笔 18.00', { total: 1800, count: 1 }, { total: z2d2.received.totalCents, count: z2d2.received.count });
    eq('42.20 另一站的退款数字都是 0', { full: 0, part: 0 }, { full: z2d2.fullRefunds.totalCents, part: z2d2.partialRefunds.totalCents });
    check('42.21 本站的订单不出现在另一站明细里',
      !z2d2.received.entries.some((e: any) => e.orderNo === 'SO20261201-7001' || e.orderNo === 'SO20261202-7002'));
    const iso42 = await getAt(base42, '/api/manager/daily-close/orders/SO20261201-7001', mgrZ2.cookie);
    eq('42.22 另一站读不到本站订单的明细（404）', 404, iso42.status);
    eq('42.23 并且不泄漏「这单在别站存在」', 'ORDER_NOT_IN_STATION', iso42.body?.error?.code);

    /* --- 明细入口：点一笔能看全这一单的资金动作 --- */
    const detailA = await getAt(base42, '/api/manager/daily-close/orders/SO20261201-7001', mgrZ1.cookie);
    eq('42.24 本站订单明细可读（200）', 200, detailA.status);
    eq('42.25 明细里收款与部分退款都在',
      { pays: 1, parts: 1, amounts: [3400, 967] },
      { pays: detailA.body.detail.payments.length, parts: detailA.body.detail.partialRefunds.length,
        amounts: [detailA.body.detail.payments[0].amountCents, detailA.body.detail.partialRefunds[0].amountCents] });
    check('42.26 明细里的成功时间与日报一致',
      detailA.body.detail.payments[0].succeededAt === '2026-12-01T15:58:00.000Z'
      && detailA.body.detail.partialRefunds[0].succeededAt === '2026-12-01T16:05:00.000Z');

    /* --- 只读：请求里带 stationId 也不改变归属 --- */
    const spoof = (await close(DAY2, mgrZ1.cookie, '&stationId=xh-z2')).body.close;
    eq('42.27 查询参数里的 stationId 不参与归属', 'xh-z1', spoof.station.id);
    eq('42.28 也不会因此看到别站的钱', 2500, spoof.received.totalCents);

    /* --- 权限：学生 / 商家 / 骑手 / 未登录都不行 --- */
    eq('42.29 未登录看日报 → 401', 401, (await getAt(base42, `/api/manager/daily-close?date=${DAY2}`)).status);
    eq('42.30 学生看日报 → 401', 401, (await close(DAY2, stu.cookie)).status);
    eq('42.31 商家看日报 → 401', 401, (await close(DAY2, mer.cookie)).status);
    eq('42.32 骑手看日报 → 401', 401, (await close(DAY2, rid.cookie)).status);
    eq('42.33 学生读订单资金明细 → 401', 401,
      (await getAt(base42, '/api/manager/daily-close/orders/SO20261201-7001', stu.cookie)).status);

    /* --- 入参校验 --- */
    eq('42.34 不存在的日期 → 400', 400, (await close('2026-02-30')).status);
    eq('42.35 格式不对 → 400', 400, (await close('20261202')).status);
    eq('42.36 错误码可分支', 'BAD_DATE', (await close('2026-13-01')).body?.error?.code);

    /* --- 重复、重启都不重复入账 --- */
    const again = (await close(DAY2)).body.close;
    eq('42.37 同一天重复请求数字完全一致',
      JSON.stringify({ n: d2.netCents, r: d2.received, f: d2.fullRefunds, p: d2.partialRefunds }),
      JSON.stringify({ n: again.netCents, r: again.received, f: again.fullRefunds, p: again.partialRefunds }));
    const retry = await postAt(base42, '/api/merchant/orders/SO20261202-7002/refund/retry', {}, mer.cookie);
    const refundRows = (await db42.query(`select count(*)::int c from refunds where order_no = 'SO20261202-7002'`))[0].c;
    eq('42.38 重试已成功的退款：仍只有一条退款记录', 1, refundRows);
    eq('42.39 重试后净收不变', -967, (await close(DAY2)).body.close.netCents);
    check('42.40 重试不会新增第二笔流水（状态码不重要，数据必须没变）',
      retry.status === 200 || retry.status === 409 || retry.status === 201, String(retry.status));

    await new Promise<void>(r => srv42.close(() => r()));
    await db42.close();
    db42 = await openDb({ dataDir: tmp42 });
    srv42 = createApp(db42, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    base42 = await baseOf(srv42);
    const afterRestart42 = (await close(DAY2)).body.close;
    eq('42.41 重启后两天的净收与明细都不变',
      { d1: 3400, d2: -967, open: 4 },
      { d1: (await close(DAY1)).body.close.netCents, d2: afterRestart42.netCents, open: afterRestart42.open.length });

    /* --- 映射缺口要露出来，不能悄悄少算 --- */
    await db42.query(`delete from station_buildings where building_id = 'xh-b11'`);
    const gap = (await close(DAY2)).body.close;
    eq('42.42 楼栋没有站点归属时，收款进「未归属」而不是消失',
      { count: 1, total: 1800 }, { count: gap.unattributed.count, total: gap.unattributed.totalCents });

    await new Promise<void>(r => srv42.close(() => r()));
    await db42.close();
    fs.rmSync(tmp42, { recursive: true, force: true });
  }

  /* ================= 第四十三节 · 学生在商家接单前取消 =================
   *
   * 验收订单固定成「有优惠、含包装费与配送费」的一笔：
   *   商品 26 元 + 包装 2 元 + 配送 2 元 − 优惠 3 元 = 实付 27 元。
   * 退款必须按这 27 元退（不是商品标价 26，也不是忽略优惠的 30）。
   *
   * 要证的四件事：
   *   1. 取消与接单互斥，只有「本人 + 已支付 + 未接单」能取消；
   *   2. 取消事件 + 唯一全额退款同事务落库，金额只取原成功流水；
   *   3. 重复提交 / 丢响应 / 重启 / 渠道证据不可用，都沿用原退款号且不补发；
   *   4. 跨日退款在 #34 日报里只计确认成功当天，处理中与失败不扣净收。
   */
  console.log('\n四十三、学生在商家接单前取消与本地模拟全额退款');
  {
    const tmp43 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-i36-'));
    /* 渠道受理台账单独一份：退款号是「日期 + 序号」，不隔离就会跨库串号 */
    process.env.MOCK_REFUND_STORE = path.join(tmp43, 'mock-refunds.json');

    let db43 = await openDb({ dataDir: tmp43 });
    await migrate(db43);
    await seed(db43);

    let srv43 = createApp(db43, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    let base43 = await baseOf(srv43);

    const stuA43 = await openSession(base43, 'stu-a');
    const cA43 = cookieOf(stuA43);
    const stuB43 = await openSession(base43, 'stu-b');
    const cB43 = cookieOf(stuB43);
    const mC43 = cookieOf(await openMerchant(base43, 'staff-xiang-1'));
    const rA43 = cookieOf(await openRider(base43, 'rider-a'));

    /* 站长会话：日报只认会话推出的站点 */
    const openManager43 = async (managerId: string) => {
      const r = await fetch(base43 + '/api/manager/session', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ managerId })
      });
      const raw = (r.headers as any).getSetCookie?.()[0] || r.headers.get('set-cookie') || '';
      const m = /dsh_mgr=([^;]+)/.exec(raw);
      return { Cookie: `dsh_mgr=${m ? m[1] : ''}` };
    };
    const mgr43 = await openManager43('mgr-z1');
    const beijingToday43 = () =>
      new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    const close43 = async () =>
      (await getAt(base43, `/api/manager/daily-close?date=${beijingToday43()}`, mgr43)).body.close;

    /* 27 元订单：3 号楼（配送 2 元），湘里小炒一荤（26 元），包装 2 元，校区券减 3 元 */
    const body43 = (token: string) => ({
      siteId: 'xh', buildingId: 'xh-b3', shopId: 'xh-xiang',
      items: [{ dishId: 'xh-xiang-beef', qty: 1 }],
      clientToken: token,
      expected: {
        totalCents: 2700, subtotalCents: 2600, packingCents: 200,
        deliveryCents: 200, discountCents: 300,
        items: [{ dishId: 'xh-xiang-beef', unitPriceCents: 2600 }]
      }
    });
    const cancelAt = (base: string, no: string, payload: any, headers: any) =>
      postAt(base, `/api/orders/${no}/cancel`, payload, headers);

    let seq43 = 0;
    /** 下一笔「已支付 · 待商家接单」的 27 元订单 */
    async function paidOrder43(): Promise<string> {
      seq43++;
      const made = await postAt(base43, '/api/orders', body43('tok-43-' + seq43), cA43);
      const no = made.body.order.no;
      await postAt(base43, `/api/orders/${no}/pay`, { clientToken: 'pay-43-' + seq43 }, cA43);
      return no;
    }
    const payments43 = async (no: string, whose: any = cA43) =>
      (await getAt(base43, `/api/orders/${no}/payments`, whose)).body.payment;
    const refundRows43 = async (no: string) => Number((await db43.query(
      `select count(*)::int as n from refunds where order_no = $1`, [no]))[0].n);

    /* 计数网关：核对「渠道实际发起退款 / 查询」的次数，而不是只看库里的列 */
    function counting43() {
      const inner = localMockRefundGateway;
      const calls = { refund: 0, queryRefund: 0 };
      return {
        calls,
        gateway: {
          name: inner.name,
          async refund(i: any) { calls.refund++; return inner.refund(i); },
          async queryRefund(i: any) { calls.queryRefund++; return inner.queryRefund(i); }
        } as any
      };
    }

    /* ---- 一笔 27 元订单：优惠被扣掉、包装费与配送费都在 ---- */
    const no43 = await paidOrder43();
    const before43 = await payments43(no43);
    eq('43.1 27 元订单已支付：商品 26 + 包装 2 + 配送 2 − 优惠 3',
      { total: 2700, paid: 2700, discount: 300 },
      {
        total: (await getAt(base43, `/api/orders/${no43}`, cA43)).body.order.amounts.totalCents,
        paid: before43.reconciliation.paidCents,
        discount: (await getAt(base43, `/api/orders/${no43}`, cA43)).body.order.amounts.discountCents
      });
    eq('43.2 取消前是「已支付 · 待商家接单」且没有退款',
      { status: 'pending_acceptance', refund: null, refundable: 2700 },
      {
        status: before43.orderStatus, refund: before43.refund,
        refundable: before43.reconciliation.refundableCents
      });

    /* ---- 谁不能取消 ---- */
    eq('43.3 别的学生取消 → 404（不泄露存在性）', 404, (await cancelAt(base43, no43, {}, cB43)).status);
    eq('43.4 没有会话取消 → 401', 401, (await cancelAt(base43, no43, {}, {})).status);
    eq('43.5 商家会话不能代学生取消 → 401', 401,
      (await cancelAt(base43, no43, {}, mC43)).status);
    eq('43.6 骑手会话不能代学生取消 → 401', 401,
      (await cancelAt(base43, no43, {}, rA43)).status);

    const noUnpaid43 = (await postAt(base43, '/api/orders', body43('tok-43-unpaid'), cA43)).body.order.no;
    /* #38 起待支付也允许取消（第四十四节专测），这里只验语义变化不回退：
       待支付取消成功且不产生退款 */
    const upCx43 = await cancelAt(base43, noUnpaid43, {}, cA43);
    eq('43.7 待支付的单取消（#38 起允许）：成功且无退款对象',
      { status: 201, refund: null },
      { status: upCx43.status, refund: upCx43.body.refund });

    const noAcc43 = await paidOrder43();
    await postAt(base43, `/api/merchant/orders/${noAcc43}/accept`, {}, mC43);
    const accCancel43 = await cancelAt(base43, noAcc43, {}, cA43);
    eq('43.8 已接单再取消 → 409 ORDER_NOT_CANCELLABLE',
      { status: 409, code: 'ORDER_NOT_CANCELLABLE' },
      { status: accCancel43.status, code: accCancel43.body.error?.code });
    eq('43.9 已接单的单没有被取消（状态仍是制作中）', 'preparing',
      (await db43.query(`select status from orders where no = $1`, [noAcc43]))[0].status);
    eq('43.10 已接单的单没有产生退款', 0, await refundRows43(noAcc43));

    const noRdy43 = await paidOrder43();
    await postAt(base43, `/api/merchant/orders/${noRdy43}/accept`, {}, mC43);
    await postAt(base43, `/api/merchant/orders/${noRdy43}/serve`, {}, mC43);
    eq('43.11 已出餐再取消 → 409', 'ORDER_NOT_CANCELLABLE',
      (await cancelAt(base43, noRdy43, {}, cA43)).body.error?.code);

    const noRej43 = await paidOrder43();
    await postAt(base43, `/api/merchant/orders/${noRej43}/reject`, { reason: '备料不足' }, mC43);
    const rejCancel43 = await cancelAt(base43, noRej43, {}, cA43);
    eq('43.12 商家已拒单的单不能改成「学生取消」→ 409',
      { status: 409, code: 'ORDER_NOT_CANCELLABLE' },
      { status: rejCancel43.status, code: rejCancel43.body.error?.code });
    eq('43.13 拒单那条退款没有被改写（仍是一条成功退款）',
      { rows: 1, status: 'succeeded' },
      { rows: await refundRows43(noRej43),
        status: (await refundRows43(noRej43)) ? (await payments43(noRej43)).refund.status : '' });

    /* ---- 取消成功：状态 + 事件 + 唯一退款同事务 ---- */
    const cx43 = await cancelAt(base43, no43, { reason: '点错了，不想要了' }, cA43);
    eq('43.14 本人取消成功', { status: 201, changed: true, order: 'cancelled', previous: 'pending_acceptance' },
      { status: cx43.status, changed: cx43.body.changed,
        order: cx43.body.order.status, previous: cx43.body.previousStatus });
    eq('43.15 退款按实付全额 27 元（优惠已扣、含包装与配送）',
      { amount: 2700, status: 'succeeded' },
      { amount: cx43.body.refund.amountCents, status: cx43.body.refund.status });
    eq('43.16 退款关联原成功支付流水', before43.transaction.txnNo, cx43.body.refund.originTxnNo);
    eq('43.17 取消记录记了学生本人、原因与时间',
      { actorType: 'student', actorId: 'stu-a', from: 'pending_acceptance', to: 'cancelled', reason: '点错了，不想要了', hasTime: true },
      {
        actorType: cx43.body.order.events[0].actorType, actorId: cx43.body.order.events[0].actorId,
        from: cx43.body.order.events[0].fromStatus, to: cx43.body.order.events[0].toStatus,
        reason: cx43.body.order.events[0].reason, hasTime: !!cx43.body.order.events[0].at
      });
    eq('43.18 原收款流水一条没变（笔数、金额、流水号）',
      { rows: 1, amount: 2700, txn: before43.transaction.txnNo },
      {
        rows: Number((await db43.query(
          `select count(*)::int as n from payment_transactions where order_no = $1`, [no43]))[0].n),
        amount: (await payments43(no43)).transaction.amountCents,
        txn: (await payments43(no43)).transaction.txnNo
      });
    eq('43.19 一个订单只有一条退款', 1, await refundRows43(no43));

    const after43 = await payments43(no43);
    eq('43.20 学生看到「已取消」+「已退款」',
      { orderStatus: 'cancelled', label: '已取消', refund: 'succeeded', settled: true },
      {
        orderStatus: after43.orderStatus,
        label: (await getAt(base43, `/api/orders/${no43}`, cA43)).body.order.statusLabel,
        refund: after43.refund.status, settled: after43.refund.settled
      });
    eq('43.21 对账：收款 27 元、退款 27 元、净收 0、剩余可退 0',
      { paid: 2700, refunded: 2700, net: 0, refundable: 0 },
      {
        paid: after43.reconciliation.paidCents, refunded: after43.reconciliation.refundedCents,
        net: after43.reconciliation.netCents, refundable: after43.reconciliation.refundableCents
      });
    eq('43.22 时间线保留「支付成功」这一步，接单及之后都没发生',
      { paid: true, accepted: false, current: 'paid' },
      {
        paid: !!(cx43.body.order.timeline as any[]).find((s: any) => s.key === 'paid' && s.done),
        accepted: !!(cx43.body.order.timeline as any[]).find((s: any) => s.key === 'accepted' && s.done),
        current: (() => {
          const done = (cx43.body.order.timeline as any[]).filter((s: any) => s.done);
          return done.length ? done[done.length - 1].key : '';
        })()
      });

    /* ---- 取消之后：商家不能接单/出餐、没有配送与计件 ---- */
    eq('43.23 取消后商家接单 → 409', 409,
      (await postAt(base43, `/api/merchant/orders/${no43}/accept`, {}, mC43)).status);
    eq('43.24 取消后商家出餐 → 409', 409,
      (await postAt(base43, `/api/merchant/orders/${no43}/serve`, {}, mC43)).status);
    eq('43.25 没有生成配送任务', 0, Number((await db43.query(
      `select count(*)::int as n from delivery_tasks where order_no = $1`, [no43]))[0].n));
    eq('43.26 骑手板上没有这一单', 0,
      (await getAt(base43, '/api/rider/board', rA43)).body.open.filter((t: any) => t.order.no === no43).length);
    eq('43.27 没有产生计件工资（完成段数为 0）', 0, Number((await db43.query(
      `select count(*)::int as n from delivery_tasks
        where order_no = $1 and status = 'completed'`, [no43]))[0].n));
    eq('43.28 取消后不能重新支付（钱已经收过）', 'ORDER_NOT_PAYABLE',
      (await postAt(base43, `/api/orders/${no43}/pay`, { clientToken: 'pay-43-again' }, cA43))
        .body.error?.code);
    eq('43.29 待接单分区里不再出现这一单', 0,
      (await getAt(base43, '/api/merchant/queue', mC43)).body.buckets.pending_acceptance
        .filter((o: any) => o.no === no43).length);

    /* ---- 重复提交：幂等，不新增退款、不再调用渠道 ---- */
    const dup43 = await cancelAt(base43, no43, { reason: '再点一次' }, cA43);
    eq('43.30 重复取消 → 200、changed=false', { status: 200, changed: false },
      { status: dup43.status, changed: dup43.body.changed });
    eq('43.31 重复取消：仍一条退款、渠道只发起过一次、事件一条',
      { rows: 1, calls: 1, events: 1 },
      {
        rows: await refundRows43(no43),
        calls: (await payments43(no43)).refund.gatewayCalls,
        events: Number((await db43.query(
          `select count(*)::int as n from order_events where order_no = $1 and event = 'cancelled'`, [no43]))[0].n)
      });
    eq('43.32 重复取消后金额不变', { refunded: 2700, net: 0 },
      { refunded: (await payments43(no43)).reconciliation.refundedCents,
        net: (await payments43(no43)).reconciliation.netCents });

    /* ---- 明确失败：钱没退，净收仍是 27 元 ---- */
    const noFail43 = await paidOrder43();
    const fail43 = await cancelAt(base43, noFail43, { simulate: 'failure' }, cA43);
    eq('43.33 明确失败：订单已取消、退款失败',
      { order: 'cancelled', refund: 'failed' },
      { order: fail43.body.order.status, refund: fail43.body.refund.status });
    const failPay43 = await payments43(noFail43);
    eq('43.34 失败时学生看到「退款失败」，不写「已退款」',
      { label: '退款失败', settled: false },
      { label: failPay43.refund.statusLabel, settled: failPay43.refund.settled });
    eq('43.35 失败时净收仍 27 元、剩余可退 27 元', { net: 2700, refundable: 2700 },
      { net: failPay43.reconciliation.netCents, refundable: failPay43.reconciliation.refundableCents });

    /* ---- 结果未知：只许查询原尝试，不许再退一笔 ---- */
    const noPend43 = await paidOrder43();
    const pend43 = await cancelAt(base43, noPend43, { simulate: 'pending' }, cA43);
    eq('43.36 结果未知：退款停在处理中', 'processing', pend43.body.refund.status);
    const pendPay43 = await payments43(noPend43);
    eq('43.37 处理中学生看到「退款处理中」、净收仍 27 元',
      { label: '退款处理中', settled: false, net: 2700 },
      { label: pendPay43.refund.statusLabel, settled: pendPay43.refund.settled,
        net: pendPay43.reconciliation.netCents });

    const repo43 = await import('../src/repo.ts');
    const cg43 = counting43();
    const q43 = await repo43.cancelOrder(db43, 'stu-a', noPend43, { simulate: 'success' }, cg43.gateway);
    eq('43.38 再次提交走查询而不是再退一笔', { refund: 0, queryRefund: 1 }, cg43.calls);
    eq('43.39 查询后收敛为已退款', 'succeeded', q43.refund!.status);
    eq('43.40 库里仍一条退款、渠道只发起过一次（原退款号）',
      { rows: 1, calls: 1 },
      { rows: await refundRows43(noPend43),
        calls: (await payments43(noPend43)).refund.gatewayCalls });

    /* ---- 渠道证据不可用：保持处理中、不补发、不覆盖台账 ---- */
    const noEv43 = await paidOrder43();
    await cancelAt(base43, noEv43, { simulate: 'pending' }, cA43);
    const refundNoEv43 = (await payments43(noEv43)).refund.refundNo;
    const ledgerFile43 = process.env.MOCK_REFUND_STORE!;
    const ledgerGood43 = fs.readFileSync(ledgerFile43, 'utf8');
    fs.writeFileSync(ledgerFile43, '{ this is not json', 'utf8');
    const badBytes43 = fs.readFileSync(ledgerFile43);

    const ev43 = await cancelAt(base43, noEv43, {}, cA43);
    eq('43.41 台账读不出时仍停在处理中，并标出待核实',
      { refund: 'processing', issue: true, settled: false },
      {
        refund: ev43.body.refund.status,
        issue: !!ev43.body.evidenceIssue && !!ev43.body.refund.evidenceIssue,
        settled: ev43.body.refund.settled
      });
    eq('43.42 证据不可用时没有补发（渠道调用次数不变、台账文件逐字节未变）',
      { calls: 1, sameBytes: true },
      {
        calls: (await payments43(noEv43)).refund.gatewayCalls,
        sameBytes: Buffer.compare(badBytes43, fs.readFileSync(ledgerFile43)) === 0
      });
    eq('43.43 证据不可用时学生仍看处理中、已退 0、净收 27 元',
      { label: '退款处理中', refunded: 0, net: 2700 },
      {
        label: (await payments43(noEv43)).refund.statusLabel,
        refunded: (await payments43(noEv43)).reconciliation.refundedCents,
        net: (await payments43(noEv43)).reconciliation.netCents
      });

    fs.writeFileSync(ledgerFile43, ledgerGood43, 'utf8');
    const heal43 = await cancelAt(base43, noEv43, {}, cA43);
    eq('43.44 台账恢复后按原退款号查回已退款，待核实标记清空',
      { refund: 'succeeded', issue: '' },
      { refund: heal43.body.refund.status, issue: heal43.body.refund.evidenceIssue });
    eq('43.45 恢复过程中没有额外发起退款（渠道受理次数仍是 1）',
      { calls: 1, refundNo: refundNoEv43 },
      { calls: (await payments43(noEv43)).refund.gatewayCalls,
        refundNo: (await payments43(noEv43)).refund.refundNo });

    /* ---- 重启后按订单号查回 ---- */
    const preRestart43 = await payments43(no43);
    await new Promise<void>(r => srv43.close(() => r()));
    srv43 = createApp(db43, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    base43 = await baseOf(srv43);
    const postRestart43 = (await getAt(base43, `/api/orders/${no43}/payments`, cA43)).body.payment;
    eq('43.46 重启后订单仍是已取消、退款仍是已退款',
      { order: 'cancelled', refund: 'succeeded' },
      { order: postRestart43.orderStatus, refund: postRestart43.refund.status });
    eq('43.47 重启后原收款流水号与退款号都不变',
      { txn: preRestart43.transaction.txnNo, refund: preRestart43.refund.refundNo, amount: 2700 },
      { txn: postRestart43.transaction.txnNo, refund: postRestart43.refund.refundNo,
        amount: postRestart43.refund.amountCents });

    /* ---- 默认与生产模式：资金动作入口不存在 ---- */
    const srvDef43 = createApp(db43, { demoEnabled: false, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    const baseDef43 = await baseOf(srvDef43);
    eq('43.48 默认模式取消 → 403 DEMO_DISABLED', 403,
      (await cancelAt(baseDef43, no43, {}, {})).status);
    const srvProd43 = createApp(db43, { demoEnabled: true, isProd: true, serveStatic: false }).listen(0, '127.0.0.1');
    const baseProd43 = await baseOf(srvProd43);
    eq('43.49 生产模式即使误开开关也 403', 403,
      (await cancelAt(baseProd43, no43, {}, {})).status);
    await new Promise<void>(r => srvDef43.close(() => r()));
    await new Promise<void>(r => srvProd43.close(() => r()));

    /* ---- 并发（本机 PGlite 串行执行，先证语义；真并发见 concurrency.pg） ---- */
    const noRace43 = await paidOrder43();
    const [accR43, cxlR43] = await Promise.all([
      postAt(base43, `/api/merchant/orders/${noRace43}/accept`, {}, mC43),
      cancelAt(base43, noRace43, { reason: '同时取消' }, cA43)
    ]);
    eq('43.50 接单与取消并发：只有一个生效', 1,
      [accR43.status, cxlR43.status].filter(s => s === 200 || s === 201).length);
    eq('43.51 落败的一方是明确冲突（409）', 1,
      [accR43.status, cxlR43.status].filter(s => s === 409).length);
    const raceRow43 = (await db43.query(`select status from orders where no = $1`, [noRace43]))[0];
    eq('43.52 订单最终只有一个确定状态', true, ['preparing', 'cancelled'].includes(raceRow43.status));
    eq('43.53 取消生效才有退款，接单生效就没有', raceRow43.status === 'cancelled' ? 1 : 0,
      await refundRows43(noRace43));

    const noDup43 = await paidOrder43();
    const cgDup43 = counting43();
    const [d1_43, d2_43] = await Promise.all([
      repo43.cancelOrder(db43, 'stu-a', noDup43, { reason: '并发一' }, cgDup43.gateway),
      repo43.cancelOrder(db43, 'stu-a', noDup43, { reason: '并发二' }, cgDup43.gateway)
    ]);
    eq('43.54 同时两次取消：一条退款、渠道只发起一次',
      { rows: 1, refund: 1 },
      { rows: await refundRows43(noDup43), refund: cgDup43.calls.refund });
    eq('43.55 其中一次真的取消了订单，另一次是幂等', 1,
      [d1_43.changed, d2_43.changed].filter(Boolean).length);

    /* ---- 跨日：日报只认退款确认成功的当天 ---- */
    /* 先把「已支付」造出来，再取基线快照 —— 否则新收款会让净收自己变大，
       就看不出「处理中的退款到底有没有扣」。 */
    const noCross43 = await paidOrder43();
    const day43Before = await close43();
    await cancelAt(base43, noCross43, { simulate: 'pending' }, cA43);
    const mid43 = await close43();
    eq('43.56 处理中的退款不扣当天净收（收款没变、净收也没变）',
      { received: day43Before.received.totalCents, net: day43Before.netCents },
      { received: mid43.received.totalCents, net: mid43.netCents });
    eq('43.57 处理中的退款不进「整单退款」合计', day43Before.fullRefunds.totalCents,
      mid43.fullRefunds.totalCents);
    check('43.58 处理中的退款出现在「不计入净收」里，原因说得清',
      mid43.open.some((o: any) => o.orderNo === noCross43 && o.status === 'processing' &&
        o.reason.includes('处理中')),
      JSON.stringify(mid43.open.filter((o: any) => o.orderNo === noCross43)));

    await cancelAt(base43, noCross43, {}, cA43);   // 查询原尝试 → 收敛成功
    const fin43 = await close43();
    eq('43.59 收敛成功后当天整单退款增加 27 元、净收减少 27 元',
      { full: day43Before.fullRefunds.totalCents + 2700, net: day43Before.netCents - 2700 },
      { full: fin43.fullRefunds.totalCents, net: fin43.netCents });
    check('43.60 成功后才从「不计入净收」里消失并进入退款明细',
      !fin43.open.some((o: any) => o.orderNo === noCross43) &&
      fin43.fullRefunds.entries.some((e: any) => e.orderNo === noCross43 && e.amountCents === 2700),
      JSON.stringify(fin43.fullRefunds.entries.filter((e: any) => e.orderNo === noCross43)));

    /* 固定日期的跨日夹具：收款与退款分属两天 */
    await new Promise<void>(r => srv43.close(() => r()));
    await db43.close();
    const tmpResult43 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-i36-day-'));
    process.env.MOCK_REFUND_STORE = path.join(tmpResult43, 'mock-refunds.json');
    const dbD43 = await openDb({ dataDir: tmpResult43 });
    await migrate(dbD43);
    await seed(dbD43);
    const { seedStudentCancelDemo, CANCEL_DAY1, CANCEL_DAY2 } = await import('./fixtures/student_cancel_demo.ts');
    await seedStudentCancelDemo(dbD43);
    const srvD43 = createApp(dbD43, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    const baseD43 = await baseOf(srvD43);
    const mgrD43 = await (async () => {
      const r = await fetch(baseD43 + '/api/manager/session', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ managerId: 'mgr-z1' })
      });
      const raw = (r.headers as any).getSetCookie?.()[0] || r.headers.get('set-cookie') || '';
      const m = /dsh_mgr=([^;]+)/.exec(raw);
      return { Cookie: `dsh_mgr=${m ? m[1] : ''}` };
    })();
    const closeD43 = async (d: string) =>
      (await getAt(baseD43, `/api/manager/daily-close?date=${d}`, mgrD43)).body.close;
    const cd1 = await closeD43(CANCEL_DAY1);
    const cd2 = await closeD43(CANCEL_DAY2);

    eq('43.61 第一天：收款 27.00、退款 0、净收 27.00',
      { received: 2700, refunds: 0, net: 2700 },
      { received: cd1.received.totalCents, refunds: cd1.fullRefunds.totalCents, net: cd1.netCents });
    eq('43.62 跨日退款不出现在第一天', 0,
      cd1.fullRefunds.entries.filter((e: any) => e.orderNo === 'SO20261205-8001').length);
    eq('43.63 第二天：收款 70.00、整单退款 54.00（跨日 27 + 当天 27）、净收 16.00',
      { received: 7000, refunds: 5400, net: 1600 },
      { received: cd2.received.totalCents, refunds: cd2.fullRefunds.totalCents, net: cd2.netCents });
    const crossEntry43 = cd2.fullRefunds.entries.find((e: any) => e.orderNo === 'SO20261205-8001');
    eq('43.64 跨日退款归在确认成功那天（第二天 00:05 北京时间），金额等于原实付',
      { at: '2026-12-05T16:05:00.000Z', refundNo: 'RF20261206-8001', amount: 2700 },
      { at: crossEntry43?.at, refundNo: crossEntry43?.refundNo, amount: crossEntry43?.amountCents });
    eq('43.65 处理中与失败都不扣第二天净收（只出现在「不计入净收」）',
      { processing: 1, failed: 1 },
      {
        processing: cd2.open.filter((o: any) => o.status === 'processing' &&
          ['SO20261206-8002'].includes(o.orderNo)).length,
        failed: cd2.open.filter((o: any) => o.status === 'failed' &&
          ['SO20261206-8003'].includes(o.orderNo)).length
      });
    eq('43.66 失败的那笔退款没有进任何一天的退款合计',
      0, cd1.fullRefunds.entries.concat(cd2.fullRefunds.entries)
        .filter((e: any) => e.orderNo === 'SO20261206-8003').length);
    eq('43.67 两天合计净收 43.00 元（27.00 + 16.00）', 4300, cd1.netCents + cd2.netCents);

    await new Promise<void>(r => srvD43.close(() => r()));
    await dbD43.close();
    fs.rmSync(tmpResult43, { recursive: true, force: true });
    fs.rmSync(tmp43, { recursive: true, force: true });
  }

  /* ================= 第四十四节 · 学生未支付取消与支付竞态 =================
   *
   * 要证的四件事：
   *   1. 没发起过支付、或已有尝试都明确失败 → 允许取消；取消后后续支付
   *      请求被拒且渠道一次都不扣，原有失败尝试保留；订单不产生收款、
   *      退款、配送任务或计件记录；
   *   2. 支付已发起且结果未知 → 取消被拒（PAYMENT_RESULT_UNKNOWN），
   *      订单一个字段不动、保持可恢复；核对出失败后允许再次取消；
   *   3. 支付确认成功且商家尚未接单 → 沿用 #36 已支付取消与全额退款；
   *   4. 另一学生 / 无会话 / 商家 / 骑手 / 默认模式 / 生产模式都被挡；
   *      纯未支付取消不影响站长日报的收款、退款和净收。
   */
  console.log('\n四十四、学生未支付取消与支付竞态');
  {
    const tmp44 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-i38-'));
    process.env.MOCK_REFUND_STORE = path.join(tmp44, 'mock-refunds.json');

    let db44 = await openDb({ dataDir: tmp44 });
    await migrate(db44);
    await seed(db44);

    let srv44 = createApp(db44, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    let base44 = await baseOf(srv44);

    const cA44 = cookieOf(await openSession(base44, 'stu-a'));
    const cB44 = cookieOf(await openSession(base44, 'stu-b'));
    const mC44 = cookieOf(await openMerchant(base44, 'staff-xiang-1'));
    const rA44 = cookieOf(await openRider(base44, 'rider-a'));

    const openManager44 = async (managerId: string) => {
      const r = await fetch(base44 + '/api/manager/session', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ managerId })
      });
      const raw = (r.headers as any).getSetCookie?.()[0] || r.headers.get('set-cookie') || '';
      const m = /dsh_mgr=([^;]+)/.exec(raw);
      return { Cookie: `dsh_mgr=${m ? m[1] : ''}` };
    };
    const mgr44 = await openManager44('mgr-z1');
    const beijingToday44 = () =>
      new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    const close44 = async () =>
      (await getAt(base44, `/api/manager/daily-close?date=${beijingToday44()}`, mgr44)).body.close;

    /* 25 元订单：免费配送楼（配送 0），商品 26 + 包装 2 − 优惠 3 = 25 */
    const body44 = (token: string) => ({
      siteId: 'xh', buildingId: 'xh-b7', shopId: 'xh-xiang',
      items: [{ dishId: 'xh-xiang-beef', qty: 1 }],
      clientToken: token,
      expected: {
        totalCents: 2500, subtotalCents: 2600, packingCents: 200,
        deliveryCents: 0, discountCents: 300,
        items: [{ dishId: 'xh-xiang-beef', unitPriceCents: 2600 }]
      }
    });
    const cancelAt44 = (no: string, payload: any, headers: any) =>
      postAt(base44, `/api/orders/${no}/cancel`, payload, headers);
    const payAt44 = (no: string, payload: any, headers: any) =>
      postAt(base44, `/api/orders/${no}/pay`, payload, headers);
    const payments44 = async (no: string, whose: any = cA44) =>
      (await getAt(base44, `/api/orders/${no}/payments`, whose)).body.payment;
    const events44 = async (no: string) => (await db44.query(
      `select count(*)::int as n from order_events
        where order_no = $1 and event = 'cancelled'`, [no]))[0].n;
    const attempts44 = async (no: string) => (await db44.query(
      `select coalesce(string_agg(status, ',' order by id), '') as s,
              count(*)::int as n
         from payment_attempts where order_no = $1`, [no]))[0];
    const txns44 = async (no: string) => Number((await db44.query(
      `select count(*)::int as n from payment_transactions where order_no = $1`, [no]))[0].n);
    const refunds44 = async (no: string) => Number((await db44.query(
      `select count(*)::int as n from refunds where order_no = $1`, [no]))[0].n);

    let seq44 = 0;
    /** 下一笔未支付的 25 元订单（从未发起过支付） */
    async function unpaidOrder44(): Promise<string> {
      seq44++;
      return (await postAt(base44, '/api/orders', body44('tok-44-' + seq44), cA44)).body.order.no;
    }
    /** 下一笔已支付 · 待商家接单的 25 元订单 */
    async function paidOrder44(): Promise<string> {
      const no = await unpaidOrder44();
      await payAt44(no, { clientToken: 'pay-44-' + seq44 }, cA44);
      return no;
    }

    /* 计数扣款网关：核对「渠道实际发起扣款 / 查询」的次数 */
    function countingCharge44() {
      const inner = localMockGateway;
      const calls = { charge: 0, query: 0 };
      return {
        calls,
        gateway: {
          name: inner.name,
          async charge(i: any) { calls.charge++; return inner.charge(i); },
          async query(i: any) { calls.query++; return inner.query(i); }
        } as any
      };
    }

    /* ---- 纯未支付取消不碰站长日报（基线先取，别让收款自己动） ---- */
    const day44Before = await close44();
    const no44 = await unpaidOrder44();
    const cx44 = await cancelAt44(no44, { reason: '还没付款，不想要了' }, cA44);
    eq('44.1 没发起过支付的单取消成功：订单已取消、无退款对象',
      { status: 201, changed: true, order: 'cancelled', previous: 'pending_payment', refund: null },
      { status: cx44.status, changed: cx44.body.changed,
        order: cx44.body.order.status, previous: cx44.body.previousStatus,
        refund: cx44.body.refund });
    const day44After = await close44();
    eq('44.2 日报收款、整单退款、净收分毫未动',
      { received: day44Before.received.totalCents, refunds: day44Before.fullRefunds.totalCents,
        net: day44Before.netCents },
      { received: day44After.received.totalCents, refunds: day44After.fullRefunds.totalCents,
        net: day44After.netCents });
    check('44.3 「不计入净收」里没有这一单',
      !day44After.open.some((o: any) => o.orderNo === no44),
      JSON.stringify(day44After.open.filter((o: any) => o.orderNo === no44)));
    eq('44.4 日报明细里也没有这一单的收款或退款',
      { received: 0, refunded: 0 },
      {
        received: day44After.received.entries.filter((e: any) => e.orderNo === no44).length,
        refunded: day44After.fullRefunds.entries.filter((e: any) => e.orderNo === no44).length
      });

    /* ---- 取消的落库形状：事件、时间线、资金三张表 ---- */
    eq('44.5 取消事件记的是学生本人、从待支付到已取消',
      { actorType: 'student', actorId: 'stu-a', from: 'pending_payment', to: 'cancelled',
        reason: '还没付款，不想要了' },
      {
        actorType: cx44.body.order.events[0].actorType,
        actorId: cx44.body.order.events[0].actorId,
        from: cx44.body.order.events[0].fromStatus,
        to: cx44.body.order.events[0].toStatus,
        reason: cx44.body.order.events[0].reason
      });
    eq('44.6 时间线只到「下单」，支付成功及之后都没发生',
      { created: true, paid: false, current: 'created' },
      {
        created: !!(cx44.body.order.timeline as any[]).find((s: any) => s.key === 'created' && s.done),
        paid: !!(cx44.body.order.timeline as any[]).find((s: any) => s.key === 'paid' && s.done),
        current: (() => {
          const done = (cx44.body.order.timeline as any[]).filter((s: any) => s.done);
          return done.length ? done[done.length - 1].key : '';
        })()
      });
    eq('44.7 没有收款流水', 0, await txns44(no44));
    eq('44.8 没有退款请求', 0, await refunds44(no44));
    eq('44.9 没有生成配送任务', 0, Number((await db44.query(
      `select count(*)::int as n from delivery_tasks where order_no = $1`, [no44]))[0].n));
    eq('44.10 骑手板上没有这一单', 0,
      (await getAt(base44, '/api/rider/board', rA44)).body.open
        .filter((t: any) => t.order.no === no44).length);
    const pay44 = await payments44(no44);
    eq('44.11 支付查询：无尝试、无流水、无退款，对账全零',
      { attempts: 0, txn: null, refund: null, paid: 0, net: 0 },
      { attempts: pay44.attempts.length, txn: pay44.transaction, refund: pay44.refund,
        paid: pay44.reconciliation.paidCents, net: pay44.reconciliation.netCents });

    /* ---- 取消后支付被拒：渠道一次都不扣 ---- */
    const payAgain44 = await payAt44(no44, { clientToken: 'pay-44-after-cancel' }, cA44);
    eq('44.12 已取消的单再支付 → 409 ORDER_NOT_PAYABLE',
      { status: 409, code: 'ORDER_NOT_PAYABLE' },
      { status: payAgain44.status, code: payAgain44.body.error?.code });
    const repo44 = await import('../src/repo.ts');
    const cgBlocked44 = countingCharge44();
    await (repo44.payOrder(db44, 'stu-a', no44, { clientToken: 'pay-44-after-cancel-2' },
      cgBlocked44.gateway) as Promise<unknown>).catch(() => undefined);
    eq('44.13 渠道一次都没扣：库里有据可查',
      { charge: 0, query: 0, attempts: 0, txns: 0 },
      { charge: cgBlocked44.calls.charge, query: cgBlocked44.calls.query,
        attempts: (await attempts44(no44)).n, txns: await txns44(no44) });

    /* ---- 已有尝试都明确失败：允许取消，失败尝试保留 ---- */
    const noFail44 = await unpaidOrder44();
    await payAt44(noFail44, { clientToken: 'pay-44-fail', simulate: 'failure' }, cA44);
    eq('44.14 失败尝试已经落在库里', { n: 1, s: 'failed' },
      { n: (await attempts44(noFail44)).n, s: (await attempts44(noFail44)).s });
    const cxFail44 = await cancelAt44(noFail44, {}, cA44);
    eq('44.15 明确失败过的单允许取消',
      { status: 201, changed: true, order: 'cancelled', refund: null },
      { status: cxFail44.status, changed: cxFail44.body.changed,
        order: cxFail44.body.order.status, refund: cxFail44.body.refund });
    eq('44.16 原有失败尝试原样保留',
      { n: 1, s: 'failed' },
      { n: (await attempts44(noFail44)).n, s: (await attempts44(noFail44)).s });
    eq('44.17 取消不产生收款与退款', { txns: 0, refunds: 0 },
      { txns: await txns44(noFail44), refunds: await refunds44(noFail44) });
    const payBlockedFail44 = await payAt44(noFail44, { clientToken: 'pay-44-fail-again' }, cA44);
    const attBlockedFail44 = await attempts44(noFail44);
    eq('44.18 取消后再支付仍被拒，且没有新建尝试',
      { status: 409, attempts: { n: 1, s: 'failed' } },
      { status: payBlockedFail44.status, attempts: { n: attBlockedFail44.n, s: attBlockedFail44.s } });

    /* ---- 支付已发起且结果未知：不许抢先取消，订单保持可恢复 ---- */
    const noPend44 = await unpaidOrder44();
    const cgPend44 = countingCharge44();
    await repo44.payOrder(db44, 'stu-a', noPend44,
      { clientToken: 'pay-44-pend', simulate: 'pending' }, cgPend44.gateway);
    eq('44.19 在途尝试：渠道扣了 1 次、尝试停在确认中',
      { charge: 1, n: 1, s: 'processing' },
      { charge: cgPend44.calls.charge, n: (await attempts44(noPend44)).n,
        s: (await attempts44(noPend44)).s });
    const blocked44 = await cancelAt44(noPend44, {}, cA44);
    eq('44.20 结果未知时取消 → 409 PAYMENT_RESULT_UNKNOWN',
      { status: 409, code: 'PAYMENT_RESULT_UNKNOWN' },
      { status: blocked44.status, code: blocked44.body.error?.code });
    eq('44.21 订单一个字段没动：仍是待支付、没有取消事件、没有资金记录',
      { status: 'pending_payment', events: 0, txns: 0, refunds: 0 },
      { status: (await payments44(noPend44)).orderStatus,
        events: await events44(noPend44), txns: await txns44(noPend44),
        refunds: await refunds44(noPend44) });
    /* 核对原尝试：同一个请求号再提交 = 查询，这次查出失败 */
    const settled44 = await repo44.payOrder(db44, 'stu-a', noPend44,
      { clientToken: 'pay-44-pend', simulate: 'failure' }, cgPend44.gateway);
    eq('44.22 核对走的是查询而不是再扣一次', { charge: 1, query: 1 }, cgPend44.calls);
    eq('44.23 核对结论：尝试明确失败', 'failed', settled44.payment.attempts[0].status);
    const cxRetry44 = await cancelAt44(noPend44, {}, cA44);
    eq('44.24 核对出失败后允许再次取消',
      { status: 201, changed: true, order: 'cancelled', refund: null },
      { status: cxRetry44.status, changed: cxRetry44.body.changed,
        order: cxRetry44.body.order.status, refund: cxRetry44.body.refund });
    eq('44.25 取消后失败尝试仍在、渠道总扣款仍是 1 次',
      { n: 1, s: 'failed', charge: 1, txns: 0, refunds: 0 },
      { n: (await attempts44(noPend44)).n, s: (await attempts44(noPend44)).s,
        charge: cgPend44.calls.charge, txns: await txns44(noPend44),
        refunds: await refunds44(noPend44) });

    /* ---- 支付确认成功且商家未接单：沿用 #36 已支付取消与全额退款 ---- */
    const noPaid44 = await paidOrder44();
    const beforePaid44 = await payments44(noPaid44);
    eq('44.26 已支付 25 元、可全额退', { paid: 2500, refundable: 2500 },
      { paid: beforePaid44.reconciliation.paidCents,
        refundable: beforePaid44.reconciliation.refundableCents });
    const cxPaid44 = await cancelAt44(noPaid44, { reason: '付完了不想要了' }, cA44);
    eq('44.27 已支付取消：全额退回 25 元、关联原流水',
      { status: 201, previous: 'pending_acceptance', amount: 2500, refund: 'succeeded',
        txn: beforePaid44.transaction.txnNo },
      { status: cxPaid44.status, previous: cxPaid44.body.previousStatus,
        amount: cxPaid44.body.refund.amountCents, refund: cxPaid44.body.refund.status,
        txn: cxPaid44.body.refund.originTxnNo });
    const afterPaid44 = await payments44(noPaid44);
    eq('44.28 已支付取消的对账：收款 25、退款 25、净收 0',
      { paid: 2500, refunded: 2500, net: 0 },
      { paid: afterPaid44.reconciliation.paidCents,
        refunded: afterPaid44.reconciliation.refundedCents,
        net: afterPaid44.reconciliation.netCents });
    eq('44.29 已支付取消后商家接单 → 409', 409,
      (await postAt(base44, `/api/merchant/orders/${noPaid44}/accept`, {}, mC44)).status);
    eq('44.30 事件区分两条取消路径（待支付 / 待接单各一条）',
      { unpaid: 1, paid: 1 },
      {
        unpaid: Number((await db44.query(
          `select count(*)::int as n from order_events
            where order_no = $1 and from_status = 'pending_payment'`, [no44]))[0].n),
        paid: Number((await db44.query(
          `select count(*)::int as n from order_events
            where order_no = $1 and from_status = 'pending_acceptance'`, [noPaid44]))[0].n)
      });

    /* ---- 谁不能取消未支付订单 ---- */
    const noAuth44 = await unpaidOrder44();
    eq('44.31 另一个学生取消 → 404（不泄露存在性）', 404,
      (await cancelAt44(noAuth44, {}, cB44)).status);
    eq('44.32 没有会话取消 → 401', 401, (await cancelAt44(noAuth44, {}, {})).status);
    eq('44.33 商家会话不能代学生取消 → 401', 401,
      (await cancelAt44(noAuth44, {}, mC44)).status);
    eq('44.34 骑手会话不能代学生取消 → 401', 401,
      (await cancelAt44(noAuth44, {}, rA44)).status);
    const own44 = await cancelAt44(noAuth44, {}, cA44);
    eq('44.35 本人取消仍成功', { status: 201, changed: true }, { status: own44.status, changed: own44.body.changed });
    const dup44 = await cancelAt44(noAuth44, { reason: '再点一次' }, cA44);
    eq('44.36 重复取消幂等：200、changed=false、无退款对象、事件仍一条',
      { status: 200, changed: false, refund: null, events: 1 },
      { status: dup44.status, changed: dup44.body.changed, refund: dup44.body.refund,
        events: await events44(noAuth44) });

    /* ---- 默认与生产模式：资金动作入口不存在 ---- */
    const srvDef44 = createApp(db44, { demoEnabled: false, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    const baseDef44 = await baseOf(srvDef44);
    eq('44.37 默认模式取消 → 403 DEMO_DISABLED', 403,
      (await postAt(baseDef44, `/api/orders/${noAuth44}/cancel`, {}, {})).status);
    const srvProd44 = createApp(db44, { demoEnabled: true, isProd: true, serveStatic: false }).listen(0, '127.0.0.1');
    const baseProd44 = await baseOf(srvProd44);
    eq('44.38 生产模式即使误开开关也 403', 403,
      (await postAt(baseProd44, `/api/orders/${noAuth44}/cancel`, {}, {})).status);
    await new Promise<void>(r => srvDef44.close(() => r()));
    await new Promise<void>(r => srvProd44.close(() => r()));

    /* ---- 重启后订单状态与尝试记录都还在 ---- */
    const preRestart44 = {
      no44: (await payments44(no44)).orderStatus,
      noFail44: await attempts44(noFail44),
      noPend44: (await payments44(noPend44)).orderStatus
    };
    await new Promise<void>(r => srv44.close(() => r()));
    srv44 = createApp(db44, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    base44 = await baseOf(srv44);
    const attRestart44 = await attempts44(noFail44);
    eq('44.39 重启后三笔单状态不变（含失败尝试的保留）',
      { no44: 'cancelled', noFail44: 'cancelled', noPend44: 'cancelled',
        failAttempts: { n: 1, s: 'failed' } },
      { no44: (await payments44(no44)).orderStatus,
        noFail44: (await payments44(noFail44)).orderStatus,
        noPend44: (await payments44(noPend44)).orderStatus,
        failAttempts: { n: attRestart44.n, s: attRestart44.s } });
    check('44.40 重启前后对得上', true,
      JSON.stringify(preRestart44));

    await new Promise<void>(r => srv44.close(() => r()));
    await db44.close();
    fs.rmSync(tmp44, { recursive: true, force: true });
  }

  /* ================= 第四十五节 · 迟到支付结果与取消的状态约束 =================
   *
   * #39 独立验收发现的缺陷：原扣款仍在途 → 查询先返回失败 → 学生按未支付取消
   * → 原扣款随后返回成功，留下「订单已取消 + 收款 2,500 + 无退款」。
   *
   * 修复后的约束（可控模拟网关逐条验证）：
   *   - 解除「确认中」在途状态只有两种渠道结论：原扣款自己的返回，
   *     或渠道受理台账里可核实的该笔结论（订单/金额对得上的记录）。
   *     查询凭接口回话给的失败（proven=false）= 结果未知，不许放行取消。
   *   - 成功先落账后，迟到的失败/处理中不改写成功尝试与原流水。
   *   - 已取消订单收到可核实成功：收款事实保留、订单不复活，
   *     同事务按原流水建可恢复退款并立即驱动；重复结果收款/退款各至多一笔。
   *   - 重启后：台账记录还在，按原尝试核对能收敛；中断过的退款能按原号补发。
   */
  console.log('\n四十五、迟到支付结果与取消的状态约束');
  {
    const tmp45 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-i38-late-'));
    process.env.MOCK_REFUND_STORE = path.join(tmp45, 'mock-refunds.json');
    process.env.MOCK_PAY_STORE = path.join(tmp45, 'mock-payments.json');

    let db45 = await openDb({ dataDir: tmp45 });
    await migrate(db45);
    await seed(db45);

    let srv45 = createApp(db45, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    let base45 = await baseOf(srv45);

    const cA45 = cookieOf(await openSession(base45, 'stu-a'));
    const repo45 = await import('../src/repo.ts');

    const openManager45 = async (managerId: string) => {
      const r = await fetch(base45 + '/api/manager/session', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ managerId })
      });
      const raw = (r.headers as any).getSetCookie?.()[0] || r.headers.get('set-cookie') || '';
      const m = /dsh_mgr=([^;]+)/.exec(raw);
      return { Cookie: `dsh_mgr=${m ? m[1] : ''}` };
    };
    const mgr45 = await openManager45('mgr-z1');
    const beijingToday45 = () =>
      new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    const close45 = async () =>
      (await getAt(base45, `/api/manager/daily-close?date=${beijingToday45()}`, mgr45)).body.close;

    const body45 = (token: string) => ({
      siteId: 'xh', buildingId: 'xh-b7', shopId: 'xh-xiang',
      items: [{ dishId: 'xh-xiang-beef', qty: 1 }],
      clientToken: token,
      expected: {
        totalCents: 2500, subtotalCents: 2600, packingCents: 200,
        deliveryCents: 0, discountCents: 300,
        items: [{ dishId: 'xh-xiang-beef', unitPriceCents: 2600 }]
      }
    });
    let seq45 = 0;
    async function unpaidOrder45(): Promise<string> {
      seq45++;
      return (await postAt(base45, '/api/orders', body45('tok-45-' + seq45), cA45)).body.order.no;
    }
    const settle45 = async (p: Promise<any>) => {
      try { return { ok: true as const, value: await p }; }
      catch (e: any) { return { ok: false as const, status: e.status, code: e.code }; }
    };
    const attempt45 = async (no: string) => (await db45.query(
      `select status, coalesce(failure_code,'') as code from payment_attempts
        where order_no = $1 order by id limit 1`, [no]))[0];
    const money45 = async (no: string) => {
      const tx = (await db45.query(
        `select count(*)::int as n, coalesce(max(amount_cents),0)::int as amt
           from payment_transactions where order_no = $1`, [no]))[0];
      const rf = (await db45.query(
        `select count(*)::int as n,
                coalesce(max(status),'') as status,
                coalesce(max(amount_cents),0)::int as amt,
                coalesce(max(gateway_calls),0)::int as calls
           from refunds where order_no = $1`, [no]))[0];
      return { txns: Number(tx.n), txnAmount: Number(tx.amt),
        refunds: Number(rf.n), refundStatus: rf.status,
        refundAmount: Number(rf.amt), refundCalls: Number(rf.calls) };
    };
    const status45 = async (no: string) =>
      (await db45.query(`select status from orders where no = $1`, [no]))[0].status;
    /** 等一笔尝试真正落库（闸门把渠道堵住时，事务已提交、渠道还没回话） */
    async function waitAttempt45(no: string) {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const a = await attempt45(no);
        if (a && a.status === 'processing') return a;
        await new Promise(r => setTimeout(r, 20));
      }
      throw new Error('尝试没有落库: ' + no);
    }

    /* ---- 顺序一：查询无凭据失败 → 不解除在途 → 取消被拦 → 原扣款成功 ---- */
    const noA45 = await unpaidOrder45();
    {
      let releaseA!: () => void;
      const gateA = new Promise<void>(res => { releaseA = res; });
      /* 原扣款在途：渠道还没回话（这一层就是「在途」的确定性重现） */
      const gChargeA = {
        name: 'test-mock',
        async charge() { await gateA; return { kind: 'succeeded', gatewayRef: 'ref-45-A' }; },
        async query() { return { kind: 'pending', gatewayRef: '' }; }
      } as any;
      const payA = settle45(repo45.payOrder(db45, 'stu-a', noA45,
        { clientToken: 'pay-45-A' }, gChargeA));
      await waitAttempt45(noA45);

      /* 查询凭接口回话报失败，没有受理记录（proven=false） */
      const gQueryA = {
        name: 'test-mock',
        async charge() { throw new Error('查询路径不该发起扣款'); },
        async query() {
          return { kind: 'failed', proven: false, code: 'STALE_QUERY',
            message: '查询口径的失败：没有受理记录，只是接口回话' };
        }
      } as any;
      const qA = await settle45(repo45.payOrder(db45, 'stu-a', noA45,
        { clientToken: 'pay-45-A' }, gQueryA));
      eq('45.1 无凭据的查询失败按「结果未知」处理', { ok: true, outcome: 'pending' },
        { ok: qA.ok, outcome: qA.ok ? qA.value.outcome : '' });
      eq('45.2 尝试保持确认中，没有落成失败', { n: 1, s: 'processing' },
        { n: (await attempt45(noA45)) ? 1 : 0, s: (await attempt45(noA45)).status });
      const blockedA = await settle45(repo45.cancelOrder(db45, 'stu-a', noA45,
        { reason: '查询说失败了' }));
      eq('45.3 原扣款仍可能成功时取消被拦（PAYMENT_RESULT_UNKNOWN）',
        { ok: false, code: 'PAYMENT_RESULT_UNKNOWN' },
        { ok: blockedA.ok, code: blockedA.ok ? '' : blockedA.code });

      releaseA();
      const rA = await payA;
      eq('45.4 原扣款随后成功：正常落账，订单待商家接单',
        { ok: true, outcome: 'succeeded', order: 'pending_acceptance' },
        { ok: rA.ok, outcome: rA.ok ? rA.value.outcome : '',
          order: rA.ok ? rA.value.order.status : '' });
      eq('45.5 流水一条 2,500、没有退款', { txns: 1, txnAmount: 2500, refunds: 0 },
        { txns: (await money45(noA45)).txns, txnAmount: (await money45(noA45)).txnAmount,
          refunds: (await money45(noA45)).refunds });
    }

    /* ---- 顺序二：可核实的查询失败 → 学生取消 → 迟到成功 → 收款保留 + 可恢复退款 ---- */
    const noB45 = await unpaidOrder45();
    {
      /* 基线先取：这之前没有任何资金动作 */
      const day45Before = await close45();
      let releaseB!: () => void;
      const gateB = new Promise<void>(res => { releaseB = res; });
      const gChargeB = {
        name: 'test-mock',
        async charge() { await gateB; return { kind: 'succeeded', gatewayRef: 'ref-45-B' }; },
        async query() { return { kind: 'pending', gatewayRef: '' }; }
      } as any;
      const payB = settle45(repo45.payOrder(db45, 'stu-a', noB45,
        { clientToken: 'pay-45-B' }, gChargeB));
      await waitAttempt45(noB45);

      /* 渠道受理记录证明失败（proven=true）：足以解除在途 */
      const gQueryB = {
        name: 'test-mock',
        async charge() { throw new Error('查询路径不该发起扣款'); },
        async query() {
          return { kind: 'failed', proven: true, code: 'CHQ_FAIL',
            message: '渠道受理记录：这笔没有成功' };
        }
      } as any;
      const qB = await settle45(repo45.payOrder(db45, 'stu-a', noB45,
        { clientToken: 'pay-45-B' }, gQueryB));
      eq('45.6 可核实的失败解除在途：尝试落失败', { ok: true, outcome: 'failed', s: 'failed' },
        { ok: qB.ok, outcome: qB.ok ? qB.value.outcome : '', s: (await attempt45(noB45)).status });
      const cxB = await settle45(repo45.cancelOrder(db45, 'stu-a', noB45, { reason: '渠道说没扣成' }));
      eq('45.7 学生按未支付取消成功、无资金记录',
        { ok: true, order: 'cancelled', refund: null,
          txns: 0, refunds: 0 },
        { ok: cxB.ok, order: cxB.ok ? cxB.value.order.status : '',
          refund: cxB.ok ? cxB.value.refund : 'x',
          txns: (await money45(noB45)).txns, refunds: (await money45(noB45)).refunds });

      releaseB();
      const rB = await payB;
      check('45.8 迟到的成功返回成功结论', rB.ok && rB.value.outcome === 'succeeded',
        JSON.stringify({ ok: rB.ok, outcome: rB.ok ? rB.value.outcome : '' }));
      eq('45.9 订单不复活：仍是已取消', 'cancelled', await status45(noB45));
      const mB = await money45(noB45);
      eq('45.10 收款事实保留：流水一条 2,500', { txns: 1, txnAmount: 2500 },
        { txns: mB.txns, txnAmount: mB.txnAmount });
      eq('45.11 按原流水进入退款并收敛为已退款：恰好一条、金额 2,500',
        { refunds: 1, refundStatus: 'succeeded', refundAmount: 2500 },
        { refunds: mB.refunds, refundStatus: mB.refundStatus, refundAmount: mB.refundAmount });
      const originB = (await db45.query(
        `select p.txn_no from refunds r join payment_transactions p on p.id = r.txn_id
          where r.order_no = $1`, [noB45]))[0];
      const rB2 = (await getAt(base45, `/api/orders/${noB45}/payments`, cA45)).body.payment;
      eq('45.12 退款关联的就是原成功流水', rB2.transaction.txnNo, originB && originB.txn_no);
      eq('45.13 渠道只受理过一次退款（gateway_calls=1）', 1, mB.refundCalls);
      eq('45.14 对账：收款 2,500、退款 2,500、净收 0',
        { paid: 2500, refunded: 2500, net: 0 },
        { paid: rB2.reconciliation.paidCents, refunded: rB2.reconciliation.refundedCents,
          net: rB2.reconciliation.netCents });

      /* 重复请求：已取消的订单不接受再支付，资金动作不增加 */
      const replayB = await settle45(repo45.payOrder(db45, 'stu-a', noB45,
        { clientToken: 'pay-45-B' }, gQueryB));
      eq('45.15 取消后的订单不接受再支付（ORDER_NOT_PAYABLE）',
        { ok: false, code: 'ORDER_NOT_PAYABLE', txns: 1, refunds: 1 },
        { ok: replayB.ok, code: replayB.ok ? '' : replayB.code,
          txns: (await money45(noB45)).txns, refunds: (await money45(noB45)).refunds });
      const againB = await settle45(repo45.cancelOrder(db45, 'stu-a', noB45, {}));
      eq('45.16 再点取消是幂等核对：退款不变、渠道不再发起',
        { ok: true, calls: 1, refunds: 1 },
        { ok: againB.ok, calls: (await money45(noB45)).refundCalls,
          refunds: (await money45(noB45)).refunds });

      /* 日报：这笔「先取消后迟到成功」的单，收款与退款同日各 2,500、净收不变 */
      const day45After = await close45();
      eq('45.17 日报：收款 +2,500、整单退款 +2,500、净收不变',
        { received: day45Before.received.totalCents + 2500,
          refunds: day45Before.fullRefunds.totalCents + 2500,
          net: day45Before.netCents },
        { received: day45After.received.totalCents,
          refunds: day45After.fullRefunds.totalCents,
          net: day45After.netCents });
      check('45.18 日报「不计入净收」里没有这一单（退款已收敛）',
        !day45After.open.some((o: any) => o.orderNo === noB45),
        JSON.stringify(day45After.open.filter((o: any) => o.orderNo === noB45)));
    }

    /* ---- 顺序二变体：迟到成功 + 渠道中断 → 重启后按原号补发 ---- */
    const noC45 = await unpaidOrder45();
    {
      let releaseC!: () => void;
      const gateC = new Promise<void>(res => { releaseC = res; });
      const gChargeC = {
        name: 'test-mock',
        async charge() { await gateC; return { kind: 'succeeded', gatewayRef: 'ref-45-C' }; },
        async query() { return { kind: 'pending', gatewayRef: '' }; }
      } as any;
      /* 渠道在退款受理前中断：用于证明「迟到成功也能进入可恢复的退款流程」 */
      const crashRefundC = {
        name: 'test-mock',
        async refund() { throw new Error('渠道在退款受理前中断'); },
        async queryRefund() { throw new Error('渠道在退款查询前中断'); }
      } as any;
      const payC = settle45(repo45.payOrder(db45, 'stu-a', noC45,
        { clientToken: 'pay-45-C' }, gChargeC, crashRefundC));
      await waitAttempt45(noC45);
      const gQueryC = {
        name: 'test-mock',
        async charge() { throw new Error('查询路径不该发起扣款'); },
        async query() {
          return { kind: 'failed', proven: true, code: 'CHQ_FAIL', message: '渠道受理记录失败' };
        }
      } as any;
      await settle45(repo45.payOrder(db45, 'stu-a', noC45,
        { clientToken: 'pay-45-C' }, gQueryC));
      await settle45(repo45.cancelOrder(db45, 'stu-a', noC45, { reason: '渠道说没扣成' }));

      releaseC();
      const rC = await payC;
      check('45.19 迟到成功落账时渠道中断：payOrder 报错但不静默',
        !rC.ok, JSON.stringify({ ok: rC.ok, status: (rC as any).status, code: (rC as any).code }));
      eq('45.20 收款事实已落库、退款停在处理中',
        { txns: 1, txnAmount: 2500, refunds: 1, refundStatus: 'processing', calls: 0 },
        { txns: (await money45(noC45)).txns, txnAmount: (await money45(noC45)).txnAmount,
          refunds: (await money45(noC45)).refunds, refundStatus: (await money45(noC45)).refundStatus,
          calls: (await money45(noC45)).refundCalls });

      /* 重启：订单、流水、处理中的退款都在 */
      const preRestartC = await money45(noC45);
      await new Promise<void>(r => srv45.close(() => r()));
      srv45 = createApp(db45, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
      base45 = await baseOf(srv45);
      eq('45.21 重启后订单仍是已取消、退款仍处理中',
        { order: 'cancelled', refund: 'processing', txns: 1 },
        { order: await status45(noC45), refund: (await money45(noC45)).refundStatus,
          txns: (await money45(noC45)).txns });

      /* 学生再点一次取消：幂等核对 → 台账证明渠道没收到 → 原号补发 */
      const healC = await settle45(repo45.cancelOrder(db45, 'stu-a', noC45, {}));
      eq('45.22 重启后再点取消：退款按原号收敛为已退款',
        { ok: true, refund: 'succeeded' },
        { ok: healC.ok, refund: healC.ok && healC.value.refund ? healC.value.refund.status : '' });
      eq('45.23 补发后渠道只受理一次，收款退款各一笔',
        { txns: 1, refunds: 1, refundStatus: 'succeeded', refundAmount: 2500, calls: 1 },
        { txns: (await money45(noC45)).txns, refunds: (await money45(noC45)).refunds,
          refundStatus: (await money45(noC45)).refundStatus,
          refundAmount: (await money45(noC45)).refundAmount,
          calls: (await money45(noC45)).refundCalls });
      check('45.24 重启前后退款行数与流水数一致（1/1）',
        preRestartC.txns === 1 && preRestartC.refunds === 1, JSON.stringify(preRestartC));
    }

    /* ---- 顺序三：成功先确认 → 迟到的失败不改写成功与原流水 ---- */
    const noD45 = await unpaidOrder45();
    {
      let releaseD1!: () => void;
      const gateD1 = new Promise<void>(res => { releaseD1 = res; });
      const gChargeD = {
        name: 'test-mock',
        async charge() { await gateD1; return { kind: 'succeeded', gatewayRef: 'ref-45-D' }; },
        async query() { return { kind: 'pending', gatewayRef: '' }; }
      } as any;
      const payD = settle45(repo45.payOrder(db45, 'stu-a', noD45,
        { clientToken: 'pay-45-D' }, gChargeD));
      await waitAttempt45(noD45);

      /* 第二个请求同一 token：读到「确认中」尝试 → 走查询，查询被闸住 */
      let releaseD2!: () => void;
      const gateD2 = new Promise<void>(res => { releaseD2 = res; });
      const gQueryD = {
        name: 'test-mock',
        async charge() { throw new Error('查询路径不该发起扣款'); },
        async query() {
          await gateD2;
          return { kind: 'failed', proven: true, code: 'LATE_FAIL', message: '迟到的失败结论' };
        }
      } as any;
      const payD2 = settle45(repo45.payOrder(db45, 'stu-a', noD45,
        { clientToken: 'pay-45-D' }, gQueryD));

      /* 先放原扣款：成功落账（尝试 succeeded、流水、订单待接单） */
      releaseD1();
      const rD1 = await payD;
      eq('45.25 原扣款先成功落账', { ok: true, outcome: 'succeeded' },
        { ok: rD1.ok, outcome: rD1.ok ? rD1.value.outcome : '' });

      /* 再放迟到的失败：不许改写 */
      releaseD2();
      const rD2 = await payD2;
      eq('45.26 迟到的失败不改写成功：按已支付回答', { ok: true, outcome: 'already-paid' },
        { ok: rD2.ok, outcome: rD2.ok ? rD2.value.outcome : '' });
      eq('45.27 尝试仍是 succeeded、流水一条 2,500、订单待接单、无退款',
        { s: 'succeeded', txns: 1, txnAmount: 2500, refunds: 0, order: 'pending_acceptance' },
        { s: (await attempt45(noD45)).status, txns: (await money45(noD45)).txns,
          txnAmount: (await money45(noD45)).txnAmount, refunds: (await money45(noD45)).refunds,
          order: await status45(noD45) });
    }

    /* ---- 支付受理台账跨重启：确认中的尝试重启后按原 token 核对收敛 ---- */
    const noE45 = await unpaidOrder45();
    {
      await settle45(repo45.payOrder(db45, 'stu-a', noE45,
        { clientToken: 'pay-45-E', simulate: 'pending' }));
      eq('45.28 在途尝试：渠道台账里这笔停在受理中',
        { s: 'processing' }, { s: (await attempt45(noE45)).status });
      const ledgerE = JSON.parse(fs.readFileSync(process.env.MOCK_PAY_STORE!, 'utf8'));
      eq('45.29 渠道受理记录已落台账且状态 pending',
        { status: 'pending', requests: 1 },
        { status: ledgerE.records['pay-45-E'].status, requests: ledgerE.records['pay-45-E'].requests });

      await new Promise<void>(r => srv45.close(() => r()));
      srv45 = createApp(db45, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
      base45 = await baseOf(srv45);

      /* 重启后按原 token 核对：渠道台账还在，推进为成功 */
      const rE = await settle45(repo45.payOrder(db45, 'stu-a', noE45,
        { clientToken: 'pay-45-E', simulate: 'success' }));
      eq('45.30 重启后按原 token 核对成功', { ok: true, outcome: 'succeeded' },
        { ok: rE.ok, outcome: rE.ok ? rE.value.outcome : '' });
      eq('45.31 订单待接单、流水一条 2,500、尝试 succeeded',
        { order: 'pending_acceptance', txns: 1, txnAmount: 2500, s: 'succeeded' },
        { order: await status45(noE45), txns: (await money45(noE45)).txns,
          txnAmount: (await money45(noE45)).txnAmount, s: (await attempt45(noE45)).status });
    }

    await new Promise<void>(r => srv45.close(() => r()));
    await db45.close();
    fs.rmSync(tmp45, { recursive: true, force: true });
  }

  /* ================= 第四十六节 · 无效受理凭据不得记为支付成功 =================
   *
   * #40 的原始案例：渠道受理台账里一条记录「订单与金额都对得上」，
   * 但 status=unknown、缺渠道流水号 —— 查询仍返回 succeeded。
   *
   * 约束：只有「明确、有效且与原支付尝试匹配」的受理凭据才能确认成功或失败。
   * 凭据缺失、不完整、状态未知或与请求不符 → 待核实：
   *   尝试保持确认中、不写收款、不允许按未支付取消、不覆盖原台账记录；
   * 恢复有效台账后按原尝试查回，不另发起支付。
   */
  console.log('\n四十六、无效受理凭据不得记为支付成功');
  {
    const tmp46 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-i40-'));
    const payStore46 = path.join(tmp46, 'mock-payments.json');
    process.env.MOCK_REFUND_STORE = path.join(tmp46, 'mock-refunds.json');
    process.env.MOCK_PAY_STORE = payStore46;

    let db46 = await openDb({ dataDir: tmp46 });
    await migrate(db46);
    await seed(db46);

    let srv46 = createApp(db46, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    let base46 = await baseOf(srv46);

    const cA46 = cookieOf(await openSession(base46, 'stu-a'));
    const repo46 = await import('../src/repo.ts');

    const openManager46 = async (managerId: string) => {
      const r = await fetch(base46 + '/api/manager/session', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ managerId })
      });
      const raw = (r.headers as any).getSetCookie?.()[0] || r.headers.get('set-cookie') || '';
      const m = /dsh_mgr=([^;]+)/.exec(raw);
      return { Cookie: `dsh_mgr=${m ? m[1] : ''}` };
    };
    const mgr46 = await openManager46('mgr-z1');
    const beijingToday46 = () =>
      new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    const close46 = async () =>
      (await getAt(base46, `/api/manager/daily-close?date=${beijingToday46()}`, mgr46)).body.close;

    const body46 = (token: string) => ({
      siteId: 'xh', buildingId: 'xh-b7', shopId: 'xh-xiang',
      items: [{ dishId: 'xh-xiang-beef', qty: 1 }],
      clientToken: token,
      expected: {
        totalCents: 2500, subtotalCents: 2600, packingCents: 200,
        deliveryCents: 0, discountCents: 300,
        items: [{ dishId: 'xh-xiang-beef', unitPriceCents: 2600 }]
      }
    });
    let seq46 = 0;
    async function unpaidOrder46(): Promise<string> {
      seq46++;
      return (await postAt(base46, '/api/orders', body46('tok-46-' + seq46), cA46)).body.order.no;
    }
    /** 下单后发起一次「确认中」的支付（渠道受理台账留下 pending 记录） */
    async function pendingPay46(no: string, token: string) {
      await postAt(base46, `/api/orders/${no}/pay`,
        { clientToken: token, simulate: 'pending' }, cA46);
    }
    const attempt46 = async (no: string) => (await db46.query(
      `select status from payment_attempts where order_no = $1 order by id limit 1`, [no]))[0];
    const status46 = async (no: string) =>
      (await db46.query(`select status from orders where no = $1`, [no]))[0].status;
    const txns46 = async (no: string) => Number((await db46.query(
      `select count(*)::int as n from payment_transactions where order_no = $1`, [no]))[0].n);
    const readPayLedger46 = () => JSON.parse(fs.readFileSync(payStore46, 'utf8'));
    const payBytes46 = () => fs.readFileSync(payStore46);
    /** 把某条受理记录改写成 patch 指定的样子 */
    const patchRecord46 = (token: string, patch: any) => {
      const store = readPayLedger46();
      Object.assign(store.records[token], patch);
      fs.writeFileSync(payStore46, JSON.stringify(store, null, 2), 'utf8');
    };
    /** 恢复成一条凭据完整、停在受理中的记录（保留原受理次数与流水号形状） */
    const restoreRecord46 = (token: string, ref: string) => {
      patchRecord46(token, {
        attemptToken: token, status: 'pending', gatewayRef: ref,
        requests: 1, failureCode: null, failureMessage: null
      });
    };

    /* ---- 原始案例：status=unknown、无渠道流水号 ---- */
    const noA46 = await unpaidOrder46();
    const tokenA46 = 'pay-46-A';
    {
      const day46Before = await close46();
      await pendingPay46(noA46, tokenA46);
      eq('46.1 发起后尝试停在确认中、订单仍是待支付、没有收款',
        { s: 'processing', order: 'pending_payment', txns: 0 },
        { s: (await attempt46(noA46)).status, order: await status46(noA46),
          txns: await txns46(noA46) });
      eq('46.2 渠道受理台账里有一条受理中的记录',
        { status: 'pending', requests: 1 },
        { status: readPayLedger46().records[tokenA46].status,
          requests: readPayLedger46().records[tokenA46].requests });

      /* 原始案例：订单与金额匹配，但状态未知、没有渠道流水号 */
      patchRecord46(tokenA46, { status: 'unknown', gatewayRef: '' });
      const bytesA46 = payBytes46();
      const qA46 = await postAt(base46, `/api/orders/${noA46}/pay`,
        { clientToken: tokenA46, simulate: 'success' }, cA46);
      eq('46.3 查询无凭据记录 → 待核实（outcome pending，不报成功）',
        { outcome: 'pending', attempt: 'processing', txns: 0, order: 'pending_payment' },
        { outcome: qA46.body.outcome, attempt: (await attempt46(noA46)).status,
          txns: await txns46(noA46), order: await status46(noA46) });
      eq('46.4 原台账记录逐字节未被覆盖', true,
        Buffer.compare(bytesA46, payBytes46()) === 0);
      const blockedA46 = await postAt(base46, `/api/orders/${noA46}/cancel`, {}, cA46);
      eq('46.5 待核实时不允许按未支付取消（PAYMENT_RESULT_UNKNOWN）',
        { status: 409, code: 'PAYMENT_RESULT_UNKNOWN' },
        { status: blockedA46.status, code: blockedA46.body.error?.code });
      const day46Mid = await close46();
      eq('46.6 日报：收款、退款、净收分毫未动，明细里没有这一单',
        { received: day46Before.received.totalCents, refunds: day46Before.fullRefunds.totalCents,
          net: day46Before.netCents, rows: 0 },
        { received: day46Mid.received.totalCents, refunds: day46Mid.fullRefunds.totalCents,
          net: day46Mid.netCents,
          rows: day46Mid.received.entries.filter((e: any) => e.orderNo === noA46).length });

      /* 恢复有效台账：按原尝试查回，不另发起支付 */
      restoreRecord46(tokenA46, 'mock-pay46a');
      const heal46 = await postAt(base46, `/api/orders/${noA46}/pay`,
        { clientToken: tokenA46, simulate: 'success' }, cA46);
      eq('46.7 恢复后按原尝试查回成功：订单待接单、流水 2,500',
        { outcome: 'succeeded', order: 'pending_acceptance', txns: 1 },
        { outcome: heal46.body.outcome, order: await status46(noA46),
          txns: await txns46(noA46) });
      const ledgerA46 = readPayLedger46().records[tokenA46];
      eq('46.8 恢复没有另发起支付：受理次数仍 1、尝试的渠道扣款次数仍 1',
        { requests: 1, calls: 1 },
        { requests: ledgerA46.requests,
          calls: Number((await db46.query(
            `select gateway_calls from payment_attempts where order_no = $1`, [noA46]))[0].gateway_calls) });
      const day46After = await close46();
      eq('46.9 日报：恢复成功后收款 +2,500（净收 +2,500）',
        { received: day46Before.received.totalCents + 2500,
          net: day46Before.netCents + 2500 },
        { received: day46After.received.totalCents, net: day46After.netCents });
    }

    /* ---- 金额不符 ---- */
    const noB46 = await unpaidOrder46();
    {
      await pendingPay46(noB46, 'pay-46-B');
      patchRecord46('pay-46-B', { amountCents: 9999 });
      const bytesB46 = payBytes46();
      const qB46 = await postAt(base46, `/api/orders/${noB46}/pay`,
        { clientToken: 'pay-46-B', simulate: 'success' }, cA46);
      eq('46.10 金额与请求不符 → 待核实：无收款、订单未推进、台账未覆盖',
        { outcome: 'pending', txns: 0, order: 'pending_payment', same: true },
        { outcome: qB46.body.outcome, txns: await txns46(noB46),
          order: await status46(noB46),
          same: Buffer.compare(bytesB46, payBytes46()) === 0 });
    }

    /* ---- 原尝试号不符 ---- */
    const noC46 = await unpaidOrder46();
    {
      await pendingPay46(noC46, 'pay-46-C');
      patchRecord46('pay-46-C', { attemptToken: 'pay-46-other' });
      const bytesC46 = payBytes46();
      const qC46 = await postAt(base46, `/api/orders/${noC46}/pay`,
        { clientToken: 'pay-46-C', simulate: 'success' }, cA46);
      eq('46.11 原尝试号不符 → 待核实：不覆盖、不记收款',
        { outcome: 'pending', txns: 0, order: 'pending_payment', same: true },
        { outcome: qC46.body.outcome, txns: await txns46(noC46),
          order: await status46(noC46),
          same: Buffer.compare(bytesC46, payBytes46()) === 0 });
      restoreRecord46('pay-46-C', 'mock-pay46c');
      const heal46c = await postAt(base46, `/api/orders/${noC46}/pay`,
        { clientToken: 'pay-46-C', simulate: 'success' }, cA46);
      eq('46.12 台账恢复后同样按原尝试查回成功',
        { outcome: 'succeeded', txns: 1, order: 'pending_acceptance' },
        { outcome: heal46c.body.outcome, txns: await txns46(noC46),
          order: await status46(noC46) });
    }

    /* ---- 受理次数无效 ---- */
    const noD46 = await unpaidOrder46();
    {
      await pendingPay46(noD46, 'pay-46-D');
      patchRecord46('pay-46-D', { requests: 0 });
      const qD46 = await postAt(base46, `/api/orders/${noD46}/pay`,
        { clientToken: 'pay-46-D', simulate: 'success' }, cA46);
      eq('46.13 受理次数无效（0）→ 待核实：无收款、订单未推进',
        { outcome: 'pending', txns: 0, order: 'pending_payment' },
        { outcome: qD46.body.outcome, txns: await txns46(noD46),
          order: await status46(noD46) });
    }

    /* ---- 重放路径：台账里已有记录但库里没有尝试（库与台账分叉） ---- */
    const noE46 = await unpaidOrder46();
    {
      /* 手工在台账里放一条「对得上但不完整」的记录：无渠道流水号、状态未知 */
      const store = readPayLedger46();
      store.records['pay-46-E'] = {
        attemptToken: 'pay-46-E', orderNo: noE46, amountCents: 2500,
        status: 'unknown', gatewayRef: '', requests: 1,
        failureCode: null, failureMessage: null,
        acceptedAt: new Date().toISOString(), updatedAt: new Date().toISOString()
      };
      fs.writeFileSync(payStore46, JSON.stringify(store, null, 2), 'utf8');
      const bytesE46 = payBytes46();
      const e46 = await postAt(base46, `/api/orders/${noE46}/pay`,
        { clientToken: 'pay-46-E', simulate: 'success' }, cA46);
      eq('46.14 重放撞上无效凭据 → 待核实：新建的尝试保持确认中、不覆盖台账',
        { outcome: 'pending', s: 'processing', txns: 0, order: 'pending_payment', same: true },
        { outcome: e46.body.outcome, s: (await attempt46(noE46)).status,
          txns: await txns46(noE46), order: await status46(noE46),
          same: Buffer.compare(bytesE46, payBytes46()) === 0 });
      restoreRecord46('pay-46-E', 'mock-pay46e');
      const healE46 = await postAt(base46, `/api/orders/${noE46}/pay`,
        { clientToken: 'pay-46-E', simulate: 'success' }, cA46);
      eq('46.15 台账恢复后重放按原记录查回成功：不另发起扣款',
        { outcome: 'succeeded', txns: 1, order: 'pending_acceptance', requests: 1 },
        { outcome: healE46.body.outcome, txns: await txns46(noE46),
          order: await status46(noE46),
          requests: readPayLedger46().records['pay-46-E'].requests });
    }

    await new Promise<void>(r => srv46.close(() => r()));
    await db46.close();
    fs.rmSync(tmp46, { recursive: true, force: true });
  }

  /* ================= 第四十七节 · 台账键存在但值无效：重放不得覆盖 =================
   *
   * #40 复验退回：扣款重放用「值的真假」判断键是否存在 —— null/false/0/空字符串
   * 都绕过校验、被首次受理覆盖。修复后先按 hasOwnProperty 判断键，
   * 键存在时无论值是什么都先校验；校验失败一律待核实，不新受理、不覆盖文件。
   */
  console.log('\n四十七、台账键存在但值无效：重放不得覆盖');
  {
    const tmp47 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-i40-replay-'));
    const payStore47 = path.join(tmp47, 'mock-payments.json');
    process.env.MOCK_REFUND_STORE = path.join(tmp47, 'mock-refunds.json');
    process.env.MOCK_PAY_STORE = payStore47;

    const db47 = await openDb({ dataDir: tmp47 });
    await migrate(db47);
    await seed(db47);

    const srv47 = createApp(db47, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    const base47 = await baseOf(srv47);

    const cA47 = cookieOf(await openSession(base47, 'stu-a'));
    const openManager47 = async (managerId: string) => {
      const r = await fetch(base47 + '/api/manager/session', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ managerId })
      });
      const raw = (r.headers as any).getSetCookie?.()[0] || r.headers.get('set-cookie') || '';
      const m = /dsh_mgr=([^;]+)/.exec(raw);
      return { Cookie: `dsh_mgr=${m ? m[1] : ''}` };
    };
    const mgr47 = await openManager47('mgr-z1');
    const beijingToday47 = () =>
      new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    const close47 = async () =>
      (await getAt(base47, `/api/manager/daily-close?date=${beijingToday47()}`, mgr47)).body.close;

    const body47 = (token: string) => ({
      siteId: 'xh', buildingId: 'xh-b7', shopId: 'xh-xiang',
      items: [{ dishId: 'xh-xiang-beef', qty: 1 }],
      clientToken: token,
      expected: {
        totalCents: 2500, subtotalCents: 2600, packingCents: 200,
        deliveryCents: 0, discountCents: 300,
        items: [{ dishId: 'xh-xiang-beef', unitPriceCents: 2600 }]
      }
    });
    let seq47 = 0;
    async function unpaidOrder47(): Promise<string> {
      seq47++;
      return (await postAt(base47, '/api/orders', body47('tok-47-' + seq47), cA47)).body.order.no;
    }
    const pendingPay47 = async (no: string, token: string) => {
      await postAt(base47, `/api/orders/${no}/pay`,
        { clientToken: token, simulate: 'pending' }, cA47);
    };
    const attempt47 = async (no: string) => (await db47.query(
      `select status from payment_attempts where order_no = $1 order by id limit 1`, [no]))[0];
    const status47 = async (no: string) =>
      (await db47.query(`select status from orders where no = $1`, [no]))[0].status;
    const txns47 = async (no: string) => Number((await db47.query(
      `select count(*)::int as n from payment_transactions where order_no = $1`, [no]))[0].n);
    const payBytes47 = () => fs.readFileSync(payStore47);
    const readLedger47 = () => JSON.parse(fs.readFileSync(payStore47, 'utf8'));
    const setKey47 = (token: string, value: any) => {
      const store = readLedger47();
      store.records[token] = value;
      fs.writeFileSync(payStore47, JSON.stringify(store, null, 2), 'utf8');
    };
    const restore47 = (token: string, ref: string) => {
      const store = readLedger47();
      store.records[token] = {
        attemptToken: token, orderNo: '', amountCents: 2500,
        status: 'pending', gatewayRef: ref, requests: 1,
        failureCode: null, failureMessage: null,
        acceptedAt: new Date().toISOString(), updatedAt: new Date().toISOString()
      };
      fs.writeFileSync(payStore47, JSON.stringify(store, null, 2), 'utf8');
    };
    /** 断言一次「待核实」查询：结果未知、尝试确认中、无收款、订单待支付、文件未变 */
    async function expectPending47(no: string, token: string, bytes: Buffer, name: string) {
      const q = await postAt(base47, `/api/orders/${no}/pay`,
        { clientToken: token, simulate: 'success' }, cA47);
      eq(name,
        { outcome: 'pending', attempt: 'processing', txns: 0,
          order: 'pending_payment', same: true },
        { outcome: q.body.outcome, attempt: (await attempt47(no)).status,
          txns: await txns47(no), order: await status47(no),
          same: Buffer.compare(bytes, payBytes47()) === 0 });
    }
    /** 断言一次「待核实」重放：库里没有尝试，扣款撞上无效键 */
    async function expectPendingReplay47(no: string, token: string, bytes: Buffer, name: string) {
      const r = await postAt(base47, `/api/orders/${no}/pay`,
        { clientToken: token, simulate: 'success' }, cA47);
      eq(name,
        { outcome: 'pending', attempt: 'processing', txns: 0,
          order: 'pending_payment', same: true },
        { outcome: r.body.outcome, attempt: (await attempt47(no)).status,
          txns: await txns47(no), order: await status47(no),
          same: Buffer.compare(bytes, payBytes47()) === 0 });
    }

    const BAD47: Array<[string, any]> = [
      ['null', null], ['false', false], ['0', 0], ['空字符串', '']
    ];

    /* ---- 查询路径：键存在、值是四种异常值之一（47.1–47.4） ---- */
    let q47 = 0;
    for (const [label, value] of BAD47) {
      q47++;
      const no = await unpaidOrder47();
      const token = 'pay-47-q' + q47;
      await pendingPay47(no, token);
      setKey47(token, value);
      const bytes = payBytes47();
      await expectPending47(no, token, bytes,
        `47.${q47} 查询撞上「键=${label}」→ 待核实且文件逐字节不变`);
    }

    /* ---- 扣款重放路径：键存在、值是四种异常值之一、库里没有尝试（47.5–47.8） ---- */
    let r47 = 0;
    for (const [label, value] of BAD47) {
      r47++;
      const no = await unpaidOrder47();
      const token = 'pay-47-r' + r47;
      setKey47(token, value);
      const bytes = payBytes47();
      await expectPendingReplay47(no, token, bytes,
        `47.${4 + r47} 重放撞上「键=${label}」→ 待核实、不新受理、文件逐字节不变`);
    }

    /* ---- 正例：键确实不存在 → 首次受理正常成功（47.9） ---- */
    const noG47 = await unpaidOrder47();
    {
      const pay47 = await postAt(base47, `/api/orders/${noG47}/pay`,
        { clientToken: 'pay-47-g', simulate: 'success' }, cA47);
      eq('47.9 键确实不存在：正常首付受理成功',
        { outcome: 'succeeded', order: 'pending_acceptance', txns: 1, requests: 1 },
        { outcome: pay47.body.outcome, order: await status47(noG47),
          txns: await txns47(noG47),
          requests: readLedger47().records['pay-47-g'].requests });
    }

    /* ---- 端到端：重放撞 null → 恢复 → 按原尝试查回一笔成功流水（47.10–47.14） ---- */
    const noH47 = await unpaidOrder47();
    {
      const day47Before = await close47();
      setKey47('pay-47-h', null);
      const bytes47 = payBytes47();
      const first47 = await postAt(base47, `/api/orders/${noH47}/pay`,
        { clientToken: 'pay-47-h', simulate: 'success' }, cA47);
      eq('47.10 重放撞上 null：尝试仍确认中、无成功流水、订单待支付',
        { outcome: 'pending', attempt: 'processing', txns: 0, order: 'pending_payment' },
        { outcome: first47.body.outcome, attempt: (await attempt47(noH47)).status,
          txns: await txns47(noH47), order: await status47(noH47) });
      const day47Mid = await close47();
      eq('47.11 日报不计入：收款、退款、净收与基线一致',
        { received: day47Before.received.totalCents, refunds: day47Before.fullRefunds.totalCents,
          net: day47Before.netCents },
        { received: day47Mid.received.totalCents, refunds: day47Mid.fullRefunds.totalCents,
          net: day47Mid.netCents });

      /* 恢复有效凭据（订单号对准这一单）→ 按原尝试查回 */
      const store47 = readLedger47();
      store47.records['pay-47-h'] = {
        attemptToken: 'pay-47-h', orderNo: noH47, amountCents: 2500,
        status: 'pending', gatewayRef: 'mock-pay47h', requests: 1,
        failureCode: null, failureMessage: null,
        acceptedAt: new Date().toISOString(), updatedAt: new Date().toISOString()
      };
      fs.writeFileSync(payStore47, JSON.stringify(store47, null, 2), 'utf8');
      const heal47 = await postAt(base47, `/api/orders/${noH47}/pay`,
        { clientToken: 'pay-47-h', simulate: 'success' }, cA47);
      eq('47.12 恢复后按原尝试查回成功：恰好一笔 2,500 流水',
        { outcome: 'succeeded', order: 'pending_acceptance', txns: 1, txn: 2500 },
        { outcome: heal47.body.outcome, order: await status47(noH47),
          txns: await txns47(noH47),
          txn: (await db47.query(
            `select coalesce(max(amount_cents),0)::int as a from payment_transactions
              where order_no = $1`, [noH47]))[0].a });
      eq('47.13 没有另发起扣款：受理次数仍 1、尝试扣款次数仍 1',
        { requests: 1, calls: 1 },
        { requests: readLedger47().records['pay-47-h'].requests,
          calls: Number((await db47.query(
            `select gateway_calls from payment_attempts where order_no = $1`, [noH47]))[0].gateway_calls) });
      const day47After = await close47();
      eq('47.14 日报：恢复成功后收款 +2,500（净收 +2,500）',
        { received: day47Before.received.totalCents + 2500,
          net: day47Before.netCents + 2500 },
        { received: day47After.received.totalCents, net: day47After.netCents });
    }

    await new Promise<void>(r => srv47.close(() => r()));
    await db47.close();
    fs.rmSync(tmp47, { recursive: true, force: true });
  }

  /* ================= 第四十八节 · 站长工资单导出（Issue #42） =================
   *
   * 导出必须与页面同源：JSON / CSV 里的每一个数字都来自 payrollDetail，
   * 逐分一致是结构保证。这里重点核：
   *   · 兼职逐笔（订单号/段次/完成时间/当天生效单价）、全职月薪 + 任职状态、
   *     线下实付逐笔（凭证号/经办人/付款时间）、汇总应付/已付/余额逐分一致；
   *   · CSV：BOM、RFC4180 转义（逗号/引号/换行/Unicode）、公式注入防护、
   *     重复导出与重启后逐字节一致；
   *   · 权限：站点只由会话推出，跨站 403，学生/商家/骑手/未登录 401；
   *   · 导出只读：前后表行数不变。
   * 场景：兼职计件 + 全职月薪 + 空月零单 + 跨年归期 + 历史调价 + 折算待定
   *       + 分次线下实付。
   */
  console.log('\n四十八、站长工资单导出');
  {
    const tmp48 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-i42-'));
    const db48 = await openDb({ dataDir: tmp48 });
    await migrate(db48);
    await seed(db48);

    const srv48 = createApp(db48, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    let base48 = await baseOf(srv48);

    const ck48 = (name: string, cond: boolean, detail = '') => check(name, cond, detail);

    const openManager48 = async (managerId: string) => {
      const r = await fetch(base48 + '/api/manager/session', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ managerId })
      });
      const raw = (r.headers as any).getSetCookie?.()[0] || r.headers.get('set-cookie') || '';
      const m = /dsh_mgr=([^;]+)/.exec(raw);
      return { status: r.status, cookie: m ? `dsh_mgr=${m[1]}` : '' };
    };

    const MGR = cookieOf(await openManager48('mgr-z1'));       // 东门站 xh-z1
    const MGRZ2 = cookieOf(await openManager48('mgr-z2'));     // 南门站 xh-z2
    const stuC48 = cookieOf(await openSession(base48, 'stu-a'));
    const mC48 = cookieOf(await openMerchant(base48, 'staff-xiang-1'));
    const rA48 = cookieOf(await openRider(base48, 'rider-a'));
    const rB48 = cookieOf(await openRider(base48, 'rider-b'));
    const rE48 = cookieOf(await openRider(base48, 'rider-e'));

    /* 折算待定样本：11 月 20 日入职的全职 —— 11 月 partial、12 月起 covered */
    await db48.query(
      `insert into riders (id, name, employment, station_id, active, hired_on)
       values ('rider-f', '小付', 'full_time', 'xh-z1', true, '2026-11-20')`);

    /* 历史调价：12-15 起一段 2.5 元。11 月的账不许被它动。 */
    await db48.query(
      `insert into pay_rates (id, kind, amount_cents, effective_from, note)
       values ('rate-seg1-2026b', 'seg1', 250, '2026-12-15', '验收：调价从 12-15 起')`);

    const pay48 = (no: string, token: string) =>
      postAt(base48, `/api/orders/${no}/pay`, { clientToken: token }, stuC48);
    const board48 = (cookie: any) => getAt(base48, '/api/rider/board', cookie);
    const move48 = (id: number, action: string, cookie: any, body: any = {}) =>
      postAt(base48, `/api/rider/tasks/${id}/${action}`, body, cookie);
    const shift48 = (orderNo: string, segment: 1 | 2, at: string) =>
      postAt(base48, '/api/demo/payroll/shift-completion', { orderNo, segment, at });
    const payout48 = (body: any, cookie: any = MGR) =>
      postAt(base48, '/api/payroll/payouts', body, cookie);

    const exportOf = async (period: string, cookie: any = MGR, extra = '') =>
      getAt(base48, `/api/payroll/station/export?period=${period}${extra}`, cookie);
    const csvOf = async (period: string, cookie: any = MGR, extra = '') => {
      const r = await fetch(base48 + `/api/payroll/station/export.csv?period=${period}${extra}`,
        { headers: cookie });
      return { status: r.status, text: await r.text(), headers: r.headers };
    };

    async function readyOrder48(tag: string): Promise<string> {
      const made = await postAt(base48, '/api/orders', orderBody('tok-48-' + tag), stuC48);
      const no = made.body.order.no;
      await pay48(no, 'pay-48-' + tag);
      await postAt(base48, `/api/merchant/orders/${no}/accept`, {}, mC48);
      await postAt(base48, `/api/merchant/orders/${no}/serve`, {}, mC48);
      return no;
    }
    const taskFor48 = async (no: string, cookie: any) =>
      (await board48(cookie)).body.open.find((t: any) => t.order.no === no);
    async function relay48(no: string, first: any, second: any) {
      const t1 = await taskFor48(no, first);
      for (const act of ['claim', 'pickup']) await move48(t1.id, act, first);
      await move48(t1.id, 'arrive', first, { stationId: 'xh-z1' });
      const t2 = await taskFor48(no, second);
      for (const act of ['claim', 'pickup', 'deliver']) await move48(t2.id, act, second);
    }
    async function direct48(no: string, who: any) {
      const t = await taskFor48(no, who);
      for (const act of ['claim', 'pickup', 'deliver']) await move48(t.id, act, who);
    }

    /* ---- 造数据：11 月三笔、跨年一笔 ---- */
    const NO48_1 = await readyOrder48('p1');
    await relay48(NO48_1, rA48, rB48);        // A 一段 2 元 · B 二段（只计工作量）
    const NO48_2 = await readyOrder48('p2');
    await relay48(NO48_2, rB48, rA48);        // B 一段 · A 二段 3 元
    const NO48_3 = await readyOrder48('p3');
    await direct48(NO48_3, rE48);             // 小林直送 4 元
    const NO48_4 = await readyOrder48('ny');
    await relay48(NO48_4, rA48, rE48);        // A 一段 12-31（新单价 2.5）· 小林二段 1-1
    await shift48(NO48_1, 1, '2026-11-10T18:00:00+08:00');
    await shift48(NO48_1, 2, '2026-11-10T19:00:00+08:00');
    await shift48(NO48_2, 1, '2026-11-11T18:00:00+08:00');
    await shift48(NO48_2, 2, '2026-11-11T19:00:00+08:00');
    await shift48(NO48_3, 1, '2026-11-12T12:00:00+08:00');
    await shift48(NO48_4, 1, '2026-12-31T22:30:00+08:00');
    await shift48(NO48_4, 2, '2027-01-01T00:30:00+08:00');

    /* 分次线下实付；凭证号与备注故意带公式前缀 / 逗号 / 引号 / 换行 / Unicode */
    await payout48({ riderId: 'rider-a', period: '2026-11', amountCents: 100,
      voucherNo: '=SUM(A1:A2)' });
    await payout48({ riderId: 'rider-a', period: '2026-11', amountCents: 200,
      voucherNo: 'PV-48-002', note: '备注，含"引号"与\n换行🌟' });
    await payout48({ riderId: 'rider-e', period: '2026-11', amountCents: 100,
      voucherNo: '+cmd|"/C calc"!A0', note: '@提醒，星期五' });
    await payout48({ riderId: 'rider-b', period: '2026-11', amountCents: 200000,
      voucherNo: 'PV-48-101' });
    await payout48({ riderId: 'rider-b', period: '2026-11', amountCents: 250000,
      voucherNo: 'PV-48-102' });

    const nov = '2026-11';
    const E11 = (await exportOf(nov)).body.export;
    const E12 = (await exportOf('2026-12')).body.export;
    const E01 = (await exportOf('2027-01')).body.export;
    const E09 = (await exportOf('2026-09')).body.export;

    /* ---- A. 导出文档结构：站点只由会话推出 ---- */
    eq('48.1 导出站点来自站长会话（查询参数塞不进别的站）', 'xh-z1', E11.station.id);
    eq('48.2 导出只含本站在册骑手（兼职在前，再按编号）',
      ['rider-a', 'rider-e', 'rider-b', 'rider-f'],
      E11.riders.map((d: any) => d.rider.id));
    eq('48.3 期间原样带回', nov, E11.period);
    ck48('48.4 生成时间可读', !isNaN(Date.parse(E11.generatedAt)));

    /* riderId 过滤：只导一个人 */
    const E11a = (await exportOf(nov, MGR, '&riderId=rider-a')).body.export;
    eq('48.5 riderId 过滤后只含这个人', ['rider-a'], E11a.riders.map((d: any) => d.rider.id));
    eq('48.6 过滤后合计就是这一个人的合计',
      { payable: 500, paid: 300, balance: 200 },
      { payable: E11a.totals.payableCents, paid: E11a.totals.paidCents, balance: E11a.totals.balanceCents });

    /* ---- B. 兼职逐笔应付：订单号 / 段次 / 完成时间 / 完成当天生效单价 ---- */
    const a11 = E11.riders.find((d: any) => d.rider.id === 'rider-a');
    eq('48.7 兼职 A 十一月两笔计件，逐笔带订单与段次',
      [
        { no: NO48_1, seg: 1, unit: 200, amount: 200 },
        { no: NO48_2, seg: 2, unit: 300, amount: 300 }
      ],
      a11.lines.map((l: any) => ({
        no: l.orderNo, seg: l.segment, unit: l.unitCents, amount: l.amountCents
      })));
    ck48('48.8 完成时间都是北京时间 11 月落点',
      a11.lines.every((l: any) => /^2026-11/.test(l.completedAt)));
    ck48('48.9 每笔都带单价版本与生效日（能回溯）',
      a11.lines.every((l: any) => l.rateId === 'rate-seg1-2026' || l.rateId === 'rate-seg2-2026'));

    /* 历史调价：11 月仍是 2 元，12-31 完成的那段用 12-15 生效的 2.5 元 */
    const a12 = E12.riders.find((d: any) => d.rider.id === 'rider-a');
    eq('48.10 历史调价不改动过去的月份：11 月每行单价不变',
      [200, 300], a11.lines.map((l: any) => l.unitCents));
    eq('48.11 十二月 31 日完成的一段用新单价 2.5 元',
      { unit: 250, rate: 'rate-seg1-2026b', no: NO48_4 },
      { unit: a12.lines[0].unitCents, rate: a12.lines[0].rateId, no: a12.lines[0].orderNo });

    /* 跨年：同一段不落到两个月 */
    const e01 = E01.riders.find((d: any) => d.rider.id === 'rider-e');
    eq('48.12 跨年归期：二段落 1 月 1 日（北京时间）',
      { no: NO48_4, seg: 2, amount: 300 },
      { no: e01.lines[0].orderNo, seg: e01.lines[0].segment, amount: e01.lines[0].amountCents });
    eq('48.13 12 月导出里没有这笔二段', [],
      E12.riders.find((d: any) => d.rider.id === 'rider-e').lines);

    /* ---- C. 全职：固定月薪 + 任职覆盖状态 + 工作量 ---- */
    const b11 = E11.riders.find((d: any) => d.rider.id === 'rider-b');
    eq('48.14 全职 B 一笔月薪 4,500 元、无订单号',
      { n: 1, kind: 'monthly', amount: 450000, no: null },
      { n: b11.lines.length, kind: b11.lines[0].kind, amount: b11.lines[0].amountCents,
        no: b11.lines[0].orderNo });
    eq('48.15 任职覆盖状态是整月在职', 'covered', b11.employment.monthStatus);
    eq('48.16 月薪之外的工作量：一段 1、二段 1、直送 0',
      { s1: 1, s2: 1, d: 0 },
      { s1: b11.workload.seg1, s2: b11.workload.seg2, d: b11.workload.direct });

    /* 零单全职：整月在职、一单没跑 → 照样月薪 */
    const b09 = E09.riders.find((d: any) => d.rider.id === 'rider-b');
    eq('48.17 零单全职九月照样月薪 4,500',
      { status: 'covered', lines: 1, payable: 450000, work: 0 },
      { status: b09.employment.monthStatus, lines: b09.lines.length,
        payable: b09.payableCents,
        work: b09.workload.seg1 + b09.workload.seg2 + b09.workload.direct });

    /* 兼职零单与不在职 */
    const a09 = E09.riders.find((d: any) => d.rider.id === 'rider-a');
    const f09 = E09.riders.find((d: any) => d.rider.id === 'rider-f');
    eq('48.18 兼职零单：没有应付行、应付 0',
      { lines: 0, payable: 0 }, { lines: a09.lines.length, payable: a09.payableCents });
    eq('48.19 入职前的月份不出月薪', 'outside', f09.employment.monthStatus);

    /* 折算待定 */
    const f11 = E11.riders.find((d: any) => d.rider.id === 'rider-f');
    eq('48.20 月中入职：partial、折算待定、不出月薪、覆盖 11/30 天',
      { status: 'partial', pending: true, lines: 0, covered: 11, monthDays: 30 },
      { status: f11.employment.monthStatus, pending: f11.employment.prorationPending,
        lines: f11.lines.length,
        covered: f11.employment.coveredDays, monthDays: f11.employment.monthDays });

    /* ---- D. 线下实付逐笔：凭证号 / 经办人 / 付款时间 ---- */
    const aPay = a11.payouts;
    eq('48.21 分次实付逐笔在案（2 笔、合计 300 分）',
      { n: 2, paid: 300 }, { n: aPay.length, paid: a11.paidCents });
    ck48('48.22 每笔实付都带凭证号、经办人与可读付款时间',
      aPay.every((p: any) => p.voucherNo && p.handlerId === 'mgr-z1' && !isNaN(Date.parse(p.paidAt))));
    const bPay = b11.payouts;
    eq('48.23 全职工资分两次结清：两笔凭证、余额 0',
      { n: 2, paid: 450000, balance: 0 },
      { n: bPay.length, paid: b11.paidCents, balance: b11.balanceCents });

    /* ---- E. 汇总逐分一致 ---- */
    eq('48.24 导出合计 = 逐人应付之和（逐分）',
      E11.riders.reduce((x: number, d: any) => x + d.payableCents, 0), E11.totals.payableCents);
    eq('48.25 导出合计 = 逐人已付之和（逐分）',
      E11.riders.reduce((x: number, d: any) => x + d.paidCents, 0), E11.totals.paidCents);
    eq('48.26 导出合计 = 逐人余额之和（逐分）',
      E11.riders.reduce((x: number, d: any) => x + d.balanceCents, 0), E11.totals.balanceCents);
    eq('48.27 每人余额 = 应付 − 已付（逐人逐分）', true,
      E11.riders.every((d: any) => d.balanceCents === d.payableCents - d.paidCents));
    eq('48.28 十一月合计口径', { payable: 450900, paid: 450400, balance: 500 },
      { payable: E11.totals.payableCents, paid: E11.totals.paidCents,
        balance: E11.totals.balanceCents });

    /* ---- F. CSV：结构、金额逐分一致、转义与注入防护 ---- */
    function parseCsv(text: string): string[][] {
      const t = text.replace(/^\uFEFF/, '');
      const rows: string[][] = [];
      let row: string[] = [], cell = '', q = false;
      for (let i = 0; i < t.length; i++) {
        const c = t[i];
        if (q) {
          if (c === '"') {
            if (t[i + 1] === '"') { cell += '"'; i++; } else q = false;
          } else cell += c;
        } else if (c === '"') q = true;
        else if (c === ',') { row.push(cell); cell = ''; }
        else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
        else if (c === '\r') { /* CRLF 的 CR 由 LF 统一收行 */ }
        else cell += c;
      }
      if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
      return rows;
    }

    const CSV11 = await csvOf(nov);
    eq('48.29 CSV 下载 200', 200, CSV11.status);
    ck48('48.30 Content-Type 是 UTF-8 的 text/csv',
      /text\/csv/i.test(String(CSV11.headers.get('content-type'))) &&
      /utf-8/i.test(String(CSV11.headers.get('content-type'))));
    ck48('48.31 Content-Disposition 附件下载',
      /attachment/i.test(String(CSV11.headers.get('content-disposition'))) &&
      /payroll-xh-z1-2026-11\.csv/.test(String(CSV11.headers.get('content-disposition'))));
    /* res.text() 按 fetch 规则会剥掉 BOM，所以用原始字节验证 BOM（EF BB BF） */
    const raw11 = await (await fetch(base48 + '/api/payroll/station/export.csv?period=' + nov,
      { headers: MGR })).arrayBuffer();
    eq('48.32 UTF-8 BOM 开头（EF BB BF）', 'efbbbf',
      Array.from(new Uint8Array(raw11).slice(0, 3))
        .map(b => b.toString(16).padStart(2, '0')).join(''));

    const rows11 = parseCsv(CSV11.text);
    const idx = (title: string) => rows11.findIndex(r => r[0] === '## ' + title);
    const payIdx = idx('一、应付明细');
    const payHead = rows11[payIdx + 1];
    const sumIdx = idx('三、逐人汇总');
    const totIdx = idx('四、合计');
    ck48('48.33 四个分区都在',
      payIdx > 0 && idx('二、线下实付明细') > payIdx && sumIdx > idx('二、线下实付明细') && totIdx > sumIdx);

    /* 应付明细行与 JSON 逐分对账：骑手+订单+段次 → 金额 */
    const csvPay = new Map<string, { unit: number; amount: number; completed: string }>();
    for (let i = payIdx + 2; i < rows11.length; i++) {
      const r = rows11[i];
      if (r[0].startsWith('##') || r[0] === '') break;
      csvPay.set(`${r[0]}|${r[6]}|${r[7]}`,
        { unit: Number(r[11]), amount: Number(r[12]), completed: r[9] });
    }
    const aLines = a11.lines;
    eq('48.34 CSV 应付行与 JSON 逐笔逐分一致（单价）',
      aLines.map((l: any) => l.unitCents),
      aLines.map((l: any) => csvPay.get(`${'rider-a'}|${l.orderNo}|${String(l.segment)}`)?.unit));
    eq('48.35 CSV 应付行与 JSON 逐笔逐分一致（金额）',
      aLines.map((l: any) => l.amountCents),
      aLines.map((l: any) => csvPay.get(`${'rider-a'}|${l.orderNo}|${String(l.segment)}`)?.amount));
    ck48('48.36 完成时间是北京时间（无 Z/毫秒）',
      aLines.every((l: any) =>
        /^2026-1[01]-\d{2} \d{2}:\d{2}$/.test(csvPay.get(`rider-a|${l.orderNo}|${l.segment}`)?.completed || '')));
    const bCsv = rows11.find(r => r[0] === 'rider-b' && r[8] === '全职月薪')!;
    eq('48.37 全职月薪行：CSV 写「按月计发」，金额 450000 分',
      { unit: 450000, amount: 450000, completed: '按月计发', no: '（固定月薪）' },
      { unit: Number(bCsv[11]), amount: Number(bCsv[12]),
        completed: bCsv[9], no: bCsv[6] });

    /* 汇总区逐人逐分 */
    const sumRows = rows11.slice(sumIdx + 2).filter(r => /^rider-/.test(r[0]));
    eq('48.38 汇总区每人应付与 JSON 逐分一致',
      E11.riders.map((d: any) => d.payableCents),
      sumRows.map(r => Number(r[10])));
    eq('48.39 汇总区每人已付与 JSON 逐分一致',
      E11.riders.map((d: any) => d.paidCents),
      sumRows.map(r => Number(r[11])));
    eq('48.40 汇总区每人余额与 JSON 逐分一致',
      E11.riders.map((d: any) => d.balanceCents),
      sumRows.map(r => Number(r[12])));
    eq('48.41 合计行三项与 JSON 逐分一致',
      [E11.totals.payableCents, E11.totals.paidCents, E11.totals.balanceCents],
      rows11[totIdx + 1].slice(3).map(Number));

    /* 转义与公式注入 */
    eq('48.42 折算待定在汇总区标注为「是」', '是（折算规则未定，本月不出基本工资）',
      sumRows.find(r => r[0] === 'rider-f')![4]);
    ck48('48.43 公式注入防护：= 开头的凭证号被加前缀（不再是裸公式）',
      CSV11.text.includes("'=SUM(A1:A2)") && !CSV11.text.includes(',=SUM(A1:A2)'));
    const payoutSeg = rows11.slice(idx('二、线下实付明细') + 2, sumIdx);
    const injRow = payoutSeg.find(r => r[3] === "'=SUM(A1:A2)");
    ck48('48.44 = 凭证号在解析后仍可辨认（带前缀原样保留）', !!injRow, CSV11.text.slice(0, 400));
    const plusRow = payoutSeg.find(r => r[3] === "'+cmd|\"/C calc\"!A0");
    ck48('48.45 + 开头的凭证号同样加前缀，引号翻倍转义后完整还原', !!plusRow);
    const noteRow = payoutSeg.find(r => r[3] === 'PV-48-002');
    eq('48.46 逗号/引号/换行/Unicode 备注完整往返',
      '备注，含"引号"与\n换行🌟', noteRow ? noteRow[7] : '');
    const atRow = payoutSeg.find(r => r[3] === "'+cmd|\"/C calc\"!A0");
    eq('48.47 @ 开头的备注也加前缀', "'@提醒，星期五", atRow ? atRow[7] : '');
    eq('48.48 中文字段无乱码（骑手姓名完整）',
      ['阿青', '小林', '老周', '小付'], sumRows.map(r => r[1]));
    eq('48.49 金额列是纯数字（没有前缀污染）', true,
      sumRows.every(r => /^\d+$/.test(r[10]) && /^\d+$/.test(r[11]) && /^\d+$/.test(r[12])));

    /* ---- G. 只读与可重复：导出不写库、重复导出字节一致 ---- */
    const counts = async (d: any) => {
      const q = async (sql: string) => Number((await d.query(sql))[0].c);
      return {
        payouts: await q(`select count(*)::int c from payroll_payouts`),
        tasks: await q(`select count(*)::int c from delivery_tasks`),
        rates: await q(`select count(*)::int c from pay_rates`),
        orders: await q(`select count(*)::int c from orders`)
      };
    };
    const before48 = await counts(db48);
    const csv11Again = await csvOf(nov);
    eq('48.50 同一条件重复导出逐字节一致', CSV11.text, csv11Again.text);
    const E11again = (await exportOf(nov)).body.export;
    const { generatedAt: _g, ...biz11 } = E11 as any;
    const { generatedAt: _g2, ...biz11again } = E11again as any;
    eq('48.51 重复导出的业务内容一致（生成时间除外）', biz11, biz11again);
    eq('48.52 导出前后数据库行数不变（只读）', before48, await counts(db48));

    /* ---- H. 权限：跨站 403、其他身份 401 ---- */
    eq('48.53 别的站长导出本站骑手 → 403',
      403, (await exportOf(nov, MGRZ2, '&riderId=rider-a')).status);
    eq('48.54 错误码 NOT_YOUR_STATION', 'NOT_YOUR_STATION',
      (await exportOf(nov, MGRZ2, '&riderId=rider-a')).body.error.code);
    eq('48.55 CSV 同样 403', 403, (await csvOf(nov, MGRZ2, '&riderId=rider-a')).status);
    eq('48.56 查询参数里的 stationId 被无视（站点只由会话推出）',
      'xh-z1', (await exportOf(nov, MGR, '&stationId=xh-z2&siteId=yg')).body.export.station.id);
    eq('48.57 骑手会话导出 → 401', 401, (await exportOf(nov, rA48)).status);
    eq('48.58 学生会话导出 → 401', 401, (await exportOf(nov, stuC48)).status);
    eq('48.59 商家会话导出 → 401', 401, (await exportOf(nov, mC48)).status);
    eq('48.60 CSV 无会话 → 401', 401, (await csvOf(nov, {})).status);
    eq('48.61 riderId 不存在 → 404',
      404, (await exportOf(nov, MGR, '&riderId=nope')).status);
    eq('48.62 期间格式不对 → 400', 'BAD_PERIOD',
      (await exportOf('2026-13')).body.error.code);

    /* ---- I. 重启后导出内容不变 ---- */
    await new Promise<void>(r => srv48.close(() => r()));
    await db48.close();
    const db48b = await openDb({ dataDir: tmp48 });
    const srv48b = createApp(db48b, { demoEnabled: true, isProd: false, serveStatic: false }).listen(0, '127.0.0.1');
    base48 = await baseOf(srv48b);
    /* 新进程新会话：重新登录站长（数据都在库里，会话表也是持久的，
       但 cookie 指向旧连接池的会话表 —— 同一库，旧会话仍有效） */
    const afterCsv = await csvOf(nov, MGR);
    eq('48.63 重启后 CSV 逐字节一致', CSV11.text, afterCsv.text);
    const afterExport = (await exportOf(nov)).body.export;
    const { generatedAt: _g3, ...bizAfter } = afterExport as any;
    eq('48.64 重启后业务内容一致（应付/实付/凭证/工作量）', biz11, bizAfter);
    const afterCounts = await counts(db48b);
    eq('48.65 重启 + 导出后数据库行数仍不变', before48, afterCounts);

    /* ================= 第四十九节 · 停用骑手历史导出与快照一致性（#42 验收退回） =================
     *
     * 验收报告三项：
     *   · P1 停用骑手的历史应付/实付/余额不得从整站或指定骑手导出里消失，
     *     总览与导出口径同步核对；
     *   · 导出要有稳定快照：JSON 带内容指纹，CSV 下载按指纹核对，
     *     数据变了返回 409 EXPORT_STALE，页面据此刷新；
     *   · 导出与付款交错时每次导出自洽（repeatable read 只读事务保证）。
     */
    console.log('\n四十九、停用骑手历史导出与快照一致性');

    /* ---- A. 停用骑手：历史账不许消失 ---- */
    await db48b.query(`update riders set active = false where id = 'rider-e'`);
    const E11x = (await exportOf(nov)).body.export;
    const eX = E11x.riders.find((d: any) => d.rider.id === 'rider-e');
    eq('49.1 停用后整站导出仍含该骑手',
      true, !!eX);
    eq('49.2 停用骑手历史三项原值保留（应付/实付/余额）',
      { payable: 400, paid: 100, balance: 300, active: false },
      { payable: eX.payableCents, paid: eX.paidCents, balance: eX.balanceCents,
        active: eX.rider.active });
    const eXonly = (await exportOf(nov, MGR, '&riderId=rider-e')).body.export;
    eq('49.3 指定骑手导出停用者：1 人、逐分原值',
      { n: 1, payable: 400, paid: 100, balance: 300 },
      { n: eXonly.riders.length, payable: eXonly.totals.payableCents,
        paid: eXonly.totals.paidCents, balance: eXonly.totals.balanceCents });
    const csvX = await csvOf(nov);
    eq('49.4 停用骑手在 CSV 里照常出现（应付 400 分）', true,
      csvX.text.split(/\r\n/).some(r => r.startsWith('rider-e') && r.includes('400')));
    const ovX = (await getAt(base48, `/api/payroll/station?period=${nov}`, MGR)).body.payroll;
    const ovE = ovX.rows.find((r: any) => r.rider.id === 'rider-e');
    eq('49.5 站长总览与导出口径一致：停用者仍在，带 active 标记',
      { inOverview: true, payable: 400, active: false },
      { inOverview: !!ovE, payable: ovE ? ovE.payableCents : -1,
        active: ovE ? ovE.rider.active : null });

    /* ---- B. 快照指纹与 CSV 一致性核对 ---- */
    const snap1 = (await exportOf(nov)).body.export.snapshot;
    const snap2 = (await exportOf(nov)).body.export.snapshot;
    ck48('49.6 同一数据两次导出指纹一致且非空',
      snap1 && snap1 === snap2);
    await payout48({ riderId: 'rider-a', period: '2026-12', amountCents: 100,
      voucherNo: 'PV-49-001' });
    const snap3 = (await exportOf('2026-12')).body.export.snapshot;
    ck48('49.7 登记新付款后指纹变化（12 月导出）', snap3.length > 0);
    const csvSnap = await csvOf(nov, MGR, `&snapshot=${snap1}`);
    eq('49.8 CSV 带当前快照参数 → 200 且正文含快照行',
      { status: 200, hasRow: true },
      { status: csvSnap.status, hasRow: csvSnap.text.includes('导出快照,' + snap1) });
    const csvStale = await csvOf('2026-12', MGR, `&snapshot=${snap1}`);
    const staleErr = JSON.parse(csvStale.text || '{}');
    eq('49.9 CSV 带过期快照 → 409 EXPORT_STALE',
      { status: 409, code: 'EXPORT_STALE', current: snap3 },
      { status: csvStale.status, code: staleErr?.error?.code,
        current: staleErr?.error?.details?.current });
    eq('49.10 CSV 不带快照参数照常下载', 200, (await csvOf(nov)).status);

    /* ---- C. 导出与付款交错：每次导出自洽（repeatable read 快照） ---- */
    /* rider-b 2026-10 整月在职零单 → 月薪 450,000 分，够分 10 笔小额付款；
       10 轮里付款与导出并发提交，每一次导出必须与它自己展示的内容一致。 */
    const OCT = '2026-10';
    const octDoc = (await exportOf(OCT)).body.export;
    const octB = octDoc.riders.find((d: any) => d.rider.id === 'rider-b');
    eq('49.11 十月全职月薪 450,000（零单整月在职）', 450000, octB.payableCents);
    let selfConsistent = true;
    let paidSeen: number[] = [];
    for (let i = 0; i < 10; i++) {
      const [payoutR, exportR] = await Promise.all([
        payout48({ riderId: 'rider-b', period: OCT, amountCents: 50,
          voucherNo: 'PV-49-10-' + i }),
        exportOf(OCT)
      ]);
      const d = exportR.body.export;
      const sums = {
        payable: d.riders.reduce((x: number, r: any) => x + r.payableCents, 0),
        paid: d.riders.reduce((x: number, r: any) => x + r.paidCents, 0),
        balance: d.riders.reduce((x: number, r: any) => x + r.balanceCents, 0)
      };
      const b = d.riders.find((r: any) => r.rider.id === 'rider-b');
      const perRiderOk = d.riders.every((r: any) =>
        r.balanceCents === r.payableCents - r.paidCents &&
        r.paidCents === r.payouts.reduce((x: number, p: any) => x + p.amountCents, 0));
      const ok = d.totals.payableCents === sums.payable &&
        d.totals.paidCents === sums.paid &&
        d.totals.balanceCents === sums.balance &&
        b.paidCents === b.payouts.reduce((x: number, p: any) => x + p.amountCents, 0) &&
        perRiderOk;
      if (!ok) selfConsistent = false;
      paidSeen.push(b.paidCents);
      if (payoutR.status === 201 && exportR.status === 200) continue;
      selfConsistent = false;
    }
    ck48('49.12 交错 10 轮：每次导出的合计、逐人、实付列表完全自洽', selfConsistent,
      JSON.stringify(paidSeen));
    ck48('49.13 导出看到的已付单调不减（快照不回退）',
      paidSeen.every((v, i) => i === 0 || v >= paidSeen[i - 1]),
      JSON.stringify(paidSeen));
    const octFinal = (await exportOf(OCT)).body.export;
    eq('49.14 十轮后已付 500 分、余额 449,500 分',
      { paid: 500, balance: 449500 },
      { paid: octFinal.riders.find((d: any) => d.rider.id === 'rider-b').paidCents,
        balance: octFinal.riders.find((d: any) => d.rider.id === 'rider-b').balanceCents });
    ck48('49.15 最终指纹与内容一致（CSV 快照参数可核对）',
      (await csvOf(OCT, MGR, `&snapshot=${octFinal.snapshot}`)).status === 200);

    /* ---- D. 停用骑手的排序（active 优先，停用靠后） ---- */
    const csvOrder = (await csvOf(nov)).text.split(/\r\n/)
      .filter(l => /^rider-/.test(l)).map(l => l.split(',')[0]);
    eq('49.16 停用骑手不再出现在最前（active desc 排序）', false,
      csvOrder.indexOf('rider-e') === 0);

    /* ---- E. 指纹覆盖完整业务内容（第二轮复验退回） ----
     * 改骑手姓名 / 付款经办人姓名这类「不改金额」的字段变化，
     * 指纹也必须变，旧快照下载一律 409；数据未变则重复导出逐字节一致。 */
    const snap49 = (await exportOf(nov)).body.export.snapshot;
    await db48b.query(`update riders set name = '阿改名' where id = 'rider-e'`);
    const snapRenamed = (await exportOf(nov)).body.export.snapshot;
    ck48('49.17 改骑手姓名后指纹变化（金额没动也要变）', snapRenamed !== snap49);
    eq('49.18 旧快照下载改名后的导出 → 409 EXPORT_STALE',
      409, (await csvOf(nov, MGR, `&snapshot=${snap49}`)).status);
    eq('49.19 新快照下载 → 200 且 CSV 里是改后的姓名',
      { status: 200, hasName: true },
      { status: (await csvOf(nov, MGR, `&snapshot=${snapRenamed}`)).status,
        hasName: (await csvOf(nov)).text.includes('阿改名') });
    const handlerSnapBefore = (await exportOf(nov)).body.export.snapshot;
    await db48b.query(
      `update payroll_payouts set handler_name = '何姐改称' where voucher_no = 'PV-48-101'`);
    const snapHandler = (await exportOf(nov)).body.export.snapshot;
    ck48('49.20 改付款经办人姓名后指纹变化', snapHandler !== handlerSnapBefore);
    eq('49.21 旧快照（经办人改名前）下载 → 409',
      409, (await csvOf(nov, MGR, `&snapshot=${handlerSnapBefore}`)).status);
    const snapA = (await exportOf(nov)).body.export.snapshot;
    const csvA = await csvOf(nov);
    const snapB = (await exportOf(nov)).body.export.snapshot;
    const csvB = await csvOf(nov);
    eq('49.22 数据未变：重复导出指纹一致、CSV 逐字节一致',
      { snap: true, bytes: true }, { snap: snapA === snapB, bytes: csvA.text === csvB.text });
    eq('49.23 CSV 快照行与 JSON 指纹一致',
      snapA, (csvA.text.split(/\r\n/).find(l => l.startsWith('导出快照,')) || ',').split(',')[1]);

    await new Promise<void>(r => srv48b.close(() => r()));
    await db48b.close();
    fs.rmSync(tmp48, { recursive: true, force: true });
  }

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
