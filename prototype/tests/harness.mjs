/* 测试夹具：起一个静态服务 + 用系统 Edge/Chrome 的 headless 模式跑真实点击。
 *
 * acceptance.mjs 与 issue4.mjs 共用这一份，避免两套 CDP 代码各自漂移。
 * 需要 Node 18+（全局 fetch / WebSocket）。Windows 默认找 Edge，
 * 其它平台或自定义浏览器用 EDGE_PATH=/path/to/chrome 指定。
 *
 * 点击一律走 Input.dispatchMouseEvent（不是 element.click()），
 * 每次点击前做命中检测，点不到就抛错，不静默跳过。
 */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.jpg': 'image/jpeg', '.png': 'image/png', '.json': 'application/json'
};

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SHOTS = path.join(ROOT, 'shots');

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

const sleep = ms => new Promise(r => setTimeout(r, ms));

export async function launch({ width = 390, height = 844, scale = 2 } = {}) {
  const BROWSER = findBrowser();
  if (!BROWSER) throw new Error('找不到 Edge/Chrome，可用 EDGE_PATH 指定');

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

  const port = 9600 + Math.floor(Math.random() * 300);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cdp-'));
  const proc = spawn(BROWSER, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
    '--no-default-browser-check', '--disable-extensions', '--mute-audio',
    `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`,
    `--window-size=${width},${height}`, 'about:blank'
  ], { stdio: 'ignore', windowsHide: true });

  let ws = null;
  for (let i = 0; i < 120 && !ws; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find(t => t.type === 'page');
      if (page) ws = page.webSocketDebuggerUrl;
    } catch {}
    if (!ws) await sleep(100);
  }
  if (!ws) throw new Error('浏览器没有在 12 秒内就绪');

  const cdp = await CDP.connect(ws);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: true });

  const pageErrors = [];
  cdp.listeners.set('Runtime.exceptionThrown', [p => pageErrors.push(
    p?.exceptionDetails?.exception?.description || p?.exceptionDetails?.text || 'exception')]);

  async function evaluate(expression) {
    const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('页面执行出错: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  }

  const text = () => evaluate('document.body.innerText');
  /* 只读 store 的公开接口，不改内部状态 */
  const store = expr => evaluate(`(()=>{const s=Store.get(),t=Store.totals(s),c=Store.cartTotals(s);${expr}})()`);

  async function goto(url) {
    const loaded = cdp.once('Page.loadEventFired');
    await cdp.send('Page.navigate', { url });
    await Promise.race([loaded, sleep(6000)]);
    await sleep(280);
  }
  async function hash(h) { await evaluate(`location.hash=${JSON.stringify(h)}`); await sleep(260); }
  async function reload() { await cdp.send('Page.reload', {}); await sleep(700); }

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
    await sleep(190);
  }
  async function type(sel, value) {
    await click(sel);
    await evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(e){e.value='';e.dispatchEvent(new Event('input',{bubbles:true}));}})()`);
    await cdp.send('Input.insertText', { text: value });
    await sleep(220);
  }
  async function shot(name) {
    /* 截图前先收掉 toast：它挡在底栏上，看起来像按钮被压住了 */
    await evaluate("(()=>{var t=document.getElementById('toast');if(t)t.classList.remove('on');})()");
    await sleep(240);
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    await fsp.writeFile(path.join(SHOTS, name), Buffer.from(data, 'base64'));
  }

  const results = [];
  function check(name, cond, detail) {
    results.push({ name, ok: !!cond, detail: cond ? '' : (detail || '') });
    console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : '  ← ' + (detail || '')}`);
    return !!cond;
  }
  /* 记录一条「预期值 / 实际值」，不参与通过判定，用于交付说明里的对照表 */
  const rows = [];
  function expect(name, want, got) {
    const ok = JSON.stringify(want) === JSON.stringify(got);
    rows.push({ name, want, got, ok });
    console.log(`${ok ? 'SAME' : 'DIFF'}  ${name}  预期 ${JSON.stringify(want)} / 实际 ${JSON.stringify(got)}`);
    return ok;
  }

  async function finish() {
    const failed = results.filter(r => !r.ok);
    console.log(`\n${results.length - failed.length}/${results.length} 通过`);
    if (failed.length) console.log('失败：\n' + failed.map(f => ' - ' + f.name + (f.detail ? ' :: ' + f.detail : '')).join('\n'));
    try { cdp.ws.close(); } catch {}
    proc.kill();
    server.close();
    await sleep(250);
    fs.rmSync(profile, { recursive: true, force: true });
    return failed.length;
  }

  return { BASE, cdp, evaluate, text, store, goto, hash, reload, click, type, shot, check, expect, rows, results, pageErrors, finish };
}

export { sleep };
