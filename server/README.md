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

# 3. 起服务（默认模式：只开放查询）
npm start
```

打开：

| 地址 | 默认模式 | 演示模式 |
|---|---|---|
| http://127.0.0.1:5178/ | 学生首页：选校区 → 选楼栋 → 门店列表 | 同左 |
| http://127.0.0.1:5178/shop.html?site=xh&building=xh-b7&shop=xh-xiang | 门店菜单 | 同左 |
| http://127.0.0.1:5178/checkout.html?site=xh&building=xh-b7&shop=xh-xiang | 确认订单（服务端报价 → 创建待支付订单） | 同左 |
| http://127.0.0.1:5178/order.html?no=SO20261204-1001&stu=stu-a | 订单详情（只读，待支付） | 同左 |
| http://127.0.0.1:5178/merchant.html | 商家接单台：没有可信商家会话时只显示「没有身份」 | 可选本机测试店员进入，本店待接单 / 制作中 / 已出餐待取 |
| http://127.0.0.1:5178/rider.html | 骑手任务板：没有可信骑手身份时只显示「没有身份」 | 可选本机测试骑手进入，看可接任务、取餐、选中转站入站、送达 |
| http://127.0.0.1:5178/console.html | **404，不对外提供** | 演示数据控制台：改营业状态、改菜价 |
| http://127.0.0.1:5178/prototype/index.html | **原型的独立回归入口**（纯静态，不经过服务端） | 同左 |

### 三种运行模式

| 模式 | 启动方式 | 公开查询 | 演示控制台 | `/api/demo/*` |
|---|---|---|---|---|
| 默认 | `npm start` | 可用 | 关闭（404） | 关闭（403 `DEMO_DISABLED`） |
| 本机演示 | `DEMO_OPS=1 npm start` | 可用 | 可用 | 可用 |
| 生产 | `NODE_ENV=production npm start` | 可用 | 关闭（404） | 关闭（403 `DEMO_DISABLED`） |

生产模式即使误设了 `DEMO_OPS=1`，演示入口仍然关闭 —— 规则在 `src/mode.ts` 里只有一处实现，
启动日志会明确写出「已忽略 DEMO_OPS」。

默认模式与本机演示模式下，`/api/health` 会自报当前状态：

```json
{ "mode": { "demoEnabled": false, "prod": false, "reason": "not-requested" } }
```

### 启动前检查（只读）

`npm start` 在**监听端口之前**先做两件只读的事：连一次数据库、比对迁移版本。

| 情况 | 行为 |
|---|---|
| 发布包的迁移目录缺失 / 目录里没有 `.sql` | 打印「发布包的迁移文件缺失，请恢复完整发布包」+ 期望目录 + 原因，退出码 2，不监听。**这一步在打开数据库之前**，不创建目录、不碰库 |
| 连不上数据库 | 打印「连不上数据库」+ 目标主机端口 + 原因，退出码 2，不监听 |
| 缺迁移 / 一个都没跑过 | 打印「缺少 N 个迁移：004_sessions.sql …」+ 已应用的版本，提示先 `npm run db:migrate`，退出码 2，不监听 |
| 能连上但 `schema_migrations` 结构不对 | 打印「读不了迁移版本表」，退出码 2 |
| 所需迁移齐了 | 打印「迁移已应用 N 个，与代码一致」，继续启动 |
| 所需迁移齐了，但库里有代码不认识的版本 | 打印「所需迁移已齐（4 个）」+ 列出多出来的版本，只告警，继续启动（这时不会说「与代码一致」）|

发布包缺迁移清单时的实际输出（注意：这一步还没打开数据库）：

```
[启动检查] 检查未通过，服务不会启动（未监听端口）
[启动检查] 诊断：发布包的迁移文件缺失，请恢复完整发布包
[启动检查] 期望目录：D://...//server//migrations
[启动检查] 原因：迁移目录不存在
[启动检查] 处理：从完整发布包里恢复 migrations 目录（含 001… 等 .sql 文件）后重新启动
[启动检查] 这不是数据库问题：不需要重置或清空数据库；也不会创建目录、自动迁移或改数据
```

缺迁移时的实际输出：

```
[启动检查] 检查未通过，服务不会启动（未监听端口）
[启动检查] 诊断：数据库迁移不完整（pglite，目标 本地数据目录 …\data\pg）
[启动检查] 缺少 1 个迁移：004_sessions.sql
[启动检查] 已应用 3 个：001_schema.sql, 002_quote_rules.sql, 003_orders.sql
[启动检查] 处理：先运行 npm run db:migrate，再重新启动
[启动检查] 本检查只读：没有自动迁移、没有重置或清空任何数据
```

连不上时是另一套提示，不含账号密码与完整连接串：

```
[启动检查] 诊断：连不上数据库（pg，目标 127.0.0.1:5439/demo）
[启动检查] 原因：connect ECONNREFUSED 127.0.0.1:5439（ECONNREFUSED）
[启动检查] 处理：确认数据库已启动、地址与网络可达、库已创建
```

**这个检查不会迁移、不会 reset、不会改任何数据** —— 它只 `select 1` 和
`select version from schema_migrations`。

一条命令回到初始状态：

```bash
npm run db:reset               # 删数据目录 → 迁移 → 导入演示数据
```

## 测试

```bash
cd server

npm test                       # 接口级集成测试（1122 项；自建临时库，从空库迁移+导入）
npm run test:page              # 页面级验收（489 项；真实浏览器点击，含会话隔离、支付、商家接单、骑手履约与薪酬）
npm run test:concurrency       # 真并发（105 项；临时起独立 PostgreSQL 19，两条连接并发跑实付登记、拒单退款、售后部分退款与未支付取消）
npm run typecheck              # TypeScript 类型检查
npm run test:startup           # 启动前检查（57 项；临时目录与临时库，可重复运行）

cd ../prototype                # 原型五套回归（本轮未改动原型）
node tests/acceptance.mjs      # 60 项
node tests/issue4.mjs          # 88 项
node tests/multi-order.mjs     # 28 项
node tests/issue5.mjs          # 39 项
node tests/payroll-fixes.mjs   # 25 项
```

`npm test` 与 `npm run test:page` 都在系统临时目录里新建数据库，不读也不改 `server/data/pg`，
所以本机既有的演示数据不会被测试污染；两个脚本跑完都会清掉临时目录。

`npm run test:concurrency` 用 `@embedded-postgres/windows-x64`（PostgreSQL 19 二进制，devDependency）
在临时目录里 initdb 起一台独立实例，跑完删掉。**它不能用 PGlite 代替**：PGlite 只有一条连接，
库内串行，撞不出唯一键冲突与事务 aborted 这类真并发问题。二进制缺失时脚本退出码 2 并打印
`BLOCKED`，不会假装通过。

`npm test` 会同时起三个实例（默认 / 本机演示 / 生产+误开演示），共用同一份数据库，
分别验证「公开查询可用」「受限写入不落库」「显式演示能改价」。

## 数据模型

```
sites            校区（id / name / city / sort）
buildings        楼栋（id / site_id / name / short_name）   ← 两校都有「7 号楼」，靠 site_id 区分
shops            门店（id / site_id / name / category / status / min_order_cents / packing_fee_cents）
shop_buildings   店 × 楼栋 的配送约定（delivery_fee_cents / eta_minutes）
                 ↑ 没有这一行 = 这家店不送这栋楼
dishes           菜品（id / shop_id / name / price_cents / sold_out / stock）
promotions       优惠规则（id / shop_id 或 site_id / kind=threshold_off / threshold_cents / off_cents / active）
students         本地测试学生（id / name），订单归属靠它
sessions         本地测试会话（id / student_id / 时间戳），身份的唯一来源
payment_attempts 支付尝试（每次发起一行，含失败；order_no + client_token 唯一；
                 同一订单同时最多一条 processing —— 部分唯一索引）
payment_transactions 有效成功流水（order_no 唯一 → 一个订单最多一笔）
orders           订单（no / student_id / client_token / 状态 / 归属快照 / 四项金额 / 优惠规则 / note / quote_snapshot）
                 状态：pending_payment → pending_acceptance → preparing → ready
                       → rider_assigned → picked_up →（at_station → seg2_assigned → seg2_picked_up）→ delivered
                       或 pending_acceptance → rejected（商家拒单，走全额退款）
                       或 pending_acceptance → cancelled（学生本人在接单前取消，走全额退款）
                       或 pending_payment → cancelled（学生取消未支付订单；没有发起过支付、
                       或已有尝试都明确失败才允许；不产生任何收款/退款记录）
order_items      订单明细快照（菜名 / 规格 / 数量 / 成交单价 / 行小计）
merchant_staff   商家员工（id / shop_id / name / role）  ← 员工属于哪家店，只存在这里
merchant_sessions 商家会话（id / staff_id / 时间戳），商家身份的唯一来源
order_events     操作台账（order_no / event=accepted|served|rejected|cancelled / from_status / to_status /
                 操作人（merchant|student）/ 时间 / reason 拒单或取消原因）
                 (order_no, event) 唯一 → 同一订单同一事件最多一条
stations         中转站（id / site_id / name）
riders           骑手（id / name / employment=part_time|full_time / station_id / active /
                 hired_on / left_on）  ← 站点再决定校区；任职期间决定月薪算在哪几个月
rider_sessions   骑手会话（id / rider_id），骑手身份的唯一来源
delivery_tasks   配送任务，一单最多两段：order_no / segment / mode=direct|relay / status
                 rider_id / station_id / 取送点 / claimed_at / picked_up_at / completed_at
                 unique (order_no, segment) → 重复入站插不进第二个二段
delivery_events  履约事件（order_no / segment / event / 操作骑手 / 站点 / 时间）
                 unique (order_no, segment, event) → 重复送达只留一次
pay_rates        单价表（kind=direct|seg1|seg2|monthly / amount_cents / effective_from）
                 unique (kind, effective_from) → 同一个档期只有一版单价
                 ↑ 按「完成当天生效的那一条」取价，历史账不会被后面的调价改写
station_managers 站长（id / name / station_id）  ← 只管一个站点
manager_sessions 站长会话（id / manager_id / 时间戳），站长身份的唯一来源
payroll_payouts  线下实付登记（rider_id / period / amount_cents / paid_at /
                 handler_id / handler_name / station_id / voucher_no / note）
                 voucher_no 唯一 → 同一张凭证只能登记一次
after_sales_requests 售后申请（request_no / order_no / status / reason / amount_cents）
after_sales_items    申请明细（line_id / qty / units / amount_cents）
after_sales_units    份数占用（line_id + unit_index 主键，一份只能被一条申请占用）
after_sales_refunds  部分退款（refund_no / request_id 唯一 / status / 渠道计数 / evidence_issue）
refunds          退款（refund_no / order_no / txn_id / amount_cents / status /
                 gateway / gateway_calls / gateway_queries / requested_by）
                 order_no 唯一 → 一个订单最多一条退款；金额取原成功流水
```

三条设计约束：

1. **金额一律整数分**（`*_cents`），不用浮点。
2. **「不可送」与「免配送费」是两件事**：不可送 = `shop_buildings` 里没有这一行；
   免配送费 = 有行且 `delivery_fee_cents = 0`。两者不能都用 0 表示。
3. **跨校串号有两道拦截**：服务层比对 `shop.site_id` / `building.site_id`，数据库再用触发器
   拒绝「门店与楼栋不属同一校区」的配送关系（SQLSTATE 23514）。

## 接口

**公开查询（任何模式都可用）**

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 健康检查，返回驱动、`select version()` 与当前模式 |
| GET | `/api/sites` | 校区列表 |
| GET | `/api/sites/:siteId/buildings` | 该校区楼栋 |
| GET | `/api/shops?siteId=&buildingId=` | **核心查询**：这栋楼能点的店 |
| GET | `/api/shops/:shopId?siteId=&buildingId=` | **核心查询**：门店 + 该楼栋的配送约定 + 菜单 |
| POST | `/api/quote` | **结算报价**（只读）：按数据库价格与规则算出应付 |
| GET | `/api/session` | 当前测试会话（没有就 401 `SESSION_REQUIRED`） |
| POST | `/api/session` | 建立本地测试会话（**仅本机测试模式**，否则 403） |
| DELETE | `/api/session` | 退出当前会话（只清自己那条） |
| POST | `/api/orders` | **创建待支付订单**：服务端重新校验并落快照（需会话） |
| GET | `/api/orders` | 我的订单列表（需会话） |
| GET | `/api/orders/:no` | 我的某一笔订单（需会话，别人的单返回 404） |
| POST | `/api/orders/:no/pay` | **本地模拟支付**（仅本机演示模式 + 会话）：按订单快照金额支付 |
| GET | `/api/orders/:no/payments` | 我的支付尝试与有效流水（需会话） |
| GET | `/api/merchant/session` | 当前商家会话（没有就 401 `MERCHANT_SESSION_REQUIRED`） |
| POST | `/api/merchant/session` | 建立本机测试商家会话（**仅本机测试模式**，否则 403） |
| DELETE | `/api/merchant/session` | 退出商家会话（只清自己那条） |
| GET | `/api/merchant/queue` | **本店接单台**：按会话推出的门店取三段队列（需商家会话） |
| POST | `/api/merchant/orders/:no/accept` | **接单**：`pending_acceptance → preparing`（需商家会话） |
| POST | `/api/merchant/orders/:no/serve` | **出餐**：`preparing → ready`，同事务开放一段配送任务 |
| GET | `/api/rider/session` | 当前骑手会话（没有就 401 `RIDER_SESSION_REQUIRED`） |
| POST | `/api/rider/session` | 建立本机测试骑手会话（**仅本机测试模式**，否则 403） |
| DELETE | `/api/rider/session` | 退出骑手会话 |
| GET | `/api/rider/board` | **骑手任务板**：可接 / 我手上 / 刚完成（需骑手会话） |
| GET | `/api/rider/stations` | 本校区的中转站（入站选项） |
| POST | `/api/rider/tasks/:id/claim` | **接任务**（一段同校区、二段本站） |
| POST | `/api/rider/tasks/:id/pickup` | **确认取餐**（一段从商家、二段从中转站） |
| POST | `/api/rider/tasks/:id/arrive` | **确认入站**（`{ stationId }`）：一段完成 + 二段开放，同一事务 |
| POST | `/api/rider/tasks/:id/deliver` | **确认送达**（直送的一段、接力的二段） |

**演示接口（默认关闭，`DEMO_OPS=1` 且非生产模式才可用）**

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/demo/overview` | 演示数据全量（控制台用） |
| GET | `/api/demo/merchant-staff` | 本机测试商家员工清单（用来建商家会话） |
| GET | `/api/demo/riders` | 本机测试骑手与站点清单（用来建骑手会话） |
| POST | `/api/demo/shops/:shopId/status` | 改营业状态（`open` / `paused` / `closed`） |
| POST | `/api/demo/dishes/:dishId/price` | 改菜价（`{ "priceCents": 2800 }`） |
| POST | `/api/demo/dishes/:dishId/sold-out` | 置售罄 / 恢复在售（`{ "soldOut": true }`） |

关闭时这些接口一律返回 `403 DEMO_DISABLED`，**并且不会碰数据库**。

## 报价接口（POST /api/quote）

只读，不是演示能力 —— 任何模式下都能用。

```bash
curl -X POST http://127.0.0.1:5178/api/quote \
  -H 'Content-Type: application/json' \
  -d '{"siteId":"xh","buildingId":"xh-b7","shopId":"xh-xiang",
       "items":[{"dishId":"xh-xiang-beef","qty":1}]}'
```

**价格只认数据库**：请求里只接受 `dishId` 与 `qty`，
就算带了 `priceCents` / `totalCents` 也不会被读取。

```json
{ "quote": {
  "amounts": { "subtotalCents": 2600, "packingCents": 200,
               "deliveryCents": 0, "discountCents": 300, "totalCents": 2500 },
  "delivery": { "freeDelivery": true, "etaMinutes": 15, "label": "本楼栋免配送费" },
  "packing":  { "feeCents": 200, "rule": "per_order", "label": "包装费按单收取 ¥2.00" },
  "discount": { "totalCents": 300, "applied": {…}, "candidates": [ … ] },
  "minOrder": { "minOrderCents": 2000, "reached": true, "gapCents": 0 },
  "rules": [ "合计 = 商品小计 + 包装费 + 配送费 − 优惠", "…" ]
} }
```

金额规则（都写在响应的 `rules` 里，页面与测试同一口径）：

| 项 | 来源 |
|---|---|
| 商品小计 | `dishes.price_cents × qty`，取数据库当前值 |
| 包装费 | `shops.packing_fee_cents`，按单收取一次 |
| 配送费 | `shop_buildings.delivery_fee_cents`，0 元即「免配送费」 |
| 优惠 | `promotions` 表：满 X 减 Y，门店级或校区级；**同一单只生效减免最多的一条**，其余在 `candidates` 里写明 `threshold-not-met` / `superseded` |
| 起送价 | `shops.min_order_cents`，按**商品小计**判断（不含包装费与配送费） |

校验顺序固定，学生看到的第一个原因才是稳定的：
`参数形状 → 数量 → 楼栋归属 → 门店归属 → 菜品归属 → 可送范围 → 营业状态 → 售罄 → 库存 → 起送`。

| code | HTTP | 触发 |
|---|---|---|
| `MISSING_PARAM` / `BAD_JSON` | 400 | 缺字段、请求体不是 JSON |
| `BAD_QTY` | 400 | 数量为 0、负数、小数、非数字，或超过 99 |
| `EMPTY_CART` | 400 | `items` 为空 |
| `SITE_NOT_FOUND` / `BUILDING_NOT_FOUND` / `SHOP_NOT_FOUND` / `DISH_NOT_FOUND` | 404 | id 不存在 |
| `BUILDING_SITE_MISMATCH` / `SHOP_SITE_MISMATCH` | 409 | 跨校串号 |
| `DISH_NOT_IN_SHOP` | 409 | 点了别家店的菜 |
| `NOT_DELIVERABLE` | 409 | 这家店不送这栋楼（`details.deliverableBuildings` 列出实际可送） |
| `SHOP_PAUSED` / `SHOP_CLOSED` | 409 | 门店不可接单 |
| `DISH_SOLD_OUT` / `DISH_STOCK_SHORT` | 409 | 售罄 / 库存不足（`details.dishes` 指到具体菜） |
| `BELOW_MIN_ORDER` | 409 | 不足起送（`details.gapCents` / `subtotalCents`） |

同一 `dishId` 出现多次会合并数量。

## 待支付订单（POST /api/orders）

创建前服务端会**重新报价**（营业状态、归属、可送范围、售罄、库存、起送全部重查），
再和学生对过的价逐项对比。价格变了就不建单，返回 `409 QUOTE_CHANGED` 与变化明细，
让学生看完新金额再确认一次。

```bash
# 1. 先在本机测试模式下建立会话（服务端把 dsh_sid 写进 cookie）
curl -c /tmp/dsh.txt -X POST http://127.0.0.1:5178/api/session \
  -H 'Content-Type: application/json' \
  -d '{"studentId":"stu-a"}'

# 2. 带着这个 cookie 下单
curl -b /tmp/dsh.txt -X POST http://127.0.0.1:5178/api/orders \
  -H 'Content-Type: application/json' \
  -d '{"siteId":"xh","buildingId":"xh-b7","shopId":"xh-xiang",
       "items":[{"dishId":"xh-xiang-beef","qty":1}],
       "clientToken":"tok-abc12345",
       "expected":{"totalCents":2500,"subtotalCents":2600,"packingCents":200,
                   "deliveryCents":0,"discountCents":300,
                   "items":[{"dishId":"xh-xiang-beef","unitPriceCents":2600}]}}'
```

**身份来自服务端会话，不是客户端声明**：

1. 只有在「显式开启的本机测试模式」（`DEMO_OPS=1` 且非生产）下，才能 `POST /api/session`
   选一个测试学生（`stu-a` / `stu-b`），服务端建一条 `sessions` 记录并把 id 写进
   **HttpOnly cookie**（`dsh_sid`，`SameSite=Lax`）。JS 读不到这个 cookie。
2. 订单接口只按 cookie 查会话，**请求体、查询串、`X-Student-Id` 一律不看** ——
   改这些换不了身份，浏览器连自定义身份头的预检都过不了。
3. 默认模式与生产模式没有任何创建会话的入口，订单接口因此永远 401 `SESSION_REQUIRED`；
   生产模式即使误设 `DEMO_OPS=1` 也一样，且不认早先建立的测试会话。
4. 公开的门店、菜单与报价接口不受影响，任何时候都能用。

这仍然不是正式登录：真实环境要换成登录态（微信/短信），服务端从会话取学生，
而不是让客户端报一个编号。

**防重复提交**：`clientToken` 由前端对「这次提交」生成一次，服务端靠
`unique (student_id, client_token)` 兜底。双击、超时重试都会拿到同一笔订单与同一个订单号；
换一个 token 才是新的一单。

**订单快照**：`orders` 存门店/楼栋/校区编号与**当时的名称**、四项金额、生效的优惠规则与
完整报价快照；`order_items` 存菜名、规格、成交单价、数量与行小计。
菜单改价、换楼、服务重启都不影响已创建的订单。

| code | HTTP | 触发 |
|---|---|---|
| `SESSION_REQUIRED` | 401 | 没有会话（或当前环境不认测试会话） |
| `STUDENT_UNKNOWN` | 401 | 建立会话时选了不在名单里的学生 |
| `QUOTE_CHANGED` | 409 | 与服务端重算的价不一致（`details.changes` / `expectedTotalCents` / `actualTotalCents`） |
| `ORDER_NOT_FOUND` | 404 | 订单号不存在，**或不属于当前学生**（不泄露存在性） |
| 其余 | 同报价接口 | 重新校验时任何一项不成立都会原样抛出 |

## 本地模拟支付

待支付订单可以在订单详情页点「模拟支付」。这不是真实支付：**不接汇付、不用商户凭据、不产生真实扣款**，
只在本机演示模式（`DEMO_OPS=1` 且非生产）下可用；默认与生产模式调用会 `403 DEMO_DISABLED`。

**金额只取订单快照**（`orders.total_cents`），不按当前菜单重算；请求里带 `amountCents` 也不会被读取。

```bash
# 发起支付（同一订单同一 clientToken 只算一次尝试）
curl -b /tmp/dsh.txt -X POST http://127.0.0.1:5178/api/orders/SO20261205-1001/pay \
  -H 'Content-Type: application/json' \
  -d '{"clientToken":"pay-abc12345"}'
```

演示用的三种渠道结果（`simulate` 只在模拟渠道里生效）：

| simulate | 结果 | 订单 |
|---|---|---|
| 省略 / `success` | `outcome: succeeded` | 推进到 `pending_acceptance` |
| `failure` | `outcome: failed`，记录失败原因 | 保持 `pending_payment`，可换新 token 重试 |
| `pending` | `outcome: pending`，尝试停在 `processing` | 保持 `pending_payment`；查询/重新提交同一次尝试再定 |

**不变量**

1. 一个订单最多一条有效成功流水 —— `payment_transactions.order_no` 唯一约束兜底；
2. 流水、订单状态推进、尝试标记在**同一个事务**里落库；
3. 同一订单**同时最多一条「确认中」尝试**（部分唯一索引兜底）：确认中时换请求号再发起，
   会被指回原尝试（`reused: true`），不新建、不再扣款；
4. 同一 `clientToken` 重复提交（双击、超时重试）只产生一条尝试，返回同一结果；
5. 已支付的订单再请求支付，返回 `already-paid` 与原来那笔流水，不再扣款；
6. 判断与建尝试在**锁住订单行**的同一个事务里完成，并发下也不会各自建一条；
7. `gateway_calls` / `gateway_queries` / `reused_count` 三个计数可从接口读到，
   验收时直接数「渠道到底被扣了几次」；
8. **哪些渠道结论足以解除「确认中」在途状态**（#39 验收退回修复）：
   只有两种 —— 原扣款自己的返回，或渠道受理台账里可核实的该笔结论
   （`localMockGateway` 按 attemptToken 落受理台账 `mock-payments.json`，跨重启；
   订单与金额对得上才算同一笔）。查询凭接口回话给的失败、渠道查无记录、
   台账读不出，一律「结果未知」：尝试保持确认中，不据此后放行未支付取消。
9. **受理凭据逐项校验**（#40）：查询与重放都必须核对原尝试号、订单号、金额、
   受理次数（≥1 的整数）、明确状态（三态之一）和有效渠道流水号（非空）。
   记录缺失、不完整、状态未知（如 `status=unknown`）或与请求不符 → 一律「待核实」：
   不覆盖原台账记录、不写成功收款、不把无凭据失败作为允许取消的依据。
   恢复有效台账后按原尝试查回，不另发起支付。
10. 迟到的结论不许改写已落账的事实：成功（尝试 `succeeded` + 流水在案）之后，
   迟到的失败/处理中只改「确认中」的尝试。
   已取消订单收到可核实成功：收款事实保留（流水照落）、订单不复活，
   同一事务按原流水建一条可恢复的退款请求并立即驱动；重复收到结果时
   收款、退款各至多一笔。

页面上的四种状态：待支付 → 确认中 → 失败可重试 → 已支付 · 待商家接单。
「确认中」可以用 `GET /api/orders/:no/payments` 查回原尝试，不会另开一笔。

## 商家接单与出餐

待商家接单的订单会出现在**本店接单台**（`/merchant.html`）。接单与出餐都是真实的服务端状态推进，
不在页面里切换状态：刷新、换浏览器、重启服务，看到的都是同一份数据库状态。

### 门店只由会话推出

```
浏览器持有 dsh_mid（HttpOnly） → merchant_sessions.staff_id → merchant_staff.shop_id → 本店
```

- 接口**从不读取客户端传来的 `shopId`**：查询串带 `shopId=xh-mai`、请求体带门店编号都没有用，
  服务端只按会话查员工、再按员工查门店。
- 另一家商户用自己的会话访问这家的单：`404 ORDER_NOT_FOUND`，和「订单号不存在」同一个回应，
  不泄露这单是否存在。
- 学生会话（`dsh_sid`）不能当商家会话用：两条 cookie 名字不同、查的表也不同，
  商家接口一律 `401 MERCHANT_SESSION_REQUIRED`。
- 商家会话只在「显式开启的本机测试模式」里颁发；默认模式与生产模式既没有
  `POST /api/merchant/session` 入口（403 `DEMO_DISABLED`），也不认早先建好的 cookie（401）。
  员工清单 `/api/demo/merchant-staff` 同样挂在演示闸门后面。

```bash
# 1. 建商家会话（服务端把 dsh_mid 写进 cookie）
curl -c /tmp/dsh-m.txt -X POST http://127.0.0.1:5178/api/merchant/session \
  -H 'Content-Type: application/json' -d '{"staffId":"staff-xiang-1"}'

# 2. 本店队列
curl -b /tmp/dsh-m.txt http://127.0.0.1:5178/api/merchant/queue

# 3. 接单 / 出餐
curl -b /tmp/dsh-m.txt -X POST http://127.0.0.1:5178/api/merchant/orders/SO20261206-1001/accept
curl -b /tmp/dsh-m.txt -X POST http://127.0.0.1:5178/api/merchant/orders/SO20261206-1001/serve
```

### 状态机

```
pending_payment ──支付成功──> pending_acceptance ──接单──> preparing ──出餐──> ready
                              （待商家接单）        （制作中）        （已出餐待取）
```

- **未支付不能接单**：`409 ORDER_NOT_PAID`；未支付的单也不会出现在队列里。
- **未接单不能直接出餐**：`409 ORDER_NOT_ACCEPTED`（不是静默补一步）。
- **重复请求不重复推进**：已经在目标状态、或已经走到更后面，返回 `200` + `changed: false`，
  页面提示「这一单已经推进过了」，而不是报错让人以为失败。
- **尚无骑手取餐**：`ready` 就是终点，学生端不出现「配送中」；拒单退款、打印机、骑手派单不在本轮。

### 并发与重复：两层数据库兜底

1. **条件更新**：`update orders set status = 目标 where no = $1 and status = 期望旧值`。
   两个请求同时点接单，只有一个能把行从 `pending_acceptance` 推到 `preparing`；
   另一个影响 0 行，因此不写事件、返回 `changed: false`。
2. **唯一索引**：`order_events (order_no, event)` 唯一 —— 即使应用层判断被绕过，
   同一订单的「接单」或「出餐」事件也插不进第二条。

判断与推进在**锁住订单行的同一个事务**里完成（`select … for update`），
所以「A 刚推进成功、B 读到旧状态再推一次」这个窗口不存在。

### 每次有效变更都留痕

`order_events` 一行 = 一次真实推进：订单号、事件、前后状态、操作人（员工 id + 姓名）、时间。
学生端与商家端都会读到这份流水（`events` 字段），页面上的进度时间就来自它，不是页面自己编的。

### 支付不受履约影响

推进到制作中、已出餐，都不触碰 `payment_transactions` 与 `orders.total_cents`：
流水号、金额、渠道、时间一字不差。已支付的订单再发起支付一律 `already-paid`，不会产生新流水，
学生端也不再提供付款入口 —— `pending_acceptance` / `preparing` / `ready` 都算「钱已经收下」。

| code | HTTP | 触发 |
|---|---|---|
| `MERCHANT_SESSION_REQUIRED` | 401 | 没有商家会话（或当前环境不认测试商家会话） |
| `MERCHANT_UNKNOWN` | 401 | 建立商家会话时选了不在名单里的员工 |
| `ORDER_NOT_PAID` | 409 | 未支付就想接单 / 出餐 |
| `ORDER_NOT_ACCEPTED` | 409 | 未接单就想出餐 |
| `ORDER_STATE_CONFLICT` | 409 | 其它状态不允许这个操作（例如已取消） |
| `ORDER_NOT_FOUND` | 404 | 订单不存在，**或不属于本店**（不泄露存在性） |

## 骑手履约：取餐、中转接力与送达

已出餐的订单会在**骑手任务板**（`/rider.html`）出现一段任务。两条路径都由服务端状态机驱动：

```
                      ┌──────── 直送 ────────┐
ready ──接任务──> rider_assigned ──取餐──> picked_up ──送达──> delivered
                                                  │
                                                  └─入站─> at_station ──二段抢单──> seg2_assigned
                                                             → seg2_picked_up ──送达──> delivered
```

- **入站是一个事务里的三件事**：一段 `completed`（记中转站与完成时间）、订单进 `at_station`、
  插入唯一二段任务（`unique (order_no, segment)` 兜底）。重复入站返回 `changed:false`，插不进第二条。
- **餐品位置不单独存**：由订单状态 + 任务推出（`ready/rider_assigned` 在店、`picked_up` 在一段骑手、
  `at_station/seg2_assigned` 在中转站、`seg2_picked_up` 在二段骑手、`delivered` 在学生）。
  两个字段各存一份必然漂移，所以只留一个真相。
- **两段必须不同骑手**：送完一段的人再抢这单二段会被拒绝（`409 SAME_RIDER_RELAY`）。

### 授权

| 动作 | 谁可以 | 拒绝 |
|---|---|---|
| 抢一段 | 与订单同校区的骑手 | 403 `NOT_YOUR_SITE` / 409 `TASK_TAKEN` |
| 抢二段 | 站点 = 任务中转站的骑手 | 403 `NOT_YOUR_STATION` / 409 `SAME_RIDER_RELAY` |
| 取餐 / 入站 / 送达 | 任务当前的骑手本人 | 403 `NOT_YOUR_TASK` / 409 `TASK_NOT_*` |
| 建骑手会话 | 仅本机测试模式 | 403 `DEMO_DISABLED`（生产模式旧 cookie 也 401） |

### 三种角色三套输出（同一个订单视图，scope 不同）

| 角色 | `status` 是什么 | `delivery` 里有什么 |
|---|---|---|
| 学生 | **公开状态**（`pending_payment` … `delivering` / `delivered`） | 没有这个字段 |
| 商家 | **汇总状态**（待接单 / 制作中 / 待取 / 配送中 / 已送达） | 只有 `{ status, label }`，四个汇总值 |
| 骑手 | 内部状态（`picked_up` / `at_station` / `seg2_assigned` …） | 段次、取送点、餐品位置、负责骑手、任务列表 |

学生能看到的三处（列表、详情、支付查询）用的都是公开状态：

| 内部状态 | 学生看到的 |
|---|---|
| `ready` / `rider_assigned` | 已出餐 · 待取 |
| `picked_up` / `at_station` / `seg2_assigned` / `seg2_picked_up` | 配送中 |
| `delivered` | 已送达 |

学生订单对象里**没有** `delivery` 字段，`status` / `publicStatus` / `statusLabel`
与支付查询的 `orderStatus` 全部落在公开枚举内；时间线只有标签与时间。
商家看不到段次、中转站、骑手，也拿不到承载这些信息的任务列表。
骑手端反过来：必须看得准才能送。

```bash
# 骑手：建会话 → 看板 → 接任务 → 取餐 → 入站 → 送达
curl -c /tmp/dsh-r.txt -X POST http://127.0.0.1:5178/api/rider/session \
  -H 'Content-Type: application/json' -d '{"riderId":"rider-a"}'
curl -b /tmp/dsh-r.txt http://127.0.0.1:5178/api/rider/board
curl -b /tmp/dsh-r.txt -X POST http://127.0.0.1:5178/api/rider/tasks/1/claim
curl -b /tmp/dsh-r.txt -X POST http://127.0.0.1:5178/api/rider/tasks/1/pickup
curl -b /tmp/dsh-r.txt -X POST http://127.0.0.1:5178/api/rider/tasks/1/arrive \
  -H 'Content-Type: application/json' -d '{"stationId":"xh-z1"}'
```

| code | HTTP | 触发 |
|---|---|---|
| `RIDER_SESSION_REQUIRED` / `RIDER_UNKNOWN` | 401 | 没有可信骑手身份 / 骑手不存在 |
| `TASK_NOT_FOUND` | 404 | 任务编号不存在 |
| `TASK_TAKEN` | 409 | 已被别的骑手抢走 |
| `TASK_NOT_CLAIMABLE` / `TASK_NOT_PICKABLE` / `TASK_NOT_ARRIVABLE` / `TASK_NOT_DELIVERABLE` | 409 | 前置状态不对 |
| `NOT_YOUR_TASK` / `NOT_YOUR_STATION` / `NOT_YOUR_SITE` | 403 | 不是你的任务 / 中转站 / 校区 |
| `SAME_RIDER_RELAY` | 409 | 同一人想接同一单的两段 |
| `STATION_NOT_FOUND` / `STATION_NOT_IN_SITE` | 404 / 409 | 中转站不存在 / 不在订单所在校区 |

## 薪酬：按段计件、全职月薪与站长登记实付

薪酬页（`/payroll.html`）一套页面两个视角：站长看**本站**所有骑手，骑手只看**自己那本账**。
身份同样只来自服务端会话（`dsh_mgr` / `dsh_rid`），请求里带别的 id 一律不读。

### 应付是算出来的，不是存出来的

**应付不落台账。** 每一笔应付都由 #24 的履约记录推导：

```
delivery_tasks.status = 'completed'
  → rider_id（谁做的）+ segment/mode（哪一段）+ completed_at（什么时候完成）
  × pay_rates 里「完成当天生效」的那一版单价
```

这样重复核算、重复送达都不会多出一笔；调价也不会把已经发过的历史账改写。
反过来说：**兼职没有履约就没有账**（零单就是 0 元）；专职不是这样 —— 只要整月在职，
零单也照发月薪，这正是月薪与计件的区别。

| 用工类型 | 金额怎么来 | 工作量 |
|---|---|---|
| 兼职 `part_time` | 每完成一段一行：直送 / 一段 / 二段，各按当天生效单价，逐笔累加 | 就是行数 |
| 全职 `full_time` | **整月在职**就一笔月薪（取该月 1 号生效的那一版），与跑没跑单无关 | 同月完成的段数，记在旁边**不参与金额** |

全职的月薪按**任职期间**判断，不按完成单数：整月在职、一单没跑的月份照样是 4,500 元，
工作量那一行如实写 0。三种月份：

| 月份 | 判定 | 结果 |
|---|---|---|
| `covered` 整月在职 | `hired_on <= 月初` 且未离职或 `left_on >= 月末` | 出这一笔月薪 |
| `partial` 月中入职 / 离职 | 有交集但不覆盖整月 | **不出账**，`employment.prorationPending = true` 并给覆盖天数 |
| `outside` 入职前 / 离职后 | 无交集 | 不出账 |

**月中折算（按天 / 按 21.75 / 按出勤）是经营政策，代码不替业务方定**，所以既不猜也不四舍五入：
只把「这个月只覆盖了一部分」标出来，规则定下来再补这一支。

### 归期按北京时间，且只实现一次

期间是 `YYYY-MM`。归期只由 `periodOf()` 一处实现：把完成时间加 8 小时再取年月。

```
2027-12-31 22:30 (+08:00) → 2027-12
2028-01-01 00:30 (+08:00) → 2028-01
```

同一单的两段跨了年，就分别落在两个月里 —— 这是**正确**的，不是数据错乱：
钱是按「这一段什么时候完成」给的。所以一单的两段可以出现在两个期间，
明细里每一行都带订单号、段次、完成时间与当时单价，能逐笔对回去。

### 单价版本化

`pay_rates` 的唯一键是 `(kind, effective_from)`，取值规则是「生效日 ≤ 当天里最晚的一条」。
调价只新增一行，不改旧行。演示数据（`seed/006_payroll.sql`）：一段 2 元、二段 3 元、直送 4 元、月薪 4500 元，
生效日 2026-01-01。

某天取不到任何单价时，接口直接 `409 RATE_MISSING` 并在 `details` 里给出 `kind` 与 `day`
—— 不猜、不按 0 计。

### 站长登记线下实付

钱在线下发，系统只登记。一笔登记要四个要素：**金额 / 时间 / 经办人 / 凭证号**，
经办人与所属站点由会话推出，客户端不能指定。

| 规则 | 实现 |
|---|---|
| 授权先于查凭证 | 先锁骑手行 + 比对站长站点，再去看凭证。无权的站长即使报出一张已存在的凭证，也拿不到明细、原实付或他站人员信息 |
| 分次登记 | 一次可以只发一部分，余额 = 应付 − 已登记之和 |
| 凭证幂等 | 只有**同一骑手、同一期间、同一金额**才按重复登记返回原记录（保留首次实际登记人） |
| 同凭证改金额 / 改期间 | 409 `VOUCHER_CONFLICT`，`details.field` 指明是哪一项不一致，账目不动 |
| 凭证不能挪用 | 同一张凭证登记给另一位骑手 → 409 `VOUCHER_USED`，响应里不含那位骑手的任何信息 |
| 超额拒绝 | 金额 > 待付余额 → 409 `PAYOUT_OVER_BALANCE`，`details` 给出四个数，不写库 |
| 并发 | 事务内先 `select … for update` 锁**骑手行**再算余额；插入用 `on conflict (voucher_no) do nothing`，撞凭证不报错、读回即可 |
| 结清 | 余额为 0 时页面不再显示登记表单（服务端仍会拒绝再登记） |

两个人同时给同一位骑手登记，第二个人读到的是**已经算进第一笔**的余额。
同一张凭证同时提交两次时，第一条语句会等对方提交再返回空行，这里读回并返回幂等结果 ——
不会出现「唯一键冲突把事务打成 aborted，随后那句 select 报 25P02」的结果。

### 授权

| 动作 | 谁可以 | 拒绝 |
|---|---|---|
| 看本站薪资总览 | 该站点的站长 | 401 `MANAGER_SESSION_REQUIRED` / `MANAGER_UNKNOWN` |
| 看某个骑手明细 | 只限**自己站点**的骑手 | 403 `NOT_YOUR_STATION` |
| 看自己的账 | 骑手本人 | 401 `RIDER_SESSION_REQUIRED` |
| 登记实付 | 该站点的站长，且骑手属于本站 | 403 `NOT_YOUR_STATION` / 409 `PAYOUT_OVER_BALANCE` |
| 建站长会话 | 仅本机演示模式 | 403 `DEMO_DISABLED` |

骑手端拿不到站点总览，也拿不到登记入口 —— 页面元素本身就不渲染（`#pay-station` / `#pay-form` 不存在），
不是靠前端隐藏。

```bash
# 站长：建会话 → 本站总览 → 某骑手明细 → 登记一笔
curl -c /tmp/dsh-mgr.txt -X POST http://127.0.0.1:5178/api/manager/session \
  -H 'Content-Type: application/json' -d '{"managerId":"mgr-z1"}'
curl -b /tmp/dsh-mgr.txt 'http://127.0.0.1:5178/api/payroll/station?period=2027-05'
curl -b /tmp/dsh-mgr.txt 'http://127.0.0.1:5178/api/payroll/riders/rider-a?period=2027-05'
curl -b /tmp/dsh-mgr.txt -X POST http://127.0.0.1:5178/api/payroll/payouts \
  -H 'Content-Type: application/json' \
  -d '{"riderId":"rider-a","period":"2027-05","amountCents":200,"voucherNo":"PV-1605-001"}'

# 骑手：只看自己
curl -b /tmp/dsh-r.txt 'http://127.0.0.1:5178/api/payroll/me?period=2027-05'
```

| code | HTTP | 触发 |
|---|---|---|
| `MANAGER_SESSION_REQUIRED` / `MANAGER_UNKNOWN` | 401 | 没有可信站长身份 / 站长不存在 |
| `RIDER_NOT_FOUND` | 404 | 没有这个骑手 |
| `NOT_YOUR_STATION` | 403 | 骑手不在你负责的站点 |
| `BAD_PERIOD` / `BAD_AMOUNT` / `BAD_VOUCHER` | 400 | 期间不是 `YYYY-MM` / 金额不是正整数分 / 凭证号空或超 64 字 |
| `VOUCHER_USED` | 409 | 这张凭证已经登记给别的骑手 |
| `PAYOUT_OVER_BALANCE` | 409 | 实付超过了待付余额 |
| `EXPORT_STALE` | 409 | CSV 下载携带的快照指纹与当前数据不符（重新打开打印版即可） |
| `RATE_MISSING` | 409 | 这一天 / 这个月没有生效的单价 |

### 工资单导出（只读，#42）

站长可以按月导出本站工资单，两个只读入口，同一份核算结果：

```
GET /api/payroll/station/export?period=YYYY-MM[&riderId=…]
GET /api/payroll/station/export.csv?period=YYYY-MM[&riderId=…&snapshot=…]
```

- **与页面同源**：导出文档里每个骑手的应付/实付/余额直接复用 `payrollDetail`
  —— 打印版页面（`/payroll-export.html`）、CSV、薪酬页三处看到的数字来自同一次计算，
  逐分一致是结构保证。兼职逐笔带订单号 / 段次 / 完成时间 / 完成当天生效单价；
  全职一行月薪并注明任职覆盖状态与工作量；线下实付逐笔列凭证号 / 经办人 / 付款时间。
- **CSV 形态**：UTF-8 带 BOM（Excel 直接打开不乱码）、RFC 4180 转义
  （含逗号 / 引号 / 换行的字段加引号、内部引号翻倍）；文本字段以 `=` `+` `-` `@`
  或制表符开头时加前缀 `'`，防止表格软件当公式执行。金额列是纯数字（分），
  不过注入防护道 —— 负余额是合法对账值，不能被改写。CSV 不含生成时间，
  同一份数据重复导出、重启后再导出，逐字节一致。
- **快照一致性**（#42 验收补充）：整个导出跑在 `repeatable read` 只读事务里，
  多条 SQL、多个骑手看到同一时间点；JSON 与 CSV 都带业务内容指纹（`snapshot`）—— 覆盖 CSV/打印版展示的全部业务字段：站点与站长名称、骑手姓名与任职期间、逐笔应付（类别/订单/段次/完成时间/单价版本）、逐笔实付（凭证/经办人/付款时间/备注）与三项合计；任何一处被改（包括不改金额的姓名修改），指纹都会变化，旧快照下载一律 409。
  打印版下载 CSV 时携带页面快照，服务端与当前数据核对：一致才返回同一份文件，
  不一致返回 409 `EXPORT_STALE`（附当前指纹），页面自动重取最新数据再渲染 ——
  绝不提供「旧页面配新文件」的错位组合。
- **历史不因停用消失**（#42 验收退回修复）：导出与站长总览都不按 `active` 过滤，
  停用/离职骑手的历史应付、实付与余额照样在列，行上带 `active` 标记
  （页面显示「已停用」）。
- **只读指业务账目**：不写工资 / 订单 / 付款任何表；会话鉴权仍会刷新会话活跃时间。
- **权限**：站点只由站长会话推出（查询串带 `stationId` 也不读）；
  `riderId` 是可选过滤，不是本站的人一律 403 `NOT_YOUR_STATION`；
  学生 / 商家 / 骑手 / 未登录 401。CSV 与 JSON 同一道闸。
- **折算待定**：月中入职 / 离职的月份照常导出，任职状态标 `partial`，
  汇总区标注「折算待定」，不出账也不估算 —— 与明细口径一致。
- **打印版时间**：完成时间与生成时间显式按 `Asia/Shanghai` 格式化，
  与 CSV 的 UTC+8 口径逐字一致，跨时区设备、跨日完成都成立。

## 商家拒单与本地模拟全额退款

拒单只对**「已支付 · 待商家接单」**开放：钱已经收了，餐还没做。所以拒单必须连带一笔全额退款，
否则就是「收了钱、不发货、也没退」。

```
pending_acceptance ──接单──> preparing ──出餐──> ready → …
        └────────拒单────────> rejected（订单到此为止，另起一条退款）
```

### 拒单与接单互斥

两者都走同一条条件更新 `where status = 'pending_acceptance'`，并先锁订单行。
两人同时点「接单」和「拒单」，只有一个能改到行；另一个拿到 409 `ORDER_STATE_CONFLICT`
（接单后再拒单同理）。**拒单成功后**：不出餐、不生成骑手任务、这一单不产生计件工资。

每次拒单都留痕：`order_events` 里一行 `rejected`，带操作人、时间与原因（必填，最多 100 字）。

### 拒单事件与退款请求同一事务

事务里做三件事：把订单推到 `rejected`、写拒单事件、插一条 `refunds`（状态 `processing`）。
所以不会出现「订单已拒，但没有退款记录」。渠道调用在事务外 —— 数据库事务里不能调外部资金接口。

| 退款金额的唯一来源 | 原成功支付流水 `payment_transactions.amount_cents`（学生实付） |
|---|---|
| 不做什么 | 不用菜单标价重算、不改写原收款记录、不重复收款 |
| 一个订单几条退款 | 最多一条（`refunds.order_no` 唯一） |

### 三种退款状态，页面口径不同

| status | 含义 | 学生/商家看到 |
|---|---|---|
| `processing` | 已发起，渠道还没给结论 | 退款处理中 |
| `succeeded` | 渠道确认成功 | 已退款 |
| `failed` | 渠道明确失败 | 退款失败（净收不变、剩余可退不变） |

**确认成功之前不许写「已退款」**：订单状态（已拒单）与退款结果（处理中/已退/失败）是两个字段，
页面把「商家已拒单」和「退款进度」分开显示。合成一个值，就必然出现「已拒单但没人知道钱退没退」。

### 结果未知时只查原尝试

`refunds.gateway_calls` 记真正发起退款的次数，`gateway_queries` 记查询次数。
「处理中」的退款再被提交（丢响应重试、另一名员工再点一次）时**只查不退**：
`queryRefund` 拿原 `refund_no` 去问渠道，绝不发起第二笔。

### 渠道受理台账：查不到就是「未受理」

本地模拟渠道按**退款号**留受理记录，落在 `MOCK_REFUND_STORE` 指定的 JSON 文件里
（默认数据目录下的 `mock-refunds.json`），**跨重启还在**。规则：

| 渠道调用 | 渠道台账有记录 | 结果 |
|---|---|---|
| `refund` | 无 | 受理并落记录，按 `simulate` 给结论 |
| `refund` | 有 | 不再受理第二笔，`requests+1` 后原样回既有结论（`replayed=true`） |
| `queryRefund` | 无 | **`not_accepted`** —— 绝不返回成功 |
| `queryRefund` | 有 | 回既有结论（`pending` 时按 `simulate` 收敛） |

这一层是为了修掉一个真实的中断隐患：**业务提交了退款请求、服务在调用渠道前就停了**。
没有台账时，下一次查询会返回成功，于是「一分钱没退」被记成「已退款」。

**「查不到」必须分三种，不能都用一句「没有」打发：**

| 情形 | 判定 | 业务动作 |
|---|---|---|
| 台账文件不存在（新装/首次启动） | `absent`，等于确实一笔都没有 | 按 `not_accepted` 处理，可以用原退款号补发 |
| 文件在但读不出 / JSON 解析不了 / 结构不对 | `unreadable` | **不补发、不覆盖文件**，退款留在 `processing`，标「待核实」 |
| 有该号但记录缺字段、状态未知、金额/订单/原流水对不上 | `unavailable` + 原因代号 | 同上：既不判成功也不判未受理 |

只有第一种才允许补发。把读取异常一律当成空台账，正是上一版被退回的缺陷：
渠道明明受理过，只因这一刻读不出来就被判成「没收到」，然后用原号又发一次。

**成功凭据的校验**：状态必须是明确的 `succeeded`、`gatewayRef` 非空、且
退款号 / 订单号 / 原支付流水号 / 金额与本次请求逐项一致。缺一项都只能算
「证据不可用」，业务保持处理中，页面显示「渠道记录待核实」，学生已退金额仍为 0。

`refunds.evidence_issue` 保存最近一次的证据问题代号（`PARSE_FAILED` / `REF_MISSING` /
`AMOUNT_MISMATCH` …），刷新页面也能看到；拿到可信结论后清空。

`POST /api/merchant/orders/:no/refund/retry` 是显式恢复入口：已有拒单单据、退款还在
`processing` 时用它把退款往前推（查 → 未受理则补发 → 有结论则落库）。
已成功/已失败的退款不再打渠道 —— 重试不是重开。

`GET /api/demo/mock-refunds`（仅演示模式）返回渠道台账，验收时用来核对
「渠道到底收到过几次、受理了几笔」；业务侧的 `gateway_calls` 会按渠道实际收到的请求次数
补记（只增不减），两边能对上。

### 对账口径

`GET /api/orders/:no/payments` 返回 `reconciliation`：

| 字段 | 来源 |
|---|---|
| `paidCents` | 原成功流水金额（学生实付） |
| `refundedCents` | **只有 `succeeded`** 的退款才计入 |
| `netCents` | `paidCents − refundedCents` |
| `refundableCents` | `paidCents − refundedCents`（本轮只做整单全退，所以成功后退到 0） |
| `refundPending` | 是否有一笔退款还在处理中（此时不允许再发起） |

25 元订单（商品 26 + 包装 2 − 优惠 3）全退后：收款 25、退款 25、净收 0、剩余可退 0。

### 授权与模式

| 动作 | 谁可以 | 拒绝 |
|---|---|---|
| 拒单 + 发起退款 | 该订单所属门店的员工（会话推出门店） | 404 `ORDER_NOT_FOUND`（别家店）/ 401（学生、骑手、无会话） |
| 看退款结果 | 下单学生本人 / 本店商家 | 学生读别人的单 404 |
| 已接单/已出餐再拒单 | 不允许 | 409 `ORDER_NOT_REJECTABLE` |
| 模拟资金动作 | **仅明确开启的本机演示模式** | 默认模式与生产模式 403 `DEMO_DISABLED` |

```bash
# 商家拒单（原因必填），演示模式可加 simulate: failure / pending
curl -b /tmp/dsh-mid.txt -X POST http://127.0.0.1:5178/api/merchant/orders/SO20261207-0001/reject \
  -H 'Content-Type: application/json' -d '{"reason":"备料不足，无法出餐"}'

# 学生对账（含退款与四个数）
curl -b /tmp/dsh-sid.txt http://127.0.0.1:5178/api/orders/SO20261207-0001/payments
```

| code | HTTP | 触发 |
|---|---|---|
| `REJECT_REASON_REQUIRED` / `BAD_REASON` | 400 | 没写原因 / 原因超过 100 字 |
| `ORDER_NOT_REJECTABLE` | 409 | 不是「已支付 · 待接单」（已接单、已出餐、已送达） |
| `ORDER_NOT_PAID` | 409 | 未支付，或没有成功支付流水 |
| `ORDER_STATE_CONFLICT` | 409 | 并发下状态已被别人推进 |
| `REFUND_NOT_FOUND` | 409 | 这一单没有退款记录，无从恢复 |

## 少餐售后：已送达订单的部分退款

与「接单前拒单」是两条独立链路：售后不改订单状态（仍是 `delivered`）、不动 `delivery_tasks`，
所以骑手已经完成的那一段应付一分不减。一次售后可以退一件或多件商品的若干份，
每个订单可以有多笔售后，与拒单那条「一单一退款」互不影响。

### 金额：按快照分摊，不按现价重算

```
商品实付池 = 下单快照 subtotal_cents − discount_cents      （包装费、配送费不退）
        ↓ 最大余数法，按 line_total_cents 占比
每一行分到的实付
        ↓ 同一个办法，按份均分
每一份应退多少（余下的分给编号小的份）
```

验收用的固定订单：3 份 × 10 元 = 30 元，整单优惠 1 元 → 商品实付 29 元。
分摊结果 **967 / 967 / 966 分**，分三次申请分别退 **¥9.67 / ¥9.67 / ¥9.66**，
合计恰好 **¥29.00**。规则是稳定的：第 1、2 份多出的那一分固定给编号小的份，
不看申请顺序、不看菜单现价（这道菜现价 26 元也不影响）。

### 占用：按「份」记账，驳回才释放

`after_sales_units` 以 `(line_id, unit_index)` 为主键，一份只能被一条申请占用。
提交时先锁订单行，再算可用份数并占用最前面的空位：

| 状态 | 占用额度 | 计入「已退」 |
|---|---|---|
| 待商家审核 `pending` | 是 | 否 |
| 退款处理中 `processing` | 是 | 否 |
| 已退款 `succeeded` | 否（已计入已退） | 是 |
| 退款失败 `failed` | 是（钱没回来，仍需跟进） | 否 |
| 已驳回 `rejected` | 否（占用行删除） | 否 |

两个人同时抢最后一份：都先锁同一张订单行，一个成功、另一个 409 `AFTER_SALES_QTY_TAKEN`；
数据库主键是最后一道防线。重复审批只推进一次（`changed:false`），不会退第二笔。

### 接口

| 接口 | 谁 | 说明 |
|---|---|---|
| `POST /api/orders/:no/after-sales` | 下单学生 | 选 `lineId` + 份数 + 原因；金额当场算好并冻结 |
| `GET /api/orders/:no/after-sales` | 下单学生 | 四条口径：商品实付 / 已退 / 申请中 / 可申请 |
| `GET /api/merchant/orders/:no/after-sales` | 本店商家 | 别家店 404 |
| `GET /api/merchant/after-sales` | 本店商家 | 接单台的售后列表（含已驳回） |
| `POST /api/merchant/after-sales/:requestNo/approve` | 本店商家 | 同意并立即发起部分退款（演示闸门） |
| `POST /api/merchant/after-sales/:requestNo/reject` | 本店商家 | 驳回并释放占用 |

### 学生取消（Issue #36 接单前全额退款 + Issue #38 未支付取消）

| 接口 | 谁 | 说明 |
|---|---|---|
| `POST /api/orders/:no/cancel` | 下单学生 | 「待支付」或「已支付 · 待商家接单」开放；取消与商家接单互斥；已支付取消在同一事务里写取消事件与唯一全额退款（演示闸门） |

两种路径的差别（#38）：

- **未支付取消**：没有发起过支付、或已有尝试都明确失败时允许；取消后后续支付请求被拒，
  原有失败尝试保留；订单不产生收款、退款、配送任务或计件记录。
- **支付结果未知**：已有尝试停在确认中时取消被拒（`PAYMENT_RESULT_UNKNOWN`），订单保持可恢复；
  核对出失败后允许再次取消；核对出成功且商家尚未接单时，沿用 #36 全额退款流程。

沿用 #28 的渠道证据规则：同一退款号只受理一次，结果未知只查询原尝试，
可信台账证明「没收到」才补发；证据不可用时保持处理中并标「待核实」，不补发也不判成功。
重复请求（丢响应、双击、重启后再点）一律指回**原退款号**，`changed:false`。

| code | HTTP | 触发 |
|---|---|---|
| `ORDER_NOT_FOUND` | 404 | 订单不存在，**或不属于当前学生**（不泄露存在性） |
| `SESSION_REQUIRED` | 401 | 没有学生会话（商家/骑手会话也不算） |
| `PAYMENT_RESULT_UNKNOWN` | 409 | 待支付取消，但已有支付尝试停在确认中（先核对原尝试） |
| `ORDER_NOT_PAID` | 409 | 已支付取消的防御分支：锁内没有成功支付流水 |
| `ORDER_NOT_CANCELLABLE` | 409 | 商家已接单、已出餐、已拒单或已送达，不是「待支付 / 待商家接单」 |
| `ORDER_STATE_CONFLICT` | 409 | 锁内发现状态已被别处推进 |
| `DEMO_DISABLED` | 403 | 默认 / 生产模式：取消会连带模拟退款，入口不存在 |

### 三处口径必须对齐

同一笔原收款有三个观察面，任何一处只算自己那部分都会出现「对不上」：

| 观察面 | 字段 | 第一份退成功后（29 元订单） |
|---|---|---|
| 商品行 | `refundableQty` / `refundableCents` | 剩余 2 份 / 可申请 1,933 分 |
| 售后汇总 | `refundedCents` / `occupiedCents` / `remainingCents` | 967 / 0 / 1,933 |
| 支付对账 | `reconciliation.refundedCents` / `netCents` | 967 / 1,933 |

支付对账把**整单退款与售后部分退款按同一笔原收款聚合**（只算渠道确认成功的）。
包装费与配送费不参与退款，所以它们会自然留在净收里：
一笔 3,400 分（商品 3,000 − 优惠 100 + 包装 200 + 配送 300）的订单，
商品三份全部退完后 `净收 = 500 = 包装 200 + 配送 300`。

### 终态原子性：退款行与申请状态同一个事务

渠道确认成功后，「写退款结果」和「把申请改为 succeeded」在**同一个事务**里提交；
中途失败两边都不落库，不会出现“退款成功、申请还处理中”。
判断依据只有一条：**申请状态由退款行推导**，读入口与审批入口都会先跑一次对齐
（`healAfterSalesState`），把旧版本留下的分歧记录修回来，不产生第二次渠道受理。

对齐是**写操作**，范围必须等于调用方已被授权的那一份：

| 入口 | 校正范围 |
|---|---|
| 学生看自己的单 | 仅这一张单（先确认订单属于该学生，不属于就 404，且**不校正**） |
| 商家看本店的单 | 仅这一张单（先确认属于本店） |
| 商家售后列表 | 仅本店（`shop_id` 子查询） |
| 审批重试 | 仅本店 + 这一条申请 |

`healAfterSalesState` **不接受空范围**：三个限定条件都没给时一行都不改。
不这样做，一个越权请求会在返回 404 之前把别人家的记录改掉 —— 状态看起来没变，
但更新时间与渠道计数被写，本质上就是越权写入。

### 退款与渠道证据

部分退款复用 #28 的本地模拟渠道与同一套证据规则：退款号是 `ASR...`，
台账里没有该号才允许补发，台账读不出或记录不完整一律 `processing` + `待核实`，
学生端只有 `succeeded` 才显示「已退款」。`after_sales_refunds` 单独记账，
与 `refunds`（整单退款）互不覆盖，原支付流水只读。

| code | HTTP | 触发 |
|---|---|---|
| `AFTER_SALES_REASON_REQUIRED` / `BAD_REASON` | 400 | 没写原因 / 超过 200 字 |
| `AFTER_SALES_NOT_DELIVERED` | 409 | 订单还不是已送达 |
| `AFTER_SALES_QTY_TAKEN` | 409 | 这一行可退份数不够（含并发抢最后一份） |
| `AFTER_SALES_NOT_PENDING` | 409 | 已处理过的申请再同意/驳回 |
| `AFTER_SALES_ZERO_AMOUNT` | 409 | 分摊金额为 0 |

## 错误响应

对外统一是 `{ "error": { "code": "...", "message": "...", "details": {...} } }`：

- `code` 是稳定错误码，前端只对它做分支；
- `message` 是给用户看的中文说明，不含表名、SQL、堆栈；
- `details` 只在业务需要时出现（例如「不配送」时列出它实际送的楼）。

| code | HTTP | 含义 |
|---|---|---|
| `MISSING_PARAM` | 400 | 缺 `siteId` / `buildingId` / `shopId` / `status` |
| `BAD_JSON` | 400 | 请求体不是合法 JSON |
| `BAD_STATUS` / `BAD_PARAM` | 400 | 状态或金额非法 |
| `SITE_NOT_FOUND` / `BUILDING_NOT_FOUND` / `SHOP_NOT_FOUND` / `DISH_NOT_FOUND` | 404 | id 不存在 |
| `NOT_FOUND` | 404 | 没有这个接口 |
| `DEMO_DISABLED` | 403 | 演示模式未开启，写接口不对外 |
| `MERCHANT_SESSION_REQUIRED` / `MERCHANT_UNKNOWN` | 401 | 没有可信商家身份 / 员工不存在 |
| `ORDER_NOT_PAID` / `ORDER_NOT_ACCEPTED` / `ORDER_STATE_CONFLICT` | 409 | 未支付不能接单、未接单不能出餐、状态不允许该操作 |
| `RIDER_SESSION_REQUIRED` / `RIDER_UNKNOWN` | 401 | 没有可信骑手身份 / 骑手不存在 |
| `TASK_TAKEN` / `TASK_NOT_*` / `SAME_RIDER_RELAY` / `STATION_NOT_IN_SITE` | 409 | 抢单冲突、前置状态不对、两段同一人、中转站不在本校区 |
| `NOT_YOUR_TASK` / `NOT_YOUR_STATION` / `NOT_YOUR_SITE` | 403 | 任务、中转站、校区都不属于当前骑手 |
| `MANAGER_SESSION_REQUIRED` / `MANAGER_UNKNOWN` | 401 | 没有可信站长身份 / 站长不存在 |
| `BAD_PERIOD` / `BAD_AMOUNT` / `BAD_VOUCHER` | 400 | 期间格式、实付金额、凭证号不合法 |
| `VOUCHER_USED` / `VOUCHER_CONFLICT` | 409 | 凭证已登记给别的骑手 / 同凭证金额或期间与本次不一致 |
| `PAYOUT_OVER_BALANCE` / `RATE_MISSING` | 409 | 超额登记 / 当天没有生效单价 |
| `ORIGIN_NOT_ALLOWED` | 403 | 跨域来源不在允许列表 |
| `BUILDING_SITE_MISMATCH` | 409 | 楼栋不属于该校区 |
| `SHOP_SITE_MISMATCH` | 409 | 门店不属于该校区 |
| `NOT_DELIVERABLE` | 409 | 门店不送这栋楼（`details.deliverableBuildings` 列出它实际送的楼） |
| `INTERNAL` | 500 | 服务内部错误，带 `requestId` |

**数据库异常不外泄**：服务端日志会打出完整原因（含 SQLSTATE 与堆栈），
响应体只给 `INTERNAL` + 一句「服务暂时不可用，请稍后重试」+ 一个 8 位 `requestId`，
两边靠 `requestId` 对上。

```json
{ "error": { "code": "INTERNAL", "message": "服务暂时不可用，请稍后重试", "requestId": "a1b2c3d4" } }
```

## 跨域来源

只对允许的来源回写 `Access-Control-Allow-Origin`，其余一律不回写（浏览器自己会拦），
并始终带 `Vary: Origin`。

| 模式 | 放行范围 |
|---|---|
| 默认 / 本机演示 | `CORS_ORIGINS` 里的精确来源 + 任意回环来源（`http://127.0.0.1:<端口>`、`http://localhost:<端口>`） |
| 生产 | **只**放行 `CORS_ORIGINS` 里的精确来源；回环来源不放行 |

页面测试的静态服务端口是随机的，靠「任意回环端口」这条才不用每跑一次就改配置；
生产模式没有这条豁免。

跨域只是浏览器的一道门，**写接口能不能用由服务端按模式判定**，与来源无关。

## 目录

```
server/
  migrations/001_schema.sql     建表 + 跨校校验触发器
  migrations/002_quote_rules.sql 包装费与优惠规则
  migrations/003_orders.sql     订单与订单明细（含幂等唯一约束与金额校验）
  migrations/004_sessions.sql   本地测试会话（身份的唯一来源）
  migrations/005_payments.sql   支付尝试与有效成功流水
  migrations/006_single_active_attempt.sql 同一订单最多一条「确认中」尝试
  migrations/007_merchant_queue.sql 商家员工、商家会话、preparing/ready、订单备注与操作台账
  migrations/008_rider_delivery.sql 站点 / 骑手 / 骑手会话 / 配送任务 / 履约事件
  migrations/009_payroll.sql    单价表 / 站长与站长会话 / 线下实付登记（凭证唯一）
  migrations/010_rider_employment.sql 骑手任职起止（全职月薪按在职期间出账）
  migrations/011_merchant_reject_refund.sql 商家拒单状态 / 事件原因 / 退款表
  migrations/012_refund_evidence.sql    退款证据状态（渠道证据不可用时标「待核实」）
  migrations/013_after_sales.sql        售后申请 / 申请明细 / 份数占用 / 部分退款
  migrations/014_station_daily_close.sql 站点负责的楼栋 / 资金动作的成功时刻
  migrations/015_student_cancel.sql     学生取消事件类型与操作人（order_events 两处约束）
  seed/001_demo.sql             两个虚构校区、8 家门店、18 道菜
  seed/002_quote_rules.sql      包装费口径、5 条优惠（含 1 条停用）
  seed/003_students.sql         两个本地测试学生
  seed/004_merchant_staff.sql   两店三名本地测试店员
  seed/005_delivery.sql         三个中转站、五名本地测试骑手
  seed/006_payroll.sql          四档单价、四个站长
  src/config.ts                 环境变量与路径
  src/mode.ts                   运行模式的唯一判定处（默认 / 演示 / 生产）
  src/db.ts                     PGlite / pg 双驱动的同一条接口
  src/repo.ts                   所有查询、报价与归属校验
  src/app.ts                    HTTP 层（跨域、演示闸门、错误出口）
  src/preflight.ts              启动前检查（连接 + 迁移版本，只读）
  src/server.ts                 启动入口（先检查，再监听）
  src/migrate.ts / seed.ts / reset.ts
  public/                       学生首页 / 门店菜单 / 结算页 / 订单详情 / 商家接单台 / 骑手任务板 / 薪酬页 / 演示控制台
  tests/integration.test.ts     接口级（1122 项，含三种模式、报价、订单、支付、商家接单、骑手履约、角色可见范围与薪酬）
  tests/page.mjs                页面级（489 项，CDP 真点击，多浏览器上下文）
  tests/concurrency.pg.test.ts  真并发（105 项，独立 PostgreSQL 19 + 两条连接）
  tests/startup.test.ts         启动检查（57 项：003 / 补齐 / 重启 / 连不上 / 缺目录 / 空目录 / 多出版本）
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
| `MIGRATIONS_DIR` | `server/migrations` | 迁移清单目录。指到空目录/不存在的目录会让启动检查直接拒绝启动 |
| `NODE_ENV` | `development` | `production` = 生产模式，演示入口强制关闭 |
| `DEMO_OPS` | 空（= 关闭） | `1` = 显式开启本机演示模式；生产模式下被忽略 |
| `CORS_ORIGINS` | 空 | 允许的跨域来源，逗号分隔，精确匹配 |
| `ALLOW_LOOPBACK_ORIGIN` | `1` | `0` = 不放行任意回环来源（生产模式恒不放行） |

所有数据均为虚构，无外部依赖、无真实支付。
