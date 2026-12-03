/* Issue #3 遗留项验收：两条路径 + 免配送费回归。
 *
 * 运行（仓库根目录）：
 *   node prototype/tests/acceptance.mjs
 *   node prototype/tests/acceptance.mjs --shots     # 同时刷新 shots/ 里的两张截图
 *
 * 做法：起一个本地静态服务，用系统 Edge/Chrome 的 headless 模式打开页面，
 * 通过 CDP 发真实鼠标事件（不是 element.click()），每次点击前先做命中检测，
 * 点不到目标就判失败。所有断言都读页面渲染结果或 store 的公开函数，不改内部状态。
 *
 * 需要 Node 18+（用到全局 fetch 与 WebSocket）。Windows 上默认找 Edge，
 * 其它平台或自定义浏览器用 EDGE_PATH=/path/to/chrome 指定。
 */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS = path.join(ROOT, 'shots');
const WITH_SHOTS = process.argv.includes('--shots');

/* ---------------- 静态服务 ---------------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.jpg': 'image/jpeg', '.png': 'image/png', '.json': 'application/json' };
const server = http.createServer(async (req, res) => {
  const url = decodeURIComponent((req.url || '/').split('?')[0]);
  const file = path.join(ROOT, url === '/' ? 'index.html' : url);
  if (!file.startsWith(ROOT)) { res.writeHead(403).end(); return; }
  try {
    const buf = await fsp.readFile(file);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  } catch { res.writeHead(404).end('not found'); }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;

/* ---------------- 浏览器 ---------------- */
function findBrowser() {
  if (process.env.EDGE_PATH) return process.env.EDGE_PATH;
  const cands = [
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'
  ];
  return cands.find(p => fs.existsSync(p));
}
const BROWSER = findBrowser();
if (!BROWSER) { console.error('找不到 Edge/Chrome，可用 EDGE_PATH 指定'); process.exit(2); }

const PORT = 9400 + Math.floor(Math.random() * 400);
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cdp-'));
const proc = spawn(BROWSER, [
  '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
  '--no-default-browser-check', '--disable-extensions', '--mute-audio',
  `--user-data-dir=${PROFILE}`, `--remote-debugging-port=${PORT}`,
  '--window-size=390,844', 'about:blank'
], { stdio: 'ignore', windowsHide: true });

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function wsUrl() {
  for (let i = 0; i < 120; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const page = list.find(t => t.type === 'page');
      if (page) return page.webSocketDebuggerUrl;
    } catch {}
    await sleep(100);
  }
  throw new Error('浏览器没有在 12 秒内就绪');
}

class CDP {
  constructor(ws) {
    this.ws = ws; this.seq = 0; this.waiters = new Map(); this.listeners = new Map();
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data);
      if (m.id && this.waiters.has(m.id)) {
        const w = this.waiters.get(m.id); this.waiters.delete(m.id);
        m.error ? w.reject(new Error(m.error.message)) : w.resolve(m.result);
      } else if (m.method) (this.listeners.get(m.method) || []).forEach(f => f(m.params));
    };
  }
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws error')); });
    return new CDP(ws);
  }
  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.waiters.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.waiters.has(id)) { this.waiters.delete(id); reject(new Error('CDP 超时: ' + method)); }
      }, 20000);
    });
  }
  once(method) {
    return new Promise(res => {
      const fn = p => { off(); res(p); };
      const off = () => this.listeners.set(method, (this.listeners.get(method) || []).filter(x => x !== fn));
      this.listeners.set(method, (this.listeners.get(method) || []).concat(fn));
    });
  }
}

const cdp = await CDP.connect(await wsUrl());
await cdp.send('Page.enable');
await cdp.send('Runtime.enable');
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });

const pageErrors = [];
cdp.listeners.set('Runtime.exceptionThrown', [p => pageErrors.push(p?.exceptionDetails?.exception?.description || p?.exceptionDetails?.text || 'exception')]);

async function evaluate(expression) {
  const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error('页面执行出错: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  return r.result.value;
}
const text = () => evaluate('document.body.innerText');
const store = expr => evaluate(`(()=>{const s=Store.get(),t=Store.cartTotals(s);${expr}})()`);

async function goto(url) {
  const loaded = cdp.once('Page.loadEventFired');
  await cdp.send('Page.navigate', { url });
  await Promise.race([loaded, sleep(6000)]);
  await sleep(300);
}
async function hash(h) { await evaluate(`location.hash=${JSON.stringify(h)}`); await sleep(260); }

/* 真实鼠标点击：先滚到视口内，再做命中检测，点不到就报错而不是静默跳过 */
async function click(sel, contains) {
  const box = await evaluate(`(()=>{
    const list=[...document.querySelectorAll(${JSON.stringify(sel)})];
    const el=(${contains ? `list.find(e=>e.innerText.includes(${JSON.stringify(contains)}))` : 'list[0]'});
    if(!el) return null;
    el.scrollIntoView({block:'center'});
    const r=el.getBoundingClientRect();
    const x=r.left+r.width/2, y=r.top+r.height/2;
    const hit=document.elementFromPoint(x,y);
    return {x,y,ok:!!hit&&(hit===el||el.contains(hit)),tag:hit?(hit.className||hit.tagName):'null'};
  })()`);
  if (!box) throw new Error(`找不到元素 ${sel}${contains ? ' 含「' + contains + '」' : ''}`);
  if (!box.ok) throw new Error(`命中检测失败 ${sel}${contains ? '「' + contains + '」' : ''} → ${box.tag}`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
  await sleep(180);
}
async function type(sel, value) {
  await click(sel);
  await cdp.send('Input.insertText', { text: value });
  await sleep(220);
}
async function shot(name) {
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  await fsp.writeFile(path.join(SHOTS, name), Buffer.from(data, 'base64'));
}

/* ---------------- 断言 ---------------- */
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond, detail: cond ? '' : (detail || '') });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : '  ← ' + (detail || '')}`);
}
const has = async s => (await text()).includes(s);
const absent = async s => !(await text()).includes(s);

/* ---------------- 路径 A ----------------
   麦香 鲜肉包 + 皮蛋瘦肉粥：7 号楼 ¥8 → 11 号楼 ¥10 → 1 号楼不可结算 → 回 7 号楼仍 ¥8 */
console.log('\n== A. 跨楼栋：可送 → 可送 → 不配送 → 回原楼栋 ==');
await goto(`${BASE}/app/student.html?step=0&area=a7&flow=a#/home`);
check('A1 7 号楼首页 2 家可送', await has('2 家可送'));
check('A2 首页不出现「月售」', await absent('月售'));
check('A3 首页不出现「明厨亮灶」', await absent('明厨亮灶'));
check('A4 首页不出现虚构销量数字', !(await text()).includes('1,286') && !(await text()).includes('2,104'));
check('A5 门店卡有在售款数与起送运费', await has('款在售') && await has('起送'));
check('A6 目录里已经没有 sales/kitchen/dineIn 字段',
  await evaluate("['sales','kitchen','dineIn'].every(k=>Store.SHOPS.every(s=>!(k in s)))"));
if (WITH_SHOTS) await shot('home-390.png');

await click('article.shop .sv-name', '麦香早餐');
check('A7 进的是麦香早餐', (await evaluate('location.hash')) === '#/shop/mai' && await has('麦香早餐'));
await click('#dish-bao .addbtn');
await click('#dish-congee .addbtn');
check('A8 加购后店内合计 ¥9.00', await has('¥9.00'));
await click('.cartbar .btn', '去结算');
check('A9 7 号楼结算实付 ¥8.00', await has('¥8.00') && (await store('return t.total')) === 800);

await click('button.card.pad');
await click('.opt', '11 号楼 3 单元');
check('A10 11 号楼实付 ¥10.00', await has('¥10.00') && (await store('return t.total')) === 1000);

await click('button.card.pad');
await click('.opt', '1 号楼 1 单元');
const blocked = await store('return {total:t.total,delivery:t.delivery,block:t.block,count:t.count,deliverable:t.deliverable}');
check('A11 1 号楼 block=unreachable', blocked.block === 'unreachable', JSON.stringify(blocked));
check('A12 不可送时 total / delivery 都是 null，不是 0', blocked.total === null && blocked.delivery === null, JSON.stringify(blocked));
check('A13 已选 2 件餐品仍在购物车', blocked.count === 2, JSON.stringify(blocked));
check('A14 结算页明确写「当前门店不配送到此楼栋」', await has('当前门店不配送到此楼栋'));
check('A15 结算页不显示费用明细（没有 0 元配送费报价）', await evaluate("!document.querySelector('.bill')"));
check('A16 结算页没有「去支付」', await absent('去支付'));
check('A17 底栏写「应付金额 / 未报价」，不给数字', await has('应付金额') && await has('未报价'));
if (WITH_SHOTS) { await sleep(2400); await shot('cart-unreachable-390.png'); }

/* 首页那条悬浮购物车条：同一个 block，且不能写成「休息中」 */
await hash('#/home');
check('A17b 首页购物车条写「当前门店不配送到此楼栋」，不写成休息中', await has('当前门店不配送到此楼栋') && await has('换楼栋') && await absent('暂不接单'));
if (WITH_SHOTS) { await sleep(2400); await shot('home-cart-unreachable-390.png'); }

/* 支付页：直接切 hash 进入，绕过结算页 */
await hash('#/pay');
check('A18 支付页直接进入也写「当前门店不配送到此楼栋」', await has('当前门店不配送到此楼栋'));
check('A19 支付页没有「确认支付」', await absent('确认支付'));
const paidBefore = await store('return {no:s.pay.no,items:s.cart.items.length}');
const payA = await evaluate('Store.pay()');
const paidAfter = await store('return {no:s.pay.no,items:s.cart.items.length}');
check('A20 Store.pay() 拒绝提交', payA && payA.ok === false && payA.block === 'unreachable', JSON.stringify(payA));
check('A21 拒绝后没有产生新流水、购物车未变', paidBefore.no === paidAfter.no && paidAfter.items === paidBefore.items);

await hash('#/cart');
await click('.bar .btn', '切换楼栋');
await click('.opt', '7 号楼 2 单元');
check('A22 切回 7 号楼恢复实付 ¥8.00', await has('¥8.00') && (await store('return t.total')) === 800);
check('A23 切回后可支付', await has('去支付') && (await store('return t.canOrder')) === true);
check('A24 餐品仍是 2 件（未因切楼被清空）', (await store('return t.count')) === 2);

/* 免配送费回归：3 号楼麦香 fee=0，必须仍算可送 */
await click('button.card.pad');
await click('.opt', '3 号楼 1 单元');
const free = await store('return {total:t.total,delivery:t.delivery,block:t.block,canOrder:t.canOrder}');
check('A25 0 元运费订单 block 为 null（不被误判为休息）', free.block === null && free.canOrder === true, JSON.stringify(free));
check('A26 0 元运费按 ¥6.00 结算', free.total === 600 && free.delivery === 0, JSON.stringify(free));
check('A27 费用行写明「免配送费」', await has('免配送费'));
check('A28 0 元运费仍能去支付', await has('去支付'));

await hash('#/home');
await sleep(200);
await evaluate('renderHomeBar()');
check('A29 0 元运费时首页条给「去结算」，不是「暂不接单」', await has('去结算') && await absent('暂不接单'));

/* 360 宽再截一张干净的首页，确认没有横向溢出 */
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 780, deviceScaleFactor: 2, mobile: true });
await goto(`${BASE}/app/student.html?step=0&area=a7&flow=shot360#/home`);
await sleep(400);
check('A30 360 宽无横向溢出', await evaluate('document.documentElement.scrollWidth === window.innerWidth'));
if (WITH_SHOTS) await shot('home-360.png');
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });

/* ---------------- 路径 B ----------------
   已加购湘味 → 商家暂停 → 学生端不能提交 → 商家恢复 → 原购物车可继续 */
console.log('\n== B. 商家暂停接单 → 学生端拦截 → 恢复后可继续 ==');
await goto(`${BASE}/app/student.html?step=0&area=a7&flow=b#/home`);
await click('article.shop .sv-name', '湘味小炒');
/* #4 起演示入口的购物车是空的（已付订单和草稿分开），所以这里把菜一道道加出来；
   断言值不变：牛肉 ×2 + 米饭 ×2 + 汤 = ¥62.00 */
await click('#dish-beef .addbtn');
await click('#dish-beef .step button:last-of-type');
await click('#dish-rice .addbtn');
await click('#dish-rice .step button:last-of-type');
await click('#dish-soup .addbtn');
check('B1 湘味已加购（牛肉 ×2 + 米饭 ×2 + 汤 = ¥62.00）', await has('¥62.00') && (await store('return t.subtotal')) === 6200);

await goto(`${BASE}/app/merchant.html#/menu`);
check('B2 商家端初始为营业中', await has('正常接单'));
await click('.tog');
check('B3 暂停写入 shop 级状态', (await evaluate("Store.isOpen('xiang',Store.get())")) === false);
check('B4 商家端菜单页显示暂停', await has('暂停接单'));
if (WITH_SHOTS) { await sleep(2400); await shot('merchant-paused-390.png'); }

await goto(`${BASE}/app/student.html#/home`);
const homeB = await evaluate("(()=>{const r=Store.shopsAt(Store.get(),{});return {open:r.open.map(s=>s.id),rest:r.rest.map(s=>s.id+':'+s.state)}})()");
check('B5 可送列表不再含湘味', !homeB.open.includes('xiang') && homeB.open.length === 1, JSON.stringify(homeB));
check('B6 湘味仍在「休息」分区且标为 paused', homeB.rest.includes('xiang:paused'), JSON.stringify(homeB));
check('B7 首页结果条写「1 家可送」', await has('1 家可送'));
check('B8 首页卡片写「暂停接单」', await has('暂停接单'));
if (WITH_SHOTS) await shot('home-paused-390.png');

await type('#q', '牛肉');
check('B9 搜索结果里湘味不计入可送', await has('0 家可送'), await text());
check('B10 搜索结果标出暂停接单', await has('暂停接单'));
await click('.clr');

await click('.restshop', '湘味小炒');
check('B11 门店页写「商家暂停接单」', await has('商家暂停接单'));
check('B12 门店页没有加购按钮', (await evaluate("document.querySelectorAll('.addbtn').length")) === 0);
check('B13 门店页底栏禁用', await has('暂不接单'));

await hash('#/cart');
const cartB = await store('return {block:t.block,total:t.total,count:t.count}');
check('B14 结算页 block=paused 且无应付金额', cartB.block === 'paused' && cartB.total === null, JSON.stringify(cartB));
check('B15 结算页写「暂停接单」并说明保留餐品', await has('暂停接单') && await has('保留'));
check('B15b 暂停时金额仍在但不叫实付', await has('当前不可提交') && await has('¥62.00') && await absent('实付'));
check('B16 结算页没有「去支付」', await absent('去支付'));
if (WITH_SHOTS) await shot('cart-paused-390.png');

await hash('#/pay');
check('B17 支付页直接进入也被拦', await has('商家暂停接单') && await absent('确认支付'));
const beforeB = await store('return s.pay.no');
const payB = await evaluate('Store.pay()');
const afterB = await store('return s.pay.no');
check('B18 Store.pay() 拒绝提交', payB && payB.ok === false && payB.block === 'paused', JSON.stringify(payB));
check('B19 没有产生支付流水', beforeB === afterB);

await goto(`${BASE}/app/merchant.html#/menu`);
await click('.tog');
check('B20 商家恢复营业', (await evaluate("Store.isOpen('xiang',Store.get())")) === true);

await goto(`${BASE}/app/student.html#/home`);
check('B21 恢复后首页 2 家可送', await has('2 家可送'));
await hash('#/cart');
check('B22 原购物车还在（2 + 2 + 1 = 5 件）', (await store('return t.count')) === 5, 'count=' + (await store('return t.count')));
check('B23 恢复后可直接提交', await has('去支付') && (await store('return t.canOrder')) === true);
await click('.bar .btn', '去支付');
check('B24 支付页出现确认按钮', await has('确认支付'));
await click('.bar .btn', '确认支付');
await sleep(1900);
check('B25 恢复后支付成功', await has('支付成功'));
check('B26 订单归属湘味且运费 ¥3', (await evaluate("Store.current(Store.get()).shopId")) === 'xiang' && (await evaluate('Store.current(Store.get()).delivery')) === 300);

/* ---------------- 收尾 ---------------- */
/* 全路由巡检：页面改动只碰学生端与商家端，但共用的 store.js 是四端同源，
   所以每个路由都重新加载一次，确认没有因为状态模型改动而抛错。 */
const ROUTES = [
  ['app/student.html', '#/home'], ['app/student.html', '#/shop/mai'], ['app/student.html', '#/shop/xiang'],
  ['app/student.html', '#/cart'], ['app/student.html', '#/pay'], ['app/student.html', '#/orders'],
  ['app/student.html', '#/order'], ['app/student.html', '#/refund'], ['app/student.html', '#/msg'],
  ['app/merchant.html', '#/desk'], ['app/merchant.html', '#/menu'], ['app/merchant.html', '#/after'], ['app/merchant.html', '#/bill'],
  ['app/rider.html', '#/hall'], ['app/rider.html', '#/task'], ['app/rider.html', '#/earn'],
  ['app/admin.html', '#/overview'], ['app/admin.html', '#/orders'], ['app/admin.html', '#/finance'],
  ['demo.html', '']
];
const broken = [];
for (const [file, h] of ROUTES) {
  const before = pageErrors.length;
  await goto(`${BASE}/${file}${h}`);
  await sleep(220);
  if (pageErrors.length > before) broken.push(file + h);
}
check(`C1 ${ROUTES.length} 个路由加载无 JS 异常`, broken.length === 0, broken.join('、'));
check('C2 全程没有页面 JS 异常', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));

const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) console.log('失败：\n' + failed.map(f => ' - ' + f.name + (f.detail ? ' :: ' + f.detail : '')).join('\n'));

try { cdp.ws.close(); } catch {}
proc.kill();
server.close();
await sleep(300);
fs.rmSync(PROFILE, { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);
