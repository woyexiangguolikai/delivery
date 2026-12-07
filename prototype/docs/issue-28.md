# Issue #28 交付说明：商家拒单与本地模拟全额退款

基线 `0d80783`（集成分支 `fix/issue-5-rider-segments-payroll`，含 #26 合并 `052b773` 与其台账提交）。
本轮只做「已支付、待商家接单」的整单拒单与本地模拟全额退款；
**不做**部分退款、已出餐售后、真实汇付与商户分账。

## 结论

| 要求 | 结果 |
|---|---|
| 本店商家填原因并拒单 | `POST /api/merchant/orders/:no/reject`，原因必填（≤100 字），门店由会话推出 |
| 拒单与接单只能一个生效 | 两者都走 `where status = 'pending_acceptance'` 的条件更新；并发下一个 200/201、一个 409 `ORDER_STATE_CONFLICT` |
| 拒单后不得出餐 | 出餐要求 `preparing`，拒单后是 `rejected` → 409 |
| 不生成骑手任务 | 任务只在出餐那一步插入；拒单路径不碰 `delivery_tasks`（实测 0 行） |
| 不增加计件工资 | 计件只认 `completed` 的段；这一单没有任何段（实测 0 行） |
| 保存操作人、时间、原因 | `order_events(event='rejected')` 带 `actor_id` / `actor_name` / `created_at` / `reason` |
| 其他门店、学生、无会话不能操作 | 404（别家店，不泄露存在性）/ 401（学生、骑手、无会话） |
| 拒单事件与退款请求同事务 | 事务内：订单 → `rejected` + 事件 + `refunds(status='processing')`；渠道调用在事务外 |
| 退款关联原成功流水、按实付金额 | `refunds.txn_id` 指向 `payment_transactions`，金额取那条流水的 `amount_cents` |
| 不改写原收款记录 | 原流水号、金额、时间逐字段不变（实测比对） |
| 区分处理中 / 成功 / 失败 | `refunds.status` 三值；页面三种文案与语气 |
| 结果未知先查原尝试、不另发一笔 | 「处理中」再提交只走 `queryRefund`，`gateway_calls` 恒为 1 |
| 确认成功前不显示「已退款」 | 订单状态与退款状态是两个字段；页面只按 `succeeded` 写「已退款」 |
| 模拟资金动作仅限本机演示 | 拒单路由挂演示闸门；默认模式与生产模式 403 `DEMO_DISABLED` |
| 学生与本店商家按权限看结果 | 学生读自己的单（含退款与对账），商家在「已拒单」区看退款标签；别家店看不到 |
| 25 元订单全退后可核回四个数 | 收款 25 / 退款 25 / 净收 0 / 剩余可退 0（接口与页面都验） |

## 一、数据与不变量

```
orders.status       新增 rejected（拒单终态，不再进入履约）
order_events        新增 event='rejected' 与 reason 列（原因是给顾客看的说明）
refunds             refund_no / order_no(唯一) / txn_id → 原成功流水 /
                    amount_cents（= 原流水金额）/ status(processing|succeeded|failed) /
                    gateway / gateway_ref / failure_code / gateway_calls / gateway_queries /
                    reused_count / requested_by / requested_name
```

四条不变量：

1. **一个订单最多一条退款**：`refunds.order_no` 唯一。重复拒单、丢响应重试、两人并发拒单都不会多退。
2. **退款金额只有一个来源**：原成功支付的 `payment_transactions.amount_cents`。
   菜单标价、订单快照里的商品小计都不参与 —— 学生实付 25 元就退 25 元。
3. **原收款流水是只读的**：退款只写 `refunds`，不 UPDATE/DELETE `payment_transactions`。
4. **订单状态与资金状态分开**：`rejected` 是履约结论，`refunds.status` 是资金结论。
   合成一个值，必然出现「已拒单，但没人知道钱退没退」。

## 二、互斥与状态机

```
pending_acceptance ──接单──> preparing ──出餐──> ready → rider_assigned → …
        │
        └──拒单──> rejected（终态；同时插入一条 processing 退款）
```

- 接单与拒单都是「锁订单行 + 条件更新 `where status='pending_acceptance'`」。
  两名员工同时点接单和拒单：一个改到行，另一个拿到 409 `ORDER_STATE_CONFLICT`。
- 已接单 / 已出餐 / 已送达再拒单 → 409 `ORDER_NOT_REJECTABLE`，`details.status` 说明当前状态。
- 未支付 → 409 `ORDER_NOT_PAID`（连退款都不会发起）。
- 别家店 → 404：不区分「没这单」与「不是你的单」，避免用订单号探测别人的生意。

## 三、退款三态

| status | 何时写入 | 学生看到 | 对账里的 `refundedCents` |
|---|---|---|---|
| `processing` | 拒单事务里落库；渠道没给结论 | 退款处理中 | 0 |
| `succeeded` | 渠道确认成功 | 已退款 | 计入 |
| `failed` | 渠道明确失败 | 退款失败 | 0 |

**「已退款」只认 `succeeded`。** 处理中与失败时：
- 对账仍显示 `净收 = 25 元`、`剩余可退 = 25 元`；
- 页面文案是「退款处理中」「退款失败」，语气色也不同（黄 / 红，绿色只给已退）。

**结果未知时只查不退**：`refunds.gateway_calls` 只在真正发起退款时 +1；
「处理中」的退款再被提交时走 `queryRefund`，只把 `gateway_queries` +1。
所以「丢响应后重试」不会退第二笔。

## 四、授权与模式

| 动作 | 谁可以 | 拒绝 |
|---|---|---|
| 拒单 + 发起退款 | 该订单所属门店的员工 | 404 别家店 / 401 学生、骑手、无会话 |
| 看退款结果 | 下单学生 / 本店商家 | 学生读别人的单 404 |
| 模拟资金动作 | 仅明确开启的本机演示模式 | 默认 / 生产 403 `DEMO_DISABLED` |

拒单路由挂了演示闸门：模拟退款是资金动作，没开本机演示时连入口都不给。

## 五、页面验收（一笔 25 元订单走完整流程）

商品 26 元 + 包装 2 元 − 优惠 3 元 = **实付 25 元**。页面第十七节 23 项：

| 段落 | 观察点 |
|---|---|
| 学生支付后 | 公开状态「已支付 · 待商家接单」；没有退款块；实付 ¥25.00 |
| 商家待接单 | 卡片上有「接单」与「拒单」两个动作；点拒单弹出原因面板，写明这是全额退款 |
| 空原因 | 不提交，面板留在原地，提示先写原因 |
| 填原因确认 | 这一单离开待接单，进入「已拒单」区；卡片写「已退款 ¥25.00」与拒单原因 |
| 学生刷新 | 「商家已拒单」+「已退款」；对账四数 ¥25 / ¥25 / ¥0 / ¥0；没有付款入口 |
| 结果未知 | 学生看到「退款处理中」，**不写「已退款」**；净收与剩余可退仍是 ¥25 |

截图：`47-merchant-rejected.png`、`48-student-refunded.png`。

## 六、接口测试（第三十六节，48 项）

| 组 | 判据 |
|---|---|
| 授权与入参（36.3–36.8） | 别家店 404；学生 / 骑手 / 无会话 401；空原因 400；超 100 字 400 |
| 拒单成功（36.9–36.13） | 201、订单 `rejected`、退款 2,500 分（不是标价 2,600）、事件带操作人/原因/时间、退款指向原流水、原流水未被改写 |
| 拒单之后（36.14–36.19） | 出餐 409；任务 0 行；骑手板没有；计件 0；在办分段没有；「已拒单」里有且带退款结果 |
| 对账（36.20–36.23） | 收款 2500 / 退款 2500 / 净收 0 / 剩余可退 0；公开状态 `rejected`；退款 `succeeded`；渠道调用 1 次 |
| 重复拒单（36.24–36.27） | 200 `changed:false`；退款仍 1 行；渠道调用仍 1 次；事件仍 1 条 |
| 明确失败（36.28–36.30） | `failed`；学生看到「退款失败」；净收 2500、剩余可退 2500 |
| 结果未知（36.31–36.35） | `processing`；不写已退款；再提交走查询（`refund:0, queryRefund:1`）；收敛为 `succeeded` 且仍只 1 行、只发起 1 次 |
| 已接单（36.36） | 409 `ORDER_NOT_REJECTABLE` |
| 并发（36.37–36.43） | 接单/拒单只一个生效、另一个 409；重复拒单一条退款、渠道 1 次、事件 1 条 |
| 重启（36.44–36.46） | 退款 `succeeded`、净收 0、流水号与退款号不变、订单仍 `rejected` |
| 模式（36.47–36.48） | 默认模式 403、生产模式即使误开开关也 403 |

## 七、真并发（独立 PostgreSQL 19，两条连接）

`npm run test:concurrency` 扩到 40 项，新增第二组 D/E/F。做法与 #26 一致：
外部连接先锁**订单行**，两条业务连接因此同时阻塞在同一把锁上；
轮询 `pg_stat_activity` 确认同一时刻两个后端在等锁才放锁。

| 组 | 场景 | 实测 |
|---|---|---|
| D | 两名员工同时「接单」与「拒单」 | 只一个成功、另一个 `ORDER_STATE_CONFLICT`；订单只有一种确定状态；拒单生效才有退款；渠道退款次数与结果一致；无骑手任务 |
| E | 两名员工同时重复拒单 | 两次都成功（一次新建、一次幂等）；库里 1 条退款；**渠道只发起 1 次退款**；拒单事件 1 条；金额 = 原流水 2,500 分 |
| F | 响应丢失后重试 | 首次 `processing`；重试 `refund:0 / queryRefund:1`；收敛为 `succeeded`；库里 1 条、`gateway_calls=1`、`gateway_queries=1`；对账四数正确 |

「渠道次数」是独立计数网关（包一层 `localMockRefundGateway`）数出来的，
不是只读库里的自增列 —— 库里那一列同时也是证据，两者必须一致。

## 八、改动清单

```
server/migrations/011_merchant_reject_refund.sql  rejected 状态 / 事件 reason / refunds 表
server/src/payment.ts                             RefundGateway 与本地模拟退款通道
server/src/repo.ts                                rejectOrder / 退款视图 / 对账 / 队列「已拒单」
server/src/app.ts                                 POST /api/merchant/orders/:no/reject（挂演示闸门）
server/src/errors.ts                              ORDER_NOT_REJECTABLE / REJECT_REASON_REQUIRED / BAD_REASON
server/public/merchant.js|html                    拒单按钮、原因面板、已拒单区与退款标签
server/public/order.js                            学生端退款块与对账四个数
server/public/pages.css                           .acts / .mq--rejected / 拒单面板 / 退款语气色
server/tests/integration.test.ts                  第三十六节（48 项）
server/tests/page.mjs                             第十七节（23 项）
server/tests/concurrency.pg.test.ts               第二组 D/E/F（19 项）
server/README.md                                  拒单与退款章节、数据模型、错误码、计数
prototype/docs/issue-28.md                        本文件
```

## 九、已知限制

1. **只有整单全退**：不做部分退款、不做「少退一道菜」；`refundableCents` 只有「实付」与「0」两个值。
2. **退款失败不会自动重试**：`failed` 是终态，重复拒单只回显示状，不再发起新的退款尝试；
   重试需要业务规则（换凭证？换渠道？人工介入？），本轮不替业务方定。
3. **没有客服后台**：处理中的退款靠商家再点一次（触发查询）来收敛，没有定时任务轮询渠道。
4. **没有真实渠道**：`local-mock` 不联网、不退真钱；接真实渠道要另写适配器并处理回调与对账。
5. **拒单只能在接单前**：已接单/已出餐的售后、退部分款、退款后重新下单都不在本轮。
6. **退款结果只给下单学生与本店商家**：没有面向客服/财务的跨店查询接口。
7. **并发结论只在 Windows + 嵌入式 PostgreSQL 19 上验过**：Linux/macOS 未跑；
   二进制缺失时脚本以退出码 2 报 `BLOCKED`，不会假装通过。
8. **拒单原因不回写菜单或库存**：拒单不自动下架菜品、不减库存。

## 十、测试结果

```bash
cd server
npm run typecheck        # 退出码 0
npm test                 # 696/696（新增第三十六节 48 项）
npm run test:page        # 334/334（新增第十七节 23 项）
npm run test:concurrency # 40/40（独立 PostgreSQL 19，两条连接）
npm run test:startup     # 57/57

cd ../prototype           # 原型五套：60 / 88 / 28 / 39 / 25
```
