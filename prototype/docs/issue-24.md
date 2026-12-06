# Issue #24 交付说明：骑手取餐、中转接力与送达

基线 `e3916fe`（集成分支 `fix/issue-5-rider-segments-payroll`，含 #21 商家接单）。接续已出餐的真实订单，把餐送到学生手上；两条路径都由服务端状态机驱动，页面只负责点。

## 结论

| 要求 | 结果 |
|---|---|
| 直送：接任务 → 到商家确认取餐 → 确认送达 | 一段任务 `mode=direct`，取餐、送达各记一次 |
| 接力：A 取餐 → 选站入站 → 二段待抢 → B 抢单 → 到站取走 → 送达 | 入站把一段置为完成、订单进 `at_station`、插入唯一二段任务，三件事同一事务 |
| 入站时一段完成 + 餐品位置更新 + 唯一二段开放，同一事务 | `arriveStation` 三步在 `withTransaction` 内完成；`unique (order_no, segment)` 兜底 |
| B 抢单后、取走前，餐品位置仍是中转站 | 位置由状态推导：`seg2_assigned` → station；接口实测返回 `kind=station` |
| 服务端记录每段的订单号、骑手、站点、实际完成时间 | `delivery_tasks`（order_no / rider_id / station_id / claimed_at / picked_up_at / completed_at） |
| 学生在骑手真正取餐前看「已出餐待取」 | `ready` 与 `rider_assigned` 都映射为 `ready` |
| 从取餐起，入站、二段抢单、出站全程「配送中」 | 四个内部状态统一映射为 `delivering` |
| 最终交付「已送达」 | `delivered`，时间线第 6 步 |
| 列表、详情、时间线、通知、接口同一规则 | 一个 `publicStatusOf()` + 服务端下发的 `timeline`；学生响应里没有骑手/站点/段次 |
| 「已取餐」只用于学生本人实际取餐 | 配送链路里不出现这个词；学生看到的是「配送中」 |
| 骑手端展示段次、取送点、下一步操作 | `/rider.html` 卡片：段次标签、取→送、状态行、按状态给的动作 |
| 服务端按会话、站点、任务、前置状态授权 | 见「权限矩阵」；跨站抢二段 403 `NOT_YOUR_STATION`，跨校抢一段 403 `NOT_YOUR_SITE` |
| 商家端展示汇总配送状态 | 接单台第四段「配送中」，卡片写状态汇总 + `餐在：…` |
| 三单覆盖：A 一段 B 二段、交换、直送 | 接口 32.6–32.49，页面 15.1–15.30 各走一遍 |
| 双人抢同一段只一人成功 | 条件更新 + 订单行锁：一个 200、一个 409 `TASK_TAKEN` |
| 重复入站只有一个二段、重复送达只一条完成记录 | `changed:false` + 唯一索引；库层直插重复事件 23505 |
| 跨站骑手不能领取或操作 | 二段按 `station_id` 比骑手站点；一段按校区；操作再看归属 |
| B 已抢未取时重启：位置、负责人、学生状态不变 | 32.87–32.93 实测 |
| 送达后原支付金额与流水不变 | 流水号/金额/渠道/时间逐字段相同，再支付 `already-paid` |

## 一、数据与不变量

```
stations        中转站（id / site_id / name）
riders          骑手（id / name / employment=part_time|full_time / station_id / active）
rider_sessions  骑手会话（HttpOnly cookie dsh_rid）
delivery_tasks  每段一行：order_no / segment(1|2) / mode(direct|relay) / status
                rider_id / station_id / 取送点（编号+当时的名称）
                claimed_at / picked_up_at / completed_at
                unique (order_no, segment)          ← 重复入站插不进第二个二段
delivery_events 每段每次有效动作一行，unique (order_no, segment, event)
orders          状态扩到履约全线（见状态机）
```

三条不变量：

1. **订单状态是唯一真相**：段任务只是它的细化；不另存「餐品位置」字段，
   位置由状态 + 任务推出（`deliverySummaryOf`），避免两个字段各记一份必然漂移。
2. **一次动作一条事件**：条件更新抢不到行就不写事件；`(order_no, segment, event)` 唯一索引兜底。
3. **履约不动钱**：从 `ready` 到 `delivered` 全程不碰 `payment_transactions` 与 `total_cents`。

## 二、状态机与两条路径

```
                      ┌──────────── 直送 ────────────┐
ready ──接任务──> rider_assigned ──取餐──> picked_up ──送达──> delivered
                      │                        │
                      │                        └─到站入站─> at_station
                      │                                      │
                      └──────── 接力（一段） ─────────────────┤
                                                             ▼
                                            seg2_assigned ──取餐──> seg2_picked_up ──送达──> delivered
                                            （二段骑手在本站抢）      （出站，餐在骑手手上）
```

- 一段取餐后，骑手二选一：直接送达（`direct`）或送到中转站（`arrive` 时 `mode` 改成 `relay`）。
- 入站在同一事务里：一段 `completed` + `station_id` + 订单 `at_station` + 插入二段 `open`。
- 二段只对**中转站所属站点的骑手**开放；一段只对**同校区**的骑手开放。
- 同一订单的两段必须由不同骑手完成（送完一段的人抢二段 → `409 SAME_RIDER_RELAY`）。

## 三、权限矩阵

| 动作 | 谁可以 | 拒绝时 |
|---|---|---|
| 看任务板 | 有骑手会话的人 | 401 `RIDER_SESSION_REQUIRED` |
| 抢一段 | 与订单同校区的骑手 | 403 `NOT_YOUR_SITE`；已被人抢 409 `TASK_TAKEN`；订单未出餐 409 `TASK_NOT_CLAIMABLE` |
| 抢二段 | 站点 = 任务中转站的骑手 | 403 `NOT_YOUR_STATION`；同一人 409 `SAME_RIDER_RELAY`；未入站 409 |
| 取餐 / 入站 / 送达 | 任务当前的骑手本人 | 403 `NOT_YOUR_TASK`；状态不对 409 `TASK_NOT_PICKABLE` / `TASK_NOT_ARRIVABLE` / `TASK_NOT_DELIVERABLE` |
| 入站选中转站 | 必须属于订单所在校区 | 409 `STATION_NOT_IN_SITE`；站不存在 404 `STATION_NOT_FOUND` |
| 建骑手会话 | 仅本机测试模式 | 403 `DEMO_DISABLED`；生产模式旧 cookie 也不认（401） |

订单号、骑手 id、站点 id 都来自会话与任务本身，请求里传这些参数不参与授权。

## 四、学生看到的四个状态

| 内部状态 | 学生公开状态 | 文案 |
|---|---|---|
| `pending_payment` | `pending_payment` | 待支付 |
| `pending_acceptance` | `pending_acceptance` | 已支付 · 待商家接单 |
| `preparing` | `preparing` | 商家制作中 |
| `ready` / `rider_assigned` | `ready` | 已出餐 · 待取 |
| `picked_up` / `at_station` / `seg2_assigned` / `seg2_picked_up` | `delivering` | 配送中 |
| `delivered` | `delivered` | 已送达 |

`GET /api/orders/:no` 与 `/api/orders` 的学生视图**不含** `delivery` 字段（骑手、站点、段次、餐品位置都不下发），
只给 `publicStatus`、`statusLabel` 和六步 `timeline`；时间线里也不出现骑手姓名与站点名。

## 五、三条验收单的实测

| 单 | 分工 | 证据 |
|---|---|---|
| 1 | 兼职 A 一段 → 东门站 → 全职 B 二段 | 接口 32.6–32.41；页面 15.1–15.21（含商家端「配送中」汇总 15.16–15.18） |
| 2 | 全职 B 一段、兼职 A 二段（交换） | 接口 32.42–32.46；页面 15.22–15.24 |
| 3 | 一名骑手直送 | 接口 32.47–32.49；页面 15.25–15.27 |

每单都从学生正常入口（门店 → 结算 → 确认 → 模拟支付）经商家接单台出餐开始；三类角色各用独立浏览器上下文。

## 六、并发与重启

- **两人抢同一段**：`select … for update` 锁订单行 + `update … where status='open'`；一个成功、一个 `409 TASK_TAKEN`，
  事件只有一条（32.50–32.52、页面无并发点按）。
- **重复入站**：任务已 `completed` → `changed:false`，二段任务仍 1 条（32.57–32.59）。
- **重复送达**：`changed:false`，完成记录 1 条、`delivered` 事件 1 条（32.62–32.66）。
- **重启**：B 已抢二段未取 → 关库重开 → 任务仍归 B、餐品位置仍是中转站、学生仍是「配送中」，
  取餐与送达仍可完成（32.87–32.94）。
- **并发测试环境**：本机只有 PGlite（单连接、wasm），两个请求在库内是**串行**执行的，
  所以本机验的是「逻辑上只推进一次 + 条件更新/唯一索引兜底」；**真并发（两个连接同时提交）
  没有在本机实测**，也没有独立 PostgreSQL 实例。接真实 PostgreSQL 时同一套 SQL 应成立，
  但需要 Codex 在有多连接的环境复跑一遍。

## 七、测试

```bash
cd server
npm run typecheck    # 通过
npm test             # 518/518（新增第三十二节 94 项）
npm run test:page    # 253/253（新增第十五节 31 项）
npm run test:startup # 57/57

cd ../prototype      # 60 / 88 / 28 / 39 / 25（原型未改动）
```

## 八、对 #21 既有断言的调整（评审请重点看这三处）

| 位置 | 原断言 | 现在 | 为什么 |
|---|---|---|---|
| 接口 31.31 | 「整个订单 JSON 里不出现『配送中』」 | 公开状态是 `ready`、文案「已出餐 · 待取」 | 学生时间线里「配送中」是一步（未到达时写「等待中」），文案出现是正常的；判据改为公开状态字段 |
| 页面 14.37/14.38 | 页面上没有「配送中」 | `#order-hero[data-public]` = `ready`，状态文案正确 | 同上 |
| 页面 14.31/14.32 | 分段按钮文案「已出餐待取」 | 分段按钮文案「待取」 | 接单台从三段变四段（加「配送中」），390 宽下五字标签与计数挤在一起；卡片与头部仍写「待取 N」 |

## 九、改动文件

```
server/migrations/008_rider_delivery.sql  站点 / 骑手 / 骑手会话 / 配送任务 / 履约事件 / 订单履约状态
server/seed/005_delivery.sql              3 个站点、4 名骑手（兼职与全职、同校跨站、跨校）
server/src/repo.ts                        公开状态映射、时间线、任务板、抢单/取餐/入站/送达、餐品位置推导
server/src/app.ts                         骑手会话、任务板、四个动作接口、演示骑手清单
server/src/errors.ts                      TASK_* / NOT_YOUR_* / SAME_RIDER_RELAY / STATION_*
server/public/rider.html|rider.js         骑手任务板（可接 / 我的 / 刚完成，中转站选择）
server/public/order.js                    学生端改用服务端 timeline 与 statusLabel
server/public/merchant.js                 接单台第四段「配送中」与配送汇总
server/public/pages.css                   任务卡、四段按钮、取送点连线
server/tests/integration.test.ts          第三十二节（94 项）
server/tests/page.mjs                     第十五节（31 项）
server/README.md                          履约接口、状态机、权限矩阵、测试计数
prototype/docs/issue-24.md                本文件
```

## 十、已知限制

1. **并发只在本机 PGlite 上验过**：单连接串行执行，真并发（多连接同时提交）未实测，也没有独立 PostgreSQL。
2. **没有骑手抢单推送**：任务板靠手动刷新与切回标签页刷新；商家页同理。
3. **没有路线规划、距离排序、超时取消**：可接任务按创建时间排列。
4. **没有薪酬结算**：`delivery_tasks` 已按段留好订单号、骑手、站点、完成时间，下一阶段直接读，
   本轮不出金额、不分账。
5. **没有学生「本人到店自取」链路**：`已取餐` 这个词只在自取场景才有意义，本轮不实现，也不出现在配送状态里。
6. **中转站只有三种结果**：入站后只能入站到本站列表里的站；不支持跨校区中转。
7. **通知**：项目里没有短信/推送通道，学生端「通知」这一项没有可交付载体；
   页面文案统一取自服务端 `statusLabel`，接入通知时按同一字段取即可。

---

## 十一、修复 1：角色可见范围（Codex 退回项）

### 问题

Codex 复验在三个中间节点（A 确认入站、B 抢二段、B 从站取走）发现：

1. **学生**列表、详情与支付查询里，`status` / `orderStatus` 仍是内部状态
   （`at_station` / `seg2_assigned` / `seg2_picked_up`），看一眼就知道有没有中转、第几段；
2. **商家**队列与卡片带着「二段骑手已接单」「在中转站」、站点名与骑手姓名，
   还把内部任务列表（段次、取送点、负责骑手）一起下发；
3. 既有 32.36 只扫了终态，没有分阶段验证。

### 改法

一个订单视图按角色分三种输出，差别只在一处（`buildOrderView(scope)`）：

| 角色 | `status` | `delivery` |
|---|---|---|
| `student` | 公开状态（`delivering` 等） | 不返回 |
| `merchant` | 汇总状态（待接单 / 制作中 / 待取 / 配送中 / 已送达） | 只有 `{ status, label }` |
| `rider` | 内部状态 | 段次、取送点、餐品位置、负责骑手、任务列表 |

- 学生侧三处（`GET /api/orders`、`GET /api/orders/:no`、`GET /api/orders/:no/payments`）
  的 `status` / `publicStatus` / `statusLabel` / `orderStatus` 全部走公开映射，
  建单与支付的回执同样如此（它们复用同一份学生视图）。
- 商家侧 `merchantStatusOf()`：`rider_assigned` → 「骑手已接单 · 待取餐」，
  `picked_up` / `at_station` / `seg2_assigned` / `seg2_picked_up` → 一律「配送中」，
  状态字符串也只给 `delivering`；`itemLocation` 与 `tasks` 不再下发。
- 骑手侧保持不变：段次、取送点、位置、负责人、下一步操作都在。

### 补的回归

接口第三十三节（40 项）在三个节点分别读**学生列表 / 学生详情 / 支付查询 / 商家队列**，
并用骑手端做对照证明操作确实发生了：

| 判据 | 怎么判 |
|---|---|
| 学生订单对象字段 | 与白名单逐键比对（多一个 `delivery` 就红） |
| 学生三个接口的状态 | `status` / `publicStatus` / `statusLabel` / `orderStatus` 必须落在公开枚举 |
| 商家 `delivery` | 只有 `{ status, label }` 两个键，`status` 只有四个汇总值 |
| 禁用词扫描 | 骑手 id、姓名、站名、`seg2` / `segment` / `at_station` / `picked_up` / `task` / `itemLocation` |
| 扫描器本身 | 用同一份扫描器扫**骑手视图**必须命中 ≥4 个词（正样本，防止扫描器空转） |

页面第十五节补了三处：取餐前「配送中」这一步未完成且时间写「等待中」（保住 #21 的未来时间线展示）、
B 抢单后与 B 出站后学生仍是「配送中」、商家卡片只有「配送中」且页面上没有站名 / 段次 / 骑手姓名。

### 修复后测试

```bash
cd server
npm run typecheck    # 通过
npm test             # 560/560（新增第三十三节 40 项）
npm run test:page    # 259/259（第十五节扩到 37 项）
npm run test:startup # 57/57
```
