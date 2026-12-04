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

/** 本地测试身份：只看请求头，ignore 请求体/查询串里的 studentId ——
 *  否则「改一下请求里的学生编号就能读别人的订单」，隔离等于没有。 */
function studentOf(req: Request): string {
  const raw = req.get('x-student-id');
  if (!raw || !raw.trim()) {
    throw new ApiError(401, 'STUDENT_REQUIRED', '缺少 X-Student-Id，无法识别是哪个学生');
  }
  return raw.trim();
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
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
      /* X-Student-Id 是本地测试身份头，属于「非简单请求头」，
         不放行的话浏览器连 GET 都会先预检失败 */
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Student-Id');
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

  /* ---------------- 待支付订单 ----------------
     创建订单是产品本身的写操作（不是演示能力），任何模式下都开放。
     身份只认 X-Student-Id 请求头。 */

  app.post('/api/orders', wrap(async (req, res) => {
    const studentId = studentOf(req);
    await repo.requireStudent(db, studentId);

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

    const r = await repo.createOrder(db, studentId, {
      siteId, buildingId, shopId, items, clientToken, expected
    });
    res.status(r.idempotent ? 200 : 201).json({ order: r.order, idempotent: r.idempotent });
  }));

  app.get('/api/orders', wrap(async (req, res) => {
    const studentId = studentOf(req);
    await repo.requireStudent(db, studentId);
    res.json({ orders: await repo.listOrders(db, studentId) });
  }));

  app.get('/api/orders/:no', wrap(async (req, res) => {
    const studentId = studentOf(req);
    await repo.requireStudent(db, studentId);
    res.json({ order: await repo.getOrder(db, studentId, need(req.params.no, 'no')) });
  }));

  /* ---------------- 演示接口（默认关闭） ---------------- */

  app.get('/api/demo/overview', demoGate, wrap(async (_req, res) => {
    res.json(await repo.demoOverview(db));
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
