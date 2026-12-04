# Issue #6 交付说明：建立服务端与数据库，跑通按楼栋查询门店和菜单

基线 `a34259c`（#5 已验收）。两个虚构校区、虚构门店与菜品，纯本地配置，不接真实支付、不接真实校方数据。

> 后续变化（#8）：`npm start` 默认不再开放演示控制台与 `/api/demo/*`，
> 本机验收请用 `DEMO_OPS=1 npm start`。启动说明以 `server/README.md` 为准。

## 结论

| 要求 | 结果 |
|---|---|
| 两个虚构校区，都设「7 号楼」 | 星湖校区 `xh-b7`、云谷校区 `yg-b7`，同名不同 id，各 3 家可送门店，集合无交集 |
| 记录营业状态、可送楼栋、各楼配送费与时长、起送价、菜品价格与售罄 | 六张表落库：`sites` / `buildings` / `shops` / `shop_buildings` / `dishes`；13 条「店 × 楼」配送关系、18 道菜 |
| 学生选校选楼后由服务端返回门店，进店看到该店菜单 | `/api/shops?siteId&buildingId` 与 `/api/shops/:id?siteId&buildingId` 两条查询，页面全部走它们 |
| 首页与店内起送价/配送费/时效一致 | 同一份 `shop_buildings` 行，页面级测试逐店比对三项，3/3 相同 |
| 沿用已确认的样式，保留原型独立回归入口 | 直接引用 `prototype/assets/tokens.css` + `app.css` + `ui.js`；`/prototype/index.html` 仍是不经服务端的静态原型，五套回归全绿 |
| 切到另一校「7 号楼」只出现该校门店 | 云谷 7 号楼返回 `yg-jian / yg-kafei / yg-mixian`，星湖门店一家都不出现 |
| 混用两校楼栋与门店编号时服务端校验归属 | `BUILDING_SITE_MISMATCH`（409）、`SHOP_SITE_MISMATCH`（409），且数据库触发器再拦一道 |
| 同一店一处免配送费、另一处不可送，页面能区分 | 湘里小炒：7 号楼 `免配送费`；11 号楼 `NOT_DELIVERABLE`，页面给「不配送到此楼栋」并列出它实际送的楼 |
| 暂停营业后，可送店数与店内状态同步变化 | 可送 3 → 2，麦香面馆移入「暂不可接单」，店内 `status=paused`、加购按钮消失、菜单仍可看 |
| 改数据库菜价，刷新门店页看到新价 | 26.00 → 28.00（接口）/ 30.00（页面），刷新即生效；已复原 |
| 服务不可用提示加载失败并可重试，恢复后继续选餐 | 杀掉 API → 「门店加载失败」+ 重新加载；拉起后点重试恢复 3 家，加一份米饭成功，小计 ¥2.00 |
| 从空库迁移、导入演示数据、启动、集成测试命令 | 见「五、怎么跑」 |
| PR 关联 #6，停在评审 | 见「八、分支与提交」 |

## 一、选型与为什么

| 项 | 实际用的 | 理由 |
|---|---|---|
| 语言 | TypeScript + `tsx`（直接跑 `.ts`，无构建步骤） | 接口形状用类型钉住 |
| HTTP | Express 4 | 只需路由与静态文件 |
| 数据库 | **PGlite 0.6.1（PostgreSQL 19 核心的 wasm 构建）**，数据落盘 `server/data/pg` | 本机 `psql` / `pg_ctl` / `docker` 全部不存在，装不了数据库服务；PGlite 是真 PostgreSQL 编成 wasm，SQL 方言、约束、事务、SQLSTATE 一致 |
| 可切换性 | 设 `DATABASE_URL` 即换 `pg` 驱动连真实 PostgreSQL | 迁移与查询都是标准 PostgreSQL SQL，两条路径跑同一批文件 |

Issue 里建议 TypeScript + PostgreSQL。实际组合是 **TypeScript + PostgreSQL（PGlite 形态）**：
方言与行为是 PostgreSQL，只是进程内嵌、免安装。这不是模拟器，`select version()` 返回
`PostgreSQL 19.0 (PGlite 0.6.1) on wasm32-unknown-emscripten`，主键冲突报 `23502`、
CHECK 违反报 `23514`，与真实 PostgreSQL 同一个错误码体系。

## 二、数据与查询怎么落地

### 1. 表与三条硬约束

```
sites ──< buildings ──< shop_buildings >── shops ──< dishes
```

- **金额一律整数分**（`min_order_cents` / `delivery_fee_cents` / `price_cents`），不用浮点。
- **「不可送」不是 0 元**：可送 = `shop_buildings` 有这一行；不可送 = 没有这一行。
  免配送费 = 有行且 `delivery_fee_cents = 0`。两者必须能被分开，这是本轮验收点之一。
- **楼栋同名不靠名字判归属**：`buildings.site_id` 才是归属，两校都能叫「7 号楼」。

### 2. 跨校串号两道拦截

服务层（`src/repo.ts`）：

- `requireBuildingInSite()`：楼栋存在但 `site_id` 不匹配 → 409 `BUILDING_SITE_MISMATCH`
- `shopDetail()`：门店存在但 `site_id` 不匹配 → 409 `SHOP_SITE_MISMATCH`
- 门店与校区都对、但该楼不在配送范围 → 409 `NOT_DELIVERABLE`，并附上它实际送的楼栋

数据库层：`shop_buildings` 上挂了触发器 `assert_shop_building_same_site()`，
跨校插入直接 `raise exception ... using errcode = '23514'`。

只有服务层不够——写接口哪天漏判一次，库里的数据就脏了；只有库级也不够——报错信息太笼统，
页面没法告诉学生「你混用了两个校区」。

## 三、页面怎么接

- `server/public/index.html` + `home.js`：选校区 → 选楼栋（两校的「7 号楼」并列在弹层里，
  带校区名前缀）→ 服务端返回门店；支持店名搜索、分类筛选、按送达/起送排序。
- `server/public/shop.html` + `shop.js`：地址栏带 `site` / `building` / `shop` 三个参数，
  缺一个就报错，不做默认值兜底；门店页给出的起送/配送/时效就是首页那三个数。
- `server/public/console.html` + `console.js`：演示数据控制台，把「暂停营业」「改菜价」变成可点击操作，
  改的是数据库里的真数据。
- 样式：直接 `<link href="/prototype/assets/tokens.css">` 与 `app.css`、`<script src="/prototype/assets/ui.js">`，
  只把原型写在 `app/student.html` 内联 `<style>` 里的页面级类（`.addrline` / `.shop` / `.dish` / `.cartbar` 等）
  原样搬到 `pages.css`。**原型文件一个字节没改**，`/prototype/` 仍是不经过服务端的回归入口。

本轮不含下单：购物车只在页面本地，底栏按钮写明「结算未接入」。

## 四、六组场景：预期与实际

页面级证据在 `server/tests/page.mjs`，截图在 `server/shots/`。

### 场景 1 · 切到另一校的「7 号楼」

| | 预期 | 实际 |
|---|---|---|
| 星湖 7 号楼 | 3 家，均为 `xh-*` | `xh-nai` `xh-mai` `xh-xiang` |
| 云谷 7 号楼 | 3 家，均为 `yg-*` | `yg-jian` `yg-kafei` `yg-mixian` |
| 两校交集 | 空 | 空 |
| 页面 | 地址行显示「云谷校区 7 号楼」 | 一致（`02-home-yg-b7.png`） |

### 场景 2 · 请求里混用两校的楼栋和门店

| 请求 | 预期 | 实际 |
|---|---|---|
| `siteId=xh&buildingId=yg-b7` | 409，楼栋归属不符 | `BUILDING_SITE_MISMATCH` |
| `siteId=xh&buildingId=xh-b7&shop=yg-mixian` | 409，门店归属不符 | `SHOP_SITE_MISMATCH` |
| 页面是否渲染菜单 | 否 | 菜品节点数 0，报错页列出三个参数（`03-mixed-sites.png`） |

### 场景 3 · 同一家店：一处免配送费，一处不可送

| 楼栋 | 预期 | 实际 |
|---|---|---|
| 7 号楼 | 配送 0 分，标记免配送费 | `deliveryFeeCents=0`、`freeDelivery=true`，页面写「免配送费」 |
| 3 号楼 | 配送 2 元 | `200`、`freeDelivery=false` |
| 11 号楼 | 409，不可送 | `NOT_DELIVERABLE`，`deliverableBuildings=[3 号楼, 7 号楼]` |
| 页面区分 | 可送有菜单，不可送有空态 | 可送 3 道菜；不可送 0 道菜，空态写明「目前只送 3 号楼（配送 ¥2 · 约 20 分钟）、7 号楼（配送 免配送费 · 约 15 分钟）」 |

### 场景 4 · 商家暂停营业

| | 预期 | 实际 |
|---|---|---|
| 首页可送店数 | 3 → 2 | 2 |
| 麦香面馆 | 从可送区移到「暂不可接单」 | 已移，标「暂停接单」 |
| 店内状态 | `paused` + 提示「商家暂停接单」 | 一致（`07-shop-paused.png`） |
| 菜单与加购 | 菜单可看、不能加购 | 3 道菜仍显示，加号按钮数 0 |
| 恢复营业 | 回到 3 家 | 3 |

### 场景 5 · 改数据库里的菜价

| | 预期 | 实际 |
|---|---|---|
| 改前 | ¥26.00 | ¥26.00 |
| 接口改到 2800 分后重查 | 2800 | 2800 |
| 控制台改成 30.00 后刷新门店页 | ¥30.00 | ¥30.00（`08-price-changed.png`） |
| 复原 | ¥26.00 | ¥26.00 |

### 场景 6 · 服务不可用与恢复

| | 预期 | 实际 |
|---|---|---|
| 杀掉 API 后刷新首页 | 「门店加载失败」+ 重新加载 | 一致，且说明是连不上服务（`09-service-down.png`） |
| 失败时是否显示旧门店 | 否 | 门店卡 0 张 |
| 拉起服务后点重试 | 门店恢复 | 3 家 |
| 恢复后能否继续选餐 | 能 | 加一份米饭成功，小计 ¥2.00，提示「还差 ¥18.00 起送」（`10-recovered.png`） |
| 全程页面异常 | 无 | 0 条 |

## 五、怎么跑

```bash
cd server
npm install          # 首次

npm run db:migrate   # 空库 → 建表（幂等，重跑只跳过）
npm run db:seed      # 导入演示数据（truncate 后重导，可反复执行）
npm start            # http://127.0.0.1:5178/
```

一条命令回到初始状态：`npm run db:reset`（删数据目录 → 迁移 → 导入）。

| 地址 | 是什么 |
|---|---|
| http://127.0.0.1:5178/ | 学生首页 |
| http://127.0.0.1:5178/shop.html?site=xh&building=xh-b7&shop=xh-xiang | 门店菜单 |
| http://127.0.0.1:5178/console.html | 演示数据控制台 |
| http://127.0.0.1:5178/prototype/index.html | 原型独立回归入口 |

## 六、测试结果

| 套件 | 命令 | 结果 |
|---|---|---|
| 接口级集成（本轮新增） | `cd server && npm test` | **59/59** |
| 页面级验收（本轮新增） | `cd server && npm run test:page` | **54/54** |
| #3 首页与换楼回归 | `cd prototype && node tests/acceptance.mjs` | **60/60** |
| #4 交易与退款 | `node tests/issue4.mjs` | **88/88** |
| #4 跨单独立 | `node tests/multi-order.mjs` | **28/28** |
| #5 段次与发薪 | `node tests/issue5.mjs` | **39/39** |
| #5 分次实付与跨月 | `node tests/payroll-fixes.mjs` | **25/25** |

两个新套件都在系统临时目录里新建数据库、从空库迁移再导入演示数据，跑完清掉，
既证明「从空数据库可以起来」，也不污染本机 `server/data/pg`。

```bash
cd server && npm run typecheck    # TypeScript 类型检查，无报错
```

## 七、改动文件

全部是新增，原型未改动：

```
server/README.md
server/package.json / tsconfig.json / .gitignore
server/migrations/001_schema.sql
server/seed/001_demo.sql
server/src/{config,db,errors,repo,app,server,migrate,seed,reset}.ts
server/public/{index,shop,console}.html
server/public/{api,home,shop,console}.js
server/public/pages.css
server/tests/{integration.test.ts,page.mjs}
server/shots/*.png
prototype/docs/issue-6.md
```

## 八、分支与提交

- 分支：`feat/issue-6-server-query`（从 `a34259c` 切出）
- 提交号与 PR：见交付时附的链接（PR 关联 #6）

## 九、已知边界

1. **并发写入**：PGlite 是进程内的单写入库，同一个数据目录不能被两个服务进程同时打开。
   本机演示无影响；需要多实例时设 `DATABASE_URL` 换真实 PostgreSQL。
2. **下单未接入**：购物车只存在页面本地，底栏明确写「结算未接入」。属于后续 Issue 的范围。
3. **`/api/demo/*` 无鉴权**：只用于本地改数据以复现场景，真实环境要挂到商家后台并做权限。
4. **推荐橱窗没做**：原型门店卡下方有横滑推荐菜，`/api/shops` 目前不返回推荐菜，
   因此服务端版用「在售 N 款」信息行代替，其余排版与原型一致。
5. **配送费与时效是静态配置**：按「店 × 楼」写死，不按距离、时段、天气计算；也没有跨校区配送的概念。
6. **校区只有两个**：本轮只验证「两校同名楼栋不串号」，更多校区的查询路径相同，但未做数据与压测。
