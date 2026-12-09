# Issue #31 交付说明：已送达订单的少餐售后与部分退款

基线 `b55074d`（集成分支 `fix/issue-5-rider-segments-payroll`）。本轮只做已送达订单的少餐售后
与本地模拟部分退款，不接真实汇付；**不做**已出餐前售后、换货、优惠券返还与商户分账。

## 结论

| 要求 | 结果 |
|---|---|
| 学生选商品、份数与原因 | `POST /api/orders/:no/after-sales`，只能选自己已送达订单的行与份数 |
| 商家同意 / 驳回 | `POST /api/merchant/after-sales/:requestNo/{approve,reject}`，别家店 404 |
| 四种学生可见状态 | 待审核 / 已驳回 / 退款处理中 / 已退款（另有退款失败） |
| 可追溯到原订单、商品行、数量、处理记录 | `after_sales_requests` + `after_sales_items`（含行号与单元号）+ 决策人/时间 |
| 不改变「已送达」、不冲减骑手应付 | 售后不写 `orders.status`、不碰 `delivery_tasks`（实测应付 400 → 400） |
| 按下单快照算钱 | 金额从订单快照的 `subtotal − discount` 分摊，与当前菜单价无关 |
| 包装费、配送费不退 | 商品实付池只取商品小计减整单优惠 |
| 分次退到分、合计精确 | 3 份 × 10 元 − 优惠 1 元 → 967 / 967 / 966，分三次合计 2,900 分 |
| 占用与并发 | `after_sales_units` 主键 + 订单行锁；抢最后一份一个成功一个 409 |
| 驳回释放占用 | 删除占用行，可申请金额回到原值 |
| 重复审批 / 丢响应 / 重启不多退 | 审批幂等，一条申请最多一条退款，渠道调用次数恒为 1 |
| 渠道证据规则 | 沿用 #28：无记录才补发，读不出/不完整保持处理中 |
| 其他学生/门店不可读写 | 学生 404、别家店 404（读与批都验） |

## 一、金额规则（可手算）

```
商品实付池 = subtotal_cents − discount_cents
   ↓ 最大余数法，按 line_total_cents 占比分到行；小数部分相同 → 行号小的先拿
每行实付
   ↓ 同一办法按份均分；余下的分给编号小的份
每份应退
```

验收固定订单（`tests/fixtures/after_sales_demo.ts`，只给测试用，不进正式 seed）：

| 项 | 值 |
|---|---|
| 份数 × 单价 | 3 × 1,000 分 = 3,000 分 |
| 整单商品优惠 | 100 分 |
| 商品实付 | **2,900 分** |
| 每份分摊 | **967 / 967 / 966** |
| 三次申请 | **967 + 967 + 966 = 2,900** |
| 包装费 / 配送费 | 0 / 0（本就不退） |
| 这道菜现价 | 2,600 分（故意不同，证明不按现价重算） |

「余下的一分钱归哪笔」的规则是**固定的**：分摊时给编号小的份，与申请顺序无关。
一次退 2 份就是这两份之和（967 + 966 = 1,933），不会出现两笔加起来多一分或少一分。

## 二、占用与状态

```
pending ──同意──> processing ──渠道成功──> succeeded
   │                    └────渠道失败────> failed
   └──驳回──> rejected（删除占用行，额度释放）
```

| 状态 | 占用份数 | 计入已退 |
|---|---|---|
| pending / processing / failed | 是 | 否 |
| succeeded | 否 | 是 |
| rejected | 否 | 否 |

`after_sales_units(line_id, unit_index)` 是主键：一份只能被一条申请占用。
提交时先 `select … from orders for update` 锁订单行，再算可用份数，
所以两个人抢最后一份时一定有一个拿到 409 `AFTER_SALES_QTY_TAKEN`。

## 三、接口

| 接口 | 谁 | 备注 |
|---|---|---|
| `POST /api/orders/:no/after-sales` | 下单学生 | `{ items:[{lineId,qty}], reason }` |
| `GET /api/orders/:no/after-sales` | 下单学生 | 返回 summary（四项）+ 全部申请 |
| `GET /api/merchant/orders/:no/after-sales` | 本店商家 | 别家店 404 |
| `GET /api/merchant/after-sales` | 本店商家 | 接单台列表（含已驳回） |
| `POST /api/merchant/after-sales/:requestNo/approve` | 本店商家 | 演示闸门；幂等 |
| `POST /api/merchant/after-sales/:requestNo/reject` | 本店商家 | 释放占用 |

四项口径：`itemPaidCents / refundedCents / occupiedCents / remainingCents`，
恒满足 `itemPaid = refunded + occupied + remaining`（并发组 J10 专门断言）。

## 四、页面

- 学生订单详情（仅已送达）多一张「少餐售后」卡：四条金额、每行可退份数、原因输入、提交；
  下方列出每一笔申请与状态。退完之后不再显示份数输入。
- 商家接单台多一个「售后申请」区：显示商品、份数、应退金额、原因、订单号与楼栋，
  待审核的给「同意退款 / 驳回」，处理过的显示结果；已驳回也保留在列表里可追溯。
- 两家商户各自登录：别家店的接单台看不到这笔售后（18.17）。

## 五、测试

| 层 | 数量 | 覆盖 |
|---|---|---|
| 接口第三十九节 | 30 项 | 金额分摊、四项口径、授权、未送达、超额、驳回释放、幂等、渠道证据、重启 |
| 页面第十八节 | 18 项 | 学生提交、商家同意/驳回、三笔分退、金额核对、别家店不可见 |
| 并发第四组 J | 12 项 | 抢最后一份、并发审批、渠道次数、三项自洽 |

关键证据：
- 39.2 / 39.15：967 / 967 / 966，合计 2,900。
- 39.13：原支付流水 `txn_no / amount / created_at` 三项逐字段不变。
- 39.19 / 39.20：骑手应付 400 → 400，配送任务仍 1 条。
- J2 / J3：两条连接同时等同一把订单行锁，最后一份只有一个 201。
- J6–J9：并发同意只推进一次，一条退款，渠道一次。
- 18.10 / 18.12：页面上的已退金额依次 ¥9.67 → ¥19.34 → ¥29.00。

## 六、改动清单

```
server/migrations/013_after_sales.sql   申请 / 明细 / 份数占用 / 部分退款
server/src/repo.ts                      分摊算法、创建/审批/驳回、四项口径、渠道推进
server/src/app.ts                       六个售后接口（同意挂演示闸门）
server/src/errors.ts                    AFTER_SALES_* 错误码
server/public/order.js                  学生端售后卡与申请列表
server/public/merchant.js               接单台售后区与同意/驳回
server/public/pages.css                 售后样式
server/tests/fixtures/after_sales_demo.ts  验收用固定订单（3×10 元、优惠 1 元、已送达）
server/tests/integration.test.ts        第三十九节 30 项
server/tests/page.mjs                   第十八节 18 项
server/tests/concurrency.pg.test.ts     第四组 J 12 项
server/README.md                        售后章节、数据模型、错误码
prototype/docs/issue-31.md              本文件
```

## 七、已知限制

1. **只做整份退**：按「份」计算，不能退半份或按比例退某一份的一部分。
2. **只有商品实付可退**：包装费、配送费不退；优惠不返还，只按快照摊回商品。
3. **退款失败不自动重试**（沿用 #28 的终态语义），失败仍占额度，需要人工跟进。
4. **没有售后时效窗口**：已送达后多久都能申请；也没有次数上限（受份数约束）。
5. **没有换货 / 补偿券 / 商户侧备注**：只有同意与驳回两种处理。
6. **审批必须由商家发起**：没有自动审批或超时自动同意的规则。
7. **本地模拟退款**：不接真实汇付；JSON 台账不保证多进程并发写（同 #28）。
8. **验收固定订单不在正式 seed 里**：`tests/fixtures/` 下，页面与接口测试显式灌入。

## 八、测试结果

```bash
cd server
npm run typecheck        # 退出码 0
npm test                 # 783/783（新增第三十九节 30 项）
npm run test:page        # 362/362（新增第十八节 18 项）
npm run test:concurrency # 71/71（新增第四组 J 12 项）
npm run test:startup     # 57/57
```

---

## 九、修复 1：对账口径与退款终态（Codex 退回项）

Codex 复验 `2539a31` 在临时库实测：商品退了 967 分，售后 `remainingCents=1933`，
但**同一商品行 `refundableCents` 仍是 2900**，**支付查询 reconciliation 显示已退 0、净收 2900**；
另外在「写退款结果」与「写申请状态」之间注入中断后，再审批会出现
「退款记录 succeeded、申请仍 processing」。

三处都是同一类问题：**同一笔原收款被三套口径各算一遍**，且终态分两步写。

### 1. 行级可申请金额少减了已退部分

```ts
// 之前：只减占用
refundableCents: units.reduce(...) - sumUnits(occupied)
// 现在：减已退、再减占用
refundableCents: alloc[idx] - sumUnits(refunded) - sumUnits(occupied)
```

`refundableQty` 早就是对的（`qty - refunded - occupied`），问题只在金额上。

### 2. 支付对账没有聚合售后部分退款

`paymentsOf` 原来只把 `refunds`（整单拒单退款）算进 `refundedCents`，
售后走的 `after_sales_refunds` 完全没进对账。现在按同一订单聚合：

```
refundedCents = 整单退款(succeeded) + Σ 售后部分退款(succeeded)
netCents      = 原收款 − refundedCents
refundPending = 整单退款处理中 或 存在售后退款处理中
```

包装费与配送费不参与退款，所以它们自然留在净收里 —— 非零费用订单全退后
`净收 = 包装费 + 配送费`，这正好可以当作一条独立的算术校验。

### 3. 退款终态与申请终态两步写 → 一个事务

原来的 `applyAsRefundResult` 先 `update after_sales_refunds`，再
`update after_sales_requests`，中间崩溃就会留下「退款成功、申请处理中」。

现在两步在同一个 `withTransaction` 里，并在两步之间留了一个**测试专用**的注入点
（`setAfterSalesWriteHook`）：注入抛错后事务整体回滚，申请与退款都还在 `processing`，
渠道那边已经受理过 —— 重启后再审批只会去查原退款号，不会退第二次。

对**已经存在**的旧分歧记录，不靠人工修：`healAfterSalesState` 以退款行为准把申请状态对齐，
读入口（学生视图、商家视图、商家售后列表）与审批入口都会先跑一次。
重复执行无副作用，也不会产生第二次渠道受理。

### 4. 修复后的实测

| 场景 | 结果 |
|---|---|
| 第一份退成功后 | 行：剩余 2 份 / 可申请 1,933；汇总：967 / 0 / 1,933；支付：2,900 / 967 / 1,933 |
| 三份全退完 | 行 0/0；汇总 2,900/0/0；支付 2,900/2,900/0 |
| 非零费用单（3,400 = 商品 2,900 + 包装 200 + 配送 300） | 商品可申请 0，支付净收 **500** |
| #28 整单拒单全退 | 收款 2,500 / 退款 2,500 / 净收 0（回归不变） |
| 两步之间注入故障 | 请求 500，事务回滚，申请与退款都 `processing` |
| 关闭并重开数据库与服务 | 仍是 `processing`（没有自动判成功） |
| 重启后再审批 | 按原退款号查回 `succeeded`，渠道受理仍 1 次，金额从占用转入已退 |
| 旧记录（退款 succeeded、申请 processing） | 读一次即对齐为 `succeeded`，渠道受理仍 1 次 |
| 明确失败 | 申请与退款都 `failed`，失败码可追溯，仍占额度 |
| 证据不可用 | 两者都 `processing`，带待核实代号 |

### 5. 修复后测试

```bash
cd server
npm run typecheck        # 0
npm test                 # 803/803（新增第四十节 20 项）
npm run test:page        # 366/366（第十八节扩到 22 项）
npm run test:concurrency # 71/71
npm run test:startup     # 57/57
```

### 6. 修复后仍保留的限制

沿用第七节：只做整份退、包装费配送费不退、失败不自动重试且仍占额度、
无售后时效与次数上限、无换货与补偿券、无自动审批、本地模拟退款、
JSON 台账不保证多进程并发写。
