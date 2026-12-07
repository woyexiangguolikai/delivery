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

---

## 十一、修复 1：渠道从未收到退款，查询却返回成功（Codex 退回项）

Codex 复验 `3fa668d` 时直接调本地渠道验证：**全新退款号，`refund` 调用 0 次、`queryRefund` 1 次，
返回 `succeeded`**。也就是说「业务提交了退款请求、服务在调用渠道前中断」这种情形，
会被下一次查询误判成已退款 —— 而渠道一分钱都没收到过。

### 根因

原来的 `localMockRefundGateway.queryRefund` 不看任何受理凭据，直接按 `simulate`
（默认 `success`）给结论。它既不知道这笔退款有没有发出去过，也没有跨重启的记忆。
`refund` 与 `queryRefund` 之间没有任何共享状态。

### 改法：渠道按退款号留一份跨重启的受理台账

本地模拟渠道现在是「有状态的」：受理记录写在 `MOCK_REFUND_STORE` 指定的 JSON 文件里
（默认数据目录 `mock-refunds.json`；测试与页面验收指到临时文件，跨库不串号）。
写入用「临时文件 + 改名」，中途崩溃不会留下半个 JSON。

```
records[refundNo] = { orderNo, amountCents, originTxnNo, status, gatewayRef,
                      requests, failureCode, failureMessage, acceptedAt, updatedAt }
```

| 调用 | 台账状态 | 结果 |
|---|---|---|
| `refund` | 没有 | 落受理记录（`requests=1`），按 `simulate` 给结论，`replayed=false` |
| `refund` | 已有 | **不受理第二笔**，`requests+1`，原样回既有结论，`replayed=true` |
| `queryRefund` | 没有 | `not_accepted`（新增的结果类型，绝不等于成功） |
| `queryRefund` | 已有 | 回既有结论；`pending` 时按 `simulate` 收敛 |

`RefundResult` 因此多了 `not_accepted` 与 `replayed` / `channelCalls` 三个信息，
与支付侧的 `ChargeResult` **分开定义** —— 免得支付查询误吃「未受理」。

业务侧的处理（`driveRefund`）：

```
首次（这次拒单刚落下退款行）→ refund(原退款号)
重试（已有退款行仍 processing）→ query(原退款号)
        ├ 有结论            → 落库，绝不再发一笔
        └ not_accepted      → refund(同一个退款号) 补发，确认成功后才记成功
```

### 两个中断点

**发送前中断**：拒单事务已提交（`refunds.status='processing'`），服务在调用渠道前停止。
- 渠道台账 0 条记录，`gateway_calls=0`；
- 重启后按原退款号查询 → `not_accepted`；学生仍看到「退款处理中」，已退 0、剩余可退 25；
- 恢复：用**原退款号**补发，渠道只受理一笔；确认成功后才显示「已退款 25 元」。

**受理后丢响应**：渠道已受理，业务没保存结果。
- 渠道台账已有一条 `succeeded`，业务仍 `processing`；
- 重启后重复点拒单 / 两名员工同时操作 → 都走查询，读回同一条结论；
- 渠道受理记录始终 1 笔、请求次数不再增长；业务退款 1 条、拒单事件 1 条；
- 业务 `gateway_calls` 按渠道实际收到的请求次数补记（`greatest`，只增不减），两边能对上。

### 新增的恢复入口与诊断

| 接口 | 用途 |
|---|---|
| `POST /api/merchant/orders/:no/refund/retry` | 已有拒单单据的恢复：查 → 未受理则补发 → 有结论则落库；已成功/失败的退款不再打渠道 |
| `GET /api/demo/mock-refunds` | 仅演示模式，返回渠道受理台账，用来核对「渠道到底收到过几次、受理了几笔」 |

页面：退款停在处理中的「已拒单」卡片上给一个「查询退款」按钮（失败态给「重试退款」），
点一下才收敛；学生端在对账确认成功前始终看不到「已退款」。

### 独立断言

- **全新退款号查询只回「未受理」**（37.6、G2）——这是本轮修复的直接反例，先证伪再证明。
- 渠道受理记录数、渠道请求次数、业务 `gateway_calls`、业务状态、学生页面金额五处互校
  （37.9–37.11、37.16–37.19、G5–G7、H4–H7、页面 17.24–17.27）。

### 修复后测试

```bash
cd server
npm run typecheck        # 退出码 0
npm test                 # 715/715（新增第三十七节 19 项）
npm run test:page        # 339/339（第十七节扩到 28 项）
npm run test:concurrency # 54/54（新增第三组 G/H 14 项）
npm run test:startup     # 57/57

cd ../prototype           # 原型五套：60 / 88 / 28 / 39 / 25
```

### 修复后仍存在的限制

1. **渠道台账是 JSON 文件**：单进程内串行化写，多进程/多实例同时跑时会互相覆盖；
   真渠道由对方保证幂等，不需要这份台账。
2. **台账不会自动清理**：长期运行会一直增长，需要按时间归档（本轮不做）。
3. **`requests` 与 `gateway_calls` 的口径**：并发补发时渠道会收到不止一次请求、只受理一笔；
   业务记的是「收到几次请求」，不是「退了几笔」。退款笔数看 `refunds` 行数（恒为 1）。
4. **恢复仍需人工触发**（商家点「查询退款」），没有定时轮询。
5. 其余沿用第九节：只有整单全退、失败不自动重试、无真实渠道、已接单售后不在本轮。

---

## 十二、修复 2：渠道证据不可用时误判未受理或成功（Codex 二次退回项）

Codex 二次复验 `0d3083e` 在隔离的模拟渠道文件上看到两处：

1. 先受理、再让 JSON 无法解析 → 查询变成 `not_accepted`，原号补发被当成「首次受理」；
2. 一条只有 `refundToken` 与 `requests:0` 的不完整记录被查询为 `succeeded`，且没有 `gatewayRef`。

根因是台账读取用了一个 `try/catch` 兜底：**任何读取失败都被当成空台账**，
于是「渠道受理过、只是这会儿读不出来」被判成「没收到」；而记录本身没有做完整性校验，
只要 `status` 写的是 `succeeded` 就当成功。

### 1. 「查不到」分三种

| 情形 | 判定 | 业务动作 |
|---|---|---|
| 文件不存在（首次启动） | `absent` | 等于确实一笔都没有 → `not_accepted`，允许用原号补发 |
| 文件在但读不出 / 解析失败 / 结构不对 | `unreadable` | **不补发、不覆盖文件**，留在 `processing` |
| 有该号但缺字段 / 状态未知 / 对应关系不符 | `unavailable` + 原因 | 同上 |

判断顺序是「能不能读到」→「有没有这个号」，两者分开，不再用一个 catch 覆盖全部异常。
空台账（文件不存在）是正常状态；读取异常**不是**。

### 2. 成功凭据的校验

`checkRefundRecord` 逐项比对：退款号、订单号、金额、原支付流水号必须与本次请求一致；
状态必须是 `pending/succeeded/failed` 之一；`gatewayRef` 必须非空。
缺一项只返回 `unavailable`，不返回成功。

`refunds.evidence_issue`（迁移 012）保存最近一次的问题代号，刷新页面也能看到；
页面在「已拒单」卡片上标「渠道记录待核实」，学生端维持「退款处理中」、已退金额 0。

### 3. 两个异常路径的实测（临时文件）

| 步骤 | 结果 |
|---|---|
| 新库首次启动（台账文件不存在） | 查询 `not_accepted`，补发成功 —— 证明空台账没被当成异常（38.1–38.3） |
| 已受理后把 JSON 写坏 | 查询 `unavailable`；恢复请求不补发、`gateway_calls` 不变、文件字节没变（38.4–38.8） |
| 坏文件期间学生视图 | 处理中、已退 0、剩余可退 25、净收 25（38.9） |
| 同一单再点拒单 | 仍处理中，不补发（38.10） |
| 恢复原文件 | 用原号查回 `succeeded`，渠道请求次数仍 1（38.11–38.12） |
| 缺字段记录（只有 token + requests:0） | `unavailable / ORDER_MISMATCH`，不报成功（38.14–38.15） |
| 字段齐但 `gatewayRef` 为空 | `REF_MISSING`，不报成功（38.16） |
| 未知状态 `weird` | `STATUS_UNKNOWN`（38.17） |
| 金额对不上 / 原支付流水对不上 | `AMOUNT_MISMATCH` / `TXN_MISMATCH`（38.18–38.19） |
| 四处一致性 | 渠道不可用、业务处理中、学生非已退、已退金额 0（38.20） |
| 写入有效记录后 | 原号查回成功、请求次数不变、待核实标记清空（38.22–38.23） |

并发组 I：台账坏掉时两条连接同时恢复 —— 都返回处理中 + 待核实，
没有发起退款、文件没被覆盖；台账恢复可读后才补发成功。

浏览器：17.29–17.33 覆盖「坏台账 → 卡片标待核实、学生 0 元 → 恢复台账 → 同一按钮收敛为已退款」。

### 4. 顺带修掉的一个真缺陷

首笔退款的视图是 `insert ... returning *` 直接转出来的，**没有 `origin_txn_no`** ——
于是渠道记录里存的原支付流水号是空串。加上严格校验后这条会表现为「永远对不上」，
本次改成插入后用 `REFUND_SQL`（带 join）回读，首笔就有正确的流水号。

### 5. 浏览器临时目录 EPERM

Windows 上 Chrome 句柄释放晚于 `kill()`，直接 `rmSync` 会 EPERM。
现在：先 `await` 浏览器进程 `exit`（12s 上限）→ 再删，失败按 250ms 退避重试 20 次 →
仍失败就打印 `[cleanup] … 清理失败` 并把整轮判为失败（不再静默吞掉）。

### 6. 修复后测试（逐条退出码见台账）

```bash
cd server
npm run typecheck        # 0
npm test                 # 0 · 738/738（新增第三十八节 23 项）
npm run test:page        # 0 · 344/344（第十七节扩到 34 项）
npm run test:concurrency # 0 · 59/59（新增第三组 I 5 项）
npm run test:startup     # 0 · 57/57

cd ../prototype           # 五套 60 / 88 / 28 / 39 / 25
```

### 7. 仍存在的限制

1. 台账是单文件：多进程/多实例同时写会互相覆盖（真渠道由对方保证幂等）。
2. 台账损坏后不会自动修复：需要人工或运维把文件恢复到可解析状态，
   期间退款一律「待核实」——这是有意的保守选择。
3. `requests` 记的是渠道收到的请求次数，不是退款笔数（笔数看 `refunds` 行数，恒为 1）。
4. 恢复仍需人工触发，没有定时轮询；没有面向客服的跨店查询。
