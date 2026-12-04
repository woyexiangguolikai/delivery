# Issue #10 交付说明：从服务端取得按楼栋与商品计算的报价

基线 `e8bc232`（PR #7 合并后，含 #5 / #6 / #8）。本轮只做「报价 + 结算页」，不写下单与支付。

## 结论

| 要求 | 结果 |
|---|---|
| 购物车报价接口 | `POST /api/quote`，只读，任何模式可用 |
| 服务端从数据库取价并核对归属、营业、售罄、起送 | 校验顺序固定，10 个稳定错误码，见「三」 |
| 金额以分计算，分列商品／包装／配送／优惠／合计 | 响应 `amounts` 五个字段，且 `合计 = 小计 + 包装 + 配送 − 优惠` |
| 包装费与优惠可追溯 | 包装费来自 `shops.packing_fee_cents`；优惠来自 `promotions` 表，响应里带规则 id、门槛、减免与未生效原因 |
| 接通结算页；换楼／改数量／返回时重新报价 | `checkout.html`：打开、换楼、加减数量、`pageshow(persisted)`、`visibilitychange` 都重新报价 |
| 商家改价时让学生看清哪些菜变价、总额怎么变 | 顶部提示条列出「菜名 × 数量、原价 → 新价、本行差额」，并给合计前后对照 |
| 暂停／售罄／不可送时保留购物车、给原因和修改入口 | 购物车不清空（页面测试逐项断言件数仍在），每条阻断都有对应动作按钮 |
| 请求里自带单价或合计也不影响结果 | 服务端只读 `dishId` 与 `qty`；测试用 `priceCents:1 / totalCents:1` 验证仍是 2600 / 2500 |
| 换到免配送费楼栋显示 0 元且可确认 | 7 号楼：配送 ¥0.00、合计 ¥25.00、可确认 |
| 换到不可送楼栋显示原因并停止确认 | 11 号楼：`NOT_DELIVERABLE`，确认按钮停用，购物车仍 1 件 |
| 切回原楼栋恢复报价 | 切回 7 号楼立刻回到 ¥25.00，可再次确认 |
| 改价、售罄、暂停、跨店、零/负/小数数量 | 接口与页面都覆盖（接口第十八节、页面第九节） |
| 补充测试并重跑已有回归 | 接口 117 → **174**，页面 55 → **86**，原型五套回归不变 |
| PR 目标分支 | `fix/issue-5-rider-segments-payroll`，正文关联 #10 |

## 一、报价怎么算

一条规则表（也写进响应的 `rules`，页面与测试同一口径）：

| 项 | 来源 | 说明 |
|---|---|---|
| 商品小计 | `dishes.price_cents × qty` | 取数据库当前值 |
| 包装费 | `shops.packing_fee_cents` | **按单**收取一次，不按件累加 |
| 配送费 | `shop_buildings.delivery_fee_cents` | 0 元即「免配送费」，与「不可送」是两件事 |
| 优惠 | `promotions`（`threshold_off`） | 门店级或校区级；门槛按**商品小计**判断 |
| 合计 | 小计 + 包装 + 配送 − 优惠 | 下限 0 |
| 起送 | `shops.min_order_cents` 对比**商品小计** | 不含包装费与配送费 |

优惠为什么「只生效一条」：同一单叠加多条满减会让金额难以解释，
所以取**减免最多的一条**（并列时取门槛低的），其余在 `candidates` 里写明
`threshold-not-met`（没到门槛）或 `superseded`（被更大的优惠取代）。
停用的规则（`active=false`）根本不参与。

`002_quote_rules.sql` 里同时有门店券与校区券，就是为了让这条规则可验：

| 购物车 | 商品小计 | 达标规则 | 生效 |
|---|---|---|---|
| 1 份小炒黄牛肉 | ¥26.00 | 湘里小炒满 30（不达标）、星湖校区满 25（达标，减 3） | 减 ¥3.00 |
| 2 份小炒黄牛肉 | ¥52.00 | 两条都达标：减 5 与减 3 | 减 ¥5.00（取大的） |

## 二、一辆购物车的换楼对照（1 份小炒黄牛肉 ¥26.00）

| 送到 | 商品小计 | 包装费 | 配送费 | 优惠 | 应付合计 | 能否确认 |
|---|---|---|---|---|---|---|
| 星湖 7 号楼（免配送费） | ¥26.00 | ¥2.00 | **¥0.00** | −¥3.00 | **¥25.00** | 能 |
| 星湖 3 号楼（配送 ¥2） | ¥26.00 | ¥2.00 | ¥2.00 | −¥3.00 | **¥27.00** | 能 |
| 星湖 11 号楼（不可送） | — | — | — | — | — | **不能**：`NOT_DELIVERABLE`，说明它只送 3 号楼、7 号楼，购物车 1 件仍在 |
| 切回 7 号楼 | ¥26.00 | ¥2.00 | **¥0.00** | −¥3.00 | **¥25.00** | 能（恢复） |

同一辆车改数量与改价的连带变化（页面实测）：

| 场景 | 商品小计 | 包装 | 配送 | 优惠 | 合计 |
|---|---|---|---|---|---|
| 2 份（未改价） | ¥52.00 | ¥2.00 | ¥0.00 | −¥5.00（门店券胜出） | ¥49.00 |
| 2 份 + 商家改价 26→30 | ¥60.00 | ¥2.00 | ¥0.00 | −¥5.00 | ¥57.00 |

改价时页面顶部写的是「小炒黄牛肉 × 2，~~¥26.00~~ ¥30.00 ＋¥8.00」，下面跟「合计 ~~¥49.00~~ ¥57.00」——
差额按**整行**算，不是单价差，否则买 2 份会出现「+4 元」却「合计 +8 元」的矛盾。

## 三、校验顺序与错误码

顺序固定，学生看到的第一个原因才稳定：

```
参数形状 → 数量 → 楼栋归属 → 门店归属 → 菜品归属 → 可送范围 → 营业状态 → 售罄 → 库存 → 起送
```

菜品归属放在可送范围之前：点了别家店的菜是请求本身有问题，跟配送范围无关。

| code | HTTP | 触发 | `details` |
|---|---|---|---|
| `MISSING_PARAM` / `BAD_JSON` | 400 | 缺字段、请求体不是 JSON | — |
| `BAD_QTY` | 400 | 0 / 负数 / 小数 / 非数字 / 超过 99 | `items[i].qty` 原文在 message 里 |
| `EMPTY_CART` | 400 | `items` 为空 | — |
| `SITE_NOT_FOUND` 等 | 404 | id 不存在 | — |
| `BUILDING_SITE_MISMATCH` / `SHOP_SITE_MISMATCH` | 409 | 跨校串号 | 两个 id 与各自校区 |
| `DISH_NOT_IN_SHOP` | 409 | 跨店菜品 | `dishId` / `dishShopId` |
| `NOT_DELIVERABLE` | 409 | 不送这栋楼 | `deliverableBuildings` |
| `SHOP_PAUSED` / `SHOP_CLOSED` | 409 | 不可接单 | `status` / `notice` |
| `DISH_SOLD_OUT` / `DISH_STOCK_SHORT` | 409 | 售罄 / 库存不足 | `dishes[]` |
| `BELOW_MIN_ORDER` | 409 | 不足起送 | `subtotalCents` / `minOrderCents` / `gapCents` |

「报价被拒」用 4xx 而不是 200 + `block`：这几种情况页面都能凭 `details` 说清原因，
不需要一个「看起来成功但金额为空」的响应。

## 四、结算页

`checkout.html?site=&building=&shop=`，购物车仍是本地 `dshServerCart`（本轮不落库）。

重新报价的四个触发点：

| 触发 | 实现 |
|---|---|
| 打开结算页 | `boot()` → `refresh()` |
| 换楼栋 | 页面内选择器 → `history.replaceState` 改地址 → `refresh()` |
| 改数量 | 行内步进器 → `saveCart()` → `refresh()` |
| 返回本页 | `pageshow(persisted)`（前进后退走 bfcache）与 `visibilitychange` |

并发保护：每次请求带 `reqSeq`，只接受最新一次的结果，避免快速点「+」时旧响应盖新响应。

改价提示的对照基准是「学生上一次看到的价」：门店页加载菜单时写入
`dshQuoteSeen`（菜价 + 商品小计），结算页每次成功报价后更新为最新（含合计）。
这样「在门店页看到 26 元 → 商家改成 30 元 → 进结算页」能立刻提示，
不需要站内推送。

## 五、测试

```bash
cd server
npm test            # 174/174（原 117 项全在，新增第十五～十八节 57 项）
npm run test:page   # 86/86（原 55 项全在，新增第九节 31 项）
npm run typecheck   # 无报错

cd ../prototype
node tests/acceptance.mjs      # 60/60
node tests/issue4.mjs          # 88/88
node tests/multi-order.mjs     # 28/28
node tests/issue5.mjs          # 39/39
node tests/payroll-fixes.mjs   # 25/25
```

接口侧新增覆盖：金额与规则、两档优惠、伪造价被忽略、换楼三态、
售罄 / 暂停 / 起送 / 跨店 / 库存、零负小数与字符串数量、重复行合并。

页面侧用**同一辆购物车**连做九个动作：确认 → 换到收费楼栋 → 换到不可送楼栋 →
切回 → 改数量 → 商家改价 → 售罄 → 暂停营业 → 跨店篡改，最后复原。
每一步都断言购物车件数没丢（不可送/售罄/暂停三处）。

## 六、改动文件

```
server/migrations/002_quote_rules.sql   包装费字段 + promotions 表
server/seed/002_quote_rules.sql         包装费口径 + 5 条优惠（含 1 条停用）
server/src/repo.ts                      quote() + reachableBuildings() + setDishSoldOut()
server/src/app.ts                       POST /api/quote；数量校验；售罄演示接口
server/src/errors.ts                    BAD_QTY / EMPTY_CART / DISH_NOT_IN_SHOP / SHOP_PAUSED /
                                        SHOP_CLOSED / DISH_SOLD_OUT / DISH_STOCK_SHORT / BELOW_MIN_ORDER
server/public/checkout.html / checkout.js   结算页
server/public/shop.js                   购物车记校区楼栋、写入「上次看到的价」、去结算
server/public/console.js                售罄开关
server/public/pages.css                 结算页样式
server/tests/integration.test.ts        第十五～十八节（117 → 174）
server/tests/page.mjs                   第九节（55 → 86）
server/README.md                        报价接口、数据模型、页面地址、测试项数
prototype/docs/issue-10.md              本文件
```

## 七、分支与提交

- 分支：`feat/issue-10-cart-quote`（从 `e8bc232` 切出）
- PR 目标：`fix/issue-5-rider-segments-payroll`
- 提交号：见交付时附的链接

## 八、已知边界

1. **不写下单**：本轮到「学生确认报价」为止，没有订单、没有支付。确认只是一个页面状态。
2. **购物车不落库**：仍是本地 localStorage，换设备就没了；下单那轮才需要服务端购物车。
3. **报价不预留库存**：两次报价之间库存可能被别人买走，报价只是「此刻的价格与可下单性」。
4. **优惠模型只有满减**：`kind` 目前只支持 `threshold_off`，折扣、券码、限时价都没做。
5. **改价提示依赖本地快照**：换浏览器或清了 localStorage 就没有「上一次看到的价」可对，
   此时只显示当前价，不会凭空说「涨了」。
6. **时效是静态配置**：`eta_minutes` 按「店 × 楼」写死，不随时间或运力变化。
