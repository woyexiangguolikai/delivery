/* HTTP 层。
 *
 * 只做三件事：取参数、调 repo、把错误变成稳定错误体。
 * 「能不能送」这类判断在 repo 里用数据说话；
 * 「这个入口现在开不开」在 mode.ts 里判定，这里只负责执行。
 */
import express, { type NextFunction, type Request, type Response } from 'express';
import { randomUUID } from 'node:crypto';
import type { Db } from './db.ts';
import { ApiError, bad, forbidden } from './errors.ts';
import { isLoopbackOrigin, resolveMode, type Mode } from './mode.ts';
import * as repo from './repo.ts';
import { mockRefundLedgerState, mockRefundRecords } from './payment.ts';
import {
  ALLOW_LOOPBACK_ORIGIN, CORS_ORIGINS, PROTOTYPE_DIR, PUBLIC_DIR, SERVE_STATIC
} from './config.ts';

type Handler = (req: Request, res: Response) => Promise<unknown>;

/** express 4 不会自动捕获 async 异常，统一包一层 */
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => {
  fn(req, res).catch(next);
};

function need(v: unknown, name: string): string {
  if (typeof v !== 'string' || !v.trim()) {
    throw bad('MISSING_PARAM', `缺少参数 ${name}`);
  }
  return v.trim();
}

/**
 * 数量只接受正整数。
 * 0、负数、小数、以及 "2.5" / "abc" 这类字符串一律拒绝 ——
 * 放过去会算出「0 元订单」或把小数金额带进分。
 * 整数写法（2 或 "2"）都收，前端两种都可能发。
 */
function parseQty(raw: unknown, index: number): number {
  const n = typeof raw === 'string' && /^[1-9]\d*$/.test(raw.trim())
    ? Number(raw.trim())
    : typeof raw === 'number' ? raw : NaN;

  if (!Number.isInteger(n) || n < 1) {
    throw bad('BAD_QTY',
      `items[${index}].qty 必须是正整数，收到 ${JSON.stringify(raw)}`);
  }
  if (n > 99) {
    throw bad('BAD_QTY', `items[${index}].qty 不能超过 99，收到 ${n}`);
  }
  return n;
}

/* 本地测试会话：身份只从这条 HttpOnly cookie 对应的服务端会话取。
 *  客户端改 URL、改请求体、改 X-Student-Id 都换不了身份 ——
 *  它手上只有自己那条 cookie。 */
const SESSION_COOKIE = 'dsh_sid';
/* 商家会话单独一条 cookie：学生身份与商家身份互不覆盖。
 *  商家接口只认这条，学生接口只认上面那条。 */
const MERCHANT_COOKIE = 'dsh_mid';
/* 骑手会话第三条 cookie：三种身份各走各的门，互不顶替。 */
const RIDER_COOKIE = 'dsh_rid';

function readCookie(req: Request, name: string): string {
  const raw = req.headers.cookie;
  if (!raw) return '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return '';
}

export interface AppOptions {
  serveStatic?: boolean;
  /** 「请求开启」演示能力；是否真的开启仍由生产模式否决 */
  demoEnabled?: boolean;
  isProd?: boolean;
  /** 精确允许的跨域来源；默认取 CORS_ORIGINS */
  corsOrigins?: string[];
  /** 是否放行任意回环来源；默认「非生产且未显式关闭」 */
  allowLoopbackOrigin?: boolean;
}

/** 演示控制台相关的静态资源路径 */
const CONSOLE_PATHS = new Set(['/console.html', '/console.js', '/console.css']);

export function createApp(db: Db, options: AppOptions = {}): express.Express {
  const envMode = resolveMode();
  const isProd = options.isProd ?? envMode.isProd;
  const requested = options.demoEnabled ?? envMode.demoEnabled;
  /* 再走一遍 resolveMode：即使调用方把 demoEnabled 写死成 true，
     只要 isProd 为真，结果仍然是关闭。这条规则只有一处实现。 */
  const mode: Mode = resolveMode({
    nodeEnv: isProd ? 'production' : 'development',
    demoOps: requested ? '1' : ''
  });

  const serveStatic = options.serveStatic ?? SERVE_STATIC;
  const demoEnabled = mode.demoEnabled;
  const corsOrigins = new Set(options.corsOrigins ?? CORS_ORIGINS);
  const allowLoopback = options.allowLoopbackOrigin ?? (ALLOW_LOOPBACK_ORIGIN && !mode.isProd);

  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);
  app.use(express.json({ limit: '128kb' }));

  /* ---------------- 跨域 ----------------
     只对「允许的来源」回写 Access-Control-Allow-Origin，其余不回写，浏览器自己会拦。
     写接口能不能用不看来源，看演示模式 —— 跨域只是浏览器的一道门，不是权限。 */
  app.use('/api', (req, res, next) => {
    res.setHeader('Vary', 'Origin');
    res.setHeader('Cache-Control', 'no-store');

    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
    const allowed = !!origin && (corsOrigins.has(origin) || (allowLoopback && isLoopbackOrigin(origin)));

    if (allowed) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      /* 会话 cookie 要随跨源请求一起发，凭据模式下 Origin 必须是具体值（已回写） */
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Max-Age', '600');
    }

    if (req.method === 'OPTIONS') {
      if (!origin || allowed) { res.status(204).end(); return; }
      res.status(403).json({
        error: { code: 'ORIGIN_NOT_ALLOWED', message: '这个来源不允许跨域访问本服务' }
      });
      return;
    }
    next();
  });

  /* ---------------- 演示入口的闸门 ----------------
     判定在服务端：即使有人绕过页面直接 curl 写接口，也一样被挡。 */
  const demoGate = (_req: Request, _res: Response, next: NextFunction) => {
    if (!demoEnabled) {
      next(forbidden('DEMO_DISABLED',
        '本机演示模式未开启，这个接口不对当前环境开放'));
      return;
    }
    next();
  };

  /* ---------------- 公开查询 ---------------- */

  app.get('/api/health', wrap(async (_req, res) => {
    res.json({
      ok: true,
      driver: db.driver,
      mode: { demoEnabled, prod: mode.isProd, reason: mode.reason },
      server: await db.serverVersion(),
      now: new Date().toISOString()
    });
  }));

  app.get('/api/sites', wrap(async (_req, res) => {
    res.json({ sites: await repo.listSites(db) });
  }));

  app.get('/api/sites/:siteId/buildings', wrap(async (req, res) => {
    const siteId = need(req.params.siteId, 'siteId');
    res.json({ siteId, buildings: await repo.buildingsOf(db, siteId) });
  }));

  /* 首页：选定校区 + 楼栋后，返回这栋楼能点的店 */
  app.get('/api/shops', wrap(async (req, res) => {
    const siteId = need(req.query.siteId, 'siteId');
    const buildingId = need(req.query.buildingId, 'buildingId');
    res.json(await repo.shopsAt(db, siteId, buildingId));
  }));

  /* 门店页：门店 + 该楼栋下的配送约定 + 菜单 */
  app.get('/api/shops/:shopId', wrap(async (req, res) => {
    const shopId = need(req.params.shopId, 'shopId');
    const siteId = need(req.query.siteId, 'siteId');
    const buildingId = need(req.query.buildingId, 'buildingId');
    res.json(await repo.shopDetail(db, siteId, buildingId, shopId));
  }));

  /* 结算报价：只读。客户端只说「哪道菜、几份」，
     单价与合计一律由服务端按数据库与规则算 —— 请求里带了也不看。 */
  app.post('/api/quote', wrap(async (req, res) => {
    const siteId = need(req.body?.siteId, 'siteId');
    const buildingId = need(req.body?.buildingId, 'buildingId');
    const shopId = need(req.body?.shopId, 'shopId');

    const rawItems = req.body?.items;
    if (!Array.isArray(rawItems) || rawItems.length === 0) {
      throw bad('EMPTY_CART', '购物车是空的，没有可报价的菜品');
    }

    const items = rawItems.map((it: any, i: number) => ({
      dishId: need(it?.dishId, `items[${i}].dishId`),
      qty: parseQty(it?.qty, i)
    }));

    res.json({ quote: await repo.quote(db, { siteId, buildingId, shopId, items }) });
  }));

  /* ---------------- 本地测试会话 ----------------
   *
   * 只有显式开启的本机测试模式（DEMO_OPS=1 且非生产）才有创建入口。
   * 默认模式与生产模式下这个 POST 直接 403，没有任何办法「选一个学生」，
   * 于是订单接口必然 401 —— 公开查询不受影响。
   */
  const findSession = async (req: Request) => {
    /* 测试会话只在「显式开启的本机测试模式」里算数：
       生产模式即使带着一个早先建立的测试 cookie，也不认 —— 没有可信身份来源。 */
    if (!demoEnabled) return null;
    const sid = readCookie(req, SESSION_COOKIE);
    return sid ? repo.sessionStudent(db, sid) : null;
  };

  app.get('/api/session', wrap(async (req, res) => {
    const s = await findSession(req);
    if (!s) {
      res.status(401).json({
        error: { code: 'SESSION_REQUIRED', message: '还没有建立测试会话' }
      });
      return;
    }
    res.json({ session: { studentId: s.studentId, studentName: s.studentName } });
  }));

  app.post('/api/session', demoGate, wrap(async (req, res) => {
    const studentId = need(req.body?.studentId, 'studentId');
    const s = await repo.createSession(db, studentId);
    res.cookie(SESSION_COOKIE, s.id, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: 24 * 3600 * 1000
    });
    res.status(201).json({ session: { studentId: s.studentId, studentName: s.studentName } });
  }));

  /* 退出只清掉自己那条会话，不能用来换身份 */
  app.delete('/api/session', wrap(async (req, res) => {
    const sid = readCookie(req, SESSION_COOKIE);
    if (sid) await repo.dropSession(db, sid);
    res.clearCookie(SESSION_COOKIE, { path: '/' });
    res.status(204).end();
  }));

  /* ---------------- 待支付订单 ----------------
     创建订单是产品本身的写操作（不是演示能力），任何模式下都开放；
     但身份必须来自会话，没有会话就 401。 */

  const requireSession = async (req: Request) => {
    const s = await findSession(req);
    if (!s) {
      throw new ApiError(401, 'SESSION_REQUIRED',
        '没有可信身份：请先在已开启的本机测试模式下建立会话');
    }
    return s;
  };

  app.post('/api/orders', wrap(async (req, res) => {
    const sess = await requireSession(req);

    const siteId = need(req.body?.siteId, 'siteId');
    const buildingId = need(req.body?.buildingId, 'buildingId');
    const shopId = need(req.body?.shopId, 'shopId');

    const rawItems = req.body?.items;
    if (!Array.isArray(rawItems) || rawItems.length === 0) {
      throw bad('EMPTY_CART', '购物车是空的，不能下单');
    }
    const items = rawItems.map((it: any, i: number) => ({
      dishId: need(it?.dishId, `items[${i}].dishId`),
      qty: parseQty(it?.qty, i)
    }));

    /* 幂等键由前端在「这次提交」里生成一次，双击与超时重试都用同一个 */
    const clientToken = need(req.body?.clientToken, 'clientToken');
    if (clientToken.length < 8 || clientToken.length > 64) {
      throw bad('BAD_PARAM', 'clientToken 长度需在 8–64 之间');
    }

    /* 学生对过的价：服务端会拿它和自己重算的结果比，不一致就要求重新确认 */
    const expected = req.body?.expected;
    if (!expected || !Number.isInteger(expected.totalCents)) {
      throw bad('MISSING_PARAM', '缺少 expected.totalCents（学生确认过的合计）');
    }

    /* 备注只存不参与计价：长度上限挡住「把整段文本塞进订单」这类用法 */
    const rawNote = req.body?.note;
    if (rawNote !== undefined && typeof rawNote !== 'string') {
      throw bad('BAD_PARAM', 'note 必须是字符串');
    }
    const note = typeof rawNote === 'string' ? rawNote.trim() : '';
    if (note.length > 100) {
      throw bad('BAD_PARAM', 'note 最长 100 个字');
    }

    const r = await repo.createOrder(db, sess.studentId, {
      siteId, buildingId, shopId, items, clientToken, expected, note
    });
    res.status(r.idempotent ? 200 : 201).json({ order: r.order, idempotent: r.idempotent });
  }));

  app.get('/api/orders', wrap(async (req, res) => {
    const sess = await requireSession(req);
    res.json({ orders: await repo.listOrders(db, sess.studentId) });
  }));

  app.get('/api/orders/:no', wrap(async (req, res) => {
    const sess = await requireSession(req);
    res.json({ order: await repo.getOrder(db, sess.studentId, need(req.params.no, 'no')) });
  }));

  /* ---------------- 本地模拟支付 ----------------
   * 资金操作只在「显式开启的本机演示模式」可用：默认模式与生产模式
     直接 403（即使生产误设 DEMO_OPS=1，resolveMode 也不会让 demoEnabled 为真）。
     金额只取订单快照，请求里带 amountCents 也不看。 */

  app.post('/api/orders/:no/pay', demoGate, wrap(async (req, res) => {
    const sess = await requireSession(req);
    const no = need(req.params.no, 'no');

    const clientToken = need(req.body?.clientToken, 'clientToken');
    if (clientToken.length < 8 || clientToken.length > 64) {
      throw bad('BAD_PARAM', 'clientToken 长度需在 8–64 之间');
    }

    /* 演示用：让渠道稳定地成功 / 失败 / 返回未知。生产里这个入口根本进不来。 */
    const simulate = req.body?.simulate;
    if (simulate !== undefined && !['success', 'failure', 'pending'].includes(simulate)) {
      throw bad('BAD_PARAM', 'simulate 只能是 success / failure / pending');
    }

    const r = await repo.payOrder(db, sess.studentId, no, { clientToken, simulate });
    res.status(200).json({
      payment: r.payment, order: r.order, outcome: r.outcome, reused: r.reused
    });
  }));

  /* 支付记录：只读，只给本人。用于「结果未知时先查原尝试」。 */
  app.get('/api/orders/:no/payments', wrap(async (req, res) => {
    const sess = await requireSession(req);
    res.json({ payment: await repo.paymentsOf(db, sess.studentId, need(req.params.no, 'no')) });
  }));

  /* ---------------- 学生取消（未支付 / 已支付未接单） ----------------
   * 只对「本人 + 待支付或已支付待接单」开放，其余一律拒绝：
   *   别人的单 → 404（不泄露存在性）；没有会话 → 401；
   *   已接单或更后面 → 409 ORDER_NOT_CANCELLABLE；
   *   支付结果未知（有确认中的尝试）→ 409 PAYMENT_RESULT_UNKNOWN，先核对原尝试。
   * 未支付取消不产生任何资金记录；已支付取消连带一笔全额模拟退款，
   * 所以和支付一样挂在演示闸门后面：默认与生产模式连入口都不给（403）。 */
  app.post('/api/orders/:no/cancel', demoGate, wrap(async (req, res) => {
    const sess = await requireSession(req);

    /* 说明是可选的，最长 100 字（repo 里也挡一次，接口层先给出明确参数错误） */
    const rawReason = req.body?.reason;
    if (rawReason !== undefined && typeof rawReason !== 'string') {
      throw bad('BAD_PARAM', 'reason 必须是字符串');
    }

    /* 演示用：让渠道稳定地成功 / 失败 / 返回未知。生产里这个入口根本进不来。 */
    const simulate = req.body?.simulate;
    if (simulate !== undefined && !['success', 'failure', 'pending'].includes(simulate)) {
      throw bad('BAD_PARAM', 'simulate 只能是 success / failure / pending');
    }

    const r = await repo.cancelOrder(db, sess.studentId, need(req.params.no, 'no'), {
      reason: typeof rawReason === 'string' ? rawReason : '',
      simulate
    });
    res.status(r.changed ? 201 : 200).json({
      order: r.order, action: r.action, changed: r.changed,
      previousStatus: r.previousStatus, refund: r.refund, queried: r.queried,
      initiatedAfterQuery: r.initiatedAfterQuery, notAccepted: r.notAccepted,
      evidenceIssue: r.evidenceIssue,
      by: { studentId: sess.studentId, studentName: sess.studentName }
    });
  }));

  /* ---------------- 商家工作台 ----------------
   * 身份来自另一条 HttpOnly cookie（dsh_mid）对应的商家会话。
   * 门店由「会话 → 员工 → 门店」推出：请求里带 shopId 也一律不读，
   * 因此另一家商户拿不到、也动不了这家的单。
   *
   * 会话只在「显式开启的本机测试模式」里算数 ——
   * 默认模式与生产模式既没有创建入口，也不认早先建好的 cookie。
   */

  const findMerchant = async (req: Request) => {
    if (!demoEnabled) return null;
    const mid = readCookie(req, MERCHANT_COOKIE);
    return mid ? repo.merchantSession(db, mid) : null;
  };

  const requireMerchant = async (req: Request) => {
    const m = await findMerchant(req);
    if (!m) {
      throw new ApiError(401, 'MERCHANT_SESSION_REQUIRED',
        '没有可信商家身份：请先在已开启的本机测试模式下建立商家会话');
    }
    return m;
  };

  app.get('/api/merchant/session', wrap(async (req, res) => {
    const m = await findMerchant(req);
    if (!m) {
      res.status(401).json({
        error: { code: 'MERCHANT_SESSION_REQUIRED', message: '还没有建立商家会话' }
      });
      return;
    }
    res.json({
      session: {
        staffId: m.id, staffName: m.name, role: m.role,
        shopId: m.shopId, shopName: m.shopName
      }
    });
  }));

  app.post('/api/merchant/session', demoGate, wrap(async (req, res) => {
    const staffId = need(req.body?.staffId, 'staffId');
    const m = await repo.createMerchantSession(db, staffId);
    res.cookie(MERCHANT_COOKIE, m.sessionId, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: 24 * 3600 * 1000
    });
    res.status(201).json({
      session: {
        staffId: m.id, staffName: m.name, role: m.role,
        shopId: m.shopId, shopName: m.shopName
      }
    });
  }));

  app.delete('/api/merchant/session', wrap(async (req, res) => {
    const mid = readCookie(req, MERCHANT_COOKIE);
    if (mid && demoEnabled) await repo.dropMerchantSession(db, mid);
    res.clearCookie(MERCHANT_COOKIE, { path: '/' });
    res.status(204).end();
  }));

  /* 本店队列：只按会话推出的门店取，未支付的单不会出现在这里 */
  app.get('/api/merchant/queue', wrap(async (req, res) => {
    const m = await requireMerchant(req);
    res.json(await repo.merchantQueue(db, m));
  }));

  /* 接单与出餐。重复请求返回 changed=false，不重复推进、不重复记事件。 */
  const merchantMove = (action: repo.MerchantAction) => wrap(async (req, res) => {
    const m = await requireMerchant(req);
    const r = await repo.merchantTransition(db, m, need(req.params.no, 'no'), action);
    res.json({
      order: r.order, action: r.action, changed: r.changed,
      previousStatus: r.previousStatus,
      by: { staffId: m.id, staffName: m.name, shopId: m.shopId }
    });
  });

  app.post('/api/merchant/orders/:no/accept', merchantMove('accept'));
  app.post('/api/merchant/orders/:no/serve', merchantMove('serve'));

  /* 拒单 + 本地模拟全额退款。拒单事件与退款请求同一事务落库；
     重复请求返回 changed=false 并带回当前退款结果（处理中则查原尝试）。
     挂演示闸门：退款是模拟资金动作，没开本机演示时连入口都不给。 */
  app.post('/api/merchant/orders/:no/reject', demoGate, wrap(async (req, res) => {
    const m = await requireMerchant(req);
    const r = await repo.rejectOrder(db, m, need(req.params.no, 'no'), {
      reason: typeof req.body?.reason === 'string' ? req.body.reason : '',
      simulate: req.body?.simulate
    });
    res.status(r.changed ? 201 : 200).json({
      order: r.order, action: r.action, changed: r.changed,
      previousStatus: r.previousStatus, refund: r.refund, queried: r.queried,
      evidenceIssue: r.evidenceIssue,
      by: { staffId: m.id, staffName: m.name, shopId: m.shopId }
    });
  }));

  /* 已有拒单单据的退款恢复：不改订单、不重写事件，只把那条退款往前推。
     「渠道从没收到」→ 用原退款号补发；「渠道已受理」→ 查回结论，不再发第二笔。 */
  app.post('/api/merchant/orders/:no/refund/retry', demoGate, wrap(async (req, res) => {
    const m = await requireMerchant(req);
    const r = await repo.retryRefund(db, m, need(req.params.no, 'no'));
    res.json({
      order: r.order, refund: r.refund,
      queried: r.queried, initiatedAfterQuery: r.initiatedAfterQuery,
      evidenceIssue: r.evidenceIssue,
      by: { staffId: m.id, staffName: m.name, shopId: m.shopId }
    });
  }));

  /* ---------------- 少餐售后（已送达订单的部分退款） ----------------
   * 学生只对自己的单发起；商家只能处理本店的单（别家店 404）。
   * 同意会真的发起一笔部分退款，所以挂在演示闸门后面。
   */
  app.post('/api/orders/:no/after-sales', wrap(async (req, res) => {
    const sess = await requireSession(req);
    const r = await repo.createAfterSales(db, sess.studentId, need(req.params.no, 'no'), {
      items: Array.isArray(req.body?.items) ? req.body.items : [],
      reason: typeof req.body?.reason === 'string' ? req.body.reason : ''
    });
    res.status(201).json(r);
  }));

  app.get('/api/orders/:no/after-sales', wrap(async (req, res) => {
    const sess = await requireSession(req);
    res.json(await repo.afterSalesForStudent(db, sess.studentId, need(req.params.no, 'no')));
  }));

  app.get('/api/merchant/after-sales', wrap(async (req, res) => {
    const m = await requireMerchant(req);
    res.json(await repo.merchantAfterSalesInbox(db, m));
  }));

  app.get('/api/merchant/orders/:no/after-sales', wrap(async (req, res) => {
    const m = await requireMerchant(req);
    res.json(await repo.merchantAfterSales(db, m, need(req.params.no, 'no')));
  }));

  app.post('/api/merchant/after-sales/:requestNo/approve', demoGate, wrap(async (req, res) => {
    const m = await requireMerchant(req);
    const r = await repo.decideAfterSales(db, m, need(req.params.requestNo, 'requestNo'), 'approve');
    res.json({ request: r.request, changed: r.changed, evidenceIssue: r.evidenceIssue });
  }));

  app.post('/api/merchant/after-sales/:requestNo/reject', wrap(async (req, res) => {
    const m = await requireMerchant(req);
    const r = await repo.decideAfterSales(db, m, need(req.params.requestNo, 'requestNo'), 'reject');
    res.json({ request: r.request, changed: r.changed });
  }));

  /* ---------------- 骑手履约 ----------------
   * 身份来自 dsh_rid 对应的骑手会话；站点与校区由会话推到骑手再推到站点。
   * 请求里带 riderId / stationId 都不参与授权（入站时选的中转站除外，
   * 那是个业务参数，且必须属于这张订单的校区）。
   */

  const findRider = async (req: Request) => {
    if (!demoEnabled) return null;
    const rid = readCookie(req, RIDER_COOKIE);
    return rid ? repo.riderSession(db, rid) : null;
  };

  const requireRider = async (req: Request) => {
    const r = await findRider(req);
    if (!r) {
      throw new ApiError(401, 'RIDER_SESSION_REQUIRED',
        '没有可信骑手身份：请先在已开启的本机测试模式下建立骑手会话');
    }
    return r;
  };

  const riderOf = (r: repo.RiderSessionInfo) => ({
    riderId: r.id, riderName: r.name, employment: r.employment,
    stationId: r.stationId, stationName: r.stationName,
    siteId: r.siteId, siteName: r.siteName
  });

  app.get('/api/rider/session', wrap(async (req, res) => {
    const r = await findRider(req);
    if (!r) {
      res.status(401).json({
        error: { code: 'RIDER_SESSION_REQUIRED', message: '还没有建立骑手会话' }
      });
      return;
    }
    res.json({ session: riderOf(r) });
  }));

  app.post('/api/rider/session', demoGate, wrap(async (req, res) => {
    const riderId = need(req.body?.riderId, 'riderId');
    const r = await repo.createRiderSession(db, riderId);
    res.cookie(RIDER_COOKIE, r.sessionId, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: 24 * 3600 * 1000
    });
    res.status(201).json({ session: riderOf(r) });
  }));

  app.delete('/api/rider/session', wrap(async (req, res) => {
    const rid = readCookie(req, RIDER_COOKIE);
    if (rid && demoEnabled) await repo.dropRiderSession(db, rid);
    res.clearCookie(RIDER_COOKIE, { path: '/' });
    res.status(204).end();
  }));

  /* 任务板：可抢的、我手上的、我刚完成的 */
  app.get('/api/rider/board', wrap(async (req, res) => {
    const r = await requireRider(req);
    res.json(await repo.riderBoard(db, r));
  }));

  /* 入站可选的中转站：只给本校区，跨校的站不在选项里 */
  app.get('/api/rider/stations', wrap(async (req, res) => {
    const r = await requireRider(req);
    res.json({ stations: await repo.listStations(db, r.siteId) });
  }));

  const taskId = (req: Request) => {
    const n = Number(req.params.id);
    if (!Number.isInteger(n) || n < 1) throw bad('BAD_PARAM', '任务编号不合法');
    return n;
  };

  const riderMove = (
    action: 'claim' | 'pickup' | 'arrive' | 'deliver',
    fn: (db: Db, rider: repo.RiderSessionInfo, req: Request) => Promise<repo.DeliveryChange>
  ) => wrap(async (req, res) => {
    const r = await requireRider(req);
    const change = await fn(db, r, req);
    res.json({
      task: change.task, order: change.order,
      action: change.action, changed: change.changed,
      previousStatus: change.previousStatus,
      by: riderOf(r)
    });
  });

  app.post('/api/rider/tasks/:id/claim', riderMove('claim', (d, r, req) =>
    repo.claimTask(d, r, taskId(req))));
  app.post('/api/rider/tasks/:id/pickup', riderMove('pickup', (d, r, req) =>
    repo.pickupTask(d, r, taskId(req))));
  app.post('/api/rider/tasks/:id/arrive', riderMove('arrive', (d, r, req) =>
    repo.arriveStation(d, r, taskId(req), need(req.body?.stationId, 'stationId'))));
  app.post('/api/rider/tasks/:id/deliver', riderMove('deliver', (d, r, req) =>
    repo.deliverTask(d, r, taskId(req))));

  /* ---------------- 骑手薪酬 ----------------
   * 两种身份各看各的：
   *   骑手 → 只有自己那本账（riderId 来自会话，请求里带也不读）
   *   站长 → 只有自己站点的人与账（站点来自会话）
   * 期间统一按北京时间 YYYY-MM，默认当前月。
   */

  const MANAGER_COOKIE = 'dsh_mgr';

  const findManager = async (req: Request) => {
    if (!demoEnabled) return null;
    const mid = readCookie(req, MANAGER_COOKIE);
    return mid ? repo.managerSession(db, mid) : null;
  };

  const requireManager = async (req: Request) => {
    const m = await findManager(req);
    if (!m) {
      throw new ApiError(401, 'MANAGER_SESSION_REQUIRED',
        '没有可信站长身份：请先在已开启的本机测试模式下建立站长会话');
    }
    return m;
  };

  const managerOf = (m: repo.ManagerSessionInfo) => ({
    managerId: m.id, managerName: m.name,
    stationId: m.stationId, stationName: m.stationName,
    siteId: m.siteId, siteName: m.siteName
  });

  /* 期间参数：不传就取当前北京时间所在月 */
  const periodOf = (raw: unknown): string => {
    if (raw === undefined || raw === null || raw === '') {
      return repo.periodOf(new Date());
    }
    const p = need(raw, 'period');
    if (!/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(p)) {
      throw bad('BAD_PERIOD', `period 要写成 YYYY-MM，收到 ${p}`);
    }
    return p;
  };

  app.get('/api/manager/session', wrap(async (req, res) => {
    const m = await findManager(req);
    if (!m) {
      res.status(401).json({
        error: { code: 'MANAGER_SESSION_REQUIRED', message: '还没有建立站长会话' }
      });
      return;
    }
    res.json({ session: managerOf(m) });
  }));

  app.post('/api/manager/session', demoGate, wrap(async (req, res) => {
    const managerId = need(req.body?.managerId, 'managerId');
    const m = await repo.createManagerSession(db, managerId);
    res.cookie(MANAGER_COOKIE, m.sessionId, {
      httpOnly: true, sameSite: 'lax', path: '/', maxAge: 24 * 3600 * 1000
    });
    res.status(201).json({ session: managerOf(m) });
  }));

  app.delete('/api/manager/session', wrap(async (req, res) => {
    const mid = readCookie(req, MANAGER_COOKIE);
    if (mid && demoEnabled) await repo.dropManagerSession(db, mid);
    res.clearCookie(MANAGER_COOKIE, { path: '/' });
    res.status(204).end();
  }));

  /* 单价表：页面展示「当时生效的单价」用 */
  app.get('/api/payroll/rates', wrap(async (_req, res) => {
    res.json({ rates: await repo.listPayRates(db) });
  }));

  /* 骑手：自己的账。请求里带 riderId / staffId 都不参与身份判断。 */
  app.get('/api/payroll/me', wrap(async (req, res) => {
    const r = await requireRider(req);
    const period = periodOf(req.query.period);
    res.json({ payroll: await repo.payrollDetail(db, r.id, period) });
  }));

  /* 站长：本站点的薪资总览 */
  app.get('/api/payroll/station', wrap(async (req, res) => {
    const m = await requireManager(req);
    const period = periodOf(req.query.period);
    res.json({ payroll: await repo.stationPayroll(db, m, period) });
  }));

  /* 站长：某个骑手的明细 —— 必须是自己站点的人 */
  app.get('/api/payroll/riders/:riderId', wrap(async (req, res) => {
    const m = await requireManager(req);
    const riderId = need(req.params.riderId, 'riderId');
    const rider = (await db.query(`select station_id from riders where id = $1`, [riderId]))[0];
    if (!rider) throw repo.notFoundRider(riderId);
    if (rider.station_id !== m.stationId) {
      throw forbidden('NOT_YOUR_STATION', '这位骑手不在你负责的站点',
        { riderStationId: rider.station_id, managerStationId: m.stationId });
    }
    const period = periodOf(req.query.period);
    res.json({ payroll: await repo.payrollDetail(db, riderId, period) });
  }));

  /* 站长工资单导出（只读，#42）：站点只由会话推出，riderId 是可选过滤
     且必须本站的人。导出不写库、不改任何付款或核算结果。 */
  const exportRiderOf = (req: Request): string | null => {
    const v = req.query.riderId;
    return typeof v === 'string' && v ? v : null;
  };

  /* JSON 版：打印页用它渲染，页面与 CSV 金额来自同一份文档 */
  app.get('/api/payroll/station/export', wrap(async (req, res) => {
    const m = await requireManager(req);
    const period = periodOf(req.query.period);
    res.json({ export: await repo.stationPayrollExport(db, m, period, exportRiderOf(req)) });
  }));

  /* CSV 版：UTF-8 带 BOM 下载；不含生成时间，同一份数据重复导出逐字节一致。
     带 snapshot 参数时做一致性核对：打印页拿到的 JSON 指纹若与当前数据不符，
     返回 409 EXPORT_STALE，页面据此自动刷新，避免「旧页面 + 新 CSV」错位。 */
  app.get('/api/payroll/station/export.csv', wrap(async (req, res) => {
    const m = await requireManager(req);
    const period = periodOf(req.query.period);
    const doc = await repo.stationPayrollExport(db, m, period, exportRiderOf(req));
    const want = typeof req.query.snapshot === 'string' ? req.query.snapshot : '';
    if (want && want !== doc.snapshot) {
      throw new ApiError(409, 'EXPORT_STALE', '工资单数据已更新，与页面展示的快照不一致',
        { current: doc.snapshot, expected: want });
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition',
      `attachment; filename="payroll-${m.stationId}-${period}.csv"`);
    res.status(200).send(repo.payrollCsv(doc));
  }));

  /* 站长：登记一笔线下实付 */
  app.post('/api/payroll/payouts', wrap(async (req, res) => {
    const m = await requireManager(req);
    const amount = Number(req.body?.amountCents);
    if (!Number.isFinite(amount)) throw bad('BAD_AMOUNT', '缺少 amountCents');
    const r = await repo.registerPayout(db, m, {
      riderId: need(req.body?.riderId, 'riderId'),
      period: periodOf(req.body?.period),
      amountCents: Math.round(amount),
      voucherNo: need(req.body?.voucherNo, 'voucherNo'),
      paidAt: typeof req.body?.paidAt === 'string' ? req.body.paidAt : undefined,
      note: typeof req.body?.note === 'string' ? req.body.note : ''
    });
    res.status(r.changed ? 201 : 200).json({
      payout: r.payout, changed: r.changed, duplicate: r.duplicate,
      payroll: r.detail, by: managerOf(m)
    });
  }));

  /* ---------------- 站长：日终收退款对账（只读） ----------------
   * 站点来自站长会话，查询参数里带 stationId 也不读 —— 跨站既进不了汇总，
   * 也读不到明细。日期按北京时间解释：YYYY-MM-DD，不传就用北京时间的今天。
   */
  const closeDateOf = (raw: unknown): string => {
    if (raw === undefined || raw === null || raw === '') {
      return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    }
    return need(raw, 'date');
  };

  app.get('/api/manager/daily-close', wrap(async (req, res) => {
    const m = await requireManager(req);
    const date = closeDateOf(req.query.date);
    res.json({ close: await repo.stationDailyClose(db, m, date) });
  }));

  /* 明细入口：点某笔单据看这一单的全部资金动作；不是本站的订单 404 */
  app.get('/api/manager/daily-close/orders/:no', wrap(async (req, res) => {
    const m = await requireManager(req);
    const no = need(req.params.no, 'no');
    res.json({ detail: await repo.stationOrderMoney(db, m, no) });
  }));

  /* ---------------- 演示接口（默认关闭） ---------------- */

  app.get('/api/demo/overview', demoGate, wrap(async (_req, res) => {
    res.json(await repo.demoOverview(db));
  }));

  /* 本机测试用的商家员工清单：只在本机测试模式下提供，用来建商家会话。
     真实环境里员工身份由登录流程给出，不从这里读。 */
  app.get('/api/demo/merchant-staff', demoGate, wrap(async (_req, res) => {
    res.json({ staff: await repo.listMerchantStaff(db) });
  }));

  /* 本机测试用的站长清单：只在演示模式提供。 */
  /* 本地模拟渠道的退款受理台账：验收时用来核对「渠道到底收到过几次」 */
  app.get('/api/demo/mock-refunds', demoGate, wrap(async (_req, res) => {
    res.json({ records: mockRefundRecords(), ledger: mockRefundLedgerState() });
  }));

  app.get('/api/demo/station-managers', demoGate, wrap(async (_req, res) => {
    res.json({ managers: await repo.listStationManagers(db) });
  }));

  /* 演示：把某一段的完成时间挪到指定时刻（跨年归期验收用，不是产品功能） */
  app.post('/api/demo/payroll/shift-completion', demoGate, wrap(async (req, res) => {
    const orderNo = need(req.body?.orderNo, 'orderNo');
    const segment = Number(req.body?.segment);
    if (segment !== 1 && segment !== 2) throw bad('BAD_PARAM', 'segment 只能是 1 或 2');
    const at = need(req.body?.at, 'at');
    const when = new Date(at);
    if (isNaN(when.getTime())) throw bad('BAD_PARAM', 'at 不是合法时间');
    res.json(await repo.shiftSegmentCompletion(db, orderNo, segment as 1 | 2, when.toISOString()));
  }));

  /* 本机测试用的骑手清单：同样只在演示模式提供，用来建骑手会话。 */
  app.get('/api/demo/riders', demoGate, wrap(async (_req, res) => {
    res.json({
      riders: await repo.listRiders(db),
      stations: await repo.listStations(db)
    });
  }));

  app.post('/api/demo/shops/:shopId/status', demoGate, wrap(async (req, res) => {
    const shopId = need(req.params.shopId, 'shopId');
    const status = need(req.body?.status, 'status');
    res.json(await repo.setShopStatus(db, shopId, status));
  }));

  app.post('/api/demo/dishes/:dishId/price', demoGate, wrap(async (req, res) => {
    const dishId = need(req.params.dishId, 'dishId');
    const raw = req.body?.priceCents;
    const priceCents = Number(raw);
    if (!Number.isFinite(priceCents)) throw bad('MISSING_PARAM', '缺少参数 priceCents');
    res.json(await repo.setDishPrice(db, dishId, Math.round(priceCents)));
  }));

  app.post('/api/demo/dishes/:dishId/sold-out', demoGate, wrap(async (req, res) => {
    const dishId = need(req.params.dishId, 'dishId');
    if (typeof req.body?.soldOut !== 'boolean') throw bad('MISSING_PARAM', '缺少参数 soldOut（布尔）');
    res.json(await repo.setDishSoldOut(db, dishId, req.body.soldOut));
  }));

  /* 未命中的 /api 一律 JSON，不要退回 HTML */
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: '没有这个接口' } });
  });

  /* ---------------- 静态页面 ---------------- */

  if (serveStatic) {
    /* 演示控制台跟着演示模式一起开关：模式没开时它不是「页面能开、点了报错」的半死状态，
       而是根本不对外提供。 */
    app.use((req, res, next) => {
      if (!demoEnabled && CONSOLE_PATHS.has(req.path)) {
        res.status(404).type('text/plain; charset=utf-8')
          .send('演示控制台未开启。需要本机验收时用 DEMO_OPS=1 启动服务。');
        return;
      }
      next();
    });

    /* 原型的独立回归入口：/prototype/ 下就是原来的静态原型，
       不依赖服务端，也不受本轮改动影响。 */
    app.use('/prototype', express.static(PROTOTYPE_DIR, { etag: false, lastModified: false }));
    app.use(express.static(PUBLIC_DIR, {
      etag: false,
      lastModified: false,
      setHeaders(res) { res.setHeader('Cache-Control', 'no-store'); }
    }));
  }

  /* ---------------- 错误出口 ----------------
     一条规矩：对外只给稳定错误码 + 用户能看懂的一句话；
     数据库原文（表名、约束名、SQLSTATE、堆栈）只写服务端日志，
     用一个短 requestId 把两边对上。 */
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ApiError) {
      res.status(err.status).json({
        error: { code: err.code, message: err.message, details: err.details }
      });
      return;
    }

    /* 请求体不是合法 JSON：这是客户端问题，给 400，别报 500 */
    if ((err as any)?.type === 'entity.parse.failed') {
      res.status(400).json({
        error: { code: 'BAD_JSON', message: '请求体不是合法的 JSON' }
      });
      return;
    }

    const requestId = randomUUID().slice(0, 8);
    const e = err as any;
    console.error(`[api][${requestId}] ${req.method} ${req.originalUrl} 未处理异常`,
      e?.code ? `sqlState=${e.code}` : '', e?.message || e);
    if (e?.stack) console.error(e.stack);

    res.status(500).json({
      error: {
        code: 'INTERNAL',
        message: '服务暂时不可用，请稍后重试',
        requestId
      }
    });
  });

  return app;
}
