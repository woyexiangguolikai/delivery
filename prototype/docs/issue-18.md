# Issue #18 交付说明：本地模拟支付

基线 `b6d563a`（#16 已合入集成分支）。复用待支付订单、订单金额快照与服务端会话；本轮做到订单进入「待商家接单」。

## 结论

| 要求 | 结果 |
|---|---|
| 本人待支付订单提供明确标注的「模拟支付」 | 订单详情页支付块，标明「本机模拟支付，不接真实支付渠道，不产生真实扣款」 |
| 金额取自订单快照，不按当前菜单重算 | `payOrder` 只读 `orders.total_cents`；改价后支付仍是 25 元 |
| 不接受客户端指定实付金额 | 请求体里 `amountCents` 不读取（测试 24.3/24.5） |
| 页面区分四种状态 | 待支付 / 支付结果确认中 / 支付失败可重试 / 已支付·待商家接单 |
| 支付尝试与订单状态分开存 | `payment_attempts`（每次尝试一行，含失败）与 `orders.status` 各自独立 |
| 成功时同一事务记录唯一流水并推进订单 | `payment_transactions` + `update orders` + `update attempt` 在一个事务里 |
| 刷新 / 重启后按订单号仍能查到 | 页面刷新保持；接口测试真关库再开库后仍读到 `pending_acceptance` 与同一笔流水 |
| 本轮不扩展商家接单、分账、退款、骑手工资 | 未实现，页面仅注明 |

## 一、数据与不变量

```
payment_attempts      一次发起一行：order_no + client_token 唯一
                      status: processing / succeeded / failed
                      失败保留 failure_code / failure_message
payment_transactions  有效成功流水：order_no 唯一 → 一个订单最多一笔
```

三条不变量：

1. **金额只认快照**：`amount_cents` 写入时取 `orders.total_cents`；
2. **一单一条成功流水**：`payment_transactions.order_no` 唯一约束是最后一道防线；
3. **原子推进**：流水、订单状态、尝试状态同事务提交，不会一半一半。

并发不同 token 时，数据库只放一笔成功；另一条尝试记为 `failed / DUPLICATE_SUCCESS`
（「该订单已有成功支付，本次未重复扣款」）—— 如实说明没有重复扣款，而不是假装成功。

## 二、状态机

```
pending_payment ──pay(success)──> pending_acceptance
      │  ▲
      │  └──pay(failure)──┐（订单不动，尝试记 failed，可换 token 重试）
      └──pay(pending)─────> 尝试 processing（结果未知，先查不新开）
```

订单状态新增 `pending_acceptance`（待商家接单）；迁移 005 重建了状态约束。
启动检查已按规范要求这一迁移，缺 005 时会在监听端口前拒绝启动。

## 三、页面

| 状态 | 页面 | 可做的动作 |
|---|---|---|
| 待支付 | 「待支付 ¥25.00」+ 模拟支付按钮 | 支付 |
| 确认中 | 「支付结果确认中」 | 查询结果 / 重新提交本次尝试 |
| 失败 | 「支付失败，可以重试」+ 原因 | 重新支付（新尝试） |
| 已支付 | 「已支付 · 待商家接单」+ 实付 + 流水号 | 无付款入口 |

非演示模式下不显示付款按钮，改为一句话：当前不是本机演示模式，不能发起模拟资金操作。

页面不参与金额计算：按钮上的金额来自订单快照，服务端再按快照扣。

## 四、五个验收场景的实测

| 场景 | 证据 |
|---|---|
| 1 成功 | 建 25 元单 → 改菜单价到 40 → 支付仍 25 元，订单进 `pending_acceptance`，页面不再有付款按钮（接口 24.1–24.7；页面 13.1–13.8） |
| 2 重复 | 同 token 并发 → 一条尝试、一笔流水、订单推进一次；不同 token 并发 → 仍一笔流水；成功通知重放三次 → 流水数不变（接口 25.1–25.10；页面 13.3–13.6） |
| 3 超时 | 服务端已处理、客户端不消费响应 → 重开页面直接看到已支付，尝试数仍 1（接口 27.1–27.10；页面 13.17–13.19） |
| 4 失败 | 明确失败 → 订单仍待支付、失败记录保留 → 换 token 重试成功，两条尝试都在，流水仍 1 笔（接口 26.1–26.10；页面 13.11–13.16） |
| 5 隔离与模式 | B 替 A 支付/读流水 → 404；无会话 → 401；默认模式 → 403 `DEMO_DISABLED`；生产误开开关 → 403；生产读流水 → 401（接口 28.1–28.10；页面 13.20–13.22） |

## 五、测试

```bash
cd server
npm run typecheck    # 通过
npm test             # 303/303（新增第二十四～二十九节 56 项）
npm run test:page    # 162/162（新增第十三节 23 项）
npm run test:startup # 57/57

cd ../prototype      # 60 / 88 / 28 / 39 / 25
```

顺带把几处「写死迁移数」的断言改成现算，避免每加一个迁移就要改测试。
页面测试里修掉一个**恒真断言**（`a || '' === 'paid'` 的运算符优先级），
并给新建的浏览器上下文补上视口设置，截图不再被裁掉右边。

## 六、改动文件

```
server/migrations/005_payments.sql   订单状态加 pending_acceptance；支付尝试与成功流水
server/src/payment.ts                支付渠道边界（本地模拟实现）
server/src/repo.ts                   payOrder / paymentsOf
server/src/app.ts                    POST /:no/pay、GET /:no/payments（演示闸门 + 会话）
server/src/errors.ts                 ORDER_NOT_PAYABLE
server/public/order.js               支付块与四种状态、幂等 token、查询原尝试
server/public/pages.css              支付块样式
server/tests/integration.test.ts     第二十四～二十九节
server/tests/page.mjs                第十三节；上下文视口；恒真断言修复
server/tests/startup.test.ts         迁移数改为现算
server/README.md                     支付接口、状态机、不变量、测试计数
prototype/docs/issue-18.md           本文件
```

## 七、已知限制

1. **模拟渠道不是支付**：`simulate` 只决定演示结果，没有联调汇付，也没有真实扣款与对账。
2. **没有支付超时自动关单**：`processing` 会一直留着，直到查询或重新提交；真实渠道需要定时补偿。
3. **没有退款、分账、结算**：本轮不涉及；`payment_transactions` 只有正向流水。
4. **订单只有一个「已支付」态**：`pending_acceptance` 同时表示「已支付」与「待接单」，没有单独的 paid 中间态。
5. **金额校验的是快照值**：如果订单快照本身被篡改（例如直接改库），支付也会照此金额，属于数据层信任边界。
