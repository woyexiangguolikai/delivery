/* HTTP 层。
 *
 * 只做三件事：取参数、调 repo、把 ApiError 变成统一错误体。
 * 「能不能送」这类判断一律在 repo 里，用数据说话。
 */
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Db } from './db.ts';
import { ApiError, bad } from './errors.ts';
import * as repo from './repo.ts';
import { PROTOTYPE_DIR, PUBLIC_DIR, SERVE_STATIC } from './config.ts';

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

export function createApp(db: Db): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);
  app.use(express.json({ limit: '128kb' }));

  /* 页面测试里静态服务与 API 不同源，需要放行；
     本地演示数据、无凭据，这里不做鉴权。 */
  app.use('/api', (req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'OPTIONS') { res.status(204).end(); return; }
    next();
  });

  app.get('/api/health', wrap(async (_req, res) => {
    res.json({
      ok: true,
      driver: db.driver,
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

  /* ---- 演示数据操作：验收时用来改营业状态和价格 ---- */

  app.get('/api/demo/overview', wrap(async (_req, res) => {
    res.json(await repo.demoOverview(db));
  }));

  app.post('/api/demo/shops/:shopId/status', wrap(async (req, res) => {
    const shopId = need(req.params.shopId, 'shopId');
    const status = need(req.body?.status, 'status');
    res.json(await repo.setShopStatus(db, shopId, status));
  }));

  app.post('/api/demo/dishes/:dishId/price', wrap(async (req, res) => {
    const dishId = need(req.params.dishId, 'dishId');
    const raw = req.body?.priceCents;
    const priceCents = Number(raw);
    if (!Number.isFinite(priceCents)) throw bad('MISSING_PARAM', '缺少参数 priceCents');
    res.json(await repo.setDishPrice(db, dishId, Math.round(priceCents)));
  }));

  /* 未命中的 /api 一律 JSON，不要退回 HTML */
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: '没有这个接口' } });
  });

  if (SERVE_STATIC) {
    /* 原型的独立回归入口：/prototype/ 下就是原来的静态原型，
       不依赖服务端，也不受本轮改动影响。 */
    app.use('/prototype', express.static(PROTOTYPE_DIR, { etag: false, lastModified: false }));
    app.use(express.static(PUBLIC_DIR, {
      etag: false,
      lastModified: false,
      setHeaders(res) { res.setHeader('Cache-Control', 'no-store'); }
    }));
  }

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ApiError) {
      res.status(err.status).json({
        error: { code: err.code, message: err.message, details: err.details }
      });
      return;
    }
    const e = err as any;
    /* 库层的约束/触发器报错也按 409 返回，并带上 SQLSTATE，便于排查 */
    if (e && typeof e.code === 'string' && /^[0-9A-Z]{5}$/.test(e.code)) {
      res.status(409).json({
        error: { code: 'DB_CONSTRAINT', message: e.message || '数据库约束拒绝', details: { sqlState: e.code } }
      });
      return;
    }
    console.error('[api] 未处理异常', e);
    res.status(500).json({
      error: { code: 'INTERNAL', message: e?.message || '服务内部错误' }
    });
  });

  return app;
}
