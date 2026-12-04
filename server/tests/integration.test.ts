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

const app = createApp(db);
const server = app.listen(0, '127.0.0.1');
await new Promise<void>(r => server.once('listening', () => r()));
const BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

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

try {
  /* ---------------- 一、迁移与演示数据 ---------------- */

  console.log('\n一、从空数据库迁移 + 导入演示数据');
  eq('1.1 首次迁移执行 1 个文件', 1, mig1.applied.length);
  eq('1.2 再次迁移全部跳过（幂等）', { applied: 0, skipped: 1 }, { applied: mig2.applied.length, skipped: mig2.skipped.length });
  eq('1.3 演示数据 1 份', 1, s1.length);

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

  /* ---------------- 汇总 ---------------- */

  const failed = CHECKS.filter(c => !c.ok);
  console.log(`\n${CHECKS.length - failed.length}/${CHECKS.length} 通过`);
  if (failed.length) {
    console.log('失败：\n' + failed.map(f => ' - ' + f.name + (f.detail ? ' :: ' + f.detail : '')).join('\n'));
  }

  await new Promise<void>(r => server.close(() => r()));
  await db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });

  process.exit(failed.length ? 1 : 0);
} catch (e) {
  console.error('\n[致命] 测试中断：', e);
  try { server.close(); } catch {}
  try { await db.close(); } catch {}
  fs.rmSync(tmpDir, { recursive: true, force: true });
  process.exit(1);
}
