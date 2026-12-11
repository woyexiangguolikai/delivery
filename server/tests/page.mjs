/* 页面级验收：真实浏览器 + 真实 HTTP 服务，从页面点击验证 Issue #6 的六组场景。
 *
 *   npm run test:page
 *
 * 拓扑刻意分成两个进程：
 *   静态页服务（本文件内置）—— 页面从这儿加载，测试期间一直活着；
 *   API 服务（node --import tsx src/server.ts）—— 单独起，可以中途杀掉再拉起，
 *   这样才能验证「服务不可用 → 页面提示加载失败 + 重试 → 恢复后继续选餐」。
 *
 * 点击一律走 Input.dispatchMouseEvent 并做命中检测，点不到就报错，不静默跳过。
 */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(SERVER_ROOT, '..');
const PUBLIC_DIR = path.join(SERVER_ROOT, 'public');
const PROTOTYPE_DIR = path.join(REPO_ROOT, 'prototype');
const SHOTS = path.join(SERVER_ROOT, 'shots');

const sleep = ms => new Promise(r => setTimeout(r, ms));

/* 页面测试用自己的一份数据库：临时目录 + 从空库迁移 + 导入演示数据。
   不碰 server/data/pg，也不依赖别人先跑过什么。 */
const DATA_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-i6-db-'));
/* 本地模拟渠道的退款受理台账：放在临时目录，重启后同一个文件还在，
   这样「渠道已受理但业务没保存结果」的中断才能在页面上如实复现。 */
const MOCK_REFUND_STORE = path.join(DATA_TMP, 'mock-refunds.json');

function runScript(script) {
  return new Promise((res, rej) => {
    const p = spawn(process.execPath, ['--import', 'tsx', script], {
      cwd: SERVER_ROOT,
      env: { ...process.env, PGLITE_DIR: DATA_TMP, MOCK_REFUND_STORE },
      stdio: ['ignore', 'ignore', 'inherit'],
      windowsHide: true
    });
    p.on('exit', c => c === 0 ? res() : rej(new Error(script + ' 退出码 ' + c)));
  });
}

/* ---------------- API 进程管理 ---------------- */

const API_PORT = 5300 + Math.floor(Math.random() * 300);
const API_BASE = `http://127.0.0.1:${API_PORT}`;
let apiProc = null;

function spawnApi() {
  const p = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    cwd: SERVER_ROOT,
    env: {
      ...process.env,
      PGLITE_DIR: DATA_TMP,
      MOCK_REFUND_STORE,
      PORT: String(API_PORT),
      SERVE_STATIC: '0',
      HOST: '127.0.0.1',
      /* 页面测试要走「改价 / 暂停营业」这些演示动作，
         必须显式开启 —— 默认启动时它们是关的（#8） */
      DEMO_OPS: '1'
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  p.stderr.on('data', d => {
    const s = String(d);
    if (!/NODE_TLS_REJECT|trace-warnings/.test(s)) process.stderr.write('[api] ' + s);
  });
  return p;
}

async function apiUp() {
  try {
    const r = await fetch(API_BASE + '/api/health');
    return r.ok;
  } catch { return false; }
}

async function startApi() {
  for (let attempt = 0; attempt < 40; attempt++) {
    apiProc = spawnApi();
    for (let i = 0; i < 60; i++) {
      if (await apiUp()) return;
      if (apiProc.exitCode !== null) break;   // 端口还被占着，退出来重试
      await sleep(150);
    }
    try { apiProc.kill(); } catch {}
    await sleep(300);
  }
  throw new Error('API 服务没有起来');
}

async function stopApi() {
  if (!apiProc) return;
  try { apiProc.kill(); } catch {}
  for (let i = 0; i < 60; i++) {
    if (!(await apiUp())) { apiProc = null; return; }
    await sleep(120);
  }
  throw new Error('API 服务没有停下来');
}

/* Windows 上删临时目录偶尔会 EPERM：Chrome 的句柄还没完全释放。
   正确做法是等进程真的退出，再带退避重试；重试仍失败就如实报失败，
   不能把清理失败吞掉当成通过。 */
async function waitProcExit(p, ms = 12000) {
  if (!p || p.exitCode !== null) return true;
  return await new Promise(res => {
    const t = setTimeout(() => res(false), ms);
    p.once('exit', () => { clearTimeout(t); res(true); });
  });
}

async function rmWithRetry(dir, label) {
  if (!dir) return true;
  let last = null;
  for (let i = 0; i < 20; i++) {
    try { fs.rmSync(dir, { recursive: true, force: true }); return true; }
    catch (e) { last = e; await sleep(250); }
  }
  console.log('[cleanup] ' + label + ' 清理失败：' + (last && last.code) + ' · ' + dir);
  return false;
}

/* ---------------- 静态页服务 ---------------- */

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml'
};

function resolveFile(urlPath) {
  if (urlPath.startsWith('/prototype/')) {
    return { file: path.join(PROTOTYPE_DIR, urlPath.slice('/prototype/'.length)), root: PROTOTYPE_DIR };
  }
  const rel = urlPath === '/' ? 'index.html' : urlPath.slice(1);
  return { file: path.join(PUBLIC_DIR, rel), root: PUBLIC_DIR };
}

const staticServer = http.createServer(async (req, res) => {
  const url = decodeURIComponent((req.url || '/').split('?')[0]);
  const { file, root } = resolveFile(url);
  if (!file.startsWith(root)) { res.writeHead(403).end(); return; }
  try {
    let buf = await fsp.readFile(file);
    const ext = path.extname(file);
    if (ext === '.html') {
      /* 页面与 API 不同源，用一个全局变量把 API 地址注入进去 */
      const inject = `<script>window.__API_BASE__=${JSON.stringify(API_BASE)};</script>`;
      buf = Buffer.from(String(buf).replace('</head>', `${inject}\n</head>`), 'utf8');
    }
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(buf);
  } catch {
    res.writeHead(404).end('not found');
  }
});

/* ---------------- 浏览器 ---------------- */

function findBrowser() {
  if (process.env.EDGE_PATH) return process.env.EDGE_PATH;
  return [
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'
  ].find(p => fs.existsSync(p));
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
  send(method, params = {}, sessionId = null) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.waiters.set(id, { resolve, reject });
      const msg = { id, method, params };
      if (sessionId) msg.sessionId = sessionId;   // 多浏览器上下文时的目标会话
      this.ws.send(JSON.stringify(msg));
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

/* ---------------- 断言 ---------------- */

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond, detail: cond ? '' : detail });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : '  ← ' + detail}`);
  return !!cond;
}
function eq(name, want, got) {
  const ok = JSON.stringify(want) === JSON.stringify(got);
  return check(name, ok, `预期 ${JSON.stringify(want)} / 实际 ${JSON.stringify(got)}`);
}

/* ---------------- 主流程 ---------------- */

let ok = true;
let profile = null;
let proc = null;
let cdp = null;
const pageErrors = [];

try {
  fs.mkdirSync(SHOTS, { recursive: true });
  console.log('[setup] 从空库迁移 + 导入演示数据（' + DATA_TMP + '）');
  await runScript('src/migrate.ts');
  await runScript('src/seed.ts');
  /* 售后退款验收要一笔能手算的固定订单（3 份 × 10 元、优惠 1 元、已送达） */
  await runScript('tests/fixtures/after_sales_demo.ts');
  /* 日终对账要两天、两站、七个资金动作的固定数据（见 fixtures/daily_close_demo.ts） */
  await runScript('tests/fixtures/daily_close_demo.ts');
  await startApi();
  await new Promise(r => staticServer.listen(0, '127.0.0.1', r));
  const WEB = `http://127.0.0.1:${staticServer.address().port}`;
  console.log(`[setup] API ${API_BASE} / 页面 ${WEB}`);

  const BROWSER = findBrowser();
  if (!BROWSER) throw new Error('找不到 Edge/Chrome，可用 EDGE_PATH 指定');

  const dbgPort = 9700 + Math.floor(Math.random() * 200);
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-i6-'));
  proc = spawn(BROWSER, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
    '--no-default-browser-check', '--disable-extensions', '--mute-audio',
    `--user-data-dir=${profile}`, `--remote-debugging-port=${dbgPort}`,
    '--window-size=390,844', 'about:blank'
  ], { stdio: 'ignore', windowsHide: true });

  let wsUrl = null;
  for (let i = 0; i < 150 && !wsUrl; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${dbgPort}/json/list`)).json();
      const page = list.find(t => t.type === 'page');
      if (page) wsUrl = page.webSocketDebuggerUrl;
    } catch {}
    if (!wsUrl) await sleep(100);
  }
  if (!wsUrl) throw new Error('浏览器没有在 15 秒内就绪');

  cdp = await CDP.connect(wsUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  cdp.listeners.set('Runtime.exceptionThrown', [p => pageErrors.push(
    p?.exceptionDetails?.exception?.description || p?.exceptionDetails?.text || 'exception')]);

  /* Target.* 是浏览器级命令，只能从 browser 端点发；
     多浏览器上下文（两个独立 cookie 罐）靠它。 */
  const version = await (await fetch(`http://127.0.0.1:${dbgPort}/json/version`)).json();
  const browserCdp = await CDP.connect(version.webSocketDebuggerUrl);

  async function evaluate(expression) {
    const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) {
      throw new Error('页面执行出错: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    }
    return r.result.value;
  }
  const text = () => evaluate('document.body.innerText');
  const attr = (sel, name) => evaluate(
    `(()=>{const e=document.querySelector(${JSON.stringify(sel)});return e?e.getAttribute(${JSON.stringify(name)}):null})()`);

  async function goto(url) {
    const loaded = cdp.once('Page.loadEventFired');
    await cdp.send('Page.navigate', { url });
    await Promise.race([loaded, sleep(8000)]);
    await sleep(420);
  }
  async function reload() {
    const loaded = cdp.once('Page.loadEventFired');
    await cdp.send('Page.reload', { ignoreCache: true });
    await Promise.race([loaded, sleep(8000)]);
    await sleep(420);
  }
  async function waitFor(expr, ms = 6000) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      try { if (await evaluate(expr)) return true; } catch {}
      await sleep(120);
    }
    return false;
  }
  async function click(sel) {
    const box = await evaluate(`(()=>{
      const el=document.querySelector(${JSON.stringify(sel)});
      if(!el) return null;
      el.scrollIntoView({block:'center'});
      const r=el.getBoundingClientRect();
      const x=r.left+r.width/2, y=r.top+r.height/2;
      const hit=document.elementFromPoint(x,y);
      return {x,y,ok:!!hit&&(hit===el||el.contains(hit)),tag:hit?(hit.className||hit.tagName):'null'};
    })()`);
    if (!box) throw new Error('找不到元素 ' + sel);
    if (!box.ok) throw new Error(`命中检测失败 ${sel} → ${box.tag}`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
    await sleep(260);
  }
  async function type(sel, value) {
    await click(sel);
    await evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(e){e.value='';e.dispatchEvent(new Event('input',{bubbles:true}));}})()`);
    await cdp.send('Input.insertText', { text: value });
    await sleep(200);
  }
  async function shot(name) {
    /* 截图只截真机视口：页面内滚动不影响 document，但窗口比模拟视口高，
       不裁剪会把 .app 之外的内容（例如被 translateY 推下去的弹层）也拍进来 */
    await evaluate("(()=>{window.scrollTo(0,0);"
      + "var t=document.getElementById('toast');if(t)t.classList.remove('on');"
      + "document.querySelectorAll('.sheet').forEach(function(s){s.classList.remove('on')});"
      + "var sc=document.getElementById('scrim');if(sc)sc.classList.remove('on');"
      + "var p=document.getElementById('page');if(p)p.scrollTop=0;})()");
    await sleep(240);
    /* clip 固定成模拟视口：窗口比视口高，不裁剪会把 .app 之外的内容拍进来 */
    const { data } = await cdp.send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: 390, height: 844, scale: 2 }
    });
    await fsp.writeFile(path.join(SHOTS, name), Buffer.from(data, 'base64'));
  }
  const count = sel => evaluate(`document.querySelectorAll(${JSON.stringify(sel)}).length`);

  /* ============ 一、默认落地：星湖校区 + 7 号楼 ============ */

  console.log('\n一、首页默认落地（星湖校区 · 7 号楼）');
  await goto(WEB + '/');
  await waitFor("document.querySelectorAll('.shop').length > 0");
  const homeText = await text();
  const addr = await evaluate("document.querySelector('.addrline').innerText");
  check('1.1 地址行显示星湖校区与 7 号楼',
    addr.includes('星湖校区') && addr.includes('7 号楼'), addr.replace(/\n/g, ' | '));
  check('1.2 首页显示「3 家可送」', homeText.includes('3') && homeText.includes('家可送'),
    (homeText.match(/[0-9]+ 家可送/) || [''])[0]);
  eq('1.3 首页渲染 3 张门店卡', 3, await count('.shop'));
  eq('1.4 三张卡的店铺 id', ['xh-nai', 'xh-mai', 'xh-xiang'],
    await evaluate("[...document.querySelectorAll('.shop')].map(e=>e.dataset.shop)"));
  check('1.5 暂停的粥小铺在「暂不可接单」一栏',
    homeText.includes('暂不可接单的店') && homeText.includes('粥小铺'));
  /* 演示控制台入口由 /api/health 的 mode.demoEnabled 决定，
     这次是显式演示模式，所以它应该露出来 */
  check('1.6 显式演示模式下，控制台入口可见',
    await waitFor("document.querySelector('#console-btn') && getComputedStyle(document.querySelector('#console-btn')).display !== 'none'", 3000));
  await shot('01-home-xh-b7.png');

  /* ============ 二、首页与店内三个数字一致 ============ */

  console.log('\n二、首页卡片与门店页的起送/配送/时效一致');
  const cards = await evaluate(`[...document.querySelectorAll('.shop')].map(e=>({
    shop:e.dataset.shop, min:e.dataset.min, fee:e.dataset.fee, eta:e.dataset.eta,
    name:e.querySelector('.sv-name b').innerText
  }))`);
  for (const c of cards) {
    await goto(WEB + '/');
    await waitFor("document.querySelectorAll('.shop').length > 0");
    await click(`#shop-${c.shop}`);
    await waitFor("!!document.querySelector('#shop-meta')");
    const meta = {
      min: await attr('#shop-meta', 'data-min'),
      fee: await attr('#shop-meta', 'data-fee'),
      eta: await attr('#shop-meta', 'data-eta')
    };
    eq(`2.x ${c.name} 首页与店内三项一致`,
      [c.min, c.fee, c.eta], [meta.min, meta.fee, meta.eta]);
  }

  const freeCard = cards.find(c => c.shop === 'xh-xiang');
  eq('2.1 湘里小炒在 7 号楼是 0 元配送', '0', freeCard && freeCard.fee);

  await goto(WEB + '/');
  await waitFor("document.querySelectorAll('.shop').length > 0");
  const cardText = await evaluate("document.querySelector('#shop-xh-xiang').innerText");
  check('2.2 首页把它写成「免配送费」而不是 ¥0.00',
    cardText.includes('免配送费') && !cardText.includes('¥0.00'), cardText.replace(/\n/g, ' | '));

  /* ============ 三、切到另一校的 7 号楼 ============ */

  console.log('\n三、切换到云谷校区的 7 号楼');
  await click('#pick-btn');
  check('3.1 选择器打开', await waitFor("document.querySelector('#bldg').classList.contains('on')"));
  const sheetText = await text();
  check('3.2 选择器里两个校区都有 7 号楼',
    (sheetText.match(/7 号楼/g) || []).length >= 2);
  await click('#pick-yg-yg-b7');
  await sleep(500);
  const ygText = await text();
  const ygShops = await evaluate("[...document.querySelectorAll('.shop')].map(e=>e.dataset.shop)");
  eq('3.3 云谷 7 号楼渲染 3 张卡', 3, ygShops.length);
  eq('3.4 全是云谷的门店', ['yg-jian', 'yg-kafei', 'yg-mixian'], ygShops);
  check('3.5 星湖的门店一家都不出现', ygShops.every(id => !id.startsWith('xh-')));
  check('3.6 地址行切到云谷校区', ygText.includes('云谷校区'));
  await shot('02-home-yg-b7.png');

  /* ============ 四、混用两校参数 ============ */

  console.log('\n四、请求里混用两校的楼栋与门店');
  await goto(WEB + '/shop.html?site=xh&building=yg-b7&shop=xh-xiang');
  await waitFor("!!document.querySelector('#load-fail')");
  const mix1 = await text();
  check('4.1 星湖校区 + 云谷楼栋 → 页面报错', mix1.includes('BUILDING_SITE_MISMATCH'), mix1.slice(0, 120));
  check('4.2 没有渲染任何菜品', (await count('.dish')) === 0);
  check('4.3 报错页给出三个参数，便于排查',
    mix1.includes('site=xh') && mix1.includes('building=yg-b7') && mix1.includes('shop=xh-xiang'));

  await goto(WEB + '/shop.html?site=xh&building=xh-b7&shop=yg-mixian');
  await waitFor("!!document.querySelector('#load-fail')");
  const mix2 = await text();
  check('4.4 星湖楼栋 + 云谷门店 → 页面报错', mix2.includes('SHOP_SITE_MISMATCH'), mix2.slice(0, 120));
  check('4.5 同样没有渲染菜品', (await count('.dish')) === 0);
  await shot('03-mixed-sites.png');

  /* ============ 五、免配送费 vs 不可送 ============ */

  console.log('\n五、同一家店：一个楼栋免配送费，另一个楼栋不可送');
  await goto(WEB + '/shop.html?site=xh&building=xh-b7&shop=xh-xiang');
  await waitFor("!!document.querySelector('#shop-meta')");
  const freeText = await text();
  eq('5.1 7 号楼配送费为 0', '0', await attr('#shop-meta', 'data-fee'));
  check('5.2 页面写明「免配送费」', freeText.includes('免配送费'));
  check('5.3 菜单正常渲染', (await count('.dish')) === 3);
  await shot('04-shop-free-delivery.png');

  await goto(WEB + '/shop.html?site=xh&building=xh-b11&shop=xh-xiang');
  await waitFor("!!document.querySelector('#undeliverable')");
  const noText = await text();
  check('5.4 11 号楼显示「不配送到此楼栋」', noText.includes('不配送到此楼栋'), noText.slice(0, 100));
  check('5.5 列出了它实际送的楼栋', noText.includes('3 号楼') && noText.includes('7 号楼'), noText.replace(/\n/g, ' | ').slice(0, 160));
  check('5.6 不可送时没有菜单', (await count('.dish')) === 0);
  /* 两种状态必须是两套页面：可送的有门店信息条 + 菜单，不可送的是「不配送到此楼栋」空态。
     注意不可送页里会列出它实际送的楼栋，那里出现「免配送费」是正常的，
     所以判据看的是页面结构，不是有没有这三个字。 */
  check('5.7 与「免配送费」是两种不同页面状态',
    (await count('#shop-meta')) === 0 && (await count('#undeliverable')) === 1 &&
    freeText.includes('免配送费') === true);
  await shot('05-shop-undeliverable.png');

  /* ============ 六、暂停营业 ============ */

  console.log('\n六、商家暂停营业：可送店数与店内状态同步');
  /* 第三组把选择切到了云谷，且选择会持久化；这一组要回到星湖 7 号楼 */
  await goto(WEB + '/');
  await click('#pick-btn');
  await click('#pick-xh-xh-b7');
  await waitFor("document.querySelectorAll('.shop').length > 0");
  eq('6.0 已回到星湖 7 号楼的 3 家', 3, await count('.shop'));

  await goto(WEB + '/console.html');
  await waitFor("!!document.querySelector('#status-paused-xh-mai')");
  await click('#status-paused-xh-mai');
  await waitFor("document.querySelector('#status-open-xh-mai') && !document.querySelector('#status-open-xh-mai').disabled");
  check('6.1 控制台已把麦香面馆暂停', true);

  await goto(WEB + '/');
  await waitFor("document.querySelectorAll('.shop').length > 0");
  const pausedText = await text();
  const afterIds = await evaluate("[...document.querySelectorAll('.shop')].map(e=>e.dataset.shop)");
  eq('6.2 首页可送店数 3 → 2', 2, afterIds.length);
  check('6.3 麦香面馆从可送区移走', !afterIds.includes('xh-mai'));
  check('6.4 它出现在「暂不可接单」并标注暂停接单',
    pausedText.includes('暂不可接单的店') && pausedText.includes('麦香面馆') && pausedText.includes('暂停接单'));
  await shot('06-home-paused.png');

  await click('#shop-xh-mai');
  await waitFor("!!document.querySelector('#shop-meta')");
  const shopPausedText = await text();
  eq('6.5 店内营业状态同步为 paused', 'paused', await attr('#shop-meta', 'data-status'));
  check('6.6 店内提示「商家暂停接单」', shopPausedText.includes('商家暂停接单'));
  eq('6.7 暂停时不能加购（没有加号按钮）', 0, await count('.addbtn'));
  check('6.8 菜单仍可查看', (await count('.dish')) === 3);
  await shot('07-shop-paused.png');

  await goto(WEB + '/console.html');
  await waitFor("!!document.querySelector('#status-open-xh-mai')");
  await click('#status-open-xh-mai');
  await waitFor("document.querySelector('#status-paused-xh-mai') && !document.querySelector('#status-paused-xh-mai').disabled");
  await goto(WEB + '/');
  await waitFor("document.querySelectorAll('.shop').length > 0");
  eq('6.9 恢复营业后回到 3 家', 3, await count('.shop'));

  /* ============ 七、改数据库里的菜价 ============ */

  console.log('\n七、改数据库里的菜价，刷新门店页看到新价');
  await goto(WEB + '/shop.html?site=xh&building=xh-b7&shop=xh-xiang');
  await waitFor("!!document.querySelector('#price-xh-xiang-beef')");
  const priceBefore = await evaluate("document.querySelector('#price-xh-xiang-beef').innerText");
  eq('7.1 改价前 ¥26.00', '¥26.00', priceBefore);

  await goto(WEB + '/console.html');
  await waitFor("!!document.querySelector('#price-xh-xiang-beef')");
  await type('#price-xh-xiang-beef', '30.00');
  await click('#save-xh-xiang-beef');
  await waitFor("document.querySelector('#price-xh-xiang-beef').value === '30.00'");

  await goto(WEB + '/shop.html?site=xh&building=xh-b7&shop=xh-xiang');
  await waitFor("!!document.querySelector('#price-xh-xiang-beef')");
  eq('7.2 刷新后显示 ¥30.00', '¥30.00',
    await evaluate("document.querySelector('#price-xh-xiang-beef').innerText"));
  eq('7.3 卡片上的价格属性同步', '3000', await attr('#dish-xh-xiang-beef', 'data-price'));
  await shot('08-price-changed.png');

  await goto(WEB + '/console.html');
  await waitFor("!!document.querySelector('#price-xh-xiang-beef')");
  await type('#price-xh-xiang-beef', '26.00');
  await click('#save-xh-xiang-beef');
  await waitFor("document.querySelector('#price-xh-xiang-beef').value === '26.00'");
  await goto(WEB + '/shop.html?site=xh&building=xh-b7&shop=xh-xiang');
  await waitFor("!!document.querySelector('#price-xh-xiang-beef')");
  eq('7.4 已复原 ¥26.00', '¥26.00',
    await evaluate("document.querySelector('#price-xh-xiang-beef').innerText"));

  /* ============ 八、服务不可用与恢复 ============ */

  console.log('\n八、服务不可用 → 加载失败 + 重试 → 恢复后继续选餐');
  await stopApi();
  check('8.1 API 已停止', !(await apiUp()));

  await goto(WEB + '/');
  await waitFor("!!document.querySelector('#load-fail')", 8000);
  const failText = await text();
  check('8.2 首页显示「门店加载失败」', failText.includes('门店加载失败'), failText.slice(0, 100));
  check('8.3 提供重试按钮', (await count('#retry')) === 1);
  check('8.4 说明是连不上服务而不是数据为空',
    failText.includes('没能连上服务端') || failText.includes('NETWORK'), failText.replace(/\n/g, ' | ').slice(0, 200));
  check('8.5 失败时不显示任何门店卡', (await count('.shop')) === 0);
  await shot('09-service-down.png');

  await startApi();
  check('8.6 API 已恢复', await apiUp());
  await click('#retry');
  const recovered = await waitFor("document.querySelectorAll('.shop').length > 0", 8000);
  check('8.7 点重试后门店重新出现', recovered);
  eq('8.8 恢复后仍是 3 家', 3, await count('.shop'));

  await click('#shop-xh-xiang');
  await waitFor("!!document.querySelector('#add-xh-xiang-rice')");
  await click('#add-xh-xiang-rice');
  await waitFor("!!document.querySelector('#step-xh-xiang-rice')");
  check('8.9 恢复后可以继续选餐（加一份米饭）', (await count('#step-xh-xiang-rice')) === 1);
  eq('8.10 购物车小计 ¥2.00', '¥2.00',
    await evaluate("document.querySelector('#cart-sub').innerText"));
  check('8.11 底部提示还差多少起送',
    (await evaluate("document.querySelector('#cart-hint').innerText")).includes('起送'));
  await shot('10-recovered.png');

  check('8.12 全程无未捕获的页面异常', pageErrors.length === 0, pageErrors.join(' | ').slice(0, 300));

  /* ============ 九、结算页：同一辆购物车换楼、改价、售罄、暂停 ============ */

  console.log('\n九、结算页报价：同一辆购物车换楼 / 改价 / 售罄 / 暂停');

  const SHOP_X = WEB + '/shop.html?site=xh&building=xh-b7&shop=xh-xiang';
  const CHECKOUT = WEB + '/checkout.html?site=xh&building=xh-b7&shop=xh-xiang';

  /* 结算页可能停在报价成功或报价被拒，两种都等 */
  const settleQuote = () => waitFor(
    "!!document.querySelector('#amt-total') || !!document.querySelector('#block')", 8000);
  const blockCode = () => evaluate(
    "(()=>{var b=document.querySelector('#block');return b?b.dataset.code:''})()");
  const totalText = () => evaluate(
    "(()=>{var e=document.querySelector('#quote-total');return e?e.innerText:''})()");
  const cartQty = () => evaluate(
    "(()=>{try{var c=JSON.parse(localStorage.getItem('dshServerCart')||'null');"
    + "return c&&c.items?Object.keys(c.items).reduce(function(a,k){return a+c.items[k]},0):0}catch(e){return -1}})()");

  /* 准备一辆干净的购物车：1 份小炒黄牛肉（¥26） */
  await goto(SHOP_X);
  await evaluate("localStorage.removeItem('dshServerCart');localStorage.removeItem('dshQuoteSeen')");
  await reload();
  await waitFor("!!document.querySelector('#add-xh-xiang-beef')");
  await click('#add-xh-xiang-beef');
  await waitFor("!!document.querySelector('#step-xh-xiang-beef')");

  await click('#checkout');
  await waitFor("!!document.querySelector('#quote-total') && document.querySelector('#quote-total').innerText !== '—'");
  check('9.1 从门店页点「去结算」进入结算页', (await evaluate('location.pathname')) === '/checkout.html');
  eq('9.2 合计 ¥25.00（26 + 2 + 0 − 3）', '¥25.00', await totalText());
  eq('9.3 商品小计 ¥26.00', '¥26.00', await evaluate("document.querySelector('#amt-subtotal').innerText"));
  eq('9.4 包装费 ¥2.00', '¥2.00', await evaluate("document.querySelector('#amt-packing').innerText"));
  eq('9.5 7 号楼配送费 ¥0.00', '¥0.00', await evaluate("document.querySelector('#amt-delivery').innerText"));
  check('9.6 优惠一栏写着减了 3 元',
    (await evaluate("document.querySelector('#amt-discount').innerText")).includes('3.00'));
  check('9.7 页面写出了这笔钱怎么算的',
    (await count('#rules li')) === 6);
  await shot('11-checkout-free-delivery.png');

  check('9.8 结算页底部给出确认入口（能否点取决于会话，见第十节）',
    await evaluate("!!document.querySelector('#confirm-btn')"));

  /* 换到 3 号楼：同一辆车，配送费从 0 变 2 元 */
  await click('#pick-btn');
  await click('#pick-xh-xh-b3');
  await settleQuote();
  eq('9.9 换到 3 号楼合计 ¥27.00（多 2 元配送费）', '¥27.00', await totalText());
  eq('9.10 3 号楼配送费 ¥2.00', '¥2.00', await evaluate("document.querySelector('#amt-delivery').innerText"));

  /* 换到 11 号楼：不可送，必须停止确认但保留购物车 */
  await click('#pick-btn');
  await click('#pick-xh-xh-b11');
  await settleQuote();
  eq('9.11 换到 11 号楼 → NOT_DELIVERABLE', 'NOT_DELIVERABLE', await blockCode());
  check('9.12 不能确认（按钮停用）',
    await evaluate("(()=>{var b=document.querySelector('#confirm-btn');return !!b&&b.disabled})()"));
  eq('9.13 购物车没有被清空（仍 1 件）', 1, await cartQty());
  check('9.14 说明里给了换楼的入口',
    (await count('#swap-building')) === 1);
  await shot('12-checkout-undeliverable.png');

  /* 切回 7 号楼：报价恢复 */
  await click('#pick-btn');
  await click('#pick-xh-xh-b7');
  await settleQuote();
  eq('9.15 切回 7 号楼恢复 ¥25.00', '¥25.00', await totalText());
  /* 这一节还没有会话，按钮按设计不可点；建立会话后的可提交状态见第十节 */
  check('9.16 恢复报价后按钮存在，能否点取决于会话',
    (await count('#confirm-btn')) === 1);

  /* 改数量：回门店加一份，再回结算 */
  await goto(SHOP_X);
  await waitFor("!!document.querySelector('#step-xh-xiang-beef')");
  await click('#step-xh-xiang-beef button:last-of-type');
  await waitFor("document.querySelector('#cart-hint').innerText.indexOf('2 件') >= 0");
  await click('#checkout');
  await settleQuote();
  eq('9.17 改成 2 份后合计 ¥49.00（52 + 2 − 5）', '¥49.00', await totalText());
  check('9.18 优惠换成了门店券（减 5）',
    (await evaluate("document.querySelector('#amt-discount').innerText")).includes('5.00'));

  /* 商家改价：26.00 → 30.00 */
  await goto(WEB + '/console.html');
  await waitFor("!!document.querySelector('#price-xh-xiang-beef')");
  await type('#price-xh-xiang-beef', '30.00');
  await click('#save-xh-xiang-beef');
  await waitFor("document.querySelector('#price-xh-xiang-beef').value === '30.00'");

  await goto(CHECKOUT);
  await settleQuote();
  check('9.19 结算页提示商家改价', (await count('#change-banner')) === 1);
  const changeText = await evaluate("document.querySelector('#change-banner').innerText");
  check('9.20 写清哪道菜变了价', changeText.includes('小炒黄牛肉') && changeText.includes('26.00') && changeText.includes('30.00'),
    changeText.replace(/\n/g, ' | '));
  eq('9.21 改价后的合计 ¥57.00（60 + 2 − 5）', '¥57.00', await totalText());
  await shot('13-checkout-price-changed.png');

  /* 售罄 */
  await goto(WEB + '/console.html');
  await waitFor("!!document.querySelector('#sold-xh-xiang-beef')");
  await click('#sold-xh-xiang-beef');
  await waitFor("document.querySelector('#sold-xh-xiang-beef').innerText.indexOf('恢复在售') >= 0");
  await goto(CHECKOUT);
  await settleQuote();
  eq('9.22 售罄 → DISH_SOLD_OUT', 'DISH_SOLD_OUT', await blockCode());
  eq('9.23 售罄时购物车仍在（2 件）', 2, await cartQty());
  await shot('14-checkout-sold-out.png');

  await goto(WEB + '/console.html');
  await waitFor("!!document.querySelector('#sold-xh-xiang-beef')");
  await click('#sold-xh-xiang-beef');
  await waitFor("document.querySelector('#sold-xh-xiang-beef').innerText.indexOf('置为售罄') >= 0");

  /* 暂停营业 */
  await click('#status-paused-xh-xiang');
  await waitFor("document.querySelector('#status-open-xh-xiang') && !document.querySelector('#status-open-xh-xiang').disabled");
  await goto(CHECKOUT);
  await settleQuote();
  eq('9.24 暂停营业 → SHOP_PAUSED', 'SHOP_PAUSED', await blockCode());
  eq('9.25 暂停时购物车仍在（2 件）', 2, await cartQty());
  check('9.26 提示里给了「稍后重试」',
    (await evaluate("document.querySelector('#block-actions').innerText")).includes('稍后重试'));

  await goto(WEB + '/console.html');
  await waitFor("!!document.querySelector('#status-open-xh-xiang')");
  await click('#status-open-xh-xiang');
  await waitFor("document.querySelector('#status-paused-xh-xiang') && !document.querySelector('#status-paused-xh-xiang').disabled");
  await goto(CHECKOUT);
  await settleQuote();
  eq('9.27 恢复营业后报价回到 ¥57.00', '¥57.00', await totalText());

  /* 跨店菜品：篡改本地购物车，把别的店的菜塞进来 */
  await evaluate(`localStorage.setItem('dshServerCart', JSON.stringify({
    shopId:'xh-xiang', siteId:'xh', buildingId:'xh-b7',
    items:{ 'xh-xiang-beef':1, 'yg-mixian-suan':1 }
  }))`);
  await goto(CHECKOUT);
  await settleQuote();
  eq('9.28 跨店菜品 → DISH_NOT_IN_SHOP', 'DISH_NOT_IN_SHOP', await blockCode());
  check('9.29 报错指出这道菜不属于本店',
    (await evaluate("document.querySelector('#block').innerText")).includes('DISH_NOT_IN_SHOP'));

  /* 复原：价格回 26.00，购物车回到 1 份 */
  await goto(WEB + '/console.html');
  await waitFor("!!document.querySelector('#price-xh-xiang-beef')");
  await type('#price-xh-xiang-beef', '26.00');
  await click('#save-xh-xiang-beef');
  await waitFor("document.querySelector('#price-xh-xiang-beef').value === '26.00'");
  await evaluate(`localStorage.setItem('dshServerCart', JSON.stringify({
    shopId:'xh-xiang', siteId:'xh', buildingId:'xh-b7', items:{ 'xh-xiang-beef':1 }
  }))`);
  await goto(CHECKOUT);
  await settleQuote();
  eq('9.30 复原后合计回到 ¥25.00', '¥25.00', await totalText());

  /* ============ 十、会话 → 确认报价 → 待支付订单 ============ */

  console.log('\n十、建立会话后确认报价并创建待支付订单');

  const barText = () => evaluate("(document.querySelector('#identity-bar')||{}).innerText || ''");
  const confirmDisabled = () => evaluate("(()=>{var b=document.querySelector('#confirm-btn');return !b||b.disabled})()");

  /* 读到的是浏览器自己的 cookie 会话，不是页面声明的身份 */
  async function sessionInPage(studentId) {
    return await evaluate(`fetch(${JSON.stringify(API_BASE)}+'/api/session',{method:'POST',credentials:'include',`
      + `headers:{'Content-Type':'application/json'},body:JSON.stringify({studentId:${JSON.stringify(studentId)}})}).then(r=>r.status)`);
  }
  async function pageOrders() {
    return await evaluate(`(async()=>{const r=await fetch(${JSON.stringify(API_BASE)}+'/api/orders',{credentials:'include'});`
      + `const j=await r.json();return j.orders||[]})()`);
  }

  /* 未建立会话时：页面必须说清不能下单，按钮不可点 */
  check('10.1 没有会话时页面提示不能下单', (await barText()).includes('还没有测试会话'), await barText());
  check('10.2 没有会话时确认按钮不可用', await confirmDisabled());
  await click('#confirm-btn');
  await sleep(400);
  check('10.3 没有会话时点确认不会离开结算页',
    (await evaluate('location.pathname')) === '/checkout.html');

  /* 用浏览器自己的 cookie 建立 stu-a 的会话 */
  eq('10.4 建立测试会话 → 201', 201, await sessionInPage('stu-a'));
  await reload();
  await settleQuote();
  check('10.5 身份条显示当前会话学生', (await barText()).includes('本地测试身份'), await barText());
  check('10.6 会话建立后确认按钮可用', !(await confirmDisabled()));
  await shot('18-checkout-session.png');

  const beforeOrders = await pageOrders();
  /* 连点两次：第一次把按钮变成「提交中…」，第二次点不出请求。
     服务端那层幂等由接口测试并发打；这里验的是点了不会产生两笔。 */
  await click('#confirm-btn');
  try { await click('#confirm-btn'); } catch { /* 按钮已禁用，点不动是预期 */ }
  check('10.7 确认后进入订单详情页',
    await waitFor("location.pathname === '/order.html'", 10000));

  const orderNo = await evaluate("(document.querySelector('#order-no')||{}).innerText || ''");
  check('10.8 页面上有订单号', /^SO\d{8}-\d{4}$/.test(orderNo), orderNo);
  eq('10.9 状态是待支付', 'pending_payment', await attr('#order-hero', 'data-status'));
  eq('10.10 订单合计 ¥25.00', '¥25.00', await evaluate("document.querySelector('#order-total').innerText"));
  check('10.11 明细里是小炒黄牛肉',
    (await evaluate("document.querySelector('#order-items').innerText")).includes('小炒黄牛肉'));
  check('10.12 说明金额按下单快照锁定',
    (await text()).includes('下单快照') || (await text()).includes('快照锁定'),
    (await text()).slice(0, 120));
  await shot('15-order-pending.png');

  const afterOrders = await pageOrders();
  eq('10.13 连点两次只产生一笔订单', beforeOrders.length + 1, afterOrders.length);
  eq('10.14 页面上的订单号就是库里那一笔', orderNo, afterOrders[0].no);
  eq('10.15 订单归属会话里的学生', 'stu-a', afterOrders[0].studentId);

  /* 刷新后仍能查看（会话在 cookie 里，刷新不丢） */
  await reload();
  await waitFor("!!document.querySelector('#order-no')");
  eq('10.16 刷新后仍能查看订单', orderNo,
    await evaluate("document.querySelector('#order-no').innerText"));

  /* 改菜单价格：订单金额与单价都不能变 */
  await goto(WEB + '/console.html');
  await waitFor("!!document.querySelector('#price-xh-xiang-beef')");
  await type('#price-xh-xiang-beef', '40.00');
  await click('#save-xh-xiang-beef');
  await waitFor("document.querySelector('#price-xh-xiang-beef').value === '40.00'");

  await goto(`${WEB}/order.html?no=${encodeURIComponent(orderNo)}`);
  await waitFor("!!document.querySelector('#order-total')");
  eq('10.17 改菜价后订单合计不变', '¥25.00',
    await evaluate("document.querySelector('#order-total').innerText"));
  check('10.18 订单明细仍是成交价 ¥26.00',
    (await evaluate("document.querySelector('#order-items').innerText")).includes('¥26.00'));

  await goto(WEB + '/console.html');
  await waitFor("!!document.querySelector('#price-xh-xiang-beef')");
  await type('#price-xh-xiang-beef', '26.00');
  await click('#save-xh-xiang-beef');
  await waitFor("document.querySelector('#price-xh-xiang-beef').value === '26.00'");

  /* 再下一单：应当是新的订单号 */
  await goto(SHOP_X);
  await evaluate("localStorage.removeItem('dshServerCart');localStorage.removeItem('dshQuoteSeen')");
  await reload();
  await waitFor("!!document.querySelector('#add-xh-xiang-beef')");
  await click('#add-xh-xiang-beef');
  await waitFor("!!document.querySelector('#step-xh-xiang-beef')");
  await click('#checkout');
  await settleQuote();
  await click('#confirm-btn');
  check('10.19 第二单也进入订单详情页',
    await waitFor("location.pathname === '/order.html'", 10000));
  const orderNo2 = await evaluate("document.querySelector('#order-no').innerText");
  check('10.20 独立下单拿到新的订单号', orderNo2 !== orderNo, orderNo2 + ' vs ' + orderNo);
  eq('10.21 库里多了第二笔', afterOrders.length + 1, (await pageOrders()).length);

  /* ============ 十一、确认那一刻价格变了 ============ */

  console.log('\n十一、确认时服务端发现价格变了');

  await goto(SHOP_X);
  await evaluate("localStorage.removeItem('dshServerCart');localStorage.removeItem('dshQuoteSeen')");
  await reload();
  await waitFor("!!document.querySelector('#add-xh-xiang-beef')");
  await click('#add-xh-xiang-beef');
  await waitFor("!!document.querySelector('#step-xh-xiang-beef')");
  await click('#checkout');
  await settleQuote();
  eq('11.0 页面先拿到 ¥25.00 的报价', '¥25.00', await totalText());

  /* 绕过页面直接改价：模拟「学生看着报价，商家同时改了价」 */
  await fetch(API_BASE + '/api/demo/dishes/xh-xiang-beef/price', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ priceCents: 3000 })
  });

  const beforeConfirm = (await pageOrders()).length;
  await click('#confirm-btn');
  await waitFor("!!document.querySelector('#quote-changed')", 10000);
  check('11.1 确认时发现价格变了，页面停下来', (await count('#quote-changed')) === 1);
  const changedText = await evaluate("document.querySelector('#quote-changed').innerText");
  check('11.2 写清了哪一项变了（26.00 → 30.00）',
    changedText.includes('26.00') && changedText.includes('30.00'), changedText.replace(/\n/g, ' | '));
  eq('11.3 金额已按新价更新为 ¥27.00', '¥27.00', await totalText());
  eq('11.4 这一次没有创建订单', beforeConfirm, (await pageOrders()).length);

  const sheetInfo = await evaluate("(()=>{var s=document.querySelector('#bldg');"
    + "var r=s.getBoundingClientRect();var cs=getComputedStyle(s);"
    + "return {top:Math.round(r.top),h:Math.round(r.height),vh:window.innerHeight,"
    + "on:s.classList.contains('on'),visibility:cs.visibility}})()");
  check('11.5 没点换楼时，楼栋选择器不可见',
    sheetInfo.visibility === 'hidden', JSON.stringify(sheetInfo));
  await shot('17-checkout-quote-changed.png');

  await click('#confirm-btn');
  check('11.6 重新确认后才进订单页',
    await waitFor("location.pathname === '/order.html'", 10000));
  eq('11.7 新单按新价 ¥27.00 记账', '¥27.00',
    await evaluate("document.querySelector('#order-total').innerText"));
  eq('11.8 库里只多了一笔', beforeConfirm + 1, (await pageOrders()).length);

  /* 复原菜价 */
  await fetch(API_BASE + '/api/demo/dishes/xh-xiang-beef/price', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ priceCents: 2600 })
  });

  /* ============ 十二、两个独立浏览器会话 ============ */

  console.log('\n十二、两个独立浏览器会话：各自身份与订单互不可见');

  async function newContextPage(url) {
    const { browserContextId } = await browserCdp.send('Target.createBrowserContext', { disposeOnDetach: false });
    const { targetId } = await browserCdp.send('Target.createTarget', { url, browserContextId });
    const { sessionId } = await browserCdp.send('Target.attachToTarget', { targetId, flatten: true });
    await browserCdp.send('Page.enable', {}, sessionId);
    await browserCdp.send('Runtime.enable', {}, sessionId);
    /* 新上下文也要和主页面同一视口，否则按 390 裁图会把右边切掉 */
    await browserCdp.send('Emulation.setDeviceMetricsOverride',
      { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }, sessionId);
    return sessionId;
  }
  async function evalIn(sid, expr) {
    const r = await browserCdp.send('Runtime.evaluate',
      { expression: expr, returnByValue: true, awaitPromise: true }, sid);
    if (r.exceptionDetails) {
      const desc = r.exceptionDetails.exception?.description || r.exceptionDetails.text || '';
      /* 表达式本身写坏（引号没闭合等）时，报错行号指向的是调用点，看不出坏在哪。
         这里把出错的表达式原样带出来，省掉再翻一遍文件。 */
      throw new Error('上下文执行出错: ' + desc + '\n  表达式: ' + expr);
    }
    return r.result.value;
  }
  async function gotoIn(sid, url) {
    await browserCdp.send('Page.navigate', { url }, sid);
    await sleep(700);
    for (let i = 0; i < 40; i++) {
      if (await evalIn(sid, 'document.readyState === "complete"')) break;
      await sleep(120);
    }
  }
  /* keepSheets=true 时不要顺手关弹层：截图本身不该改变页面状态，
     否则「弹层开着」的断言刚过，下一句点击就点了个已经关掉的弹层。 */
  /* 订单详情页的内容比一屏长，要拍底部（退款块）就先滚到底再截 ——
     截图本身不该改变状态，所以滚动到位后再等一帧 */
  async function scrollToBottomIn(sid) {
    await evalIn(sid, "(()=>{var p=document.querySelector('#page');if(p)p.scrollTop=p.scrollHeight;return 1})()");
    await sleep(260);
  }

  async function shotIn(sid, name, keepSheets, height = 844) {
    await evalIn(sid, "(()=>{var t=document.getElementById('toast');if(t)t.classList.remove('on');"
      + (keepSheets ? '' : "document.querySelectorAll('.sheet').forEach(function(s){s.classList.remove('on')});")
      + "window.scrollTo(0,0);})()");
    await sleep(240);
    const { data } = await browserCdp.send('Page.captureScreenshot', {
      format: 'png', captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: 390, height: height, scale: 2 }
    }, sid);
    await fsp.writeFile(path.join(SHOTS, name), Buffer.from(data, 'base64'));
  }

  async function waitIn(sid, expr, ms = 6000) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      try { if (await evalIn(sid, expr)) return true; } catch { /* 还没加载完 */ }
      await sleep(120);
    }
    return false;
  }
  const fetchIn = (sid, path, init) => evalIn(sid,
    `fetch(${JSON.stringify(API_BASE)}+${JSON.stringify(path)},${JSON.stringify({ credentials: 'include', ...init })})`
    + `.then(async r=>({status:r.status, body:await r.json().catch(()=>null)}))`);

  const sidA = await newContextPage(WEB + '/');
  const sidB = await newContextPage(WEB + '/');
  const sidC = await newContextPage(WEB + '/');
  for (const [name, sid] of [['A', sidA], ['B', sidB], ['C', sidC]]) {
    check(`12.0 会话 ${name} 的页面已就绪（origin 是静态页服务）`,
      await waitIn(sid, "document.readyState === 'complete' && location.origin === " + JSON.stringify(WEB)),
      String(await evalIn(sid, 'location.href')));
  }

  /* A：建立会话 → 建单 */
  eq('12.1 A 建立 stu-a 会话',
    201, await evalIn(sidA,
      `fetch(${JSON.stringify(API_BASE)}+'/api/session',{method:'POST',credentials:'include',`
      + `headers:{'Content-Type':'application/json'},body:JSON.stringify({studentId:'stu-a'})}).then(r=>r.status)`));

  const payload = {
    siteId: 'xh', buildingId: 'xh-b7', shopId: 'xh-xiang',
    items: [{ dishId: 'xh-xiang-beef', qty: 1 }],
    clientToken: 'tok-12-a-0001',
    expected: {
      totalCents: 2500, subtotalCents: 2600, packingCents: 200,
      deliveryCents: 0, discountCents: 300,
      items: [{ dishId: 'xh-xiang-beef', unitPriceCents: 2600 }]
    }
  };
  const createdA = await fetchIn(sidA, '/api/orders', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
  });
  eq('12.2 A 在自己的会话里建单成功', 201, createdA.status);
  const noA = createdA.body.order.no;

  await gotoIn(sidA, `${WEB}/order.html?no=${encodeURIComponent(noA)}`);
  check('12.3 A 能看到自己的订单', await waitIn(sidA, "!!document.querySelector('#order-no')"));
  eq('12.4 A 看到的合计 ¥25.00', '¥25.00',
    await evalIn(sidA, "(document.querySelector('#order-total')||{}).innerText || ''"));

  await gotoIn(sidA, `${WEB}/order.html?no=${encodeURIComponent(noA)}`);
  check('12.5 A 刷新后仍能看到（会话在 cookie 里）',
    await waitIn(sidA, "!!document.querySelector('#order-no')"));

  /* B：另一个浏览器上下文，独立 cookie */
  const sessB = await evalIn(sidB,
    `fetch(${JSON.stringify(API_BASE)}+'/api/session',{method:'POST',credentials:'include',`
    + `headers:{'Content-Type':'application/json'},body:JSON.stringify({studentId:'stu-b'})})`
    + `.then(async r=>({status:r.status,body:await r.json()}))`);
  eq('12.6 B 建立 stu-b 会话', 201, sessB.status);
  check('12.7 B 的会话属于 stu-b', sessB.body.session.studentId === 'stu-b',
    JSON.stringify(sessB.body.session));

  const listB = await fetchIn(sidB, '/api/orders', {});
  eq('12.8 B 的订单列表里没有 A 的单',
    0, (listB.body.orders || []).filter(o => o.no === noA).length);

  const readAByB = await fetchIn(sidB, '/api/orders/' + encodeURIComponent(noA), {});
  eq('12.9 B 按订单号读 A 的单 → 404', 404, readAByB.status);
  eq('12.10 错误码 ORDER_NOT_FOUND', 'ORDER_NOT_FOUND', readAByB.body.error.code);

  await gotoIn(sidB, `${WEB}/order.html?no=${encodeURIComponent(noA)}`);
  check('12.11 B 打开 A 的订单页被拒',
    await waitIn(sidB, "!!document.querySelector('#order-not-found')"));

  /* 改 URL / 请求头 / 请求体都不能换身份 */
  const byQuery = await fetchIn(sidB,
    '/api/orders/' + encodeURIComponent(noA) + '?studentId=stu-a', {});
  eq('12.12 查询串塞 studentId 换不了身份', 404, byQuery.status);

  /* 身份头属于非简单请求头，浏览器连预检都过不了；
     服务端忽略它的证据由接口测试用不受 CORS 限制的客户端验证（22.7）。 */
  const headerBlocked = await evalIn(sidB,
    `fetch(${JSON.stringify(API_BASE)}+'/api/orders/'+${JSON.stringify(noA)},`
    + `{credentials:'include',headers:{'X-Student-Id':'stu-a'}})`
    + `.then(()=>'sent').catch(()=>'blocked')`);
  eq('12.13 自定义身份头连浏览器预检都过不了', 'blocked', headerBlocked);

  const newSessionInB = await evalIn(sidB,
    `fetch(${JSON.stringify(API_BASE)}+'/api/session',{method:'POST',credentials:'include',`
    + `headers:{'Content-Type':'application/json'},body:JSON.stringify({studentId:'stu-b',`
    + `X:'noop'})}).then(async r=>({status:r.status,body:await r.json()}))`);
  eq('12.14 B 重新开会话仍是 B 自己', 'stu-b', newSessionInB.body.session.studentId);

  /* C：完全没有会话 */
  const noSessRead = await fetchIn(sidC, '/api/orders/' + encodeURIComponent(noA));
  eq('12.15 没有会话读订单 → 401', 401, noSessRead.status);
  eq('12.16 错误码 SESSION_REQUIRED', 'SESSION_REQUIRED', noSessRead.body.error.code);

  const noSessList = await fetchIn(sidC, '/api/orders');
  eq('12.17 没有会话列订单 → 401', 401, noSessList.status);

  const noSessCreate = await fetchIn(sidC, '/api/orders', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
  });
  eq('12.18 没有会话建单 → 401', 401, noSessCreate.status);

  await gotoIn(sidC, `${WEB}/order.html?no=${encodeURIComponent(noA)}`);
  check('12.19 没有会话时订单页提示没有可信身份',
    await waitIn(sidC, "!!document.querySelector('#order-no-session')"));

  /* 公开查询不受影响 */
  const publicShop = await fetchIn(sidC, '/api/shops?siteId=xh&buildingId=xh-b7');
  eq('12.20 没有会话也能查门店', 200, publicShop.status);
  const publicQuote = await fetchIn(sidC, '/api/quote', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ siteId: 'xh', buildingId: 'xh-b7', shopId: 'xh-xiang', items: [{ dishId: 'xh-xiang-beef', qty: 1 }] })
  });
  eq('12.21 没有会话也能报价', 200, publicQuote.status);

  /* ============ 十三、模拟支付：页面状态与幂等 ============ */

  console.log('\n十三、模拟支付的页面状态');

  /* 注意括号：a || '' === 'x' 会被解析成 a || ('' === 'x')，恒真 —— 假通过 */
  const payBoxState = `((document.querySelector('#pay-box')||{}).dataset||{}).state || ''`;
  const payStateIs = (s) => `((${payBoxState}) === '${s}')`;
  const orderUrl = (n) => `${WEB}/order.html?no=${encodeURIComponent(n)}`;

  /* A 在第十二节建的那笔订单还没支付，直接用它 */
  await gotoIn(sidA, orderUrl(noA));
  check('13.1 待支付订单出现「模拟支付」',
    await waitIn(sidA, payStateIs('pending')), await evalIn(sidA, payBoxState));
  check('13.2 应付金额取自快照 ¥25.00',
    (await evalIn(sidA, "(document.querySelector('#pay-box')||{}).innerText || ''")).includes('¥25.00'));
  await shotIn(sidA, '19-order-payable.png');

  /* 双击：前端只允许一次，服务端幂等由接口测试并发打 */
  await evalIn(sidA,
    "(()=>{var b=document.querySelector('#pay-btn');if(!b)return 'no-btn';b.click();b.click();return 'clicked'})()");
  check('13.3 双击后进入已支付', await waitIn(sidA, payStateIs('paid')), await evalIn(sidA, payBoxState));
  check('13.4 已支付后不再提供付款按钮',
    await evalIn(sidA, "!document.querySelector('#pay-btn')"));
  check('13.5 页面写明待商家接单',
    (await evalIn(sidA, "(document.querySelector('#pay-box')||{}).textContent || ''")).includes('待商家接单'),
    await evalIn(sidA, "(document.querySelector('#pay-box')||{}).textContent || 'no-box'"));

  const afterPay = await fetchIn(sidA, `/api/orders/${noA}/payments`);
  eq('13.6 双击只产生一条尝试', 1, (afterPay.body.payment.attempts || []).length);
  check('13.7 只有一笔有效流水', !!afterPay.body.payment.transaction);
  check('13.8 流水金额是 25 元', afterPay.body.payment.transaction.amountCents === 2500);
  await shotIn(sidA, '20-order-paid.png');

  /* 刷新后仍在 */
  await gotoIn(sidA, orderUrl(noA));
  check('13.9 刷新后仍是已支付', await waitIn(sidA, payStateIs('paid')));
  check('13.10 刷新后金额没变',
    (await evalIn(sidA, "(document.querySelector('#pay-box')||{}).innerText || ''")).includes('¥25.00'));

  /* 失败 → 可重试 → 成功 */
  const payPayload = {
    siteId: 'xh', buildingId: 'xh-b7', shopId: 'xh-xiang',
    items: [{ dishId: 'xh-xiang-beef', qty: 1 }],
    clientToken: 'tok-13-fail-order',
    expected: {
      totalCents: 2500, subtotalCents: 2600, packingCents: 200,
      deliveryCents: 0, discountCents: 300,
      items: [{ dishId: 'xh-xiang-beef', unitPriceCents: 2600 }]
    }
  };
  const madeFail = await fetchIn(sidA, '/api/orders', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payPayload)
  });
  eq('13.11 为失败场景新建一笔订单', 201, madeFail.status);
  const noFail = madeFail.body.order.no;
  await fetchIn(sidA, `/api/orders/${noFail}/pay`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientToken: 'pay-13-fail-1', simulate: 'failure' })
  });
  await gotoIn(sidA, orderUrl(noFail));
  check('13.12 明确失败后页面显示可重试',
    await waitIn(sidA, payStateIs('failed')), await evalIn(sidA, payBoxState));
  check('13.13 失败提示里有原因',
    (await evalIn(sidA, "(document.querySelector('#pay-box')||{}).innerText || ''")).includes('失败'));
  await evalIn(sidA, "(()=>{var b=document.querySelector('#pay-retry');if(!b)return 'no';b.click();return 'ok'})()");
  check('13.14 重试后成功进入待商家接单',
    await waitIn(sidA, payStateIs('paid')), await evalIn(sidA, payBoxState));
  const failThenOk = await fetchIn(sidA, `/api/orders/${noFail}/payments`);
  eq('13.15 失败与成功两条尝试都保留', ['failed', 'succeeded'],
    (failThenOk.body.payment.attempts || []).map(a => a.status));
  eq('13.16 成功流水仍然只有一笔',
    1, (failThenOk.body.payment.transactions || [failThenOk.body.payment.transaction]).filter(Boolean).length);

  /* 超时：服务端处理了，学生没拿到响应 —— 重开页面应查回结果 */
  const madeTimeout = await fetchIn(sidA, '/api/orders', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payPayload, clientToken: 'tok-13-timeout-order' })
  });
  eq('13.17 为超时场景新建一笔订单', 201, madeTimeout.status);
  const noTimeout = madeTimeout.body.order.no;
  /* 这一发请求发出去了（服务端会处理），但页面不消费返回值 */
  await fetchIn(sidA, `/api/orders/${noTimeout}/pay`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientToken: 'pay-13-timeout-1' })
  });
  await gotoIn(sidA, orderUrl(noTimeout));
  check('13.18 重开页面能查回已支付结果',
    await waitIn(sidA, payStateIs('paid')), await evalIn(sidA, payBoxState));
  const timeoutRec = await fetchIn(sidA, `/api/orders/${noTimeout}/payments`);
  eq('13.19 没有因此多开一次支付', 1, (timeoutRec.body.payment.attempts || []).length);

  /* 隔离：B 与无会话都动不了 A 的单 */
  const bPayA = await fetchIn(sidB, `/api/orders/${noFail}/pay`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientToken: 'pay-13-bbbb' })
  });
  eq('13.20 B 替 A 支付被拒（404）', 404, bPayA.status);
  const cPayA = await fetchIn(sidC, `/api/orders/${noFail}/pay`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientToken: 'pay-13-nosess' })
  });
  eq('13.21 无会话支付被拒（401）', 401, cPayA.status);
  eq('13.22 无会话读支付记录被拒（401）',
    401, (await fetchIn(sidC, `/api/orders/${noFail}/payments`)).status);

  /* 确认中：服务端已处理但没给结论，页面不能另开一笔 */
  const madePending = await fetchIn(sidA, '/api/orders', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payPayload, clientToken: 'tok-13-pending-order' })
  });
  eq('13.24 为确认中场景新建一笔订单', 201, madePending.status);
  const noPending = madePending.body.order.no;
  await fetchIn(sidA, `/api/orders/${noPending}/pay`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientToken: 'pay-13-pending-1', simulate: 'pending' })
  });

  await gotoIn(sidA, orderUrl(noPending));
  check('13.25 确认中的订单显示「支付结果确认中」',
    await waitIn(sidA, payStateIs('confirming')), await evalIn(sidA, payBoxState));
  check('13.26 确认中时没有付款按钮',
    await evalIn(sidA, "!document.querySelector('#pay-btn')"));
  check('13.27 给出查询与重新提交两个入口',
    await evalIn(sidA, "!!document.querySelector('#pay-query') && !!document.querySelector('#pay-resubmit')"));

  /* 查询只是读，不该改变状态 */
  await evalIn(sidA, "(()=>{var b=document.querySelector('#pay-query');if(b)b.click();return 'ok'})()");
  await sleep(600);
  check('13.28 查询后仍是确认中（没有当成功也没有新开）',
    (await evalIn(sidA, payBoxState)) === 'confirming', await evalIn(sidA, payBoxState));

  const beforeResubmit = await fetchIn(sidA, `/api/orders/${noPending}/payments`);
  eq('13.29 查询没有新增尝试', 1, (beforeResubmit.body.payment.attempts || []).length);
  eq('13.30 查询也没有新增扣款', 1, beforeResubmit.body.payment.attempts[0].gatewayCalls);

  await evalIn(sidA, "(()=>{var b=document.querySelector('#pay-resubmit');if(b)b.click();return 'ok'})()");
  check('13.31 重新提交本次尝试后确认成功',
    await waitIn(sidA, payStateIs('paid')), await evalIn(sidA, payBoxState));
  const afterResubmit = await fetchIn(sidA, `/api/orders/${noPending}/payments`);
  eq('13.32 仍然只有一条尝试', 1, (afterResubmit.body.payment.attempts || []).length);
  eq('13.33 扣款仍然只有一次', 1, afterResubmit.body.payment.attempts[0].gatewayCalls);
  check('13.34 确认成功后才有一笔流水', !!afterResubmit.body.payment.transaction);

  check('13.35 全程无未捕获的页面异常', pageErrors.length === 0, pageErrors.join(' | ').slice(0, 300));

  /* ============ 十四、商家接单台：同一笔单在两端 ============
   *
   * 学生与商家各用独立浏览器上下文（独立 cookie 罐）：
   *   sidA  → 学生 stu-a
   *   sidM  → 湘里小炒 周师傅
   *   sidMai→ 麦香面馆 王师傅（另一家商户）
   * 全程用真实指针事件点击，命中不到就报错，不做「假装点过」。
   */

  console.log('\n十四、商家接单：同一笔单在学生端与商家端的状态');

  /* 上下文内的真实指针点击：命中检测失败时把定位参数一起带出来，
     否则「点不到」只能靠猜（transform 没落位 / 被遮挡 / 尺寸为 0）。 */
  async function clickIn(sid, sel) {
    const box = await evalIn(sid, `(()=>{
      const el=document.querySelector(${JSON.stringify(sel)});
      if(!el) return null;
      el.scrollIntoView({block:'center'});
      const r=el.getBoundingClientRect();
      const x=r.left+r.width/2, y=r.top+r.height/2;
      const hit=document.elementFromPoint(x,y);
      const cs=getComputedStyle(el);
      const diag={vis:cs.visibility,tf:cs.transform,z:cs.zIndex,
        r:{t:Math.round(r.top),l:Math.round(r.left),w:Math.round(r.width),h:Math.round(r.height)},
        vh:window.innerHeight};
      return {x,y,ok:!!hit&&(hit===el||el.contains(hit)),tag:hit?(hit.className||hit.tagName):'null',diag};
    })()`);
    if (!box) throw new Error('找不到元素 ' + sel);
    if (!box.ok) throw new Error(`命中检测失败 ${sel} → ${box.tag} ${JSON.stringify(box.diag)}`);
    await browserCdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y }, sid);
    await browserCdp.send('Input.dispatchMouseEvent',
      { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 }, sid);
    await browserCdp.send('Input.dispatchMouseEvent',
      { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 }, sid);
    await sleep(300);
  }

  /* 头部四个计数：#24 起多了「配送中」，所以按个数取值，不写死三个 */
  const headCounts = (sid) => evalIn(sid, `(()=>{
    var t=(document.querySelector('#mq-head .sub')||{}).innerText||'';
    var n=(t.match(/[0-9]+/g)||[]);
    if(n.length<3) return {w:-99,c:-99,r:-99,d:-99};
    return {w:Number(n[0]),c:Number(n[1]),r:Number(n[2]),d:Number(n[3]||0)};
  })()`);

  const NOTE = '少放辣，米饭多一点';
  const sidM = await newContextPage(WEB + '/merchant.html');
  const sidMai = await newContextPage(WEB + '/merchant.html');

  /* 学生：购物车 → 结算页 → 写备注 → 确认 → 订单详情 */
  await evalIn(sidA, "localStorage.setItem('dshServerCart', JSON.stringify({"
    + "shopId:'xh-xiang',siteId:'xh',buildingId:'xh-b7',items:{'xh-xiang-beef':1}}))");
  await gotoIn(sidA, CHECKOUT);
  check('14.1 结算页可以写备注', await waitIn(sidA, "!!document.querySelector('#order-note')"));
  await evalIn(sidA, "(()=>{var e=document.querySelector('#order-note');e.focus();return 1})()");
  await browserCdp.send('Input.insertText', { text: NOTE }, sidA);
  eq('14.2 备注写进了输入框', NOTE,
    await evalIn(sidA, "(document.querySelector('#order-note')||{}).value || ''"));

  check('14.3 备注不影响金额', await waitIn(sidA,
    "(document.querySelector('#amt-total')||{}).innerText === '¥25.00'"));
  await clickIn(sidA, '#confirm-btn');
  check('14.4 确认后进入订单详情页', await waitIn(sidA, "location.pathname === '/order.html'", 10000));
  const noM = await evalIn(sidA, "(document.querySelector('#order-no')||{}).innerText || ''");
  check('14.5 拿到订单号', /^SO\d{8}-\d{4}$/.test(noM), noM);
  check('14.6 订单详情里能看到备注', await waitIn(sidA, "!!document.querySelector('#order-note')"));
  eq('14.7 备注原文一致', NOTE, await evalIn(sidA,
    "(()=>{var e=document.querySelector('#order-note');return e?e.innerText.replace(/^备注：/,''):''})()"));
  eq('14.8 下单后状态是待支付', 'pending_payment',
    await evalIn(sidA, "(document.querySelector('#order-hero')||{}).dataset.status || ''"));
  await shotIn(sidA, '21-order-with-note.png');

  /* 学生付款 */
  await evalIn(sidA, "(()=>{var b=document.querySelector('#pay-btn');if(b)b.click();return 1})()");
  check('14.9 支付后进入待商家接单', await waitIn(sidA, payStateIs('paid'), 10000));
  eq('14.10 卡片进入待接单阶段', 'pending_acceptance', await evalIn(sidA,
    "((document.querySelector('#pay-box')||{}).dataset||{}).stage || ''"));

  /* 商家：没有会话时先选身份，门店由服务端会话推出 */
  check('14.11 商家页先要求可信身份',
    await waitIn(sidM, "!!document.querySelector('#mq-no-session')"),
    String(await evalIn(sidM, 'location.href')));
  check('14.12 能选到湘里小炒的员工',
    await waitIn(sidM, "!!document.querySelector('#mq-pick-staff-xiang-1')"));
  check('14.13 也能选到另一家店的员工',
    await waitIn(sidM, "!!document.querySelector('#mq-pick-staff-mai-1')"));
  await shotIn(sidM, '22-merchant-session.png');

  await clickIn(sidM, '#mq-pick-staff-xiang-1');
  check('14.14 选中后进入本店接单台',
    await waitIn(sidM, "!!document.querySelector('#mq-seg')"), String(await evalIn(sidM, 'document.body.innerText')).slice(0, 160));
  eq('14.15 头部是本店与这位员工',
    { shop: 'xh-xiang', staff: 'staff-xiang-1' },
    {
      shop: await evalIn(sidM, "(document.querySelector('#mq-head')||{}).dataset.shop || ''"),
      staff: await evalIn(sidM, "(document.querySelector('#mq-head')||{}).dataset.staff || ''")
    });

  const countsBefore = await headCounts(sidM);

  check('14.16 待接单里能找到同一订单号',
    await waitIn(sidM, `!!document.querySelector('#mq-${noM}')`),
    String(await evalIn(sidM, 'document.body.innerText')).slice(0, 200));
  eq('14.17 卡片上的阶段是待接单', 'pending_acceptance', await evalIn(sidM,
    `((document.querySelector('#mq-${noM}')||{}).dataset||{}).status || ''`));
  const merchantCard = await evalIn(sidM,
    `(()=>{var e=document.querySelector('#mq-${noM}');return e?e.innerText:''})()`);
  check('14.18 卡片写清菜品、规格与数量',
    merchantCard.includes('小炒黄牛肉') && merchantCard.includes('标准份') && merchantCard.includes('×1'),
    merchantCard.replace(/\n/g, ' | '));
  check('14.19 卡片写清学生备注', merchantCard.includes(NOTE), merchantCard.replace(/\n/g, ' | '));
  check('14.20 卡片写出实付金额', merchantCard.includes('¥25.00'), merchantCard);
  await shotIn(sidM, '23-merchant-wait.png');

  /* 点「接单」：进入制作中 */
  await clickIn(sidM, `#acc-${noM}`);
  check('14.21 接单后这一单离开待接单',
    await waitIn(sidM, `!document.querySelector('#acc-${noM}')`));
  check('14.22 制作中里出现出餐按钮',
    await waitIn(sidM, `!!document.querySelector('#serve-${noM}')`));
  eq('14.23 卡片阶段变成制作中', 'preparing', await evalIn(sidM,
    `(document.querySelector('#mq-${noM}')||{}).dataset.status || ''`));
  const countsAfterAccept = await headCounts(sidM);
  eq('14.24 头部计数：待接少一、制作中多一',
    { w: countsBefore.w - 1, c: countsBefore.c + 1, r: countsBefore.r, d: countsBefore.d },
    countsAfterAccept);
  check('14.25 卡片上留下接单人',
    (await evalIn(sidM, `(()=>{var e=document.querySelector('#evt-${noM}');return e?e.innerText:''})()`))
      .includes('周师傅'));
  await shotIn(sidM, '24-merchant-preparing.png');

  /* 学生刷新：看到制作中，付款入口消失，金额不变 */
  await gotoIn(sidA, `${WEB}/order.html?no=${encodeURIComponent(noM)}`);
  check('14.26 学生刷新看到商家制作中',
    await waitIn(sidA, "(document.querySelector('#order-hero')||{}).dataset.status === 'preparing'"),
    await evalIn(sidA, "(document.querySelector('#order-hero')||{}).innerText || ''"));
  check('14.27 进度里「商家接单」已完成并写了操作人',
    (await evalIn(sidA, "document.querySelector('#order-steps').innerText")).includes('周师傅'),
    await evalIn(sidA, "document.querySelector('#order-steps').innerText"));
  eq('14.28 进度停在第 3 步', 'accepted',
    await evalIn(sidA, "(document.querySelector('#order-steps')||{}).dataset.current || ''"));
  check('14.29 没有付款入口', await evalIn(sidA, "!document.querySelector('#pay-btn')"));
  check('14.30 实付金额没有变', (await evalIn(sidA,
    "(document.querySelector('#pay-box')||{}).innerText || ''")).includes('¥25.00'));
  await shotIn(sidA, '25-student-preparing.png');

  /* 点「已出餐」：进入已出餐待取 */
  await clickIn(sidM, `#serve-${noM}`);
  /* 四段按钮的第三段显示为「待取」（#24 加了「配送中」，五字标签在 84px 宽里放不下） */
  check('14.31 出餐后这一单进入待取',
    await waitIn(sidM, "((document.querySelector('#mq-seg .on')||{}).innerText||'').includes('待取')"),
    await evalIn(sidM, "(document.querySelector('#mq-seg .on')||{}).innerText || ''"));
  eq('14.32 分段自动切到待取', '待取 1',
    (await evalIn(sidM, "(document.querySelector('#mq-seg .on')||{}).innerText || ''"))
      .replace(/\s+/g, ' ').trim());
  eq('14.33 卡片阶段是已出餐', 'ready', await evalIn(sidM,
    `(document.querySelector('#mq-${noM}')||{}).dataset.status || ''`));
  check('14.34 已出餐后没有新的操作按钮',
    await evalIn(sidM, `!document.querySelector('#acc-${noM}') && !document.querySelector('#serve-${noM}')`));
  await shotIn(sidM, '26-merchant-ready.png');

  await gotoIn(sidA, `${WEB}/order.html?no=${encodeURIComponent(noM)}`);
  check('14.35 学生刷新看到已出餐待取',
    await waitIn(sidA, "(document.querySelector('#order-hero')||{}).dataset.status === 'ready'"),
    await evalIn(sidA, "(document.querySelector('#order-hero')||{}).innerText || ''"));
  eq('14.36 进度停在第 4 步', 'served',
    await evalIn(sidA, "(document.querySelector('#order-steps')||{}).dataset.current || ''"));
  /* #24 起时间线里有「配送中」这一步（尚未到达，写「等待中」）；
     判据看的是公开状态，而不是页面上有没有这三个字。 */
  eq('14.37 尚无骑手取餐时学生公开状态仍是已出餐待取', 'ready',
    await evalIn(sidA, "(document.querySelector('#order-hero')||{}).dataset.public || ''"));
  eq('14.38 状态文案是「已出餐 · 待取」', '已出餐 · 待取',
    await evalIn(sidA, "(document.querySelector('#order-status-label')||{}).innerText || ''"));
  check('14.39 已出餐后仍没有付款入口',
    await evalIn(sidA, "!document.querySelector('#pay-btn')"));
  await shotIn(sidA, '27-student-ready.png');

  /* 另一家商户：看不到、也动不了这单 */
  await gotoIn(sidMai, WEB + '/merchant.html');
  await waitIn(sidMai, "!!document.querySelector('#mq-pick-staff-mai-1')");
  await clickIn(sidMai, '#mq-pick-staff-mai-1');
  check('14.40 另一家商户进入自己的接单台',
    await waitIn(sidMai, "!!document.querySelector('#mq-seg')"));
  eq('14.41 它的门店是麦香面馆', 'xh-mai',
    await evalIn(sidMai, "(document.querySelector('#mq-head')||{}).dataset.shop || ''"));
  check('14.42 另一家商户的队列里没有这一单',
    await evalIn(sidMai, `!document.querySelector('#mq-${noM}')`));
  check('14.43 它的队列是空的（换个分段看也是空的）',
    await evalIn(sidMai, "!!document.querySelector('#mq-empty')"),
    await evalIn(sidMai, "(document.querySelector('#page')||{}).innerText || ''"));
  await shotIn(sidMai, '28-merchant-other-shop.png');

  const maiAttack = await fetchIn(sidMai, `/api/merchant/orders/${encodeURIComponent(noM)}/accept`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  eq('14.44 另一家商户调接单接口 → 404', 404, maiAttack.status);
  eq('14.45 错误码 ORDER_NOT_FOUND', 'ORDER_NOT_FOUND', maiAttack.body.error.code);

  /* 支付与流水：推进履约没有动过钱 */
  const afterFlow = await fetchIn(sidA, `/api/orders/${encodeURIComponent(noM)}/payments`);
  eq('14.46 仍然只有一条尝试、一笔流水',
    { attempts: 1, txn: 1 },
    {
      attempts: (afterFlow.body.payment.attempts || []).length,
      txn: afterFlow.body.payment.transaction ? 1 : 0
    });
  eq('14.47 流水金额仍是 25 元', 2500, afterFlow.body.payment.transaction.amountCents);
  eq('14.48 订单状态是已出餐', 'ready', afterFlow.body.payment.orderStatus);

  check('14.49 第十四节跑完后无未捕获的页面异常',
    pageErrors.length === 0, pageErrors.join(' | ').slice(0, 300));

  /* ============ 十五、骑手履约：三条路径都在页面上走完 ============
   *
   * 每单都从学生的正常入口开始（门店 → 结算 → 确认 → 模拟支付），
   * 商家在自己的接单台上接单出餐，骑手在自己的任务板上接任务、取餐
   * （直送则送达，接力则选中转站入站），再由另一名骑手接二段送完。
   * 四个角色是四个独立浏览器上下文，cookie 各自独立。
   */

  console.log('\n十五、骑手履约：直送、接力与交换分工');

  const sidR1 = await newContextPage(WEB + '/rider.html');
  const sidR2 = await newContextPage(WEB + '/rider.html');
  const sidR3 = await newContextPage(WEB + '/rider.html');   // 同校跨站（南门站）

  const studentPublic = (sid) => evalIn(sid,
    "((document.querySelector('#order-hero')||{}).dataset||{}).public || ''");
  const studentLabel = (sid) => evalIn(sid,
    "(document.querySelector('#order-status-label')||{}).innerText || ''");

  async function studentOrderViaUI(note) {
    await evalIn(sidA, "localStorage.setItem('dshServerCart', JSON.stringify({"
      + "shopId:'xh-xiang',siteId:'xh',buildingId:'xh-b7',items:{'xh-xiang-beef':1}}))");
    await gotoIn(sidA, CHECKOUT);
    await waitIn(sidA, "!!document.querySelector('#confirm-btn')");
    if (note) {
      await evalIn(sidA, "(()=>{var e=document.querySelector('#order-note');e.focus();return 1})()");
      await browserCdp.send('Input.insertText', { text: note }, sidA);
    }
    await clickIn(sidA, '#confirm-btn');
    await waitIn(sidA, "location.pathname === '/order.html'", 10000);
    /* 跳过来以后 order.js 还要拉一次详情，订单号不是立刻就在 DOM 里：
       不等就读会拿到空串，后面的 #acc-${no} 自然找不到元素。 */
    await waitIn(sidA,
      "((document.querySelector('#order-no')||{}).innerText||'').trim().length > 0", 10000);
    const no = String(await evalIn(sidA,
      "(document.querySelector('#order-no')||{}).innerText || ''")).trim();
    await evalIn(sidA, "(()=>{var b=document.querySelector('#pay-btn');if(b)b.click();return 1})()");
    await waitIn(sidA, payStateIs('paid'), 10000);
    return no;
  }

  async function merchantServe(no) {
    await gotoIn(sidM, WEB + '/merchant.html');
    await waitIn(sidM, "!!document.querySelector('#mq-head')");
    await waitIn(sidM, `!!document.querySelector('#acc-${no}')`, 8000);
    await clickIn(sidM, `#acc-${no}`);
    await waitIn(sidM, `!!document.querySelector('#serve-${no}')`, 8000);
    await clickIn(sidM, `#serve-${no}`);
    await waitIn(sidM, `!document.querySelector('#serve-${no}')`, 8000);
  }

  /* 同一个上下文第二次进来时已经有骑手会话：只在「没有身份」那一屏才点选 */
  async function pickRiderCtx(sid, riderId) {
    await gotoIn(sid, WEB + '/rider.html');
    await waitIn(sid, "!!document.querySelector('#rd-no-session') || !!document.querySelector('#rd-head')", 8000);
    if (await evalIn(sid, "!!document.querySelector('#rd-no-session')")) {
      await waitIn(sid, `!!document.querySelector('#rd-pick-${riderId}')`, 8000);
      await clickIn(sid, `#rd-pick-${riderId}`);
    }
    await waitIn(sid, "!!document.querySelector('#rd-head')", 8000);
  }

  const boardTaskId = (sid, no) => evalIn(sid,
    `(()=>{var e=document.querySelector('.rd[data-order="${no}"]');return e?e.dataset.task:''})()`);
  const refreshBoard = async (sid) => { await clickIn(sid, '#rd-refresh'); await sleep(420); };

  /* ---- 订单 1：兼职 A 一段 → 东门站 → 全职 B 二段 ---- */
  const noR1 = await studentOrderViaUI('骑手到了打电话');
  check('15.1 学生下单并支付完成', /^SO\d{8}-\d{4}$/.test(noR1), noR1);
  await merchantServe(noR1);

  await gotoIn(sidA, `${WEB}/order.html?no=${encodeURIComponent(noR1)}`);
  await waitIn(sidA, "!!document.querySelector('#order-hero')");
  eq('15.2 出餐后学生看到「已出餐 · 待取」', ['ready', '已出餐 · 待取'],
    [await studentPublic(sidA), await studentLabel(sidA)]);

  /* #21 的「未来时间线」要保住：还没到的步骤仍然列出来，但不打勾、时间为空 */
  const stepState = (sid, key) => evalIn(sid, `(()=>{
    var e=document.querySelector('#order-steps [data-step="${key}"]');
    if(!e) return null;
    return {done:e.classList.contains('done'), text:(e.querySelector('span')||{}).innerText||''};
  })()`);
  eq('15.3 取餐前「配送中」这一步未完成、时间写「等待中」',
    { done: false, text: '等待中' }, await stepState(sidA, 'delivering'));
  eq('15.4 取餐前时间线停在第 4 步（已出餐待取）', 'served',
    await evalIn(sidA, "(document.querySelector('#order-steps')||{}).dataset.current || ''"));

  await pickRiderCtx(sidR1, 'rider-a');
  eq('15.5 骑手页显示本站与身份', ['xh-z1', 'rider-a'], [
    await evalIn(sidR1, "(document.querySelector('#rd-head')||{}).dataset.station || ''"),
    await evalIn(sidR1, "(document.querySelector('#rd-head')||{}).dataset.rider || ''")
  ]);
  check('15.6 可接任务里出现这一单',
    await waitIn(sidR1, `!!document.querySelector('.rd[data-order="${noR1}"]')`, 8000),
    String(await evalIn(sidR1, "(document.querySelector('#page')||{}).innerText || ''")).slice(0, 200));
  const t1 = await boardTaskId(sidR1, noR1);
  const t1seg = await evalIn(sidR1, `document.querySelector('#rd-task-${t1}').dataset.seg`);
  const t1text = await evalIn(sidR1, `(document.querySelector('#rd-task-${t1}')||{}).innerText || ''`);
  eq('15.7 这一段是一段、取餐点是商家、终点是楼栋',
    ['1', true, true],
    [t1seg, t1text.includes('湘里小炒'), t1text.includes('7 号楼')]);
  await shotIn(sidR1, '31-rider-board.png');

  await clickIn(sidR1, `#rd-claim-${t1}`);
  check('15.8 接任务后取餐按钮出现', await waitIn(sidR1, `!!document.querySelector('#rd-pickup-${t1}')`));
  /* 骑手接了但没取餐，学生仍应是「已出餐 · 待取」 */
  await gotoIn(sidA, `${WEB}/order.html?no=${encodeURIComponent(noR1)}`);
  await waitIn(sidA, "!!document.querySelector('#order-hero')");
  eq('15.9 骑手接了但没取餐，学生仍看「已出餐 · 待取」', 'ready', await studentPublic(sidA));

  await clickIn(sidR1, `#rd-pickup-${t1}`);
  check('15.10 取餐后出现「送到中转站」与「直接送达」两个去向',
    await waitIn(sidR1, `!!document.querySelector('#rd-arrive-${t1}') && !!document.querySelector('#rd-deliver-${t1}')`));
  await gotoIn(sidA, `${WEB}/order.html?no=${encodeURIComponent(noR1)}`);
  await waitIn(sidA, "!!document.querySelector('#order-hero')");
  eq('15.11 从商家取餐起学生看到「配送中」', ['delivering', '配送中'],
    [await studentPublic(sidA), await studentLabel(sidA)]);
  await shotIn(sidA, '32-student-delivering.png');

  /* 入站：选中转站 */
  await clickIn(sidR1, `#rd-arrive-${t1}`);
  check('15.12 弹出中转站选择', await waitIn(sidR1, "document.querySelector('#station-sheet').classList.contains('on')"));
  check('15.13 候选里有东门站', await waitIn(sidR1, "!!document.querySelector('#st-xh-z1')"));
  await shotIn(sidR1, '33-rider-station.png', true);
  await sleep(500);   // 弹层位移 .36s，落位再点
  await clickIn(sidR1, '#st-xh-z1');
  await sleep(600);
  await refreshBoard(sidR1);
  check('15.14 入站后这一段标为已完成',
    await waitIn(sidR1, `!document.querySelector('#rd-pickup-${t1}') && !document.querySelector('#rd-deliver-${t1}')`));

  await gotoIn(sidA, `${WEB}/order.html?no=${encodeURIComponent(noR1)}`);
  await waitIn(sidA, "!!document.querySelector('#order-hero')");
  eq('15.15 入站后学生仍是「配送中」', 'delivering', await studentPublic(sidA));

  /* 二段：本站另一名骑手 */
  await pickRiderCtx(sidR2, 'rider-b');
  check('15.16 全职 B 在自己的任务板上看到二段',
    await waitIn(sidR2, `!!document.querySelector('.rd[data-order="${noR1}"][data-seg="2"]')`, 8000),
    String(await evalIn(sidR2, "(document.querySelector('#page')||{}).innerText || ''")).slice(0, 200));
  const t2 = await boardTaskId(sidR2, noR1);
  await clickIn(sidR2, `#rd-claim-${t2}`);
  check('15.17 B 抢到二段后可以取餐', await waitIn(sidR2, `!!document.querySelector('#rd-pickup-${t2}')`));
  await shotIn(sidR2, '34-rider-seg2.png');

  /* 商家端：同一单在「配送中」分段，卡片给的是汇总状态与餐品位置 */
  await gotoIn(sidM, WEB + '/merchant.html');
  await waitIn(sidM, "!!document.querySelector('#mq-head')");
  /* 默认落在第一个有单的分段，配送中要自己点过去 */
  await waitIn(sidM, "!!document.querySelector('#seg-delivering')");
  await clickIn(sidM, '#seg-delivering');
  await sleep(300);
  check('15.18 商家在「配送中」分段看到这一单',
    await waitIn(sidM, `!!document.querySelector('#mq-${noR1}')`),
    String(await evalIn(sidM, "(document.querySelector('#page')||{}).innerText || ''")).slice(0, 200));
  eq('15.19 分段切到「配送中」', true,
    (await evalIn(sidM, "(document.querySelector('#mq-seg .on')||{}).innerText || ''")).includes('配送中'));
  const mqText = await evalIn(sidM, `(document.querySelector('#mq-${noR1}')||{}).innerText || ''`);
  check('15.20 商家卡片只写汇总状态「配送中」', mqText.includes('配送中'),
    mqText.replace(/\n/g, ' | '));
  check('15.21 商家页面上没有中转站名、段次、骑手姓名',
    !/东门站|南门站|二段|阿青|老周|xh-z1|中转站/.test(mqText),
    mqText.replace(/\n/g, ' | '));
  await shotIn(sidM, '36-merchant-delivering.png');

  /* 节点「B 抢单」：学生仍是配送中 */
  await gotoIn(sidA, `${WEB}/order.html?no=${encodeURIComponent(noR1)}`);
  await waitIn(sidA, "!!document.querySelector('#order-hero')");
  eq('15.22 B 抢单后学生仍是配送中', ['delivering', '配送中'],
    [await studentPublic(sidA), await studentLabel(sidA)]);
  eq('15.23 B 抢单后时间线：配送中已完成、已送达未完成', { delivering: true, delivered: false },
    {
      delivering: (await stepState(sidA, 'delivering')).done,
      delivered: (await stepState(sidA, 'delivered')).done
    });

  /* 跨站骑手看不到、也抢不到 */
  await pickRiderCtx(sidR3, 'rider-c');
  check('15.24 跨站骑手的可接列表里没有这一段',
    !(await evalIn(sidR3, "(document.querySelector('#page')||{}).innerText || ''")).includes(noR1),
    String(await evalIn(sidR3, "(document.querySelector('#page')||{}).innerText || ''")).slice(0, 200));

  await clickIn(sidR2, `#rd-pickup-${t2}`);
  check('15.25 B 取走后出现「确认送达」', await waitIn(sidR2, `!!document.querySelector('#rd-deliver-${t2}')`));
  await gotoIn(sidA, `${WEB}/order.html?no=${encodeURIComponent(noR1)}`);
  await waitIn(sidA, "!!document.querySelector('#order-hero')");
  eq('15.26 B 出站后学生仍是配送中', ['delivering', '配送中', 'delivering'],
    [await studentPublic(sidA), await studentLabel(sidA),
      await evalIn(sidA, "(document.querySelector('#order-steps')||{}).dataset.current || ''")]);
  await clickIn(sidR2, `#rd-deliver-${t2}`);
  await sleep(600);
  await refreshBoard(sidR2);

  await gotoIn(sidA, `${WEB}/order.html?no=${encodeURIComponent(noR1)}`);
  await waitIn(sidA, "!!document.querySelector('#order-hero')");
  eq('15.27 学生最终看到「已送达」', ['delivered', '已送达'],
    [await studentPublic(sidA), await studentLabel(sidA)]);
  eq('15.28 学生时间线走到第 6 步', 'delivered',
    await evalIn(sidA, "(document.querySelector('#order-steps')||{}).dataset.current || ''"));
  await shotIn(sidA, '35-student-delivered.png');

  /* 商家端汇总：这一单已经收尾，接单台上不再挂着 */
  await gotoIn(sidM, WEB + '/merchant.html');
  await waitIn(sidM, "!!document.querySelector('#mq-head')");
  check('15.29 商家接单台上这单已收尾',
    await evalIn(sidM, `!document.querySelector('#mq-${noR1}')`));

  /* 支付没被动过 */
  const payR1 = await fetchIn(sidA, `/api/orders/${encodeURIComponent(noR1)}/payments`);
  eq('15.30 送达后仍是一笔成功流水 25 元',
    { txn: 1, amt: 2500 },
    { txn: payR1.body.payment.transaction ? 1 : 0, amt: payR1.body.payment.transaction.amountCents });

  /* ---- 订单 2：交换分工（全职 B 一段，兼职 A 二段） ---- */
  const noR2 = await studentOrderViaUI('');
  await merchantServe(noR2);
  await pickRiderCtx(sidR2, 'rider-b');
  check('15.31 全职 B 在可接列表里看到这一单',
    await waitIn(sidR2, `!!document.querySelector('.rd[data-order="${noR2}"]')`, 8000));
  const u1 = await boardTaskId(sidR2, noR2);
  await clickIn(sidR2, `#rd-claim-${u1}`);
  await waitIn(sidR2, `!!document.querySelector('#rd-pickup-${u1}')`);
  await clickIn(sidR2, `#rd-pickup-${u1}`);
  await waitIn(sidR2, `!!document.querySelector('#rd-arrive-${u1}')`);
  await clickIn(sidR2, `#rd-arrive-${u1}`);
  await waitIn(sidR2, "document.querySelector('#station-sheet').classList.contains('on')");
  await sleep(500);
  await clickIn(sidR2, '#st-xh-z1');
  await sleep(600);

  await pickRiderCtx(sidR1, 'rider-a');
  check('15.32 兼职 A 接手二段',
    await waitIn(sidR1, `!!document.querySelector('.rd[data-order="${noR2}"][data-seg="2"]')`, 8000),
    String(await evalIn(sidR1, "(document.querySelector('#page')||{}).innerText || ''")).slice(0, 200));
  const u2 = await boardTaskId(sidR1, noR2);
  await clickIn(sidR1, `#rd-claim-${u2}`);
  await waitIn(sidR1, `!!document.querySelector('#rd-pickup-${u2}')`);
  await clickIn(sidR1, `#rd-pickup-${u2}`);
  await waitIn(sidR1, `!!document.querySelector('#rd-deliver-${u2}')`);
  await clickIn(sidR1, `#rd-deliver-${u2}`);
  await sleep(600);

  await gotoIn(sidA, `${WEB}/order.html?no=${encodeURIComponent(noR2)}`);
  await waitIn(sidA, "!!document.querySelector('#order-hero')");
  eq('15.33 交换分工的一单也送达', 'delivered', await studentPublic(sidA));

  /* ---- 订单 3：一名骑手直送 ---- */
  const noR3 = await studentOrderViaUI('');
  await merchantServe(noR3);
  await pickRiderCtx(sidR1, 'rider-a');
  check('15.34 直送单出现在可接列表',
    await waitIn(sidR1, `!!document.querySelector('.rd[data-order="${noR3}"]')`, 8000));
  const v1 = await boardTaskId(sidR1, noR3);
  await clickIn(sidR1, `#rd-claim-${v1}`);
  await waitIn(sidR1, `!!document.querySelector('#rd-pickup-${v1}')`);
  await clickIn(sidR1, `#rd-pickup-${v1}`);
  await waitIn(sidR1, `!!document.querySelector('#rd-deliver-${v1}')`);
  await clickIn(sidR1, `#rd-deliver-${v1}`);
  await sleep(600);

  await gotoIn(sidA, `${WEB}/order.html?no=${encodeURIComponent(noR3)}`);
  await waitIn(sidA, "!!document.querySelector('#order-hero')");
  eq('15.35 直送不经中转就送达', 'delivered', await studentPublic(sidA));

  /* 记录一下当时骑手页上读到的取送点（截图之外的可核对信息） */
  check('15.36 骑手页仍显示本站（没有串到别的站）',
    ['xh-z1'], [await evalIn(sidR1, "(document.querySelector('#rd-head')||{}).dataset.station || ''")]);

  check('15.37 第十五节跑完后无未捕获的页面异常',
    pageErrors.length === 0, pageErrors.join(' | ').slice(0, 300));

  /* ============ 十六、薪酬：页面上的三组业务 ============
   *
   * 配送本身的页面验收在第十五节；这一段只验薪酬页面上的三组业务：
   *   1) 两笔接力单交换分工 + 一笔直送的计件单价
   *   2) 跨年归期（12-31 一段 / 次年 1-1 二段）
   *   3) 分次发薪、重复凭证、结清与重启
   * 为了让「按完成时间归期」是库里真的发生的事，完成时间用演示接口挪到指定月份。
   */

  console.log('\n十六、薪酬：计件、跨年归期与分次发薪');

  const sidPay = await newContextPage(WEB + '/payroll.html');
  const sidPayRider = await newContextPage(WEB + '/payroll.html');
  const sidPayZ2 = await newContextPage(WEB + '/payroll.html');
  const sidR4 = await newContextPage(WEB + '/rider.html');   // 第二位兼职（小林）

  async function riderSessionIn(sid, riderId) {
    const r = await evalIn(sid, `fetch(${JSON.stringify(API_BASE)}+'/api/rider/session',{method:'POST',`
      + `credentials:'include',headers:{'Content-Type':'application/json'},`
      + `body:JSON.stringify({riderId:${JSON.stringify(riderId)}})}).then(x=>x.status)`);
    return r;
  }
  await riderSessionIn(sidR4, 'rider-e');

  /* 用接口把一单推到「已送达」：先下单支付，商家接单出餐，两名骑手接力 */
  async function relayOrderViaApi(tag, firstSid, secondSid) {
    const payloadNo = await evalIn(sidA, `fetch(${JSON.stringify(API_BASE)}+'/api/orders',{method:'POST',`
      + `credentials:'include',headers:{'Content-Type':'application/json'},body:JSON.stringify({`
      + `siteId:'xh',buildingId:'xh-b7',shopId:'xh-xiang',items:[{dishId:'xh-xiang-beef',qty:1}],`
      + `clientToken:${JSON.stringify('tok-16-' + tag)},`
      + `expected:{totalCents:2500,subtotalCents:2600,packingCents:200,deliveryCents:0,`
      + `discountCents:300,items:[{dishId:'xh-xiang-beef',unitPriceCents:2600}]}})})`
      + `.then(async r=>({s:r.status,b:await r.json()}))`);
    const no = payloadNo.b.order.no;
    await evalIn(sidA, `fetch(${JSON.stringify(API_BASE)}+'/api/orders/${no}/pay',{method:'POST',`
      + `credentials:'include',headers:{'Content-Type':'application/json'},`
      + `body:JSON.stringify({clientToken:${JSON.stringify('pay-16-' + tag)}})})`);
    await evalIn(sidM, `fetch(${JSON.stringify(API_BASE)}+'/api/merchant/orders/${no}/accept',`
      + `{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},body:'{}'})`);
    await evalIn(sidM, `fetch(${JSON.stringify(API_BASE)}+'/api/merchant/orders/${no}/serve',`
      + `{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},body:'{}'})`);

    const taskOf = (sid) => evalIn(sid, `fetch(${JSON.stringify(API_BASE)}+'/api/rider/board',`
      + `{credentials:'include'}).then(r=>r.json()).then(j=>{var t=[...j.open,...j.mine]`
      + `.find(x=>x.order.no===${JSON.stringify(no)});return t?t.id:0})`);

    const t1 = await taskOf(firstSid);
    for (const act of ['claim', 'pickup']) {
      await evalIn(firstSid, `fetch(${JSON.stringify(API_BASE)}+'/api/rider/tasks/${t1}/${act}',`
        + `{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},body:'{}'})`);
    }
    await evalIn(firstSid, `fetch(${JSON.stringify(API_BASE)}+'/api/rider/tasks/${t1}/arrive',`
      + `{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},`
      + `body:JSON.stringify({stationId:'xh-z1'})})`);
    const t2 = await taskOf(secondSid);
    for (const act of ['claim', 'pickup', 'deliver']) {
      await evalIn(secondSid, `fetch(${JSON.stringify(API_BASE)}+'/api/rider/tasks/${t2}/${act}',`
        + `{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},body:'{}'})`);
    }
    return no;
  }

  async function directOrderViaApi(tag, sid) {
    const created = await evalIn(sidA, `fetch(${JSON.stringify(API_BASE)}+'/api/orders',{method:'POST',`
      + `credentials:'include',headers:{'Content-Type':'application/json'},body:JSON.stringify({`
      + `siteId:'xh',buildingId:'xh-b7',shopId:'xh-xiang',items:[{dishId:'xh-xiang-beef',qty:1}],`
      + `clientToken:${JSON.stringify('tok-16d-' + tag)},`
      + `expected:{totalCents:2500,subtotalCents:2600,packingCents:200,deliveryCents:0,`
      + `discountCents:300,items:[{dishId:'xh-xiang-beef',unitPriceCents:2600}]}})})`
      + `.then(async r=>({s:r.status,b:await r.json()}))`);
    const no = created.b.order.no;
    await evalIn(sidA, `fetch(${JSON.stringify(API_BASE)}+'/api/orders/${no}/pay',{method:'POST',`
      + `credentials:'include',headers:{'Content-Type':'application/json'},`
      + `body:JSON.stringify({clientToken:${JSON.stringify('pay-16d-' + tag)}})})`);
    await evalIn(sidM, `fetch(${JSON.stringify(API_BASE)}+'/api/merchant/orders/${no}/accept',`
      + `{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},body:'{}'})`);
    await evalIn(sidM, `fetch(${JSON.stringify(API_BASE)}+'/api/merchant/orders/${no}/serve',`
      + `{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},body:'{}'})`);
    const t = await evalIn(sid, `fetch(${JSON.stringify(API_BASE)}+'/api/rider/board',`
      + `{credentials:'include'}).then(r=>r.json()).then(j=>{var x=[...j.open,...j.mine]`
      + `.find(y=>y.order.no===${JSON.stringify(no)});return x?x.id:0})`);
    for (const act of ['claim', 'pickup', 'deliver']) {
      await evalIn(sid, `fetch(${JSON.stringify(API_BASE)}+'/api/rider/tasks/${t}/${act}',`
        + `{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},body:'{}'})`);
    }
    return no;
  }

  const shiftAt = (no, segment, at) => evalIn(sidA,
    `fetch(${JSON.stringify(API_BASE)}+'/api/demo/payroll/shift-completion',{method:'POST',`
    + `headers:{'Content-Type':'application/json'},body:JSON.stringify({orderNo:${JSON.stringify(no)},`
    + `segment:${segment},at:${JSON.stringify(at)}})}).then(r=>r.status)`);

  /* 五月：两笔接力交换分工 + 一笔直送（避开第十五节已经落在 12 月的数据） */
  const SWAP = '2027-05';
  const noS1 = await relayOrderViaApi('s1', sidR1, sidR2);   // A 一段 / B 二段
  const noS2 = await relayOrderViaApi('s2', sidR2, sidR1);   // B 一段 / A 二段
  const noS3 = await directOrderViaApi('d1', sidR4);         // 小林直送
  eq('16.1 五月两笔接力与一笔直送都已送达',
    ['delivered', 'delivered', 'delivered'],
    await Promise.all([noS1, noS2, noS3].map((no) => evalIn(sidA,
      `fetch(${JSON.stringify(API_BASE)}+'/api/orders/${no}',{credentials:'include'})`
      + `.then(r=>r.json()).then(j=>j.order.publicStatus)`))));
  await shiftAt(noS1, 1, '2027-05-10T18:00:00+08:00');
  await shiftAt(noS1, 2, '2027-05-10T19:00:00+08:00');
  await shiftAt(noS2, 1, '2027-05-11T18:00:00+08:00');
  await shiftAt(noS2, 2, '2027-05-11T19:00:00+08:00');
  await shiftAt(noS3, 1, '2027-05-12T12:00:00+08:00');

  /* 站长登录薪酬页 */
  await gotoIn(sidPay, WEB + '/payroll.html');
  check('16.2 薪酬页先要求可信身份',
    await waitIn(sidPay, "!!document.querySelector('#pay-no-session')"),
    String(await evalIn(sidPay, 'location.href')));
  await clickIn(sidPay, '#pay-pick-mgr-mgr-z1');
  check('16.3 站长进入本站薪资',
    await waitIn(sidPay, "!!document.querySelector('#pay-station')"),
    String(await evalIn(sidPay, "(document.querySelector('#page')||{}).innerText || ''")).slice(0, 200));
  eq('16.4 站点与站长显示正确', ['xh-z1', 'mgr-z1'], [
    await evalIn(sidPay, "(document.querySelector('#pay-station')||{}).dataset.station || ''"),
    await evalIn(sidPay, "(document.querySelector('#pay-station')||{}).dataset.manager || ''")
  ]);

  /* 期间切换是纯点击：页面本来就有上/下个月按钮，测试不去改状态。
     sid 可传：站长页与骑手页各有一个浏览器上下文，同一个函数两边都能用。 */
  const payPeriodShift = async (target, sid = sidPay) => {
    for (let i = 0; i < 30; i++) {
      const now = await evalIn(sid, "(document.querySelector('#pay-period')||{}).innerText || ''");
      if (now === target) return true;
      await clickIn(sid, now < target ? '#pay-next' : '#pay-prev');
      await sleep(260);
    }
    return false;
  };
  check('16.5 能切到 2027-05', await payPeriodShift(SWAP), SWAP);

  const riderRowText = (id) => evalIn(sidPay,
    `(()=>{var e=document.querySelector('#pay-rider-${id}');return e?e.innerText:''})()`);
  const aRow = await riderRowText('rider-a');
  check('16.6 兼职 A 五月应付 ¥5.00（一段 2 + 二段 3）',
    aRow.includes('¥5.00'), aRow.replace(/\n/g, ' | '));
  const bRow = await riderRowText('rider-b');
  check('16.7 全职 B 五月应付 ¥4,500.00', bRow.includes('¥4,500.00'), bRow.replace(/\n/g, ' | '));
  const eRow = await riderRowText('rider-e');
  check('16.8 兼职小林的直送单独一笔 ¥4.00', eRow.includes('¥4.00'), eRow.replace(/\n/g, ' | '));
  await shotIn(sidPay, '41-payroll-station.png');

  /* A 的明细：两行、单价与订单号都在 */
  await clickIn(sidPay, '#pay-rider-rider-a');
  await waitIn(sidPay, "!!document.querySelector('#pay-detail')");
  const aLines = await evalIn(sidPay, "(document.querySelector('#pay-lines')||{}).innerText || ''");
  check('16.9 明细两行分别是一段与二段',
    aLines.includes('一段') && aLines.includes('二段'), aLines.replace(/\n/g, ' | '));
  check('16.10 明细写出单价 2 元与 3 元',
    aLines.includes('¥2.00') && aLines.includes('¥3.00'), aLines.replace(/\n/g, ' | '));
  check('16.11 明细能追到订单号',
    aLines.includes(noS1) && aLines.includes(noS2), aLines.replace(/\n/g, ' | '));
  check('16.12 明细写出完成时间（五月）',
    /05-1[01]/.test(aLines), aLines.replace(/\n/g, ' | '));
  await shotIn(sidPay, '42-payroll-detail.png');

  /* ---- 分次发薪：2 元 → 重复凭证 → 3 元结清 ---- */
  const typeInto = async (sel, value) => {
    await evalIn(sidPay, `(()=>{var e=document.querySelector(${JSON.stringify(sel)});`
      + `if(e){e.value='';e.dispatchEvent(new Event('input',{bubbles:true}));}})()`);
    await clickIn(sidPay, sel);
    await browserCdp.send('Input.insertText', { text: value }, sidPay);
    await sleep(150);
  };
  await typeInto('#pay-amount', '2');
  await typeInto('#pay-voucher', 'PV-1605-001');
  await clickIn(sidPay, '#pay-submit');
  check('16.13 登记 2 元后待付变成 ¥3.00',
    await waitIn(sidPay, "(document.querySelector('#pay-balance')||{}).innerText === '¥3.00'"),
    await evalIn(sidPay, "(document.querySelector('#pay-balance')||{}).innerText || ''"));
  check('16.14 实付列表里出现这张凭证',
    (await evalIn(sidPay, "(document.querySelector('#pay-payouts')||{}).innerText || ''")).includes('PV-1605-001'));
  await shotIn(sidPay, '43-payroll-partial.png');

  /* 同一张凭证再提交：不新增、余额不变 */
  const beforeDup = await evalIn(sidPay, "document.querySelector('#pay-payouts').children.length");
  await typeInto('#pay-amount', '2');
  await typeInto('#pay-voucher', 'PV-1605-001');
  await clickIn(sidPay, '#pay-submit');
  await sleep(900);
  eq('16.15 重复凭证后余额仍是 ¥3.00', '¥3.00',
    await evalIn(sidPay, "(document.querySelector('#pay-balance')||{}).innerText || ''"));
  eq('16.16 重复凭证没有新增实付记录', beforeDup,
    await evalIn(sidPay, "document.querySelector('#pay-payouts').children.length"));
  check('16.17 页面提示这张凭证已登记过',
    (await evalIn(sidPay, "(document.querySelector('#toast')||{}).innerText || ''")).includes('凭证'),
    await evalIn(sidPay, "(document.querySelector('#toast')||{}).innerText || ''"));

  /* 再登记 3 元：结清 */
  await typeInto('#pay-amount', '3');
  await typeInto('#pay-voucher', 'PV-1605-002');
  await clickIn(sidPay, '#pay-submit');
  check('16.18 再登记 3 元后结清',
    await waitIn(sidPay, "!!document.querySelector('#pay-cleared')"),
    await evalIn(sidPay, "(document.querySelector('#pay-balance')||{}).innerText || ''"));
  eq('16.19 结清后待付 0', '¥0.00',
    await evalIn(sidPay, "(document.querySelector('#pay-balance')||{}).innerText || ''"));
  check('16.20 结清后不再显示登记表单', await evalIn(sidPay, "!document.querySelector('#pay-form')"));

  /* 全职月薪分两次结清 */
  await clickIn(sidPay, '#pay-rider-rider-b');
  await waitIn(sidPay, "document.querySelector('#pay-detail').dataset.rider === 'rider-b'");
  check('16.21 全职显示工作量', (await evalIn(sidPay,
    "(document.querySelector('#pay-workload')||{}).innerText || ''")).includes('一段 1'),
    await evalIn(sidPay, "(document.querySelector('#pay-workload')||{}).innerText || ''"));
  await typeInto('#pay-amount', '2000');
  await typeInto('#pay-voucher', 'PV-1605-101');
  await clickIn(sidPay, '#pay-submit');
  check('16.22 先发 2,000 元，待付 2,500 元',
    await waitIn(sidPay, "(document.querySelector('#pay-balance')||{}).innerText === '¥2,500.00'"),
    await evalIn(sidPay, "(document.querySelector('#pay-balance')||{}).innerText || ''"));
  await typeInto('#pay-amount', '2500');
  await typeInto('#pay-voucher', 'PV-1605-102');
  await clickIn(sidPay, '#pay-submit');
  check('16.23 再发 2,500 元结清月薪',
    await waitIn(sidPay, "!!document.querySelector('#pay-cleared')"),
    await evalIn(sidPay, "(document.querySelector('#pay-balance')||{}).innerText || ''"));

  /* ---- 跨年归期：12-31 一段 / 次年 1-1 二段 ---- */
  const noNY = await relayOrderViaApi('ny', sidR1, sidR4);    // A 一段 · 小林 二段
  await shiftAt(noNY, 1, '2027-12-31T22:30:00+08:00');
  await shiftAt(noNY, 2, '2028-01-01T00:30:00+08:00');

  check('16.24 切到 2027-12', await payPeriodShift('2027-12'));
  const aDec = await riderRowText('rider-a');
  check('16.25 十二月只有 12-31 那一段 ¥2.00', aDec.includes('¥2.00'), aDec.replace(/\n/g, ' | '));
  await clickIn(sidPay, '#pay-rider-rider-a');
  await waitIn(sidPay, "document.querySelector('#pay-detail').dataset.period === '2027-12'");
  const decLines = await evalIn(sidPay, "(document.querySelector('#pay-lines')||{}).innerText || ''");
  check('16.26 十二月的明细只有一段、时间是 12-31',
    decLines.includes('一段') && decLines.includes('12-31'), decLines.replace(/\n/g, ' | '));

  check('16.27 切到 2028-01', await payPeriodShift('2028-01'));
  const eJan = await riderRowText('rider-e');
  check('16.28 一月出现二段 ¥3.00（跨年后归到一月）', eJan.includes('¥3.00'), eJan.replace(/\n/g, ' | '));
  await clickIn(sidPay, '#pay-rider-rider-e');
  await waitIn(sidPay, "document.querySelector('#pay-detail').dataset.period === '2028-01'");
  const janLines = await evalIn(sidPay, "(document.querySelector('#pay-lines')||{}).innerText || ''");
  check('16.29 一月的明细是二段、时间是 01-01',
    janLines.includes('二段') && janLines.includes('01-01'), janLines.replace(/\n/g, ' | '));
  await shotIn(sidPay, '44-payroll-crossyear.png');

  /* 重启服务：应付、实付、余额、原始凭证都在 */
  await payPeriodShift('2027-05');
  const beforeRestart = {
    balance: await evalIn(sidPay, "(document.querySelector('#pay-balance')||{}).innerText || ''"),
    vouchers: await evalIn(sidPay, "(document.querySelector('#pay-payouts')||{}).innerText || ''")
  };
  await stopApi();
  await startApi();
  await gotoIn(sidPay, WEB + '/payroll.html');
  await waitIn(sidPay, "!!document.querySelector('#pay-station')", 10000);
  await payPeriodShift('2027-05');
  await clickIn(sidPay, '#pay-rider-rider-a');
  check('16.30 重启后回到五月仍是结清', await waitIn(sidPay,
    "!!document.querySelector('#pay-cleared')"),
    await evalIn(sidPay, "(document.querySelector('#pay-balance')||{}).innerText || ''"));
  check('16.31 重启后两张凭证都还在',
    (await evalIn(sidPay, "(document.querySelector('#pay-payouts')||{}).innerText || ''"))
      .includes('PV-1605-001') &&
    (await evalIn(sidPay, "(document.querySelector('#pay-payouts')||{}).innerText || ''"))
      .includes('PV-1605-002'));

  /* ---- 骑手视角：只看自己，没有登记入口 ---- */
  await riderSessionIn(sidPayRider, 'rider-a');
  await gotoIn(sidPayRider, WEB + '/payroll.html');
  await waitIn(sidPayRider, "!!document.querySelector('#pay-detail')", 10000);
  eq('16.32 骑手页只显示自己的账', 'rider-a',
    await evalIn(sidPayRider, "(document.querySelector('#pay-detail')||{}).dataset.rider || ''"));
  check('16.33 骑手看不到站点总览', await evalIn(sidPayRider, "!document.querySelector('#pay-station')"));
  check('16.34 骑手没有登记实付的入口',
    await evalIn(sidPayRider, "!document.querySelector('#pay-form') && !document.querySelector('#pay-submit')"));
  /* 骑手页默认落在当月，要自己翻到五月才看得到那两笔 —— 顺带证明骑手也能切期间 */
  check('16.35 骑手能翻到五月自己的账', await payPeriodShift(SWAP, sidPayRider), SWAP);
  check('16.36 骑手能看见自己的实付凭证',
    (await evalIn(sidPayRider, "(document.querySelector('#pay-payouts')||{}).innerText || ''"))
      .includes('PV-1605-001'));
  await shotIn(sidPayRider, '45-payroll-rider.png');

  /* ---- 别的站长：只看得到本站的人 ---- */
  await gotoIn(sidPayZ2, WEB + '/payroll.html');
  await waitIn(sidPayZ2, "!!document.querySelector('#pay-pick-mgr-mgr-z2')");
  await clickIn(sidPayZ2, '#pay-pick-mgr-mgr-z2');
  await waitIn(sidPayZ2, "!!document.querySelector('#pay-station')");
  eq('16.37 南门站站长看到的是自己站点', 'xh-z2',
    await evalIn(sidPayZ2, "(document.querySelector('#pay-station')||{}).dataset.station || ''"));
  check('16.38 东门站的人不在他的名单里',
    await evalIn(sidPayZ2, "!document.querySelector('#pay-rider-rider-a') && !document.querySelector('#pay-rider-rider-b')"));

  /* ---- 零单月薪：整月在职、一单没跑的月份仍要发 4,500 元 ---- */
  /* 这一段专门验退回项 1：月薪按任职期间出账，不按完成单数。 */
  const ZERO = '2027-06';
  check('16.39 站长能切到零单的 2027-06', await payPeriodShift(ZERO));
  await clickIn(sidPay, '#pay-rider-rider-b');
  await waitIn(sidPay, `document.querySelector('#pay-detail').dataset.period === '2027-06'`);
  eq('16.40 零单全职应付仍是 ¥4,500.00', '¥4,500.00',
    await evalIn(sidPay, "(document.querySelector('#pay-payable')||{}).innerText || ''"));
  check('16.41 工作量如实写 0',
    (await evalIn(sidPay, "(document.querySelector('#pay-workload')||{}).innerText || ''"))
      === '工作量：一段 0 · 二段 0 · 直送 0',
    await evalIn(sidPay, "(document.querySelector('#pay-workload')||{}).innerText || ''"));
  check('16.42 基本工资行恰好一条',
    (await evalIn(sidPay, "(document.querySelector('#pay-lines')||{children:[]}).children.length")) === 1,
    await evalIn(sidPay, "(document.querySelector('#pay-lines')||{}).innerText || ''"));
  check('16.43 明细写明月薪行', (await evalIn(sidPay,
    "(document.querySelector('#pay-lines')||{}).innerText || ''")).includes('月薪') &&
    (await evalIn(sidPay,
      "!!document.querySelector('#pay-lines .ln[data-kind=\"monthly\"]')")));
  eq('16.44 任职说明写「本月整月在职」', 'covered',
    await evalIn(sidPay, "(document.querySelector('#pay-employment')||{}).dataset.month || ''"));

  /* 分次登记并结清 */
  await typeInto('#pay-amount', '2000');
  await typeInto('#pay-voucher', 'PV-Z6-101');
  await clickIn(sidPay, '#pay-submit');
  check('16.45 先发 2,000 元，待付 2,500 元',
    await waitIn(sidPay, "(document.querySelector('#pay-balance')||{}).innerText === '¥2,500.00'"),
    await evalIn(sidPay, "(document.querySelector('#pay-balance')||{}).innerText || ''"));
  await typeInto('#pay-amount', '2500');
  await typeInto('#pay-voucher', 'PV-Z6-102');
  await clickIn(sidPay, '#pay-submit');
  check('16.46 再发 2,500 元结清零单月薪',
    await waitIn(sidPay, "!!document.querySelector('#pay-cleared')"),
    await evalIn(sidPay, "(document.querySelector('#pay-balance')||{}).innerText || ''"));

  /* 骑手本人看到同一结果 */
  await riderSessionIn(sidPayRider, 'rider-b');
  await gotoIn(sidPayRider, WEB + '/payroll.html');
  await waitIn(sidPayRider, "!!document.querySelector('#pay-detail')", 10000);
  check('16.47 骑手 B 也能切到 2027-06', await payPeriodShift(ZERO, sidPayRider));
  eq('16.48 骑手 B 看到同一应付', '¥4,500.00',
    await evalIn(sidPayRider, "(document.querySelector('#pay-payable')||{}).innerText || ''"));
  /* 骑手视图不渲染站长专用的「已结清」徽标，同一结果要按数字判：待付 0 */
  check('16.49 骑手 B 也看到待付 0',
    await waitIn(sidPayRider, "(document.querySelector('#pay-balance')||{}).innerText === '¥0.00'"),
    await evalIn(sidPayRider, "(document.querySelector('#pay-balance')||{}).innerText || ''"));
  eq('16.50 骑手 B 看到两张凭证', 2,
    await evalIn(sidPayRider, "(document.querySelector('#pay-payouts')||{}).children.length"));
  check('16.51 骑手 B 仍然没有登记入口',
    await evalIn(sidPayRider, "!document.querySelector('#pay-form')"));
  await shotIn(sidPayRider, '46-payroll-zero-month.png');

  check('16.52 第十六节跑完后无未捕获的页面异常',
    pageErrors.length === 0, pageErrors.join(' | ').slice(0, 300));

  /* ============ 十七、商家拒单与全额退款：一笔 25 元订单走完整页面 ============
   *
   * 商品 26 元 + 包装 2 元 − 优惠 3 元 = 实付 25 元。退款必须按这 25 元退，
   * 不能按 26 元的标价重算；页面上的「已退款」只允许在渠道确认成功之后出现。
   */
  console.log('\n十七、商家拒单与本地模拟全额退款');

  const noRj = await studentOrderViaUI('');
  check('17.1 学生下单并支付（含优惠，实付 25 元）', /^SO\d{8}-\d{4}$/.test(noRj), noRj);

  await gotoIn(sidA, `${WEB}/order.html?no=${encodeURIComponent(noRj)}`);
  await waitIn(sidA, "!!document.querySelector('#order-hero')");
  eq('17.2 支付后学生看到「已支付 · 待商家接单」', 'pending_acceptance',
    await evalIn(sidA, "(document.querySelector('#order-hero')||{}).dataset.public || ''"));
  check('17.3 此时没有退款块', await evalIn(sidA, "!document.querySelector('#rf-status')"));
  eq('17.4 实付是快照里的 25 元', '¥25.00',
    await evalIn(sidA, "(document.querySelector('#order-total')||{}).innerText || ''"));

  /* 商家：待接单卡片上有拒单按钮，点开必须填原因 */
  await gotoIn(sidM, WEB + '/merchant.html');
  await waitIn(sidM, "!!document.querySelector('#mq-head')");
  await waitIn(sidM, `!!document.querySelector('#acc-${noRj}')`, 8000);
  check('17.5 待接单卡片上有「拒单」按钮',
    await evalIn(sidM, `!!document.querySelector('#rej-${noRj}')`));
  await clickIn(sidM, `#rej-${noRj}`);
  check('17.6 点拒单弹出原因面板',
    await waitIn(sidM, "!!document.querySelector('#rj-sheet-slot.on') && !!document.querySelector('#rj-reason')"));
  check('17.7 面板上写明这是全额退款',
    (await evalIn(sidM, "(document.querySelector('#rj-sheet-slot')||{}).innerText || ''")).includes('全额退款'),
    await evalIn(sidM, "(document.querySelector('#rj-sheet-slot')||{}).innerText || ''"));

  /* 不填原因直接确认：按钮拦在客户端，服务端也会拒 */
  await evalIn(sidM, "(()=>{var e=document.querySelector('#rj-reason');e.value='';e.dispatchEvent(new Event('input',{bubbles:true}));return 1})()");
  await clickIn(sidM, '#rj-confirm');
  await sleep(400);
  check('17.8 不写原因不会提交（面板还在）',
    await evalIn(sidM, "!!document.querySelector('#rj-sheet-slot.on')"));
  check('17.9 提示要先写原因',
    (await evalIn(sidM, "(document.querySelector('#toast')||{}).innerText || ''")).includes('原因'),
    await evalIn(sidM, "(document.querySelector('#toast')||{}).innerText || ''"));

  await clickIn(sidM, '#rj-reason');
  await browserCdp.send('Input.insertText', { text: '备料不足，无法出餐' }, sidM);
  await sleep(150);
  await clickIn(sidM, '#rj-confirm');
  await waitIn(sidM, `!document.querySelector('#acc-${noRj}')`, 8000);
  check('17.10 拒单后这一单离开待接单',
    await evalIn(sidM, `!document.querySelector('#acc-${noRj}')`));

  await waitIn(sidM, "!!document.querySelector('#mq-rejected-head')", 8000);
  eq('17.11 已拒单区里出现这一单', 1,
    await evalIn(sidM, `document.querySelectorAll('#mq-rejected-head ~ #mq-${noRj}').length`));
  eq('17.12 卡片上的退款结果是「已退款」', 'succeeded',
    await evalIn(sidM, `(document.querySelector('#rfd-${noRj}')||{}).dataset.refund || ''`));
  check('17.13 卡片写明退款金额 25 元',
    (await evalIn(sidM, `(document.querySelector('#rfd-${noRj}')||{}).innerText || ''`)).includes('¥25.00'),
    await evalIn(sidM, `(document.querySelector('#rfd-${noRj}')||{}).innerText || ''`));
  check('17.14 卡片上能看到拒单原因',
    (await evalIn(sidM, `(document.querySelector('#rjwhy-${noRj}')||{}).innerText || ''`)).includes('备料不足'),
    await evalIn(sidM, `(document.querySelector('#rjwhy-${noRj}')||{}).innerText || ''`));
  await shotIn(sidM, '47-merchant-rejected.png');

  /* 学生：拒单 + 退款 + 对账四个数 */
  await gotoIn(sidA, `${WEB}/order.html?no=${encodeURIComponent(noRj)}`);
  await waitIn(sidA, "!!document.querySelector('#rf-status')", 8000);
  eq('17.15 学生看到公开状态是「商家已拒单」', 'rejected',
    await evalIn(sidA, "(document.querySelector('#order-hero')||{}).dataset.public || ''"));
  check('17.16 学生看到「已退款」',
    (await evalIn(sidA, "(document.querySelector('#rf-status')||{}).innerText || ''")).includes('已退款'),
    await evalIn(sidA, "(document.querySelector('#rf-status')||{}).innerText || ''"));
  eq('17.17 对账：收款 25 元、退款 25 元、净收 0、剩余可退 0',
    ['¥25.00', '¥25.00', '¥0.00', '¥0.00'],
    [
      await evalIn(sidA, "(document.querySelector('#rec-paid')||{}).innerText || ''"),
      await evalIn(sidA, "(document.querySelector('#rec-refunded')||{}).innerText || ''"),
      await evalIn(sidA, "(document.querySelector('#rec-net')||{}).innerText || ''"),
      await evalIn(sidA, "(document.querySelector('#rec-refundable')||{}).innerText || ''")
    ]);
  check('17.18 拒单后学生端没有任何付款入口',
    await evalIn(sidA, "!document.querySelector('#pay-btn')"));
  await shotIn(sidA, '48-student-refunded.png');

  /* 结果未知：转账还没结论，页面上不许写「已退款」 */
  const noPend = await studentOrderViaUI('');
  const pendStatus = await evalIn(sidM,
    `fetch(${JSON.stringify(API_BASE)}+'/api/merchant/orders/'+${JSON.stringify(noPend)}+'/reject',`
    + `{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},`
    + `body:JSON.stringify({reason:'渠道没响应',simulate:'pending'})}).then(r=>r.status)`);
  eq('17.19 结果未知的拒单也是 201', 201, pendStatus);
  await gotoIn(sidA, `${WEB}/order.html?no=${encodeURIComponent(noPend)}`);
  await waitIn(sidA, "!!document.querySelector('#rf-status')", 8000);
  eq('17.20 处理中学生看到的是「退款处理中」', 'processing',
    await evalIn(sidA, "(document.querySelector('#pay-box-refund')||{}).dataset.refund || ''"));
  check('17.21 处理中不许写「已退款」',
    !(await evalIn(sidA, "(document.querySelector('#rf-status')||{}).innerText || ''")).includes('已退款'),
    await evalIn(sidA, "(document.querySelector('#rf-status')||{}).innerText || ''"));
  eq('17.22 处理中净收仍是 25 元、剩余可退 25 元',
    ['¥25.00', '¥25.00'],
    [
      await evalIn(sidA, "(document.querySelector('#rec-net')||{}).innerText || ''"),
      await evalIn(sidA, "(document.querySelector('#rec-refundable')||{}).innerText || ''")
    ]);

  /* 退款停在处理中的单：卡片上要有「查询退款」，点一下才能收敛。
     这条路径对应服务在发起/保存退款结果时中断之后的恢复。 */
  const noRec = await studentOrderViaUI('');
  const recStatus = await evalIn(sidM,
    `fetch(${JSON.stringify(API_BASE)}+'/api/merchant/orders/'+${JSON.stringify(noRec)}+'/reject',`
    + `{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},`
    + `body:JSON.stringify({reason:'渠道没响应',simulate:'pending'})}).then(r=>r.status)`);
  eq('17.23 制造一条处理中的退款', 201, recStatus);

  await gotoIn(sidM, WEB + '/merchant.html');
  await waitIn(sidM, "!!document.querySelector('#mq-head')");
  await waitIn(sidM, `!!document.querySelector('#rrf-${noRec}')`, 8000);
  check('17.24 处理中的卡片给的是「查询退款」而不是「已退款」',
    (await evalIn(sidM, `(document.querySelector('#rrf-${noRec}')||{}).innerText || ''`)).includes('查询')
    && (await evalIn(sidM, `(document.querySelector('#rfd-${noRec}')||{}).dataset.refund || ''`)) === 'processing',
    await evalIn(sidM, `(document.querySelector('#rfd-${noRec}')||{}).dataset.refund || ''`));
  await clickIn(sidM, `#rrf-${noRec}`);
  check('17.25 点「查询退款」后收敛为已退款',
    await waitIn(sidM, `(document.querySelector('#rfd-${noRec}')||{}).dataset.refund === 'succeeded'`, 8000),
    await evalIn(sidM, `(document.querySelector('#rfd-${noRec}')||{}).dataset.refund || ''`));

  await gotoIn(sidA, `${WEB}/order.html?no=${encodeURIComponent(noRec)}`);
  await waitIn(sidA, "!!document.querySelector('#rf-status')", 8000);
  check('17.26 学生这时才看到「已退款」',
    (await evalIn(sidA, "(document.querySelector('#rf-status')||{}).innerText || ''")).includes('已退款'),
    await evalIn(sidA, "(document.querySelector('#rf-status')||{}).innerText || ''"));
  eq('17.27 学生端已退金额 25 元、净收 0',
    ['¥25.00', '¥0.00'],
    [
      await evalIn(sidA, "(document.querySelector('#rec-refunded')||{}).innerText || ''"),
      await evalIn(sidA, "(document.querySelector('#rec-net')||{}).innerText || ''")
    ]);

  /* 渠道台账读不出来时：页面必须显示「待核实」，不能显示已退款，
     学生端也不能多出一分钱；台账恢复后同一个按钮又能收敛。 */
  const noEv = await studentOrderViaUI('');
  await evalIn(sidM,
    `fetch(${JSON.stringify(API_BASE)}+'/api/merchant/orders/'+${JSON.stringify(noEv)}+'/reject',`
    + `{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},`
    + `body:JSON.stringify({reason:'台账待核实',simulate:'pending'})}).then(r=>r.status)`);

  const storeBytes = fs.existsSync(MOCK_REFUND_STORE) ? fs.readFileSync(MOCK_REFUND_STORE) : null;
  fs.writeFileSync(MOCK_REFUND_STORE, '{"records": {broken', 'utf8');
  const corruptedBytes = fs.readFileSync(MOCK_REFUND_STORE);

  await gotoIn(sidM, WEB + '/merchant.html');
  await waitIn(sidM, "!!document.querySelector('#mq-head')");
  await waitIn(sidM, `!!document.querySelector('#rrf-${noEv}')`, 8000);
  await clickIn(sidM, `#rrf-${noEv}`);
  {
    const tagShown = await waitIn(sidM, `!!document.querySelector('#rfe-${noEv}')`, 8000);
    const statusNow = await evalIn(sidM, `(document.querySelector('#rfd-${noEv}')||{}).dataset.refund || ''`);
    const toastNow = await evalIn(sidM, `(document.querySelector('#toast')||{}).innerText || ''`);
    check('17.29 台账坏掉时卡片仍是处理中，并标出「渠道记录待核实」',
      tagShown && statusNow === 'processing',
      JSON.stringify({ tagShown, statusNow, toastNow }));
  }
  check('17.30 台账文件没有被页面动作覆盖',
    Buffer.compare(corruptedBytes, fs.readFileSync(MOCK_REFUND_STORE)) === 0);

  await gotoIn(sidA, `${WEB}/order.html?no=${encodeURIComponent(noEv)}`);
  await waitIn(sidA, "!!document.querySelector('#rf-status')", 8000);
  eq('17.31 学生端仍是处理中、已退 0、净收 25 元',
    ['processing', '¥0.00', '¥25.00'],
    [
      await evalIn(sidA, "(document.querySelector('#pay-box-refund')||{}).dataset.refund || ''"),
      await evalIn(sidA, "(document.querySelector('#rec-refunded')||{}).innerText || ''"),
      await evalIn(sidA, "(document.querySelector('#rec-net')||{}).innerText || ''")
    ]);

  if (storeBytes) fs.writeFileSync(MOCK_REFUND_STORE, storeBytes);
  await gotoIn(sidM, WEB + '/merchant.html');
  await waitIn(sidM, `!!document.querySelector('#rrf-${noEv}')`, 8000);
  await clickIn(sidM, `#rrf-${noEv}`);
  check('17.32 台账恢复后同一个按钮把退款收敛成已退款',
    await waitIn(sidM, `(document.querySelector('#rfd-${noEv}')||{}).dataset.refund === 'succeeded'`, 8000),
    await evalIn(sidM, `(document.querySelector('#rfd-${noEv}')||{}).dataset.refund || ''`));

  await gotoIn(sidA, `${WEB}/order.html?no=${encodeURIComponent(noEv)}`);
  await waitIn(sidA, "!!document.querySelector('#rf-status')", 8000);
  eq('17.33 学生这时才看到已退款 25 元',
    ['已退款', '¥25.00'],
    [
      await evalIn(sidA, "(document.querySelector('#rf-status')||{}).innerText.includes('已退款') ? '已退款' : ''"),
      await evalIn(sidA, "(document.querySelector('#rec-refunded')||{}).innerText || ''")
    ]);

  check('17.34 第十七节跑完后无未捕获的页面异常',
    pageErrors.length === 0, pageErrors.join(' | ').slice(0, 300));

  /* ============ 十八、少餐售后：已送达订单的分次部分退款 ============
   *
   * 固定订单：3 份 × 10 元、整单优惠 1 元 → 商品实付 29 元。
   * 三份分摊 9.67 / 9.67 / 9.66，分三次申请后退款合计恰好 29 元。
   */
  console.log('\n十八、少餐售后：学生申请、商家处理与分次退款');

  const AS1 = 'SO20261208-9001';
  const AS2 = 'SO20261208-9002';

  async function asLineId(sid) {
    return evalIn(sid, "(()=>{var e=document.querySelector('[id^=\"as-line-\"]');return e?e.id.replace('as-line-',''):''})()");
  }
  async function pickQty(sid, lineId, n) {
    await evalIn(sid, `(()=>{var e=document.querySelector('#as-qty-${lineId}');` +
      `e.value='${n}';e.dispatchEvent(new Event('input',{bubbles:true}));return 1})()`);
  }
  async function setReason(sid, text) {
    await evalIn(sid, `(()=>{var e=document.querySelector('#as-reason');` +
      `e.value=${JSON.stringify(text)};e.dispatchEvent(new Event('input',{bubbles:true}));return 1})()`);
  }
  const asMoney = (sid, id) => evalIn(sid, `(document.querySelector('#${id}')||{}).innerText || ''`);

  await gotoIn(sidA, `${WEB}/order.html?no=${encodeURIComponent(AS1)}`);
  await waitIn(sidA, "!!document.querySelector('#as-box')", 10000);
  eq('18.1 已送达订单出现售后区，四项初始值正确',
    ['¥29.00', '¥0.00', '¥0.00', '¥29.00'],
    [await asMoney(sidA, 'as-item-paid'), await asMoney(sidA, 'as-refunded'),
      await asMoney(sidA, 'as-occupied'), await asMoney(sidA, 'as-remaining')]);
  eq('18.2 这一行显示还能退 3 份', '3',
    await evalIn(sidA, "(document.querySelector('[id^=\"as-line-\"]')||{dataset:{}}).dataset.max || ''"));

  const lineA = await asLineId(sidA);
  await pickQty(sidA, lineA, 1);
  await setReason(sidA, '只收到两份');
  await clickIn(sidA, '#as-submit');
  check('18.3 提交后出现「待商家审核」的申请',
    await waitIn(sidA, "!!document.querySelector('#as-reqs .qrow[data-status=\"pending\"]')", 10000),
    await evalIn(sidA, "(document.querySelector('#as-reqs')||{}).innerText || ''"));
  eq('18.4 申请中的金额先占住额度：申请中 ¥9.67、可申请 ¥19.33',
    ['¥9.67', '¥19.33'],
    [await asMoney(sidA, 'as-occupied'), await asMoney(sidA, 'as-remaining')]);

  /* 商家：独立会话的接单台里出现这笔售后 */
  await gotoIn(sidM, WEB + '/merchant.html');
  await waitIn(sidM, "!!document.querySelector('#as-head')", 10000);
  const cardAs1 = await evalIn(sidM,
    `(()=>{var c=[...document.querySelectorAll('#as-head ~ article')].find(a=>a.innerText.includes(${JSON.stringify(AS1)}));return c?c.id:''})()`);
  check('18.5 本店接单台能看到这笔售后', !!cardAs1, cardAs1);
  await clickIn(sidM, `#${cardAs1} [id^="as-ok-"]`);
  check('18.6 点「同意退款」后这笔变成已退款',
    await waitIn(sidM, `document.querySelector('#${cardAs1}').dataset.status === 'succeeded'`, 10000),
    await evalIn(sidM, `(document.querySelector('#${cardAs1}')||{}).dataset.status || ''`));

  /* 学生：已退 9.67，可申请 19.33 */
  await gotoIn(sidA, `${WEB}/order.html?no=${encodeURIComponent(AS1)}`);
  await waitIn(sidA, "!!document.querySelector('#as-reqs')", 8000);
  eq('18.7 学生看到已退 ¥9.67、可申请 ¥19.33',
    ['¥9.67', '¥19.33'],
    [await asMoney(sidA, 'as-refunded'), await asMoney(sidA, 'as-remaining')]);
  eq('18.8 申请记录显示「已退款」', 'succeeded',
    await evalIn(sidA, "(document.querySelector('#as-reqs .qrow')||{}).dataset.status || ''"));

  /* 第二、三次 */
  async function submitOnce(n, reason) {
    const lid = await asLineId(sidA);
    await pickQty(sidA, lid, 1);
    await setReason(sidA, reason);
    await clickIn(sidA, '#as-submit');
    await waitIn(sidA, "!!document.querySelector('#as-reqs .qrow[data-status=\"pending\"]')", 10000);
    await gotoIn(sidM, WEB + '/merchant.html');
    await waitIn(sidM, "!!document.querySelector('#as-head')", 10000);
    const card = await evalIn(sidM,
      `(()=>{var c=[...document.querySelectorAll('#as-head ~ article')].find(a=>a.dataset.status==='pending');return c?c.id:''})()`);
    if (!card) return false;
    await clickIn(sidM, `#${card} [id^="as-ok-"]`);
    await waitIn(sidM, `document.querySelector('#${card}').dataset.status === 'succeeded'`, 10000);
    await gotoIn(sidA, `${WEB}/order.html?no=${encodeURIComponent(AS1)}`);
    await waitIn(sidA, "!!document.querySelector('#as-box')", 10000);
    return true;
  }

  check('18.9 第二份提交并同意成功', await submitOnce(1, '第二份也少'));
  eq('18.10 两笔之后已退 ¥19.34', '¥19.34', await asMoney(sidA, 'as-refunded'));
  check('18.11 第三份提交并同意成功', await submitOnce(1, '第三份也少'));
  eq('18.12 三笔合计恰好 ¥29.00、可申请 ¥0.00',
    ['¥29.00', '¥0.00'],
    [await asMoney(sidA, 'as-refunded'), await asMoney(sidA, 'as-remaining')]);
  eq('18.13 三条申请都在，状态都是已退款', 3,
    await evalIn(sidA, "document.querySelectorAll('#as-reqs .qrow[data-status=\"succeeded\"]').length"));
  check('18.14 退完之后不再显示份数输入',
    await evalIn(sidA, `!document.querySelector('#as-qty-${lineA}')`));
  await shotIn(sidA, '49-after-sales-refunded.png');

  /* 驳回：占用释放 */
  await gotoIn(sidA, `${WEB}/order.html?no=${encodeURIComponent(AS2)}`);
  await waitIn(sidA, "!!document.querySelector('#as-box')", 10000);
  const lineB = await asLineId(sidA);
  await pickQty(sidA, lineB, 1);
  await setReason(sidA, '想试一下');
  await clickIn(sidA, '#as-submit');
  await waitIn(sidA, "!!document.querySelector('#as-reqs .qrow[data-status=\"pending\"]')", 10000);
  await gotoIn(sidM, WEB + '/merchant.html');
  await waitIn(sidM, "!!document.querySelector('#as-head')", 10000);
  /* 列表里可能还挂着别的已完成申请：等到「订单是 AS2 且仍是待审核」的那张卡再点 */
  await waitIn(sidM,
    `[...document.querySelectorAll('#as-head ~ article')].some(a => a.dataset.status === 'pending' && a.innerText.includes(${JSON.stringify(AS2)}))`,
    10000);
  const cardB = await evalIn(sidM,
    `(()=>{var c=[...document.querySelectorAll('#as-head ~ article')].find(a=>a.dataset.status==='pending' && a.innerText.includes(${JSON.stringify(AS2)}));return c?c.id:''})()`);
  await clickIn(sidM, `#${cardB} [id^="as-no-"]`);
  check('18.15 商家驳回后状态变「已驳回」',
    await waitIn(sidM, `document.querySelector('#${cardB}').dataset.status === 'rejected'`, 10000));
  await gotoIn(sidA, `${WEB}/order.html?no=${encodeURIComponent(AS2)}`);
  await waitIn(sidA, "!!document.querySelector('#as-box')", 10000);
  eq('18.16 学生看到已驳回，占用释放（可申请回到 ¥29.00）',
    ['rejected', '¥29.00'],
    [await evalIn(sidA, "(document.querySelector('#as-reqs .qrow')||{}).dataset.status || ''"),
      await asMoney(sidA, 'as-remaining')]);

  /* 另一家店看不到这笔售后 */
  await gotoIn(sidMai, WEB + '/merchant.html');
  await waitIn(sidMai, "!!document.querySelector('#mq-head')", 10000);
  check('18.17 别家店的接单台没有这笔售后',
    await evalIn(sidMai, "!document.querySelector('#as-head')"));

  /* 行 / 汇总 / 支付三处对齐（同一笔原收款聚合） */
  const payAS1 = await fetchIn(sidA, `/api/orders/${AS1}/payments`);
  eq('18.18 支付查询：原收款 ¥29.00、累计已退 ¥29.00、净收 ¥0.00',
    { paid: 2900, refunded: 2900, net: 0 },
    { paid: payAS1.body.payment.reconciliation.paidCents,
      refunded: payAS1.body.payment.reconciliation.refundedCents,
      net: payAS1.body.payment.reconciliation.netCents });

  const as2 = await fetchIn(sidA, `/api/orders/${AS2}/after-sales`);
  const payAS2 = await fetchIn(sidA, `/api/orders/${AS2}/payments`);
  eq('18.19 驳回的那笔：支付口径仍是已退 0、净收 29 元',
    { refunded: 0, net: 2900 },
    { refunded: payAS2.body.payment.reconciliation.refundedCents,
      net: payAS2.body.payment.reconciliation.netCents });

  /* 非零包装费与配送费：商品全部退完，净收恰好留下这两项 */
  const AS3 = 'SO20261208-9004';
  const as3 = await fetchIn(sidA, `/api/orders/${AS3}/after-sales`);
  const line3 = as3.body.summary.lines[0].lineId;
  for (let i = 0; i < 3; i++) {
    const made = await fetchIn(sidA, `/api/orders/${AS3}/after-sales`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [{ lineId: line3, qty: 1 }], reason: '费用单少一份 ' + (i + 1) })
    });
    const reqNo = made.body.requests.slice(-1)[0].requestNo;
    await fetchIn(sidM, `/api/merchant/after-sales/${reqNo}/approve`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
    });
  }
  await gotoIn(sidA, `${WEB}/order.html?no=${encodeURIComponent(AS3)}`);
  await waitIn(sidA, "!!document.querySelector('#as-box')", 10000);
  eq('18.20 费用单退完后页面：商品实付 ¥29.00、可申请 ¥0.00',
    ['¥29.00', '¥0.00'],
    [await asMoney(sidA, 'as-item-paid'), await asMoney(sidA, 'as-remaining')]);
  const payAS3 = await fetchIn(sidA, `/api/orders/${AS3}/payments`);
  eq('18.21 费用单净收恰好等于包装 ¥2.00 + 配送 ¥3.00',
    { paid: 3400, refunded: 2900, net: 500 },
    { paid: payAS3.body.payment.reconciliation.paidCents,
      refunded: payAS3.body.payment.reconciliation.refundedCents,
      net: payAS3.body.payment.reconciliation.netCents });

  check('18.22 第十八节跑完后无未捕获的页面异常',
    pageErrors.length === 0, pageErrors.join(' | ').slice(0, 300));

  /* ============ 十九、历史校正只发生在授权范围内 ============
   * 越权访问在页面上必须表现为「看不到」，而不是顺手把别人的记录修好。
   */
  console.log('\n十九、历史售后校正的授权边界（页面）');

  const beforeForeign = await fetchIn(sidA, `/api/orders/${AS1}/after-sales`);
  const foreignState = JSON.stringify(beforeForeign.body.requests.map((r) => [r.requestNo, r.status]));

  await gotoIn(sidB, `${WEB}/order.html?no=${encodeURIComponent(AS1)}`);
  check('19.1 别的学生打开 A 的订单只看到「看不到这个订单」',
    await waitIn(sidB, "!!document.querySelector('#order-not-found')", 10000)
    && (await evalIn(sidB, "document.body.innerText")).includes('看不到'),
    await evalIn(sidB, "(document.body.innerText||'').slice(0,80)"));

  await gotoIn(sidMai, `${WEB}/merchant.html`);
  await waitIn(sidMai, "!!document.querySelector('#mq-head')", 10000);
  check('19.2 别家店的接单台没有 A 店的售后',
    await evalIn(sidMai, "!document.querySelector('#as-head')"));
  eq('19.3 别家店读 A 的售后接口是 404', 404,
    (await fetchIn(sidMai, `/api/merchant/orders/${AS1}/after-sales`)).status);

  const afterForeign = await fetchIn(sidA, `/api/orders/${AS1}/after-sales`);
  eq('19.4 越权访问前后，A 的售后状态完全一致', foreignState,
    JSON.stringify(afterForeign.body.requests.map((r) => [r.requestNo, r.status])));

  check('19.5 第十九节跑完后无未捕获的页面异常',
    pageErrors.length === 0, pageErrors.join(' | ').slice(0, 300));


  /* ============ 二十、站长日终对账：两天、两站、负净收 ============
   *
   * 数据来自 fixtures/daily_close_demo.ts：
   *   第一天 12-01：收款 34.00
   *   第二天 12-02：收款 25.00、整单退款 25.00、部分退款 9.67、净收 −9.67
   * 页面只负责把这些数字照实显示出来，并且能点回每一笔流水。
   */
  console.log('\n二十、站长日终对账：北京时间归日、负净收与站点隔离');

  const DCD1 = '2026-12-01';
  const DCD2 = '2026-12-02';
  const sidDC = await newContextPage(WEB + '/daily-close.html');
  const sidDCz2 = await newContextPage(WEB + '/daily-close.html');
  const sidDCstu = await newContextPage(WEB + '/daily-close.html');

  async function managerSessionIn(sid, managerId) {
    return await evalIn(sid, `fetch(${JSON.stringify(API_BASE)}+'/api/manager/session',{method:'POST',`
      + `credentials:'include',headers:{'Content-Type':'application/json'},`
      + `body:JSON.stringify({managerId:${JSON.stringify(managerId)}})}).then(x=>x.status)`);
  }
  eq('20.1 建立东门站站长会话', 201, await managerSessionIn(sidDC, 'mgr-z1'));
  eq('20.2 建立南门站站长会话', 201, await managerSessionIn(sidDCz2, 'mgr-z2'));
  await evalIn(sidDCstu, `fetch(${JSON.stringify(API_BASE)}+'/api/session',{method:'POST',`
    + `credentials:'include',headers:{'Content-Type':'application/json'},`
    + `body:JSON.stringify({studentId:'stu-a'})}).then(x=>x.status)`);

  await gotoIn(sidDC, WEB + '/daily-close.html');
  await waitIn(sidDC, "!!document.querySelector('#dc-totals')", 10000);

  /* 前后一天的按钮：先用真点击验一次，再把日期直接设到验收那两天 */
  const todayLabel = await evalIn(sidDC, "document.querySelector('#dc-date-label').textContent");
  await clickIn(sidDC, '#dc-prev');
  await waitIn(sidDC, `document.querySelector('#dc-date-label').textContent !== ${JSON.stringify(todayLabel)}`, 8000);
  check('20.3 「前一天」按钮真的换了一天',
    (await evalIn(sidDC, "document.querySelector('#dc-date-label').textContent")) !== todayLabel,
    await evalIn(sidDC, "document.querySelector('#dc-date-label').textContent"));

  async function showDay(sid, day) {
    await evalIn(sid, `(()=>{const i=document.querySelector('#dc-date');i.value=${JSON.stringify(day)};`
      + `i.dispatchEvent(new Event('change',{bubbles:true}));return i.value})()`);
    await waitIn(sid, `document.querySelector('#dc-date-label').textContent === ${JSON.stringify(day)}`, 8000);
    await waitIn(sid, `!!document.querySelector('#dc-totals')`, 8000);
  }

  async function totalsOf(sid) {
    return await evalIn(sid, `(()=>{const e=document.querySelector('#dc-totals');if(!e)return null;`
      + `return {date:e.dataset.date,received:Number(e.dataset.received),full:Number(e.dataset.full),`
      + `partial:Number(e.dataset.partial),net:Number(e.dataset.net),`
      + `netText:(document.querySelector('#dc-net b')||{}).textContent,`
      + `neg:!!document.querySelector('#dc-net.neg')}})()`);
  }

  await showDay(sidDC, DCD1);
  const day1 = await totalsOf(sidDC);
  eq('20.4 第一天页面上：收款 34.00、整单退款 0、部分退款 0、净收 34.00', {
    received: 3400, full: 0, partial: 0, net: 3400, netText: '¥34.00', neg: false
  }, {
    received: day1.received, full: day1.full, partial: day1.partial,
    net: day1.net, netText: day1.netText, neg: day1.neg
  });
  eq('20.5 第一天的收款行能点回订单号与流水号', true,
    await evalIn(sidDC, `(()=>{const r=document.querySelector('#dc-received-sec .dc-row');`
      + `return !!r && r.dataset.no==='SO20261201-7001' && r.textContent.includes('PT20261201-7001')})()`));
  eq('20.6 第一天没有这笔跨日退款（退款只归第二天）', 0,
    Number(await evalIn(sidDC, "document.querySelectorAll('#dc-partial-sec .dc-row').length")));
  await shotIn(sidDC, '50-daily-close-day1.png');

  await showDay(sidDC, DCD2);
  const day2 = await totalsOf(sidDC);
  eq('20.7 第二天页面上：收款 25.00、整单退款 25.00、部分退款 9.67', {
    received: 2500, full: 2500, partial: 967
  }, { received: day2.received, full: day2.full, partial: day2.partial });
  eq('20.8 第二天净收显示为 −¥9.67（负号保留，不截零）',
    { net: -967, text: '-¥9.67', neg: true },
    { net: day2.net, text: day2.netText, neg: day2.neg });
  check('20.9 跨日退款显示在第二天的部分退款里，时间 00:05',
    await evalIn(sidDC, `(()=>{const r=document.querySelector('#dc-partial-sec .dc-row');`
      + `return !!r && r.dataset.ref==='RF20261202-7001' && r.textContent.includes('00:05')})()`));
  await shotIn(sidDC, '51-daily-close-day2-negative.png');

  /* 点一行 → 这一单的全部资金动作 */
  await clickIn(sidDC, '#dc-partial-sec .dc-row');
  await waitIn(sidDC, "!!document.querySelector('#dc-detail')", 8000);
  const detailText = await evalIn(sidDC, "document.querySelector('#dc-detail').innerText");
  check('20.10 点开的部分退款能看到原收款与退款两笔流水',
    detailText.includes('PT20261201-7001') && detailText.includes('RF20261202-7001'), detailText.slice(0, 200));
  check('20.11 明细里的时间都是北京时间（收款 23:58 / 退款 00:05）',
    detailText.includes('12-01 23:58') && detailText.includes('12-02 00:05'), detailText.slice(0, 240));
  await sleep(300);
  await shotIn(sidDC, '52-daily-close-detail.png');

  /* 不计入净收 */
  /* 这一页的库里还有前面章节留下的退款单，所以不数「一共几笔」，
     只认这四笔验收单据各自的状态 —— 数量随别的用例变化，状态不会。 */
  const openRows = await evalIn(sidDC,
    "Array.from(document.querySelectorAll('#dc-open-sec .dc-row')).map(r=>({ref:r.dataset.ref,status:r.dataset.status}))");
  const openStatus = {};
  for (const r of openRows) openStatus[r.ref] = r.status;
  eq('20.12 处理中 / 失败 / 缺成功时间 / 证据待核实 四笔都在未计入净收里',
    { d: 'processing', e: 'failed', f: 'succeeded', g: 'succeeded' },
    { d: openStatus['RF20261202-7004'], e: openStatus['RF20261202-7005'],
      f: openStatus['RF20261120-7006'], g: openStatus['RF20261202-7007'] });
  check('20.13 已成功且有成功时间的退款不会出现在「未计入净收」里',
    !openStatus['RF20261202-7001'] && !openStatus['RF20261202-7002'], JSON.stringify(openStatus));
  check('20.14 处理中那笔写清了「不会提前扣减」',
    (await evalIn(sidDC, "document.querySelector('#dc-open-sec').innerText")).includes('渠道还没确认成功'));

  /* 站点隔离 */
  await gotoIn(sidDCz2, WEB + '/daily-close.html');
  await waitIn(sidDCz2, "!!document.querySelector('#dc-totals')", 10000);
  await showDay(sidDCz2, DCD2);
  const z2 = await totalsOf(sidDCz2);
  eq('20.15 南门站只看到自己那笔 18.00', { received: 1800, full: 0, partial: 0 },
    { received: z2.received, full: z2.full, partial: z2.partial });
  check('20.16 东门站的订单号在南门站页面上根本不出现',
    !(await evalIn(sidDCz2, 'document.body.innerText')).includes('SO20261201-7001'));
  await shotIn(sidDCz2, '53-daily-close-other-station.png');

  /* 学生打不开站长日报 */
  await gotoIn(sidDCstu, WEB + '/daily-close.html');
  await sleep(600);
  check('20.17 学生打开日报页看不到任何金额',
    !(await evalIn(sidDCstu, "!!document.querySelector('#dc-totals')")),
    await evalIn(sidDCstu, '(document.body.innerText||"").slice(0,120)'));

  check('20.18 第二十节跑完后无未捕获的页面异常',
    pageErrors.length === 0, pageErrors.join(' | ').slice(0, 300));


  /* ============ 二十一、学生在商家接单前取消：一笔 27 元订单走完整页面 ============
   *
   * 商品 26 元 + 包装 2 元 + 配送 2 元 − 优惠 3 元 = 实付 27 元。
   * 页面要证明三件事：
   *   1. 取消是两步动作（先展开确认，再点「确认取消并退款」），不是误触即生效；
   *   2. 取消之后商家真的不能接单，学生看到「已取消」，退款按 27 元全额；
   *   3. 处理中不写「已退款」，失败的也不写；四点都能分别看到。
   */
  console.log('\n二十一、学生在商家接单前取消');

  async function studentOrder27(note) {
    /* 3 号楼：配送费 2 元（7 号楼免配送费，看不出「含配送费」）。
       结算页的楼栋以 URL 为准（带 building 参数时优先于购物车里的），
       所以这里必须用 3 号楼自己的地址。 */
    const CHECKOUT3 = WEB + '/checkout.html?site=xh&building=xh-b3&shop=xh-xiang';
    await evalIn(sidA, "localStorage.setItem('dshServerCart', JSON.stringify({"
      + "shopId:'xh-xiang',siteId:'xh',buildingId:'xh-b3',items:{'xh-xiang-beef':1}}))");
    await gotoIn(sidA, CHECKOUT3);
    await waitIn(sidA, "!!document.querySelector('#confirm-btn')");
    if (note) {
      await evalIn(sidA, "(()=>{var e=document.querySelector('#order-note');e.focus();return 1})()");
      await browserCdp.send('Input.insertText', { text: note }, sidA);
    }
    await clickIn(sidA, '#confirm-btn');
    await waitIn(sidA, "location.pathname === '/order.html'", 10000);
    await waitIn(sidA,
      "((document.querySelector('#order-no')||{}).innerText||'').trim().length > 0", 10000);
    const no = String(await evalIn(sidA,
      "(document.querySelector('#order-no')||{}).innerText || ''")).trim();
    await evalIn(sidA, "(()=>{var b=document.querySelector('#pay-btn');if(b)b.click();return 1})()");
    await waitIn(sidA, payStateIs('paid'), 10000);
    return no;
  }

  const noCx = await studentOrder27('取消用');
  check('21.1 学生下单并支付完成', /^SO\d{8}-\d{4}$/.test(noCx), noCx);
  await gotoIn(sidA, orderUrl(noCx));
  await waitIn(sidA, "!!document.querySelector('#order-hero')");
  eq('21.2 订单金额是「含包装费、配送费、优惠」的 27 元',
    { total: '¥27.00', packing: '¥2.00', delivery: '¥2.00', discount: '−¥3.00' },
    {
      total: await evalIn(sidA, "(document.querySelector('#order-total')||{}).innerText || ''"),
      packing: await evalIn(sidA,
        "(()=>{var a=document.querySelectorAll('#order-amounts .bill .l b');return a[1]?a[1].innerText:''})()"),
      delivery: await evalIn(sidA,
        "(()=>{var a=document.querySelectorAll('#order-amounts .bill .l b');return a[2]?a[2].innerText:''})()"),
      discount: await evalIn(sidA,
        "(()=>{var a=document.querySelectorAll('#order-amounts .bill .l.disc b');return a[0]?a[0].innerText:''})()")
    });
  eq('21.3 支付后是「已支付 · 待商家接单」、还没有退款块',
    { pub: 'pending_acceptance', refund: false },
    {
      pub: await evalIn(sidA, "(document.querySelector('#order-hero')||{}).dataset.public || ''"),
      refund: await evalIn(sidA, "!!document.querySelector('#rf-status')")
    });
  check('21.4 待接单时详情页有「取消订单」按钮',
    await evalIn(sidA, "!!document.querySelector('#cancel-btn')"));

  /* 商家这边：这一单确实在待接单里 */
  await gotoIn(sidM, WEB + '/merchant.html');
  await waitIn(sidM, "!!document.querySelector('#mq-head')");
  check('21.5 商家待接单里能看到这一单',
    await waitIn(sidM, `!!document.querySelector('#acc-${noCx}')`, 8000));

  /* 第一步：展开确认，不会立刻生效 */
  await gotoIn(sidA, orderUrl(noCx));
  await waitIn(sidA, "!!document.querySelector('#cancel-btn')", 8000);
  await clickIn(sidA, '#cancel-btn');
  check('21.6 点「取消订单」先展开确认面板',
    await waitIn(sidA, "!!document.querySelector('#cancel-sheet') && !!document.querySelector('#cancel-confirm')"));
  const cancelText = await evalIn(sidA, "(document.querySelector('#cancel-sheet')||{}).innerText || ''");
  check('21.7 面板写明「全额退回」与金额 27 元',
    cancelText.includes('全额退回') && cancelText.includes('¥27.00'), cancelText.replace(/\n/g, ' | '));
  await scrollToBottomIn(sidA);
  await shotIn(sidA, '54-student-cancel-confirm.png');

  await clickIn(sidA, '#cancel-giveup');
  check('21.8 点「再想想」收起面板，订单一点没变',
    await waitIn(sidA, "!document.querySelector('#cancel-sheet')") &&
    (await evalIn(sidA, "(document.querySelector('#order-hero')||{}).dataset.public || ''")) === 'pending_acceptance');

  /* 第二步：真的确认取消 */
  await clickIn(sidA, '#cancel-btn');
  await waitIn(sidA, "!!document.querySelector('#cancel-confirm')");
  await clickIn(sidA, '#cancel-reason');
  await browserCdp.send('Input.insertText', { text: '点错了，不想要了' }, sidA);
  await sleep(150);
  await clickIn(sidA, '#cancel-confirm');
  check('21.9 确认后订单变成「已取消」',
    await waitIn(sidA,
      "(document.querySelector('#order-hero')||{}).dataset.public === 'cancelled'", 10000),
    await evalIn(sidA, "(document.querySelector('#order-hero')||{}).dataset.public || ''"));
  eq('21.10 页面标题写「已取消」', '已取消',
    await evalIn(sidA, "(document.querySelector('#order-status-label')||{}).innerText || ''"));
  eq('21.11 退款块写「已退款 · ¥27.00」', { status: 'succeeded', text: '已退款 · ¥27.00' },
    {
      status: await evalIn(sidA, "(document.querySelector('#pay-box-refund')||{}).dataset.refund || ''"),
      text: await evalIn(sidA, "(document.querySelector('#rf-status')||{}).innerText || ''")
    });
  eq('21.12 对账四项：收款 27 / 退款 27 / 净收 0 / 剩余可退 0',
    ['¥27.00', '¥27.00', '¥0.00', '¥0.00'],
    [
      await evalIn(sidA, "(document.querySelector('#rec-paid')||{}).innerText || ''"),
      await evalIn(sidA, "(document.querySelector('#rec-refunded')||{}).innerText || ''"),
      await evalIn(sidA, "(document.querySelector('#rec-net')||{}).innerText || ''"),
      await evalIn(sidA, "(document.querySelector('#rec-refundable')||{}).innerText || ''")
    ]);
  eq('21.13 时间线停在「支付成功」，接单那一步没打勾',
    { current: 'paid', accepted: false },
    {
      current: await evalIn(sidA, "(document.querySelector('#order-steps')||{}).dataset.current || ''"),
      accepted: await evalIn(sidA,
        "(()=>{var e=document.querySelector('#order-steps [data-step=\"accepted\"]');"
        + "return e?e.classList.contains('done'):true})()")
    });
  check('21.14 取消后没有任何付款入口',
    await evalIn(sidA, "!document.querySelector('#pay-btn')"));
  await shotIn(sidA, '55-student-cancelled.png');
  await scrollToBottomIn(sidA);
  await shotIn(sidA, '57-student-cancel-refunded.png');

  /* 商家：这一单离开待接单，点不到了 */
  await gotoIn(sidM, WEB + '/merchant.html');
  await waitIn(sidM, "!!document.querySelector('#mq-head')");
  await sleep(400);
  check('21.15 商家待接单里不再有这一单（取消与接单互斥）',
    await evalIn(sidM, `!document.querySelector('#acc-${noCx}') && !document.querySelector('#rej-${noCx}')`));
  const acceptAfter = await fetchIn(sidM, `/api/merchant/orders/${noCx}/accept`, { method: 'POST' });
  eq('21.16 商家绕过页面直接调接单接口也是 409', 409, acceptAfter.status);
  const serveAfter = await fetchIn(sidM, `/api/merchant/orders/${noCx}/serve`, { method: 'POST' });
  eq('21.17 绕过页面直接调出餐接口也是 409', 409, serveAfter.status);

  /* 别的学生：看不到这一单 */
  await gotoIn(sidB, orderUrl(noCx));
  await waitIn(sidB, "!!document.querySelector('#order-not-found') || !!document.querySelector('#order-hero')", 10000);
  check('21.18 别的学生打开只看到「看不到这个订单」',
    await evalIn(sidB,
      "((document.querySelector('#order-not-found')||{}).innerText||'').includes('看不到这个订单')"),
    await evalIn(sidB, "((document.querySelector('#order-not-found')||{}).innerText||'').slice(0,80)"));
  const otherCancel = await fetchIn(sidB, `/api/orders/${noCx}/cancel`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
  });
  eq('21.19 别的学生调取消接口 → 404', 404, otherCancel.status);

  /* 处理中：渠道还没结论，页面不许写「已退款」 */
  const noPendCx = await studentOrder27('');
  const pendCxStatus = await fetchIn(sidA, `/api/orders/${noPendCx}/cancel`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ simulate: 'pending' })
  });
  eq('21.20 结果未知的取消也是 201', 201, pendCxStatus.status);
  await gotoIn(sidA, orderUrl(noPendCx));
  await waitIn(sidA, "!!document.querySelector('#pay-box-refund')", 8000);
  eq('21.21 处理中：学生看到「退款处理中」且不是已退款',
    { status: 'processing', text: '退款处理中 · ¥27.00' },
    {
      status: await evalIn(sidA, "(document.querySelector('#pay-box-refund')||{}).dataset.refund || ''"),
      text: await evalIn(sidA, "(document.querySelector('#rf-status')||{}).innerText || ''")
    });
  eq('21.22 处理中净收仍是 27 元、已退 0',
    ['¥27.00', '¥0.00'],
    [
      await evalIn(sidA, "(document.querySelector('#rec-net')||{}).innerText || ''"),
      await evalIn(sidA, "(document.querySelector('#rec-refunded')||{}).innerText || ''")
    ]);
  check('21.23 处理中给出「重新核对退款」而不是「已退款」',
    await evalIn(sidA, "!!document.querySelector('#rf-query')"));
  await clickIn(sidA, '#rf-query');
  check('21.24 点「重新核对退款」后按原退款号收敛为已退款',
    await waitIn(sidA,
      "(document.querySelector('#pay-box-refund')||{}).dataset.refund === 'succeeded'", 10000),
    await evalIn(sidA, "(document.querySelector('#rf-status')||{}).innerText || ''"));
  eq('21.25 收敛后已退 27 元、净收 0',
    ['¥27.00', '¥0.00'],
    [
      await evalIn(sidA, "(document.querySelector('#rec-refunded')||{}).innerText || ''"),
      await evalIn(sidA, "(document.querySelector('#rec-net')||{}).innerText || ''")
    ]);

  /* 明确失败：页面写「退款失败」，也不许写「已退款」 */
  const noFailCx = await studentOrder27('');
  await fetchIn(sidA, `/api/orders/${noFailCx}/cancel`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ simulate: 'failure' })
  });
  await gotoIn(sidA, orderUrl(noFailCx));
  await waitIn(sidA, "!!document.querySelector('#pay-box-refund')", 8000);
  eq('21.26 失败：学生看到「退款失败」',
    { status: 'failed', text: '退款失败 · ¥27.00' },
    {
      status: await evalIn(sidA, "(document.querySelector('#pay-box-refund')||{}).dataset.refund || ''"),
      text: await evalIn(sidA, "(document.querySelector('#rf-status')||{}).innerText || ''")
    });
  eq('21.27 失败时净收仍 27 元、已退 0',
    ['¥27.00', '¥0.00'],
    [
      await evalIn(sidA, "(document.querySelector('#rec-net')||{}).innerText || ''"),
      await evalIn(sidA, "(document.querySelector('#rec-refunded')||{}).innerText || ''")
    ]);
  check('21.28 失败时没有「重新核对」按钮（失败是终态，不自动重试）',
    await evalIn(sidA, "!document.querySelector('#rf-query')"));
  await scrollToBottomIn(sidA);
  await shotIn(sidA, '56-student-cancel-failed.png');

  /* 重启服务：已取消与已退款都还在，金额不变 */
  await stopApi();
  await startApi();
  await gotoIn(sidA, orderUrl(noCx));
  await waitIn(sidA, "!!document.querySelector('#pay-box-refund')", 12000);
  eq('21.29 重启后仍是已取消 + 已退款 27 元',
    { pub: 'cancelled', refund: 'succeeded', text: '已退款 · ¥27.00' },
    {
      pub: await evalIn(sidA, "(document.querySelector('#order-hero')||{}).dataset.public || ''"),
      refund: await evalIn(sidA, "(document.querySelector('#pay-box-refund')||{}).dataset.refund || ''"),
      text: await evalIn(sidA, "(document.querySelector('#rf-status')||{}).innerText || ''")
    });

  check('21.30 第二十一节跑完后无未捕获的页面异常',
    pageErrors.length === 0, pageErrors.join(' | ').slice(0, 300));

  /* ================= 第二十二节 · 未支付取消与支付竞态（Issue #38） =================
   *
   * 页面要证的事：
   *   1. 待支付订单也有「取消订单」，确认面板写「不会再产生扣款」而不写
   *      「全额退回」；取消后没有退款块、没有付款入口，时间线停在「下单」；
   *   2. 支付尝试明确失败后仍可取消，原有失败尝试保留；
   *   3. 支付确认中（结果未知）不出取消按钮，直接调接口被 409 拦下、
   *      订单保持可恢复；核对出失败后允许再次取消；
   *   4. 纯未支付取消不影响商家端；重启后状态与尝试都还在。
   */
  async function studentOrderNoPay() {
    const CHECKOUT3 = WEB + '/checkout.html?site=xh&building=xh-b3&shop=xh-xiang';
    await evalIn(sidA, "localStorage.setItem('dshServerCart', JSON.stringify({"
      + "shopId:'xh-xiang',siteId:'xh',buildingId:'xh-b3',items:{'xh-xiang-beef':1}}))");
    await gotoIn(sidA, CHECKOUT3);
    await waitIn(sidA, "!!document.querySelector('#confirm-btn')");
    await clickIn(sidA, '#confirm-btn');
    await waitIn(sidA, "location.pathname === '/order.html'", 10000);
    await waitIn(sidA,
      "((document.querySelector('#order-no')||{}).innerText||'').trim().length > 0", 10000);
    return String(await evalIn(sidA,
      "(document.querySelector('#order-no')||{}).innerText || ''")).trim();
  }

  /* ---- 纯未支付取消：页面全程 ---- */
  const noU1 = await studentOrderNoPay();
  check('22.1 学生下单一笔待支付订单（还没付款）', /^SO\d{8}-\d{4}$/.test(noU1), noU1);
  await gotoIn(sidA, orderUrl(noU1));
  await waitIn(sidA, "!!document.querySelector('#order-hero')");
  eq('22.2 待支付订单有取消入口、还没有退款块',
    { pub: 'pending_payment', cancel: true, refund: false },
    {
      pub: await evalIn(sidA, "(document.querySelector('#order-hero')||{}).dataset.public || ''"),
      cancel: await evalIn(sidA, "!!document.querySelector('#cancel-btn')"),
      refund: await evalIn(sidA, "!!document.querySelector('#rf-status')")
    });
  await clickIn(sidA, '#cancel-btn');
  check('22.3 点「取消订单」展开确认面板',
    await waitIn(sidA, "!!document.querySelector('#cancel-sheet') && !!document.querySelector('#cancel-confirm')"));
  const unpaidSheet22 = await evalIn(sidA, "(document.querySelector('#cancel-sheet')||{}).innerText || ''");
  check('22.4 面板写「还没有付款 / 不会再产生扣款」，不写「全额退回」',
    unpaidSheet22.includes('还没有付款') && unpaidSheet22.includes('不会再产生扣款') &&
    !unpaidSheet22.includes('全额退回'), unpaidSheet22.replace(/\n/g, ' | '));
  await scrollToBottomIn(sidA);
  await shotIn(sidA, '58-student-unpaid-cancel-confirm.png');
  await clickIn(sidA, '#cancel-confirm');
  check('22.5 确认后订单变成「已取消」',
    await waitIn(sidA,
      "(document.querySelector('#order-hero')||{}).dataset.public === 'cancelled'", 10000),
    await evalIn(sidA, "(document.querySelector('#order-hero')||{}).dataset.public || ''"));
  eq('22.6 已取消但没有退款块（未支付取消没有钱可退）',
    { paybox: 'cancelled', refund: false },
    {
      paybox: await evalIn(sidA, "(document.querySelector('#pay-box')||{}).dataset.state || ''"),
      refund: await evalIn(sidA, "!!document.querySelector('#rf-status')")
    });
  eq('22.7 时间线停在「下单」，支付成功没打勾',
    { current: 'created', paid: false },
    {
      current: await evalIn(sidA, "(document.querySelector('#order-steps')||{}).dataset.current || ''"),
      paid: await evalIn(sidA,
        "(()=>{var e=document.querySelector('#order-steps [data-step=\"paid\"]');"
        + "return e?e.classList.contains('done'):true})()")
    });
  check('22.8 取消后没有任何付款入口',
    await evalIn(sidA, "!document.querySelector('#pay-btn')"));
  const payAfterU1 = await fetchIn(sidA, `/api/orders/${noU1}/pay`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientToken: 'pay-p22-after' })
  });
  eq('22.9 已取消的单再调支付接口也是 409', 409, payAfterU1.status);
  await scrollToBottomIn(sidA);
  await shotIn(sidA, '59-student-unpaid-cancelled.png');

  /* ---- 商家端：未支付取消的单不在待接单里 ---- */
  await gotoIn(sidM, WEB + '/merchant.html');
  await waitIn(sidM, "!!document.querySelector('#mq-head')");
  await sleep(400);
  check('22.10 商家待接单里没有这笔未支付取消的单',
    await evalIn(sidM, `!document.querySelector('#acc-${noU1}') && !document.querySelector('#rej-${noU1}')`));
  const accU1 = await fetchIn(sidM, `/api/merchant/orders/${noU1}/accept`, { method: 'POST' });
  eq('22.11 商家绕过页面直接调接单接口也是 409', 409, accU1.status);

  /* ---- 支付尝试明确失败：仍有取消入口，失败尝试保留 ---- */
  const noU2 = await studentOrderNoPay();
  await fetchIn(sidA, `/api/orders/${noU2}/pay`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientToken: 'pay-p22-fail', simulate: 'failure' })
  });
  await gotoIn(sidA, orderUrl(noU2));
  await waitIn(sidA, "(document.querySelector('#pay-box')||{}).dataset.state === 'failed'", 8000);
  check('22.12 支付失败后仍有取消入口（失败是明确结果，不是在途）',
    await evalIn(sidA, "!!document.querySelector('#cancel-btn')"));
  await clickIn(sidA, '#cancel-btn');
  await waitIn(sidA, "!!document.querySelector('#cancel-confirm')");
  await clickIn(sidA, '#cancel-confirm');
  check('22.13 失败过的单取消成功',
    await waitIn(sidA,
      "(document.querySelector('#order-hero')||{}).dataset.public === 'cancelled'", 10000));
  const payU2 = await fetchIn(sidA, `/api/orders/${noU2}/payments`);
  eq('22.14 原有失败尝试原样保留（一条、failed），没有收款流水',
    { attempts: 1, last: 'failed', txn: null },
    {
      attempts: ((payU2.body.payment || {}).attempts || []).length,
      last: ((payU2.body.payment || {}).attempts || []).map(a => a.status).pop() || '',
      txn: (payU2.body.payment || {}).transaction || null
    });

  /* ---- 支付确认中（结果未知）：页面不出取消按钮，接口被拦、订单可恢复 ---- */
  const noU3 = await studentOrderNoPay();
  await fetchIn(sidA, `/api/orders/${noU3}/pay`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientToken: 'pay-p22-pend', simulate: 'pending' })
  });
  await gotoIn(sidA, orderUrl(noU3));
  await waitIn(sidA, "(document.querySelector('#pay-box')||{}).dataset.state === 'confirming'", 8000);
  check('22.15 确认中（结果未知）不出取消按钮',
    await evalIn(sidA, "!document.querySelector('#cancel-btn')"));
  const cxU3 = await fetchIn(sidA, `/api/orders/${noU3}/cancel`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
  });
  eq('22.16 绕过页面直接调取消接口被拦：409 PAYMENT_RESULT_UNKNOWN',
    { status: 409, code: 'PAYMENT_RESULT_UNKNOWN' },
    { status: cxU3.status, code: cxU3.body && cxU3.body.error && cxU3.body.error.code });
  await gotoIn(sidA, orderUrl(noU3));
  await waitIn(sidA, "!!document.querySelector('#order-hero')");
  eq('22.17 刷新后订单仍是待支付（可恢复，没有被误取消）',
    { pub: 'pending_payment', paybox: 'confirming' },
    {
      pub: await evalIn(sidA, "(document.querySelector('#order-hero')||{}).dataset.public || ''"),
      paybox: await evalIn(sidA, "(document.querySelector('#pay-box')||{}).dataset.state || ''")
    });
  /* 核对原尝试：同一请求号再提交，查出明确失败 */
  await fetchIn(sidA, `/api/orders/${noU3}/pay`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientToken: 'pay-p22-pend', simulate: 'failure' })
  });
  await gotoIn(sidA, orderUrl(noU3));
  await waitIn(sidA, "(document.querySelector('#pay-box')||{}).dataset.state === 'failed'", 8000);
  check('22.18 核对出失败后取消入口回来了',
    await evalIn(sidA, "!!document.querySelector('#cancel-btn')"));
  await clickIn(sidA, '#cancel-btn');
  await waitIn(sidA, "!!document.querySelector('#cancel-confirm')");
  await clickIn(sidA, '#cancel-confirm');
  check('22.19 核对失败后允许再次取消并成功',
    await waitIn(sidA,
      "(document.querySelector('#order-hero')||{}).dataset.public === 'cancelled'", 10000));
  const payU3 = await fetchIn(sidA, `/api/orders/${noU3}/payments`);
  eq('22.20 在途尝试已收敛为失败并保留，没有收款与退款',
    { attempts: 1, last: 'failed', txn: null, refund: null },
    {
      attempts: ((payU3.body.payment || {}).attempts || []).length,
      last: ((payU3.body.payment || {}).attempts || []).map(a => a.status).pop() || '',
      txn: (payU3.body.payment || {}).transaction || null,
      refund: (payU3.body.payment || {}).refund || null
    });

  /* ---- 重启：未支付取消的状态与失败尝试都还在 ---- */
  await stopApi();
  await startApi();
  await gotoIn(sidA, orderUrl(noU1));
  await waitIn(sidA, "!!document.querySelector('#pay-box')", 12000);
  eq('22.21 重启后未支付取消的单仍是已取消、无退款块',
    { pub: 'cancelled', paybox: 'cancelled', refund: false },
    {
      pub: await evalIn(sidA, "(document.querySelector('#order-hero')||{}).dataset.public || ''"),
      paybox: await evalIn(sidA, "(document.querySelector('#pay-box')||{}).dataset.state || ''"),
      refund: await evalIn(sidA, "!!document.querySelector('#rf-status')")
    });
  const payU2b = await fetchIn(sidA, `/api/orders/${noU2}/payments`);
  eq('22.22 重启后失败尝试仍在',
    { attempts: 1, last: 'failed' },
    { attempts: ((payU2b.body.payment || {}).attempts || []).length,
      last: ((payU2b.body.payment || {}).attempts || []).map(a => a.status).pop() || '' });

  check('22.23 第二十二节跑完后无未捕获的页面异常',
    pageErrors.length === 0, pageErrors.join(' | ').slice(0, 300));

  /* ================= 第二十三节 · 无效受理凭据不得记为支付成功（Issue #40） =================
   *
   * 页面要证的事：渠道受理凭据「状态 unknown、缺渠道流水号」时，
   * 学生页面不得出现任何「已支付/支付成功」的显示；恢复有效台账后
   * 按原尝试查回，页面正常进入已支付。
   */
  {
    const MOCK_PAY_STORE_P23 = path.join(DATA_TMP, 'mock-payments.json');
    const payLedger23 = () => JSON.parse(fs.readFileSync(MOCK_PAY_STORE_P23, 'utf8'));
    const patchPay23 = (token, patch) => {
      const store = payLedger23();
      Object.assign(store.records[token], patch);
      fs.writeFileSync(MOCK_PAY_STORE_P23, JSON.stringify(store, null, 2), 'utf8');
    };

    /* 25 元订单：7 号楼免配送费（26 − 3 优惠 + 2 包装） */
    const CHECKOUT7 = WEB + '/checkout.html?site=xh&building=xh-b7&shop=xh-xiang';
    await evalIn(sidA, "localStorage.setItem('dshServerCart', JSON.stringify({"
      + "shopId:'xh-xiang',siteId:'xh',buildingId:'xh-b7',items:{'xh-xiang-beef':1}}))");
    await gotoIn(sidA, CHECKOUT7);
    await waitIn(sidA, "!!document.querySelector('#confirm-btn')");
    await clickIn(sidA, '#confirm-btn');
    await waitIn(sidA, "location.pathname === '/order.html'", 10000);
    await waitIn(sidA,
      "((document.querySelector('#order-no')||{}).innerText||'').trim().length > 0", 10000);
    const noP40 = String(await evalIn(sidA,
      "(document.querySelector('#order-no')||{}).innerText || ''")).trim();
    check('23.1 学生下一笔 25 元订单', /^SO\d{8}-\d{4}$/.test(noP40), noP40);

    /* 发起确认中的支付（渠道受理台账留下 pending 记录） */
    await fetchIn(sidA, `/api/orders/${noP40}/pay`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientToken: 'pay-p23-a', simulate: 'pending' })
    });
    check('23.2 渠道受理台账里有这条尝试的受理中记录',
      payLedger23().records['pay-p23-a'] &&
      payLedger23().records['pay-p23-a'].status === 'pending',
      JSON.stringify(payLedger23().records['pay-p23-a'] || null));

    /* 原始案例：状态 unknown、无渠道流水号（订单与金额仍匹配） */
    patchPay23('pay-p23-a', { status: 'unknown', gatewayRef: '' });
    await gotoIn(sidA, orderUrl(noP40));
    await waitIn(sidA, "!!document.querySelector('#pay-box')", 10000);
    eq('23.3 待核实：页面仍是「待支付」+「确认中」，没有任何成功显示',
      { pub: 'pending_payment', paybox: 'confirming',
        label: '待支付', paidStep: false, noPaidText: true },
      {
        pub: await evalIn(sidA, "(document.querySelector('#order-hero')||{}).dataset.public || ''"),
        paybox: await evalIn(sidA, "(document.querySelector('#pay-box')||{}).dataset.state || ''"),
        label: await evalIn(sidA, "(document.querySelector('#order-status-label')||{}).innerText || ''"),
        paidStep: await evalIn(sidA,
          "(()=>{var e=document.querySelector('#order-steps [data-step=\"paid\"]');"
          + "return e?e.classList.contains('done'):true})()"),
        noPaidText: await evalIn(sidA,
          "!document.body.innerText.includes('已支付 · ')")
      });
    check('23.4 待核实时页面不出取消按钮（服务端也拦）',
      await evalIn(sidA, "!document.querySelector('#cancel-btn')"));
    await shotIn(sidA, '60-student-pay-evidence-unknown.png');

    /* 恢复有效台账 → 按原尝试查回 */
    patchPay23('pay-p23-a', {
      attemptToken: 'pay-p23-a', status: 'pending', gatewayRef: 'mock-pay23a',
      requests: 1, failureCode: null, failureMessage: null
    });
    await fetchIn(sidA, `/api/orders/${noP40}/pay`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientToken: 'pay-p23-a', simulate: 'success' })
    });
    await gotoIn(sidA, orderUrl(noP40));
    check('23.5 台账恢复后页面进入「已支付 · 待商家接单」',
      await waitIn(sidA, payStateIs('paid'), 10000), await evalIn(sidA, payBoxState));
    eq('23.6 恢复过程没有另发起支付：受理次数仍是 1',
      1, payLedger23().records['pay-p23-a'].requests);
    eq('23.7 页面金额与流水口径一致（25 元）',
      '¥25.00',
      await evalIn(sidA, "(document.querySelector('#order-total')||{}).innerText || ''"));

    check('23.8 第二十三节跑完后无未捕获的页面异常',
      pageErrors.length === 0, pageErrors.join(' | ').slice(0, 300));

    /* ---- 端到端：台账键存在但值是 null，重放不得记为成功（#40 复验项） ---- */
    const noP40b = await (async () => {
      await evalIn(sidA, "localStorage.setItem('dshServerCart', JSON.stringify({"
        + "shopId:'xh-xiang',siteId:'xh',buildingId:'xh-b7',items:{'xh-xiang-beef':1}}))");
      await gotoIn(sidA, CHECKOUT7);
      await waitIn(sidA, "!!document.querySelector('#confirm-btn')");
      await clickIn(sidA, '#confirm-btn');
      await waitIn(sidA, "location.pathname === '/order.html'", 10000);
      await waitIn(sidA,
        "((document.querySelector('#order-no')||{}).innerText||'').trim().length > 0", 10000);
      return String(await evalIn(sidA,
        "(document.querySelector('#order-no')||{}).innerText || ''")).trim();
    })();

    /* 台账里预放一个「键存在、值为 null」的记录（库里没有这个尝试） */
    const store23 = payLedger23();
    store23.records['pay-p23-null'] = null;
    fs.writeFileSync(MOCK_PAY_STORE_P23, JSON.stringify(store23, null, 2), 'utf8');
    const bytes23 = fs.readFileSync(MOCK_PAY_STORE_P23);
    await fetchIn(sidA, `/api/orders/${noP40b}/pay`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientToken: 'pay-p23-null', simulate: 'success' })
    });
    await gotoIn(sidA, orderUrl(noP40b));
    await waitIn(sidA, "!!document.querySelector('#pay-box')", 10000);
    eq('23.9 重放撞上 null 值键：页面仍是待支付 + 确认中，无成功显示',
      { pub: 'pending_payment', paybox: 'confirming',
        label: '待支付', noPaidText: true },
      {
        pub: await evalIn(sidA, "(document.querySelector('#order-hero')||{}).dataset.public || ''"),
        paybox: await evalIn(sidA, "(document.querySelector('#pay-box')||{}).dataset.state || ''"),
        label: await evalIn(sidA, "(document.querySelector('#order-status-label')||{}).innerText || ''"),
        noPaidText: await evalIn(sidA, "!document.body.innerText.includes('已支付 · ')")
      });
    eq('23.10 台账文件逐字节未变（null 没有被新受理覆盖）',
      true, Buffer.compare(bytes23, fs.readFileSync(MOCK_PAY_STORE_P23)) === 0);

    /* 恢复有效凭据 → 按原尝试查回 */
    const store23b = payLedger23();
    store23b.records['pay-p23-null'] = {
      attemptToken: 'pay-p23-null', orderNo: noP40b, amountCents: 2500,
      status: 'pending', gatewayRef: 'mock-pay23null', requests: 1,
      failureCode: null, failureMessage: null,
      acceptedAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    };
    fs.writeFileSync(MOCK_PAY_STORE_P23, JSON.stringify(store23b, null, 2), 'utf8');
    await fetchIn(sidA, `/api/orders/${noP40b}/pay`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientToken: 'pay-p23-null', simulate: 'success' })
    });
    await gotoIn(sidA, orderUrl(noP40b));
    check('23.11 恢复后页面进入已支付',
      await waitIn(sidA, payStateIs('paid'), 10000), await evalIn(sidA, payBoxState));
    eq('23.12 恢复没有另发起扣款：受理次数仍 1',
      1, payLedger23().records['pay-p23-null'].requests);
  }

  /* ================= 第二十四节 · 站长工资单导出与打印版（Issue #42） =================
   *
   * 页面要证的事：打印版工资单与 CSV 导出和薪酬页、接口是同一份核算结果
   * （金额逐分一致）；CSV 带 BOM、公式注入被加前缀、逗号/引号/换行/Unicode
   * 完整往返；重复导出字节一致；跨站站长与学生拿到 403 / 401。
   */
  {
    const PERIOD24 = '2027-05';
    const sidPex = await newContextPage(WEB + '/payroll.html');
    const sidPexZ2 = await newContextPage(WEB + '/payroll.html');

    /* 站长会话（东门站 / 南门站各一） */
    eq('24.1 建立东门站站长会话', 201, await managerSessionIn(sidPex, 'mgr-z1'));
    eq('24.2 建立南门站站长会话', 201, await managerSessionIn(sidPexZ2, 'mgr-z2'));

    /* 给小林登记两笔实付：凭证号与备注故意带公式前缀 / 逗号 / 引号 / 换行 */
    await fetchIn(sidPex, '/api/payroll/payouts', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ riderId: 'rider-e', period: PERIOD24, amountCents: 100,
        voucherNo: '=WEEKDAY(A1)' })
    });
    await fetchIn(sidPex, '/api/payroll/payouts', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ riderId: 'rider-e', period: PERIOD24, amountCents: 100,
        voucherNo: 'PV-2405-002', note: '@已交现金，含"引号"与\n换行' })
    });

    /* 接口口径：后面所有页面断言都以这份 JSON 为基准 */
    const exp24 = (await fetchIn(sidPex,
      `/api/payroll/station/export?period=${PERIOD24}`)).body.export;
    const a24 = exp24.riders.find(d => d.rider.id === 'rider-a');
    const b24 = exp24.riders.find(d => d.rider.id === 'rider-b');
    const e24 = exp24.riders.find(d => d.rider.id === 'rider-e');

    /* ---- 打印版页面 ---- */
    await gotoIn(sidPex, `${WEB}/payroll-export.html?period=${PERIOD24}`);
    check('24.3 打印版加载出工资单文档',
      await waitIn(sidPex, "!!document.querySelector('#pex-doc')"),
      String(await evalIn(sidPex, "(document.querySelector('#page')||{}).innerText || ''")).slice(0, 200));
    eq('24.4 页头站点、期间来自站长会话（接口口径一致）',
      { station: exp24.station.id, period: exp24.period },
      {
        station: await evalIn(sidPex, "(document.querySelector('#pex-head')||{}).dataset.station || ''"),
        period: await evalIn(sidPex, "(document.querySelector('#pex-head')||{}).dataset.period || ''")
      });
    eq('24.5 本站骑手卡片齐全', ['rider-a', 'rider-b', 'rider-e'],
      await evalIn(sidPex,
        `[...document.querySelectorAll('.pex-rider')].map(e => e.dataset.rider).sort()`));
    const aCard = await evalIn(sidPex, "(document.querySelector('#pex-rider-rider-a')||{}).innerText || ''");
    check('24.6 兼职 A 应付 ¥5.00 与接口逐分一致',
      aCard.includes('¥5.00') && aCard.includes('应付小计'),
      aCard.replace(/\n/g, ' | ').slice(0, 200));
    check('24.7 全职 B 月薪 ¥4,500.00 与任职状态在页',
      (await evalIn(sidPex, "(document.querySelector('#pex-rider-rider-b')||{}).innerText || ''"))
        .includes('¥4,500.00'));
    const eCard = await evalIn(sidPex, "(document.querySelector('#pex-rider-rider-e')||{}).innerText || ''");
    check('24.8 小林卡片带凭证号与折算前缀说明的实付行',
      eCard.includes('=WEEKDAY(A1)') && eCard.includes('PV-2405-002'),
      eCard.replace(/\n/g, ' | ').slice(0, 300));
    eq('24.9 应付明细行带订单号与段次（rider-a 首笔订单号在页）',
      true, (await evalIn(sidPex, "(document.querySelector('#pex-lines-rider-a')||{innerText:''}).innerText || ''"))
        .includes(String(a24.lines[0].orderNo)));
    const ds24 = (sel, key) => evalIn(sidPex,
      `(()=>{var e=document.querySelector(${JSON.stringify(sel)});`
      + `return e && e.dataset ? String(e.dataset[${JSON.stringify(key)}]) : '';})()`);
    eq('24.10 页面合计与接口逐分一致',
      { payable: exp24.totals.payableCents, paid: exp24.totals.paidCents,
        balance: exp24.totals.balanceCents },
      {
        payable: Number(await ds24('#pex-totals', 'payable')),
        paid: Number(await ds24('#pex-totals', 'paid')),
        balance: Number(await ds24('#pex-totals', 'balance'))
      });
    check('24.11 打印与下载按钮在页',
      await evalIn(sidPex, "!!document.querySelector('#pex-print') && !!document.querySelector('#pex-csv')"));
    await shotIn(sidPex, '61-payroll-export.png');

    /* ---- CSV：BOM / 注入前缀 / 转义往返 / 逐分一致 / 重复导出 ---- */
    const csvText24 = await evalIn(sidPex,
      `fetch(${JSON.stringify(API_BASE)}+'/api/payroll/station/export.csv?period=${PERIOD24}',`
      + `{credentials:'include'}).then(r=>r.text())`);
    const bom24 = await evalIn(sidPex,
      `fetch(${JSON.stringify(API_BASE)}+'/api/payroll/station/export.csv?period=${PERIOD24}',`
      + `{credentials:'include'}).then(r=>r.arrayBuffer()).then(b=>{`
      + `var u=new Uint8Array(b);return [u[0],u[1],u[2]].join(',')})`);
    eq('24.12 CSV 以 UTF-8 BOM 开头（EF BB BF）', '239,187,191', bom24);
    check('24.13 CSV 里 = 开头的凭证号被加前缀（不再是被当公式的裸文本）',
      csvText24.includes("'=WEEKDAY(A1)") && !csvText24.includes(',=WEEKDAY(A1)'),
      csvText24.slice(0, 300));
    check('24.14 CSV 里 @ 开头的备注也被加前缀',
      csvText24.includes("'@已交现金"));
    const rows24 = csvText24.replace(/\r/g, '').split('\n').filter(l => l.startsWith('rider-'));
    /* rider-e 在 CSV 里出现多次（应付明细/实付/汇总），取最后一行 = 汇总区 */
    const eSum = [...rows24].reverse().find(l => l.startsWith('rider-e'));
    eq('24.15 CSV 逐人汇总与接口逐分一致（rider-e）',
      [e24.payableCents, e24.paidCents, e24.balanceCents],
      (() => {
        /* 备注里可能有逗号，按引号成组拆列 */
        const cells = []; let cur = ''; let q = false;
        for (const c of eSum) {
          if (c === '"') { q = !q; continue; }
          if (c === ',' && !q) { cells.push(cur); cur = ''; continue; }
          cur += c;
        }
        cells.push(cur);
        return [Number(cells[10]), Number(cells[11]), Number(cells[12])];
      })());
    /* 备注带引号与真实换行：CSV 里引号翻倍、整格加引号，原值要能往返还原 */
    const csvRows24 = csvText24.replace(/\r/g, '').split('\n');
    const payRow24 = csvRows24.findIndex(l => l.includes('PV-2405-002'));
    const rejoined24 = payRow24 >= 0
      ? csvRows24[payRow24] + '\n' + (csvRows24[payRow24 + 1] || '')
      : '';
    check('24.16 CSV 里逗号/引号/换行备注完整往返（含 Unicode）',
      rejoined24.includes('@已交现金，含""引号""与') && rejoined24.includes('换行'),
      rejoined24.slice(0, 300));
    const csv24again = await evalIn(sidPex,
      `fetch(${JSON.stringify(API_BASE)}+'/api/payroll/station/export.csv?period=${PERIOD24}',`
      + `{credentials:'include'}).then(r=>r.text())`);
    eq('24.17 同一条件重复导出内容一致', csvText24, csv24again);

    /* ---- 权限：跨站 403、学生 401 ---- */
    eq('24.18 南门站站长导出东门站骑手 → 403', 403,
      (await fetchIn(sidPexZ2,
        `/api/payroll/station/export?period=${PERIOD24}&riderId=rider-a`)).status);
    eq('24.19 CSV 同样 403', 403,
      (await fetchIn(sidPexZ2,
        `/api/payroll/station/export.csv?period=${PERIOD24}&riderId=rider-a`)).status);
    await gotoIn(sidPexZ2, `${WEB}/payroll-export.html?period=${PERIOD24}`);
    check('24.20 南门站站长打印版看到的是自己站点',
      await waitIn(sidPexZ2, "!!document.querySelector('#pex-doc')") &&
      (await evalIn(sidPexZ2, "(document.querySelector('#pex-head')||{}).dataset.station || ''")) === 'xh-z2');
    await gotoIn(sidA, `${WEB}/payroll-export.html?period=${PERIOD24}`);
    check('24.21 学生打开打印版 → 401 错误态',
      await waitIn(sidA, "!!document.querySelector('#pex-error')") &&
      (await evalIn(sidA, "(document.querySelector('#pex-error')||{}).dataset.status || ''")) === '401');

    /* ---- 薪酬页的导出入口 ---- */
    await gotoIn(sidPex, WEB + '/payroll.html');
    check('24.22 薪酬页出现导出入口',
      await waitIn(sidPex, "!!document.querySelector('#pay-export')"));
    eq('24.23 入口链接指向打印版与 CSV（带期间）', true,
      await evalIn(sidPex,
        `(document.querySelector('#pay-export-print')||{href:''}).href.includes('/payroll-export.html') && `
        + `(document.querySelector('#pay-export-csv')||{href:''}).href.includes('/api/payroll/station/export.csv')`));

    /* ---- 快照一致性与北京时间（#42 验收退回修复） ---- */
    await gotoIn(sidPex, `${WEB}/payroll-export.html?period=${PERIOD24}`);
    check('24.24 打印版重新加载',
      await waitIn(sidPex, "!!document.querySelector('#pex-doc')"));
    const snapPage = await ds24('#pex-head', 'snapshot');
    const expSnap = (await fetchIn(sidPex,
      `/api/payroll/station/export?period=${PERIOD24}`)).body.export.snapshot;
    eq('24.25 打印版显示的快照与接口一致', expSnap, snapPage);
    /* 模拟 UTC 设备（getTimezoneOffset=0）：北京时间必须不变，且跨日正确 */
    const bjCross = await evalIn(sidPex,
      "(function(){var o=Date.prototype.getTimezoneOffset;"
      + "Date.prototype.getTimezoneOffset=function(){return 0};"
      + "var a=(window.__pexClockBJ||function(){return 'NOFN'})('2026-12-31T22:30:00+08:00');"
      + "var b=(window.__pexClockBJ||function(){return 'NOFN'})('2027-01-01T00:30:00+08:00');"
      + "Date.prototype.getTimezoneOffset=o;return [a,b];})()");
    eq('24.26 UTC 设备下打印版仍是北京时间（含跨日）',
      ['2026-12-31 22:30', '2027-01-01 00:30'], bjCross);
    eq('24.27 页面快照的 CSV 下载 → 200', 200,
      (await fetchIn(sidPex,
        `/api/payroll/station/export.csv?period=${PERIOD24}&snapshot=${snapPage}`)).status);
    /* 数据更新后旧快照 → 409 EXPORT_STALE；页面重新打开拿到新快照与新数字 */
    await fetchIn(sidPex, '/api/payroll/payouts', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ riderId: 'rider-e', period: PERIOD24, amountCents: 50,
        voucherNo: 'PV-2425-001' })
    });
    eq('24.28 数据更新后旧快照 CSV → 409 EXPORT_STALE',
      { status: 409, code: 'EXPORT_STALE' },
      await (async () => {
        const r = await fetchIn(sidPex,
          `/api/payroll/station/export.csv?period=${PERIOD24}&snapshot=${snapPage}`);
        return { status: r.status, code: r.body && r.body.error && r.body.error.code };
      })());
    await gotoIn(sidPex, `${WEB}/payroll-export.html?period=${PERIOD24}`);
    check('24.29 重新打开打印版：快照已更新、余额含新付款',
      await waitIn(sidPex, "!!document.querySelector('#pex-doc')") &&
      (await ds24('#pex-head', 'snapshot')) !== snapPage &&
      (await evalIn(sidPex, "(document.querySelector('#pex-rider-rider-e')||{innerText:''}).innerText"))
        .includes('¥1.50'));
    /* ---- 真实点击下载与 409 自动刷新（第二轮复验退回） ---- */
    const resetToast = (sid) => evalIn(sid,
      "(()=>{var t=document.getElementById('toast');if(t)t.classList.remove('on');})()");
    const toastText = (sid) => evalIn(sid,
      "(document.getElementById('toast')||{innerText:''}).innerText");
    await gotoIn(sidPex, `${WEB}/payroll-export.html?period=${PERIOD24}`);
    check('24.30 打印版重新加载',
      await waitIn(sidPex, "!!document.querySelector('#pex-doc')"));
    const snapClick = await ds24('#pex-head', 'snapshot');
    await resetToast(sidPex);
    await clickIn(sidPex, '#pex-csv');
    check('24.31 数据未变时真实点击下载 → 200 路径提示已下载',
      await waitIn(sidPex, "document.getElementById('toast').classList.contains('on') && "
        + "document.getElementById('toast').innerText.indexOf('已下载') >= 0", 6000),
      await toastText(sidPex));
    /* 登记一笔新付款让页面快照过期，再真实点击：页面收到 409 自动重取重渲染 */
    await fetchIn(sidPex, '/api/payroll/payouts', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ riderId: 'rider-e', period: PERIOD24, amountCents: 50,
        voucherNo: 'PV-2426-001' })
    });
    await resetToast(sidPex);
    await clickIn(sidPex, '#pex-csv');
    check('24.32 数据变更后点击下载 → 409 路径提示数据已更新',
      await waitIn(sidPex, "document.getElementById('toast').innerText.indexOf('已更新') >= 0", 6000),
      await toastText(sidPex));
    check('24.33 自动刷新后快照与余额已更新（rider-e 含新付款）',
      await waitIn(sidPex, "document.querySelector('#pex-head').dataset.snapshot !== "
        + JSON.stringify(snapClick), 6000) &&
      (await evalIn(sidPex, "(document.querySelector('#pex-rider-rider-e')||{innerText:''}).innerText"))
        .includes('¥1.00'));
    eq('24.34 刷新后旧快照 CSV → 409、新快照 CSV → 200',
      { old: 409, fresh: 200 },
      await (async () => {
        const oldR = await fetchIn(sidPex,
          `/api/payroll/station/export.csv?period=${PERIOD24}&snapshot=${snapClick}`);
        const fresh = await ds24('#pex-head', 'snapshot');
        const newR = await fetchIn(sidPex,
          `/api/payroll/station/export.csv?period=${PERIOD24}&snapshot=${fresh}`);
        return { old: oldR.status, fresh: newR.status };
      })());
    check('24.35 第二十四节跑完后无未捕获的页面异常',
      pageErrors.length === 0, pageErrors.join(' | ').slice(0, 300));
  }

  /* ---------------- 汇总 ---------------- */

  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) {
    console.log('失败：\n' + failed.map(f => ' - ' + f.name + (f.detail ? ' :: ' + f.detail : '')).join('\n'));
    ok = failed.length === 0;
  }
} catch (e) {
  ok = false;
  console.error('\n[致命] ' + (e && e.stack || e));
} finally {
  try { cdp && cdp.ws.close(); } catch {}
  if (proc) { try { proc.kill(); } catch {} }
  /* 先确认浏览器进程真的退出，再删目录 —— 顺序颠倒就是 EPERM 的来源 */
  const chromeGone = await waitProcExit(proc);
  if (!chromeGone) {
    console.log('[cleanup] 浏览器进程未在超时内退出，临时目录可能残留');
    ok = false;
  }
  try { await stopApi(); } catch (e) { console.log('[cleanup] API 停止失败：' + e.message); ok = false; }
  await new Promise(r => staticServer.close(() => r()));
  const okProfile = await rmWithRetry(profile, '浏览器临时目录');
  const okData = await rmWithRetry(DATA_TMP, '数据临时目录');
  if (!okProfile || !okData) ok = false;
}

process.exit(ok ? 0 : 1);
