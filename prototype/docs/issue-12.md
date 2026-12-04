# Issue #12 交付说明：持久化待支付订单并防止重复提交

基线 `5f5aa4e`（#10 已合入集成分支）。本轮交付到「待支付」为止，**不接支付通道**。

## 结论

| 要求 | 结果 |
|---|---|
| 确认报价后由服务端重新检查并建单 | `POST /api/orders` 先重跑完整校验与报价，再落库；返回订单号并进详情页 |
| 报价有变化时展示新金额与原因，请学生重新确认 | 409 `QUOTE_CHANGED` + `details.changes`（哪道菜/哪项费用变了、新旧值）；页面停下、更新金额、不建单，二次确认才下单 |
| 保存学生归属、门店、楼栋、规格、数量、成交单价、包装费、配送费、优惠规则、合计 | `orders` + `order_items` 两表，金额四项分列并带 `total = 小计 + 包装 + 配送 − 优惠` 的库级校验 |
| 改菜单价格后仍能按订单号查回原内容 | 订单存的是快照（含菜名、规格、成交单价），改价后订单金额不变 |
| 换楼后仍能查回原楼栋 | 每笔订单各自存 `building_id` / `building_name`，换楼只影响新单 |
| 服务重启后仍能查回 | 测试里真关库再开库（PGlite 数据目录），按订单号查回内容一致 |
| 双击 / 超时重试只产生一笔，两次同一订单号 | `unique (student_id, client_token)` + `on conflict do nothing` 返回已有单；并发同时提交也只 1 行 |
| 学生主动发起下一次独立下单能建新单 | 换 `clientToken` 即新单；页面在下单成功后清掉幂等键 |
| 两个可区分的本地学生身份，只能看自己的订单 | 身份只认 `X-Student-Id`；请求体/查询串里的 `studentId` 被忽略；读别人的单返回 404（不泄露存在性） |
| 台账登记 | 已填 #12 行的「Work Buddy 交付及反馈」，验收栏留给评审人 |

## 一、建单流程

```
学生点「确认报价」
  → POST /api/orders（带 X-Student-Id、items、clientToken、expected）
     ├─ 身份校验：缺少或未知 → 401
     ├─ 参数与数量校验：0 / 负数 / 小数 / >99 → 400 BAD_QTY
     ├─ 重新报价：营业状态、归属、可送范围、售罄、库存、起送全部重查
     │    └─ 任何一项不成立 → 对应 4xx，订单不产生
     ├─ 与 expected 逐项对比
     │    └─ 不一致 → 409 QUOTE_CHANGED（返回变化明细），订单不产生
     └─ 落库（同一事务）：orders + order_items
          └─ 撞唯一约束 (student_id, client_token) → 返回已有订单，idempotent=true
  → 页面跳转 /order.html?no=…
```

**为什么 `expected` 要带上四项金额与每条菜的单价**：只比合计的话，
「菜涨了 2 元、优惠也多减了 2 元」会算成「价格没变」，学生看到的原因就是错的。
逐项比才能说清「是这道菜涨了」还是「配送费变了」。

## 二、存了什么

| 表 | 关键列 | 说明 |
|---|---|---|
| `orders` | `no`、`student_id`、`client_token`、`status='pending_payment'` | 订单号 `SO + 北京日期 + 四位序号` |
| | `site_id/site_name`、`building_id/building_name`、`shop_id/shop_name` | **只存编号 + 当时名称，不建外键**：门店改名或下架不该让历史订单查不出来 |
| | `subtotal_cents`、`packing_cents`、`delivery_cents`、`discount_cents`、`total_cents` | 金额四项分列，库级约束 `total = 小计 + 包装 + 配送 − 优惠` |
| | `discount_rule_id`、`discount_rule_name` | 生效的是哪条优惠规则 |
| | `quote_snapshot` (jsonb) | 当时的完整报价，含未生效规则与原因，出争议时可还原 |
| `order_items` | `dish_id`、`name`、`spec`、`qty`、`unit_price_cents`、`line_total_cents` | 菜名与规格是快照；约束 `line_total = unit_price × qty` |

## 三、两个关键场景的实际结果

### 场景一：重复提交与独立下单

| 动作 | 结果 |
|---|---|
| 同一 `clientToken` 提交两次（依次） | 第一次 201、第二次 200 且 `idempotent=true`，**同一个订单号**，库里多 1 笔 |
| 同一 `clientToken` 两次并发（`Promise.all`） | 两个响应订单号相同，库里该 token **只有 1 行** |
| 换 `clientToken` 再提交 | 新订单号，库里多 1 笔 |
| 同一 token 换学生 | 各自成一单（唯一键是「学生 + token」） |

页面侧：连点两次「确认报价」，第一次把按钮变成「提交中…」，第二次点不出请求，
结果只有一笔订单（`10.7`）。

### 场景二：跨学生隔离

| 动作 | 结果 |
|---|---|
| B 用 A 的订单号查询（头是 stu-b） | 404 `ORDER_NOT_FOUND`，不区分「不存在」与「不是你的」 |
| B 在查询串里加 `?studentId=stu-a` | 仍然 404 —— 身份只看请求头 |
| 建单时请求体里塞 `studentId: 'stu-b'` | 订单仍归 `stu-a`（请求头说了算） |
| 缺 `X-Student-Id` | 401 `STUDENT_REQUIRED` |
| 未知学生 id | 401 `STUDENT_UNKNOWN` |
| B 的订单列表 | 只有 B 自己的单 |

页面侧：`order.html?no=<A 的单>&stu=stu-b` 显示「看不到这个订单」，
换回 `&stu=stu-a` 正常打开（`10.10` / `10.11`）。

## 四、页面

- 结算页确认 → 建单 → 跳 `order.html?no=…`。
- 建单成功会清掉购物车与幂等键；下一单自然拿到新 token。
- 收到 `QUOTE_CHANGED` 时：重建报价、把新金额换上、顶部一条「价格有变化，这笔单还没下」，
  列出变了哪几项与合计前后；**不建单**，学生再点一次确认才下单。
- 订单详情页：待支付状态、订单号、下单时间、门店与楼栋、明细（规格/单价/数量/行小计）、
  四项金额与合计、生效优惠规则名；底部写明「支付通道留到后续 Issue」。

顺手修掉一个真实缺陷：弹层关闭只靠 `translateY(103%)`，当弹层只有 118px 高时
（例如还没填内容的楼栋选择器），它正好卡在视口边缘露一截。改成关闭时 `visibility:hidden`，
并加了一条断言（`11.5`）。

## 五、测试

```bash
cd server
npm test            # 224/224（原 174 项全在，新增第十九～二十二节 50 项）
npm run test:page   # 111/111（原 86 项全在，新增第十、十一节 25 项）
npm run typecheck   # 无报错

cd ../prototype
node tests/acceptance.mjs      # 60/60
node tests/issue4.mjs          # 88/88
node tests/multi-order.mjs     # 28/28
node tests/issue5.mjs          # 39/39
node tests/payroll-fixes.mjs   # 25/25
```

接口新增覆盖：建单与快照、改价/换楼后订单不变、**关库重开后仍能查回**、
幂等（依次 + 并发）、独立下单、跨学生隔离与身份篡改、报价变化的三条路径
（改价 / 暂停营业 / 缺 expected）。

页面新增覆盖：连点两次只一笔、订单号落库与页面一致、换身份访问被拒、
改价后订单金额不变、二次独立下单、确认时价格被改（不建单 → 重新确认 → 按新价下单）。

## 六、改动文件

```
server/migrations/003_orders.sql     students / orders / order_items + 幂等唯一约束 + 金额校验
server/seed/003_students.sql         两个本地测试学生（stu-a / stu-b）
server/src/repo.ts                   requireStudent / createOrder / getOrder / listOrders / diffQuote
server/src/app.ts                    POST /api/orders、GET /api/orders[/:no]、studentOf()
server/src/errors.ts                 STUDENT_REQUIRED / STUDENT_UNKNOWN / ORDER_NOT_FOUND / QUOTE_CHANGED
server/public/checkout.js            建单、幂等键、QUOTE_CHANGED 处理
server/public/order.html / order.js  订单详情页
server/public/api.js                 请求带 X-Student-Id
server/public/pages.css              弹层关闭不可见、订单页样式
server/tests/integration.test.ts     第十九～二十二节（174 → 224）
server/tests/page.mjs                第十、十一节（86 → 111）
server/README.md                     订单接口、身份、幂等、快照、错误码
docs/交付与验收台账.md                #12 行执行回执
prototype/docs/issue-12.md           本文件
```

## 七、分支与提交

- 分支：`feat/issue-12-pending-order`（从 `5f5aa4e` 切出）
- PR 目标：`fix/issue-5-rider-segments-payroll`
- 提交号与 PR 见台账 #12 行

## 八、已知边界（需要 Codex 知道的）

1. **没有支付**：订单停在 `pending_payment`，没有超时关单、没有 `paid` 流转。支付与关单留给后续 Issue。
2. **身份不是认证**：`X-Student-Id` 谁都能伪造，只是本地验收用的最小隔离。
   生产必须换成登录态（会话/令牌），服务端从会话取学生，而不是从请求头取。
3. **订单状态只有三档**：`pending_payment / paid / cancelled` 已定义，但只有 `pending_payment` 会被写入。
4. **幂等键由前端生成**：同一个 token 的有效期等于页面会话；清掉 sessionStorage 后重试会被当成新单
   —— 这是「学生主动重新下单」与「重试」的边界，前端用「内容签名没变就复用 token」来区分。
5. **没有并发库存扣减**：建单不锁库存，两个人可能都建成单，后付款的那单需要走库存复核（后续 Issue）。
6. **订单号会跳号**：序列在事务里消费，撞幂等键的那次会浪费一个号（`SO…-1001` 之后直接 `1004`）。
   这是正常现象，不做连续编号保证。
