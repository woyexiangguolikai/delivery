# Issue #21 交付说明：商家接单与出餐

基线 `755c0bb`（集成分支 `fix/issue-5-rider-segments-payroll`，含 #18 模拟支付）。复用待支付订单、订单快照、服务端会话与本地模拟支付；本轮做到「学生在商家端看到同一笔单，商家接单、出餐，学生刷新看到进度」。

## 结论

| 要求 | 结果 |
|---|---|
| 一笔 25 元模拟支付单，商家在「待接单」找到同一订单号 | 本店队列按服务端会话推出门店，卡片上写全订单号、菜品、规格、数量、备注与实付 |
| 点「接单」进入制作中，点「已出餐」进入已出餐待取 | 服务端状态 `pending_acceptance → preparing → ready`，页面分段跟着变 |
| 学生刷新能看到对应进度 | 学生页状态文案 + 四步进度（时间来自服务端事件），刷新即更新 |
| 尚无骑手取餐，不显示「配送中」 | `ready` 是终点；接口与页面都不产生「配送中」字样 |
| 服务端按可信会话确定门店，不信客户端自报 | 门店 = 会话 → 员工 → 门店；请求里的 `shopId` 一律不读 |
| 另一家商户与学生都不能看、不能操作该店订单 | 别家商户 404（不泄露存在性）、学生会话 401、无会话 401 |
| 本机测试商家身份不能在默认 / 生产模式颁发 | 建会话入口挂演示闸门（403），已建 cookie 在生产模式也不认（401） |
| 未支付不能接单、未接单不能直接出餐 | `409 ORDER_NOT_PAID` / `409 ORDER_NOT_ACCEPTED` |
| 两名员工同时接单、重复点出餐、刷新重启都不重复推进 | 条件更新 + `(order_no, event)` 唯一索引；返回 `changed:false` 而不是报错 |
| 每次有效变更保留订单号、操作人与时间 | `order_events` 一行一次推进，学生端与商家端都能读到 |
| 制作中 / 已出餐后原支付金额与流水不变，学生不能重新付款 | 只改状态；流水号、金额、渠道、时间不变；再支付回 `already-paid` |
| 本轮不做拒单退款、打印机、骑手派单、汇付实付、部署 | 未实现，页面与文档写明 |

## 一、数据与不变量

```
merchant_staff     员工：id / shop_id / name / role        ← 员工属于哪家店只存在这里
merchant_sessions  商家会话：id / staff_id                  ← 商家身份的唯一来源（HttpOnly cookie dsh_mid）
order_events       台账：order_no / event(accepted|served) / from_status / to_status
                          / actor_id / actor_name / shop_id / created_at
                          unique (order_no, event)          ← 同一订单同一事件最多一条
orders             新增 note（学生备注快照）；状态扩到 preparing / ready
```

三条不变量：

1. **门店只由会话推出**：`dsh_mid → merchant_sessions.staff_id → merchant_staff.shop_id`；
   任何接口都不读客户端传的门店编号。
2. **一次推进只留一条事件**：条件更新（`where status = 期望旧值`）抢不到行就不写事件；
   唯一索引再兜一层。
3. **履约不动钱**：`order_events` / `orders.status` 之外不碰支付相关表；
   金额与流水在推进前后逐字段相同。

## 二、状态机

```
pending_payment ──支付成功──> pending_acceptance ──接单──> preparing ──出餐──> ready
                                  （待接单）            （制作中）      （已出餐待取）
```

- `pending_payment` 接单 / 出餐 → `409 ORDER_NOT_PAID`；未支付的单不进队列。
- `pending_acceptance` 直接出餐 → `409 ORDER_NOT_ACCEPTED`（不静默补一步）。
- 已在目标状态、或已走到更后面 → `200` + `changed:false`（重复点击不重复推进，也不报错）。
- `cancelled` → `409 ORDER_STATE_CONFLICT`。
- `pending_acceptance` / `preparing` / `ready` 都算「钱已收下」，再支付一律 `already-paid`。

## 三、页面

| 页面 | 内容 | 动作 |
|---|---|---|
| `/merchant.html` 待接单 | 订单号、下单时间、菜品 + 规格 + ×数量、备注、实付 | 接单 |
| 同上 · 制作中 | 同上 + 「谁在几点接的单」 | 已出餐 |
| 同上 · 已出餐待取 | 同上 + 接单与出餐两条记录 | 无（等取餐） |
| `/order.html` 学生端 | 状态文案、四步进度（下单 / 支付 / 接单 / 出餐）、备注 | 待支付时可模拟支付，之后无付款入口 |

- 商家页三段切换带实时计数；每次动作后重新拉队列，另给显式刷新按钮。
- **不做轮询**：自动重绘会在「点下去那一瞬间」把点击吃掉；改为动作后刷新 + 切回标签页刷新。
- 学生端进度的时间全部来自 `order_events` 与支付流水，页面不自己编时间。

## 四、验收场景的实测

| 场景 | 证据 |
|---|---|
| 1 串行走完一笔 25 元单 | 未支付不进队列、接单被拒 → 支付 → 待接单找到同号（菜品/规格/数量/备注）→ 接单到制作中 → 出餐到已出餐 → 学生刷新读到 `preparing` / `ready`（接口 31.7–31.31；页面 14.1–14.37） |
| 2 权限 | 查询串塞 `shopId` 改不了门店；别家商户队列无此单、调接口 404；学生会话 401；学生 cookie 冒充商家 401；默认/生产模式建会话 403、旧 cookie 401（接口 31.6、31.52–31.72；页面 14.39–14.44） |
| 3 忙时不出错 | 两名员工并发接单只有一次 `changed`、一条事件、记账人一致；重复出餐三次全 `changed:false`、事件仍一条；DB 直插重复事件 23505；重启后状态/事件/流水都在（接口 31.39–31.51、31.73–31.79） |
| 4 支付不变 | 流水 1 笔、25 元、流水号/渠道/时间一字不差；再支付 `already-paid`；学生端无付款入口（接口 31.32–31.38；页面 14.29、14.30、14.38、14.45–14.47） |
| 5 未付 / 未接单 | 未支付接单 409 `ORDER_NOT_PAID`、出餐也 409；未接单出餐 409 `ORDER_NOT_ACCEPTED`，订单仍停在待接单（接口 31.11–31.13、31.64–31.66） |

## 五、测试

```bash
cd server
npm run typecheck    # 通过
npm test             # 424/424（新增第三十一节 81 项）
npm run test:page    # 221/221（新增第十四节 48 项）
npm run test:startup # 57/57

cd ../prototype      # 60 / 88 / 28 / 39 / 25（原型未改动）
```

顺带修掉两处「写死份数」的断言（种子份数改为现算），并把商家头部的计数断言改成
「相对变化」（主库里还有别的历史单，绝对值会随前面几节漂移）。

## 六、改动文件

```
server/migrations/007_merchant_queue.sql  商家员工 / 商家会话 / preparing·ready / note / order_events
server/seed/004_merchant_staff.sql        两店三名本地测试店员
server/src/repo.ts                        商家会话、队列、接单与出餐（条件更新 + 事件）
server/src/app.ts                         商家会话、队列、接单/出餐接口；下单支持 note
server/src/errors.ts                      ORDER_NOT_PAID / ORDER_NOT_ACCEPTED / ORDER_STATE_CONFLICT / MERCHANT_*
server/public/merchant.html|merchant.js   商家接单台（三段队列、身份选择、接单与出餐）
server/public/order.js                    学生端四步进度、备注、已支付后的阶段文案
server/public/checkout.js                 备注输入框（随这一单提交一次）
server/public/home.js|index.html          演示模式下露出「接单台」入口
server/public/pages.css                   接单台卡片、三段切换、进度条样式
server/tests/integration.test.ts          第三十一节
server/tests/page.mjs                     第十四节；上下文内真实指针点击
server/README.md                          商家接单接口、状态机、不变量、测试计数
prototype/docs/issue-21.md                本文件
```

## 七、已知限制

1. **商家身份仍不是登录**：本机测试模式选员工建会话，真实环境要接登录/门店绑定；
   本轮只保证「门店由会话推出」，不保证「这个人是被谁授权的」。
2. **锁是单库的**：条件更新 + 唯一索引在单库内成立；多库/读写分离下需要额外的分布式锁或串行化隔离。
3. **PGlite 只有一个连接**：并发场景在本机是串行执行的，接口层验证的是「逻辑上只推进一次」；
   真实 PostgreSQL 下走的是同一套 SQL，但本机没有实测真并发（无 PostgreSQL 服务）。
4. **商家页不自动同步**：没有轮询/推送，靠动作后刷新、切回标签页刷新或手动刷新；
   学生端同理，需要刷新才能看到新进度。
5. **没有拒单、退款、打印、骑手派单**：`ready` 就是本轮终点；`order_events` 只记
   `accepted` / `served` 两种事件。
6. **备注只存不改**：下单时写一次，最长 100 字；学生之后无法修改（快照语义）。
