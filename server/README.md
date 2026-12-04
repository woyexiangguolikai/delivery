# 校园外卖 · 服务端（Issue #6）

按楼栋查询门店与菜单的真实链路：学生在页面上选校区、选楼栋，门店列表和菜单由服务端从数据库查出来。

## 技术选型（实际跑起来的组合）

| 项 | 实际用的 | 为什么 |
|---|---|---|
| 语言 | TypeScript 5（`tsx` 直接跑 .ts，无构建步骤） | 接口形状用类型钉住，改字段时编译期就能发现 |
| HTTP | Express 4 | 够用，无额外抽象 |
| 数据库 | **PostgreSQL 19 核心（PGlite 0.6.1 的 wasm 构建）** | 本机没有 PostgreSQL 服务、也没有 Docker；PGlite 是真正的 PostgreSQL 编译成 wasm，SQL 方言、约束、事务、SQLSTATE 全部一致，数据落盘在 `server/data/pg` |
| 上云切换 | 设 `DATABASE_URL` 即改用 `pg` 驱动连真实 PostgreSQL | 迁移文件是标准 PostgreSQL SQL，两条路径执行同一批文件 |

> 说明：选 PGlite 是因为这台机器上 `psql` / `pg_ctl` / `docker` 都不存在，装不了数据库服务。
> 它不是模拟器，`select version()` 返回的是 `PostgreSQL 19.0 (PGlite 0.6.1) on wasm32`。
> 需要用真实 PostgreSQL 验收时，起了库设上 `DATABASE_URL` 即可，代码与 SQL 都不用改。

## 从空数据库开始跑

```bash
cd server

npm install                    # 首次

# 1. 空库 → 建表（迁移）
npm run db:migrate

# 2. 导入演示数据（虚构数据，可反复导入）
npm run db:seed

# 3. 起服务
npm start
```

打开：

| 地址 | 是什么 |
|---|---|
| http://127.0.0.1:5178/ | 学生首页：选校区 → 选楼栋 → 门店列表 |
| http://127.0.0.1:5178/shop.html?site=xh&building=xh-b7&shop=xh-xiang | 门店菜单 |
| http://127.0.0.1:5178/console.html | 演示数据控制台：改营业状态、改菜价 |
| http://127.0.0.1:5178/prototype/index.html | **原型的独立回归入口**（纯静态，不经过服务端） |

一条命令回到初始状态：

```bash
npm run db:reset               # 删数据目录 → 迁移 → 导入演示数据
```

## 测试

```bash
cd server

npm test                       # 接口级集成测试（自建临时库，从空库迁移+导入）
npm run test:page              # 页面级验收（真实浏览器点击，含「服务不可用→恢复」）
npm run typecheck              # TypeScript 类型检查

cd ../prototype                # 原型五套回归（本轮未改动原型）
node tests/acceptance.mjs      # 60 项
node tests/issue4.mjs          # 88 项
node tests/multi-order.mjs     # 28 项
node tests/issue5.mjs          # 39 项
node tests/payroll-fixes.mjs   # 25 项
```

`npm test` 与 `npm run test:page` 都在系统临时目录里新建数据库，不读也不改 `server/data/pg`，
所以本机既有的演示数据不会被测试污染；两个脚本跑完都会清掉临时目录。

## 数据模型

```
sites            校区（id / name / city / sort）
buildings        楼栋（id / site_id / name / short_name）   ← 两校都有「7 号楼」，靠 site_id 区分
shops            门店（id / site_id / name / category / status / min_order_cents）
shop_buildings   店 × 楼栋 的配送约定（delivery_fee_cents / eta_minutes）
                 ↑ 没有这一行 = 这家店不送这栋楼
dishes           菜品（id / shop_id / name / price_cents / sold_out / stock）
```

三条设计约束：

1. **金额一律整数分**（`*_cents`），不用浮点。
2. **「不可送」与「免配送费」是两件事**：不可送 = `shop_buildings` 里没有这一行；
   免配送费 = 有行且 `delivery_fee_cents = 0`。两者不能都用 0 表示。
3. **跨校串号有两道拦截**：服务层比对 `shop.site_id` / `building.site_id`，数据库再用触发器
   拒绝「门店与楼栋不属同一校区」的配送关系（SQLSTATE 23514）。

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 健康检查，返回驱动与 `select version()` |
| GET | `/api/sites` | 校区列表 |
| GET | `/api/sites/:siteId/buildings` | 该校区楼栋 |
| GET | `/api/shops?siteId=&buildingId=` | **核心查询**：这栋楼能点的店 |
| GET | `/api/shops/:shopId?siteId=&buildingId=` | **核心查询**：门店 + 该楼栋的配送约定 + 菜单 |
| GET | `/api/demo/overview` | 演示数据全量（控制台用） |
| POST | `/api/demo/shops/:shopId/status` | 改营业状态（`open` / `paused` / `closed`） |
| POST | `/api/demo/dishes/:dishId/price` | 改菜价（`{ "priceCents": 2800 }`） |

错误统一是 `{ "error": { "code": "...", "message": "...", "details": {...} } }`：

| code | HTTP | 含义 |
|---|---|---|
| `MISSING_PARAM` | 400 | 缺 `siteId` / `buildingId` / `shopId` |
| `SITE_NOT_FOUND` / `BUILDING_NOT_FOUND` / `SHOP_NOT_FOUND` / `DISH_NOT_FOUND` | 404 | id 不存在 |
| `BUILDING_SITE_MISMATCH` | 409 | 楼栋不属于该校区 |
| `SHOP_SITE_MISMATCH` | 409 | 门店不属于该校区 |
| `NOT_DELIVERABLE` | 409 | 门店不送这栋楼（`details.deliverableBuildings` 列出它实际送的楼） |
| `BAD_STATUS` / `BAD_PARAM` | 400 | 状态或金额非法 |

## 目录

```
server/
  migrations/001_schema.sql     建表 + 跨校校验触发器
  seed/001_demo.sql             两个虚构校区、8 家门店、18 道菜
  src/config.ts                 环境变量与路径
  src/db.ts                     PGlite / pg 双驱动的同一条接口
  src/repo.ts                   所有查询与归属校验
  src/app.ts                    HTTP 层
  src/server.ts                 启动入口
  src/migrate.ts / seed.ts / reset.ts
  public/                       服务端驱动的学生页 + 演示控制台
  tests/integration.test.ts     接口级（59 项）
  tests/page.mjs                页面级（54 项，CDP 真点击）
  shots/                        页面级验收的截图
```

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `5178` | 监听端口 |
| `HOST` | `127.0.0.1` | 监听地址 |
| `PGLITE_DIR` | `server/data/pg` | PGlite 数据目录 |
| `DATABASE_URL` | 空 | 设了就走真实 PostgreSQL |
| `SERVE_STATIC` | `1` | `0` = 只开 API（页面测试用） |

所有数据均为虚构，无外部依赖、无真实支付。
