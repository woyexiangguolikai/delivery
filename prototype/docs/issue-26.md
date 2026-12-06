# Issue #26 交付说明：薪酬按段计件、全职月薪与站长登记实付

基线 `8774669`（集成分支 `fix/issue-5-rider-segments-payroll`，含 #24 合并 `ee9d0aa` 与其台账提交）。
本轮把原型的薪酬规则接到**真实服务端与数据库**，数据源是 #24 已经落库的履约记录，
不是页面切状态、也不是另建一张「应付」表。

## 结论

| 要求 | 结果 |
|---|---|
| 兼职按段计件，可追到订单号 | 每一段一行：`orderNo` / `segment` / `completedAt` / `rateId` / `unitCents` / `amountCents` |
| 可追到当时单价 | 单价版本化 `pay_rates(kind, effective_from)`，行上带 `rateEffectiveFrom` |
| 按北京时间归期 | 只由 `periodOf()` 一处实现（+08:00 取年月）；12-31 22:30 归十二月，01-01 00:30 归一月 |
| 全职按月薪 + 工作量 | 每月一笔 `monthly`，同月段数记在 `workload`，不参与金额 |
| 站长按授权站点查看薪资 | `stationPayroll()` 只列 `station_id = 站长站点` 的骑手；跨站查明细 403 `NOT_YOUR_STATION` |
| 登记线下实付：金额 / 时间 / 经办人 / 凭证号 | `payroll_payouts` 九个字段，经办人与站点由会话推出，客户端不能指定 |
| 分次发薪 | 余额 = 应付 − 已登记之和；2 → 3 结清、2,000 → 2,500 结清 |
| 幂等 | `voucher_no` 唯一；重复提交回原来那一笔，`changed:false, duplicate:true` |
| 超额拒绝 | 金额 > 余额 → 409 `PAYOUT_OVER_BALANCE`，不写库 |
| 两名经办人并发余额准确 | 事务内先锁骑手行再算余额；实测两人各 100 元都成功、余额 0、两笔都在 |
| 骑手只看自己 | `GET /api/payroll/me` 只认 `dsh_rid`；带别人的 `riderId` 也只回自己 |

## 一、数据与不变量

```
pay_rates        单价（id / kind=direct|seg1|seg2|monthly / amount_cents / effective_from / note）
                 unique (kind, effective_from)          ← 同一档期只有一版
station_managers 站长（id / name / station_id）          ← 只管一个站点
manager_sessions 站长会话（HttpOnly cookie dsh_mgr）
payroll_payouts  线下实付（rider_id / period / amount_cents / paid_at /
                 handler_id / handler_name / station_id / voucher_no / note）
                 unique (voucher_no)                    ← 同一张凭证只能登记一次
```

四条不变量：

1. **应付不落台账**。应付由 #24 的 `delivery_tasks`（`status='completed'` 且 `rider_id` 非空）
   × 完成当天生效的单价推导出来。存一份「应付」必然与履约记录漂移 —— 补送一笔、改一次完成时间，
   两个地方就得同时改。
2. **金额一律整数分**，与订单侧同一口径。
3. **一次履约一段**：`delivery_tasks` 的 `unique (order_no, segment)` 保证一单最多两段，
   所以重复核算、重复送达都不会多出第二笔钱。
4. **没有履约就没有账**：这个月一段都没完成，就没有这个月的行；全职也不会凭空生成月薪。

## 二、算账规则

### 兼职：按段计件

| 段 | `kind` | 演示单价 |
|---|---|---|
| 直送（一段，未入站） | `direct` | 4 元 |
| 接力一段 | `seg1` | 2 元 |
| 接力二段 | `seg2` | 3 元 |

单价取「完成当天生效的那一条」：`effectiveFrom <= 当天` 里最晚的一版。
取不到就 `409 RATE_MISSING`，`details` 给 `kind` 与 `day` —— 不猜、不按 0 计。

### 全职：月薪 + 工作量

每人每月**一笔** `monthly`，单价取该月 1 号生效的那一版。
同月完成的段数放在 `workload`（`direct / seg1 / seg2`）里一起返回，**不参与金额** ——
全职的金额只有月薪这一项，段数是给出勤看的。

### 归期：北京时间，只实现一次

```
2026-12-31 22:30 (+08:00) → 2026-12
2027-01-01 00:30 (+08:00) → 2027-01
```

同一单的两段跨了年，就分别落在两个月 —— 这是正确结果，不是数据错乱：
钱按「这一段什么时候完成」给。所以一单的两段可以出现在两个期间，各自能追回订单号。

### 单价版本化

调价只**新增一行**，不改旧行。实测：给某月之后新增一版一段单价 2.5 元，
- 旧月份（十一月）的账一分不变，每一行仍指向原来那版单价；
- 十二月 31 日完成的那一段才改用 2.5 元。

## 三、登记线下实付

钱在线下发，系统只登记。四个要素：**金额 / 时间 / 经办人 / 凭证号**。

| 规则 | 实现 |
|---|---|
| 分次 | 一次可以只发一部分，余额每次重新问服务端，页面不在本地减 |
| 幂等 | 先按 `voucher_no` 查；已存在且同一骑手 → 返回原笔 `changed:false` |
| 凭证不能挪用 | 同一张凭证给另一位骑手 → 409 `VOUCHER_USED`，`details` 给原骑手 |
| 超额拒绝 | 金额 > 余额 → 409 `PAYOUT_OVER_BALANCE`，`details` 给 `amountCents / balanceCents / payableCents / paidCents` |
| 并发 | 事务内 `select … for update` 锁**骑手行**再算余额；撞唯一索引（`23505`）读回已存在那笔当幂等 |
| 结清 | 余额 0 时页面不再渲染登记表单；服务端仍会拒绝再登记（409） |

东门站配了**两位经办人**（`mgr-z1` / `mgr-z1b`），专门用来验并发：
两人同时给同一位骑手各登记 100 元，两笔都成功、余额为 0、两笔都在案；
两人同时抢同一个 200 元余额时，一个 201、一个 409，实付合计不超过应付。

## 四、权限矩阵

| 动作 | 谁可以 | 拒绝 |
|---|---|---|
| 看本站薪资总览 | 该站点的站长 | 401 `MANAGER_SESSION_REQUIRED` / `MANAGER_UNKNOWN` |
| 看某个骑手明细 | 只限自己站点的骑手 | 403 `NOT_YOUR_STATION` |
| 登记实付 | 该站点站长，且骑手属于本站 | 403 `NOT_YOUR_STATION` / 409 `PAYOUT_OVER_BALANCE` |
| 看自己的账 | 骑手本人 | 401 `RIDER_SESSION_REQUIRED` |
| 建站长会话 | 仅本机演示模式 | 403 `DEMO_DISABLED`（生产模式旧 cookie 也 401） |

学生会话、商家会话查薪资接口一律 401 —— 三套身份互不通用。
骑手页**不渲染** `#pay-station` 与 `#pay-form`，不是前端隐藏。

## 五、页面验收（三组业务）

页面第十六节共 39 项，在真实浏览器里点击完成，覆盖要求里的三组业务。

**A · 两笔接力交换分工 + 一笔直送单价（2027-05）**

| 角色 | 应付 | 依据 |
|---|---|---|
| 兼职 A（东门站） | ¥5.00 | 一段 2 元 + 二段 3 元，两行 |
| 全职 B（东门站） | ¥4,500.00 | 一笔月薪，工作量旁边显示 |
| 兼职小林（东门站） | ¥4.00 | 直送单独一笔，与「5 元」不混期 |

明细两行分别是一段与二段，写出单价 2 元 / 3 元、订单号与完成时间。

**B · 跨年归期**

一段完成在 `2027-12-31 22:30`，二段在 `2028-01-01 00:30`：

- 切到 `2027-12`：只有一段 ¥2.00，明细时间 12-31；
- 切到 `2028-01`：二段 ¥3.00，明细时间 01-01；
- 两段没有落到同一个月。

**C · 分次发薪**

- 兼职 A：登记 2 元 → 待付 ¥3.00；同一张凭证再提交 → 余额仍 ¥3.00、不新增、提示「凭证」已登记；
  再登记 3 元 → 结清，表单消失，待付 ¥0.00。
- 全职 B：先 2,000 元 → 待付 ¥2,500.00；再 2,500 元 → 结清。
- 重启服务后回到五月：仍结清，两张原始凭证都在。

**权限侧**：骑手页只显示自己、看不到站点总览、没有登记入口，翻到五月能看到自己的凭证；
南门站站长看到的是 `xh-z2`，东门站的人不在他的名单里。

## 六、接口测试（第三十四节，61 项）

| 组 | 判据 |
|---|---|
| 计件与月薪（34.1–34.9） | 两行分别是 `seg1` / `seg2`；行上订单号、段次、完成时间、单价齐；全职只有一行 `monthly`、`orderNo` 为 null |
| 归期（34.10–34.12） | 两段分别落在 2026-12 / 2027-01 |
| 登记（34.13–34.24） | 分次、凭证四要素、幂等、超额、凭证挪用、全职两次结清 |
| 并发（34.27–34.34） | 各 100 元都成功且余额 0；抢同一余额一成一拒；实付不超应付；结清后再登记 409、余额不为负 |
| 权限（34.35–34.48） | 跨站明细与登记 403；总览只列本站；骑手只看自己；学生 / 商家会话 401；三种模式下的站长会话 |
| 重启（34.49–34.53） | 应付、实付、余额、两张凭证、经办人与付款时间、幂等性都还在 |
| 单价版本（34.54–34.57） | 新增单价后旧月不变、旧行仍指旧版；新日期用新版；重复核算三次一致 |
| 入参（34.58–34.61） | 期间格式、金额 0、缺凭证号、不存在的骑手 |

## 七、改动清单

```
server/migrations/009_payroll.sql          单价 / 站长与站长会话 / 实付登记（凭证唯一）
server/seed/006_payroll.sql                四档单价、四位站长、第二位兼职骑手
server/src/repo.ts                         periodOf / listPayRates / payrollDetail /
                                           stationPayroll / registerPayout / shiftSegmentCompletion
server/src/app.ts                          站长会话、/api/payroll/*、演示站长与挪完成时间
server/src/errors.ts                       MANAGER_* / BAD_PERIOD / BAD_AMOUNT / BAD_VOUCHER /
                                           VOUCHER_USED / PAYOUT_OVER_BALANCE / RATE_MISSING
server/public/payroll.html|payroll.js      站长 / 骑手双视图、期间切换、登记表单
server/public/index.html|home.js           演示模式下的薪酬入口
server/public/pages.css                    .pr-* 样式
server/tests/integration.test.ts           第三十四节（61 项）
server/tests/page.mjs                      第十六节（39 项）
server/README.md                           薪酬接口、算账规则、权限矩阵、测试计数
prototype/docs/issue-26.md                 本文件
```

## 八、已知限制

1. **并发只在本机 PGlite 上验过**：单连接串行执行。「两人同时登记」在接口测试里是并发发起两个请求，
   但 PGlite 只有一个连接，真正落库仍排队。代码里锁的是骑手行（`for update`），
   在独立 PostgreSQL 上语义相同，但**未在真并发下实测**。
2. **没有打款通道**：只登记线下实付，不发起转账、不对接银行或支付平台。
3. **没有个税、社保、扣款、补贴**：应付就是「单价 × 段数」或月薪，没有第二层规则。
4. **没有月度封账**：任何期间的实付都可以补登；不提供锁定或冲正（撤销只能另记一笔）。
5. **单价只能在库里维护**：没有单价管理页面，调价靠新增 `pay_rates` 行。
6. **全职月薪按「该月有履约」才出账**：整月请假没有段记录就没有这一行，也不做满勤折算。
7. **凭证号唯一是全站口径**，不按站点或期间隔离：两家站点的凭证号必须不重。
8. **没有导出**：不发工资条、不导出银行模板。

## 九、修复后测试

```bash
cd server
npm run typecheck    # 通过
npm test             # 621/621（新增第三十四节 61 项）
npm run test:page    # 298/298（第十六节 39 项）
npm run test:startup # 57/57

cd ../prototype      # 原型五套回归
node tests/acceptance.mjs    # 60/60
node tests/issue4.mjs        # 88/88
node tests/multi-order.mjs   # 28/28
node tests/issue5.mjs        # 39/39
node tests/payroll-fixes.mjs # 25/25
```
