# Issue #8 交付说明：隔离演示写接口、收紧浏览器访问配置

基线 `4e07782`（#6 已验收）。本轮只动服务端的入口开合与错误出口，不改数据模型、不改学生端查询。

## 结论

| 要求 | 结果 |
|---|---|
| 默认启动只开放查询 | 门店/菜单/价格可用；`/api/demo/*` 与 `/console.html` 关闭 |
| 直接请求关闭的写接口，数据库保持原样 | 三个演示接口均 403 `DEMO_DISABLED`，改价与暂停都未落库（直接查库核对） |
| 显式开启本机演示模式后可改价、暂停、恢复 | `DEMO_OPS=1` 下改价 26.00 → 29.00，公开查询立刻读到；暂停 → 可送 3→2，恢复 → 3 |
| 生产模式即使误设演示开关也必须关闭 | `NODE_ENV=production DEMO_OPS=1` 仍然 403 / 404，启动日志明说「已忽略 DEMO_OPS」 |
| 收紧跨域来源，保留本机页面测试需要的来源 | 只回写白名单与回环来源；外站不回写，预检 403 `ORIGIN_NOT_ALLOWED`；生产不放行回环 |
| 写接口是否可用由服务端判断 | 闸门在路由上（`demoGate`），不看前端有没有藏按钮，也不看 Origin |
| 对外错误有稳定码和用户提示，数据库细节留在日志 | `INTERNAL` + 「服务暂时不可用，请稍后重试」+ 8 位 `requestId`；表名/SQLSTATE/堆栈只进服务端日志 |
| 三种模式分别测试 | 接口测试新增第九～十四节，共 58 项 |
| 重跑原有 59 项接口测试与 54 项页面测试 | **117/117**（原 59 项全在）与 **55/55**（原 54 项全在） |
| 更新启动说明 | `server/README.md` 增加「三种运行模式」「跨域来源」「错误响应」三节 |

## 一、模式判定只有一处

`src/mode.ts` 是唯一实现，`config` 与 `app` 都只读它的结果：

| 环境变量 | `demoEnabled` | `reason` |
|---|---|---|
| （都不设） | `false` | `not-requested` |
| `DEMO_OPS=1` | `true` | `explicit` |
| `NODE_ENV=production` + `DEMO_OPS=1` | `false` | `production` |

`createApp()` 里还会再走一遍 `resolveMode`：即使调用方把 `demoEnabled` 传成 `true`，
只要 `isProd` 为真，结果仍然是关闭。所以「生产 + 误开」不是靠调用方自觉，而是这条规则自带的。

三种模式的实际启动日志（本机跑出来的原文）：

```
# npm start
[server] 运行模式 development（not-requested）：默认模式：只开放公开查询，演示接口与演示控制台关闭
[server] 允许的跨域来源：http://127.0.0.1:<任意端口>、http://localhost:<任意端口>
[server] 演示控制台与 /api/demo/* 已关闭

# NODE_ENV=production DEMO_OPS=1 npm start
[server] 运行模式 production（production）：生产模式：已忽略 DEMO_OPS，演示接口与演示控制台强制关闭
[server] 检测到 DEMO_OPS=1，但当前是生产模式，演示接口与演示控制台不会被开启。
[server] 允许的跨域来源：仅同源
[server] 演示控制台与 /api/demo/* 已关闭

# DEMO_OPS=1 npm start
[server] 运行模式 development（explicit）：本机演示模式：演示接口与演示控制台已开启（仅限本机）
[server] 演示控制台 http://127.0.0.1:5178/console.html（演示接口 /api/demo/* 已开启）
```

## 二、闸门放在路由上，页面只是少个按钮

- `/api/demo/overview`、`/api/demo/shops/:id/status`、`/api/demo/dishes/:id/price` 三条都挂 `demoGate`。
- `/console.html`、`/console.js` 在演示模式关闭时直接 404（不是「页面能开、点了报错」的半死状态）。
- 学生首页右上角的控制台入口，由 `/api/health` 的 `mode.demoEnabled` 决定是否显示。
  藏起来只是少个点不开的按钮，**能不能写仍由服务端判定**。

## 三、跨域

只对允许的来源回写 `Access-Control-Allow-Origin`，其余不回写（浏览器自己会拦），始终带 `Vary: Origin`。

| 模式 | 放行 |
|---|---|
| 默认 / 本机演示 | `CORS_ORIGINS` 精确来源 + 任意回环端口（`127.0.0.1` / `localhost`） |
| 生产 | 只放行 `CORS_ORIGINS` 精确来源 |

「任意回环端口」这条是为了页面测试：测试的静态服务端口是随机的，靠它才不用每跑一次改配置。

外站来源的预检直接 403 `ORIGIN_NOT_ALLOWED`，普通请求则只是不回写响应头。

跨域是浏览器的一道门，不是权限；写接口能不能用与来源无关。

## 四、错误出口

| 场景 | 改之前 | 改之后 |
|---|---|---|
| 数据库约束/触发器报错 | 409 `DB_CONSTRAINT`，`details.sqlState` + PG 原文（含表名） | 500 `INTERNAL` + 用户提示 + `requestId`；原文只进日志 |
| 请求体不是合法 JSON | 落到通用分支，500 | 400 `BAD_JSON` |
| 未命中的 /api | 手写 `{code:'NOT_FOUND'}`，无统一形状 | 同形状，稳定码 |
| 未知内部异常 | `e.message` 直接返回给客户端 | 固定文案，细节进日志 |

响应体（`14.7` 断言它不含 `relation` / 表名 / `42P01`）：

```json
{ "error": { "code": "INTERNAL", "message": "服务暂时不可用，请稍后重试", "requestId": "a1b2c3d4" } }
```

服务端日志同一时刻打出：

```
[api][a1b2c3d4] GET /api/sites 未处理异常 sqlState=42P01 relation "sites" does not exist
```

## 五、测试

新增六节（第九～十四节），全部在 `npm test` 里：

| 节 | 覆盖 | 项数 |
|---|---|---|
| 九 | 模式判定：默认 / 显式 / 生产+误开 / 生产未开 | 4 |
| 十 | 默认模式：公开查询可用、三个演示接口 403、库未被改、控制台 404 | 16 |
| 十一 | 生产模式误开演示开关：同上再验一遍 | 10 |
| 十二 | 本机演示模式：改价 / 暂停 / 恢复真的生效，公开查询立刻看到 | 9 |
| 十三 | 跨域：回环放行、外站不放行、预检 403、生产白名单 | 10 |
| 十四 | 错误出口：稳定码、`requestId`、响应体不含数据库细节、日志含细节 | 9 |

测试里同时起三个实例（默认 / 演示 / 生产+误开），共用同一份数据库 ——
「写入没落库」这个结论才是对同一份数据说的，而不是三个各自独立的库。

### 命令与结果

```bash
cd server
npm test            # 117/117
npm run test:page   # 55/55
npm run typecheck   # 无报错

cd ../prototype
node tests/acceptance.mjs      # 60/60
node tests/issue4.mjs          # 88/88
node tests/multi-order.mjs     # 28/28
node tests/issue5.mjs          # 39/39
node tests/payroll-fixes.mjs   # 25/25
```

原有 59 项接口测试与 54 项页面测试都在，且全部通过：
接口 59 → 117（新增 58），页面 54 → 55（新增「显式演示模式下控制台入口可见」）。

页面测试的 API 进程显式带 `DEMO_OPS=1` —— 因为它要验证改价与暂停；
默认模式下的拦截由接口测试覆盖，两边分工不重叠。

## 六、改动文件

```
server/src/mode.ts        新增：模式判定的唯一实现 + 回环来源判定
server/src/config.ts      新增 NODE_ENV / DEMO_OPS / CORS_ORIGINS / ALLOW_LOOPBACK_ORIGIN
server/src/app.ts         createApp 支持模式注入；跨域白名单；演示闸门；错误出口改造
server/src/errors.ts      新增 DEMO_DISABLED / ORIGIN_NOT_ALLOWED / BAD_JSON / NOT_FOUND 与 forbidden()
server/src/server.ts      启动日志写明模式、跨域范围、演示入口是否开启
server/public/index.html  控制台入口默认隐藏
server/public/home.js     由 /api/health 决定是否露出控制台入口
server/tests/integration.test.ts  三实例 + 第九～十四节（59 → 117）
server/tests/page.mjs     显式 DEMO_OPS=1；新增 1 项（54 → 55）
server/README.md          三种模式、跨域、错误响应、环境变量
prototype/docs/issue-8.md 本文件
```

## 七、分支与提交

- 分支：`fix/issue-8-demo-gating`（从 `4e07782` 切出）
- PR 比较基准：`feat/issue-6-server-query`（只看本轮改动）
- 提交号：见交付时附的链接

## 八、已知边界

1. **演示模式下没有身份校验**：开了 `DEMO_OPS=1`，任何能访问本机端口的人都能改价。
   这是本机验收工具的定位，不是可上线的运营后台；真实环境要走商家后台 + 权限。
2. **`/api/health` 暴露模式信息**：`mode.demoEnabled` 对任何调用者可见。它不含凭据，
   只表示「这个进程开没开演示能力」，便于排查；若在意暴露，可改成仅同源可读。
3. **跨域白名单是精确字符串匹配**：不做通配（`https://*.example.com` 不支持）。
   端口不同算不同来源，这是 CORS 的语义，不是缺陷。
4. **没有请求频率限制**：公开查询接口是开放的，本轮不做限流；属于后续运维话题。
5. **错误响应不带 `details` 里的数据库字段**：`details` 只放业务需要的信息（例如可送楼栋），
   不放 SQL 片段。
