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


## 八、修复：确认中的订单被第二次发起（Codex 退回项）

### 问题

A 用请求号 A 发起模拟支付、渠道返回 `pending`（确认中）后，用**另一个**请求号 B 再发起：
服务端只按 `client_token` 查尝试，查不到 B 就新建一条并再次扣款 —— 库里出现两条不一致的
活跃尝试，B 成功而 A 永远停在处理中。

### 改法

1. **数据库兜底**（迁移 006）：给 `payment_attempts` 加部分唯一索引
   `on (order_no) where status = 'processing'` —— 一个订单同时最多一条确认中尝试。
2. **判断与建尝试放进锁住订单行的事务**：`select ... from orders where no=$1 and student_id=$2 for update`，
   在同一把锁下依次判断「已有本 token 尝试 / 有别的确认中尝试 / 才新建」。
   不锁的话，A 刚从确认中变成成功的瞬间 B 仍可能读到旧状态再插一条。
3. **渠道调用分两种**：`charge` 才可能扣款，`query` 只问既有那笔的结论。
   - 不同请求号打进来 → 直接指回原尝试（`reused: true`），既不新建也不 charge；
   - 同一请求号再次提交 → `query`（不加扣款次数）；
   - 只有「新建尝试」的那一次请求会 `charge`，因此一个尝试最多扣一次。
4. **可观察计数**：`gateway_calls`（扣款次数）、`gateway_queries`（查询次数）、
   `reused_count`（被指回原尝试的次数），接口里直接可读。
5. A 明确失败后才允许新尝试：失败把 `status` 置为 `failed`，部分唯一索引随即放行新行。

没有用「删掉 A」「把未知直接标成失败」「只禁用前端按钮」这类做法。

### 修复后的实测

| 场景 | 结果 |
|---|---|
| A 待定 → 串行提交 B | `reused: true`、1 条尝试、扣款 1 次、B 没有新流水 |
| 反复查询原尝试 | 计数不变（查询不是扣款） |
| A 同名再提交 | 走 `query` → 成功；仍 1 条尝试、扣款仍 1 次、1 条流水 |
| 两个不同请求号同时首次提交 | 1 条尝试、扣款 1 次、1 条流水、订单推进一次 |
| 重启后换请求号重试 | 仍是确认中、1 条尝试、扣款 1 次 |
| A 明确失败 → B 成功 | 2 条尝试（failed + succeeded）、各自扣款 1 次、成功流水 1 条 |
| 直接插第二条 processing | 数据库以 23505 拒绝 |

### 测试

```bash
cd server
npm run typecheck    # 通过
npm test             # 343/343（新增第三十节 40 项）
npm run test:page    # 173/173（新增 13.24–13.35 确认中相关 12 项）
npm run test:startup # 57/57
```
