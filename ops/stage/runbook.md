# 隔离服务器内测运行手册（Issue #30）

> **这份手册的定位**：一套可重复的**离线准备**与**本地可执行演练**。
> 真实服务器没有被登录、没有购买资源、没有对公网部署。
> 「本机通过」不等于「生产可用」—— 第 9 节逐条列出**没跑过**的东西。

## 1. 包内有什么

```
ops/stage/
  env.stage.example            生产口径环境变量（演示能力全关）
  env.drill.example            演练口径（DEMO_OPS=1，仅内网/VPN）
  pg-init.sh                   独立 PostgreSQL：建角色/建库/收紧权限（密码只走 stdin）
  dsh-campus.service           systemd 单元（ExecStartPre 预检 + 加固）
  nginx.stage.conf.example     HTTPS 反向代理位置（绑 VPN 地址，日志不含 Cookie）
  stage-lib.sh                 公共加载（环境文件、地址、预检、PGPASSFILE 连接）
  stage-tmp.sh                 临时目录取用规则（兼容 MSYS 的盘符路径）
  stage-check.sh               只做启动前检查
  stage-up.sh                  预检 → systemctl start → 等健康检查
  stage-down.sh                停止（不动数据）
  stage-health.sh              健康检查 + 生产口径校验
  stage-backup.sh              pg_dump + 退款台账 + 校验和 + 计数清单
  stage-restore.sh             恢复到**新库**并与备份计数比对
  stage-rollback.sh            停服 → 旧库改名保留 → 重建 → 启动（需 --yes）
  drill-linux.sh               Linux 实机演练（临时 PG 集群，跑完即删）
  scan-secrets.sh              密钥扫描 + npm audit（区分「没命中」与「没扫成」）
  summarize-audit.mjs          audit 结果压成一行（退出码 0/10/11）
```

配套改动（代码侧）：

```
server/src/preflight-cli.ts   启动前检查的独立命令（systemd ExecStartPre 用）
server/scripts/stage-drill.ts 跨平台演练编排（本机实际跑的那个）
server/scripts/drill-workspace.ts 演练临时目录的建立与删除（删完要复查）
server/scripts/stage-scenario.mjs  双会话走查（人读表格 / --json / --verify）
server/tests/stage-ops.test.ts      ops 脚本的回归（argv 秘密、扫描失败、临时目录）
package.json                  npm run preflight / stage:drill / stage:walkthrough / test:stage-ops
```

## 1.1 凭据怎么进数据库（这一版改过）

上一版把 `DATABASE_URL` 直接塞进 `pg_dump --dbname=` 和 `psql "$DATABASE_URL"`。
进程的 argv 在 `/proc/<pid>/cmdline`、`ps -ef`、容器进程快照里都能读到，还会被审计系统留存 ——
等于把口令抄进这些地方。现在改成：

1. `stage-lib.sh` 的 `stage_pg_connect` 用 node 拆连接串，密码写进 **0600 的 PGPASSFILE**，
   临时目录 0700；密码只经环境变量传给 node，不进 node 的 argv。
2. 连接参数只走 `PGHOST/PGPORT/PGDATABASE/PGUSER`（环境变量，`/proc/<pid>/environ` 是 0400）。
3. `pg_dump` / `psql` / `createdb` / `pg_restore` 一律**不带** `-d/--dbname` 的连接串，
   并加 `-w/--no-password`：缺认证立刻失败，不卡在交互提示上。
4. 脚本退出（正常/异常/信号）删除临时凭据目录。

`pg-init.sh` 里密码走 **stdin**（`printf` 是 bash 内建，不产生进程），
不进 `psql -c`。密码来源优先 `PG_APP_PASSWORD_FILE`，其次 `PG_APP_PASSWORD`，
都没有则终端静默输入（`read -rs`）—— 三种都不写进 shell history。


## 2. 已实际运行的环境（本轮）

| 项 | 值 |
|---|---|
| 操作系统 | Windows（win32，`D:\Dsh product` 工作区） |
| Node | v22.23.4 |
| npm | 10.9.9 |
| git | 2.55.0.windows.3 |
| 数据库 | PGlite（嵌入式 PostgreSQL，单进程 WASM） |
| PostgreSQL 客户端 | **没有** `psql` / `pg_dump`（`where psql` 为空） |
| Linux 运行时 | **没有**：WSL 被安全策略禁用（`wsl.exe` 在黑名单），无 docker/podman |
| 真实服务器 | 未登录、未部署、未购买资源 |

因此：**应用层、迁移、走查、备份恢复逻辑**在本机真跑过；
**systemd / nginx / 真 PostgreSQL / pg_dump / VPN** 只交付了配置与脚本，**没有执行**。

本轮（复审修复后）重跑环境不变：Windows（win32）、Node v22.23.4、npm 10.9.9、
数据库仍为 PGlite；`npm run stage:drill` 13/13、`npm run test:stage-ops` 59/59。
新增的 ops 脚本验证用的是**替身命令**（假的 `pg_dump`/`psql`/`sudo`/`grep`/`npm`），
断言的是「子进程真正收到了什么」，不是「源码里写了什么」。


## 3. 从空库到启动（在隔离 Linux 服务器上执行）

```bash
# 0) 放置代码与依赖（离线包解到 /opt/dsh-stage/current）
cd /opt/dsh-stage/current/server && npm ci --omit=dev && npm ci   # tsx 在 devDependencies

# 1) 独立 PostgreSQL：建角色与库（密码不进命令行、不进 history）
sudo PG_APP_PASSWORD_FILE=/root/dsh-stage.pass ops/stage/pg-init.sh dsh_stage dsh_app
#    或者直接 `sudo ops/stage/pg-init.sh dsh_stage dsh_app`，由终端静默提示输入
#    不要写成 `sudo PG_APP_PASSWORD='...' ...`：那是 sudo 的参数，会进 history 也会进 ps
#    核对只监听本机：ss -lntp | grep 5432   → 期望 127.0.0.1:5432

# 2) 环境文件（默认生产口径：DEMO_OPS 留空）
sudo install -o dsh -g dsh -m 0640 ops/stage/env.stage.example /etc/dsh-stage/env
sudo -e /etc/dsh-stage/env        # 改 DATABASE_URL / MOCK_REFUND_STORE

# 3) 迁移（显式执行，启动时不会自动迁移）
sudo -u dsh bash -lc 'cd /opt/dsh-stage/current/server && \
  set -a && . /etc/dsh-stage/env && set +a && npm run db:migrate'

# 4) 虚构演示数据（只有内测需要；生产口径不要导入）
sudo -u dsh bash -lc 'cd /opt/dsh-stage/current/server && \
  set -a && . /etc/dsh-stage/env && set +a && npm run db:seed'

# 5) 启动前检查（只读，不迁移）
cd /opt/dsh-stage/current && ENV_FILE=/etc/dsh-stage/env ops/stage/stage-check.sh

# 6) 启动（systemd：ExecStartPre 会再跑一次同一套预检）
sudo install -m 0644 ops/stage/dsh-campus.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now dsh-campus

# 7) 健康检查
ENV_FILE=/etc/dsh-stage/env ops/stage/stage-health.sh
#    期望：driver=pg、demoEnabled=false；退出码 0
```

**停止**：`ops/stage/stage-down.sh`（systemctl stop，不碰数据）。

## 4. 重启与保留（已在本机演练）

```bash
npm run stage:drill                       # 临时目录跑完即删，只打印结论
npm run stage:drill -- --out-dir ./out    # 报告另存到 ./out（调用方显式要求留存）
npm run stage:drill -- --keep             # 临时目录保留（排查用，路径会打印）
```

覆盖：

1. 发布包缺迁移 → 预检退出 2、**端口没被监听**（T1）
2. 空库未迁移 → 预检非 0、不监听（T2）
3. 迁移 + 演示数据 + 预检 0（T3–T5）
4. 启动 + 双会话走查 13 步（T6–T7）
5. **重启后**订单/支付/拒单退款/部分退款都还在（T8）
6. 备份 → **恢复到新目录** → 指纹一致（T9–T10）
7. 生产模式（`NODE_ENV=production` + 误设 `DEMO_OPS=1`）→ 演示关闭（T11）
8. 预检日志不含口令与完整连接串（T12）
9. **默认临时目录已删除并复查**（T13）

实际结果：

```
PASS  T1 发布包缺迁移 → 预检退出 2 且不监听
PASS  T2 空库未迁移 → 预检非 0 且不监听
PASS  T3 迁移执行成功
PASS  T4 演示数据导入成功
PASS  T5 迁移齐全 → 预检退出 0
PASS  T6 服务在迁移齐全后监听
PASS  T7 双会话走查全部通过
PASS  T8 重启后订单/支付/拒单/部分退款都还在
PASS  T9 备份导出包含全部业务表
PASS  T10 恢复后指纹与原库一致
PASS  T11 生产模式关闭演示能力
PASS  T12 预检日志不含密码、不含完整连接串
PASS  T13 默认临时目录已清理（删完复查）
[drill] 13/13 通过
```

**临时目录的语义（与行为一致，别再靠口头约定）**：

| 情形 | 行为 |
|---|---|
| 默认 | 跑完删除；删完**复查**目录是否真的没了（T13） |
| 删不掉 | 打印残留路径、T13 判 FAIL、退出码非 0 |
| `--out-dir <目录>` | 报告与走查摘要写到该目录；临时目录照删 |
| `--keep` | 明确要求保留（排查用）；T13 改为「按请求保留」判据 |

以前是「打印临时报告路径 + 把目录留着」，而 runbook 写「跑完删除」——
说明和行为分叉。现在只有一处实现（`server/scripts/drill-workspace.ts`），
删失败是一个会返回、会被断言的结果，不是被吞掉的异常。


本机备份使用的是**逻辑导出**（Node 读表 → JSON → 新库导入），因为本机没有 `pg_dump`；
Linux 实机脚本用的是 `pg_dump --format=custom` + `pg_restore`，两者都只写入临时目录。
备份目录清单示例：

```json
{ "orders": 3, "order_items": 3, "payment_transactions": 3, "refunds": 1,
  "after_sales_requests": 1, "after_sales_units": 1, "delivery_tasks": 3 }
```

## 5. 备份 / 恢复 / 回滚（脚本已写好，Linux 上未执行）

```bash
# 备份（时间戳目录，绝不覆盖）
sudo -u dsh bash -lc 'ENV_FILE=/etc/dsh-stage/env ops/stage/stage-backup.sh'
#   → /var/backups/dsh-stage/20261210T021500Z/{db.dump,counts.txt,sha256.txt,mock-refunds.json}

# 恢复演练（恢复到新库，不动现有库）
sudo -u dsh bash -lc 'ENV_FILE=/etc/dsh-stage/env ops/stage/stage-restore.sh \
  /var/backups/dsh-stage/20261210T021500Z'

# 回滚（重建原库；旧库改名保留）
sudo -u dsh bash -lc 'ENV_FILE=/etc/dsh-stage/env ops/stage/stage-rollback.sh \
  /var/backups/dsh-stage/20261210T021500Z --yes'
```

恢复目录一律带时间戳；回滚把旧库改名为 `<db>_rollback_<ts>` 而不是删除。
`MOCK_REFUND_STORE` 的 JSON 与数据库一起备份 —— 少了它，退款证据链就断了。

三个脚本的连接方式（本版改动）：口令在 0600 的 PGPASSFILE 里，
`pg_dump`/`psql`/`createdb`/`pg_restore` 的命令行只有库名或什么都没有；
`-w` 保证缺认证时立刻失败而不是卡住。回滚的改名语句连到维护库
（`STAGE_MAINTENANCE_DB`，默认 `postgres`），因为 PostgreSQL 不允许重命名当前连着的库。

**这些脚本在本机只做过语法检查与「替身命令」验证**（用假的 pg_dump/psql 捕获 argv），
没有对真实 PostgreSQL 执行过 —— 见第 9 节。


## 6. 双会话走查（本机已跑）

```bash
npm run stage:drill            # 内含走查
# 或对着一个已启动的服务单独跑：
BASE=http://127.0.0.1:5178 npm run stage:walkthrough
```

五个**独立会话**（各自 cookie 罐，等价于两台设备 / 两个浏览器）：

| 会话 | 身份 | 走查内容 | 结果 |
|---|---|---|---|
| 学生 A | stu-a | 点餐 → 模拟支付 → 看到「已支付·待商家接单」 | 通过 |
| 商家（本店） | staff-xiang-1 | 接单 → 出餐 → 拒单退款 → 审批售后 | 通过 |
| 骑手 | rider-a | 接单 → 取餐 → 送达 | 通过 |
| 站长 | mgr-z1 | 看本站在职骑手与账目 | 通过 |
| 学生 B / 别家店 | stu-b / staff-mai-1 | 越权访问 | 全部 404/401 |

链路与判据：

1. **点餐→支付→接单→出餐→直送→已送达**：订单状态 `delivered`。
2. **拒单全额退款**：订单 `rejected`、退款 `succeeded`、对账已退 `2500` 分。
3. **已送达少餐部分退款**：申请 `succeeded`，已退 `2300` 分、剩余 `0`（单份商品实付 2600−300）。
4. **权限**：其他学生读订单 404；其他门店读售后 404；无会话 401；跨校区引用门店 409；
   骑手调站长接口 401；别站站长查本店骑手 403。
5. 退款与薪资仍是**模拟/登记**数据：`local-mock` 渠道不联网、不产生真实资金流；
   骑手工资是登记记录，没有真实发放。

浏览器层另有 `npm run test:page`（371 项，多浏览器上下文，含 UI 交互）。

## 7. 依赖与密钥扫描（本机已跑）

```bash
bash ops/stage/scan-secrets.sh
```

实际输出（本轮）：

```
[scan] 1/2 疑似密钥扫描（排除 node_modules / .git / data / shots）
[scan] 未发现疑似密钥（示范值与测试假值已排除）
[scan] 2/2 依赖审计（npm audit --omit=dev）
[scan] 生产依赖无已知漏洞
[scan] 结论：扫描完成，无命中、无已知漏洞
```

退出码 —— **「没命中」和「没扫成」是两件事**：

| 码 | 含义 |
|---|---|
| 0 | 扫描完成：无密钥命中，生产依赖无已知漏洞 |
| 3 | 发现疑似密钥（逐条人工确认） |
| 4 | **BLOCKED**：grep/node/npm 缺失、grep 中途失败、`npm audit` 命令失败、结果不可解析 |
| 5 | 生产依赖存在已知漏洞 |

上一版的问题：grep 不存在、`npm audit` 连不上 registry、audit 输出解析失败，
都会走到「未发现疑似密钥」并退出 0 —— 什么都没查却报通过。现在只要有一环没跑成，
就打印 `[scan] BLOCKED: ...` 并返回 4。

扫描规则：私钥块、带密码的 `postgres://` 连接串、AWS/GitHub/OpenAI 形态 token。
两处测试夹具里的假口令（`not_a_secret_test_canary`）按名字豁免 ——
它们本身就是用来验证「日志不含口令」的。

**注意**：`npm audit` 只有生产依赖（3 个：express / pg / PGlite）参与；
开发依赖（tsx、typescript、embedded-postgres）未纳入生产部署。


## 8. 日志与脱敏

- 应用**没有逐请求访问日志**，因此不会把 Cookie、请求体里的 `clientToken`、
  订单金额写进日志。
- 启动/预检日志会打印目标主机与端口，但连接串里的密码被替换为 `***`
  （`targetLabel()` 只取 host:port/db）。
- systemd 走 journald：`journalctl -u dsh-campus`，默认持久化按发行版策略。
- Nginx 访问日志使用自定义格式 `stage_access`，**不含 `$http_cookie` 与请求体**；
  示例里已把 `/console.html` 兜底 404。
- 备份目录权限 `0700`、环境文件 `0640`、退款台账目录 `0700`。

## 9. **没有运行**的部分（不要当成已验证）

| 项 | 状态 | 说明 |
|---|---|---|
| Linux 实机（systemd 单元） | **未运行** | 本机无 Linux 运行时，WSL 被安全策略禁用 |
| `drill-linux.sh`（临时 PG 集群） | **未运行** | 需要 `initdb/pg_ctl/pg_dump`，本机没有 |
| 真实 PostgreSQL 16 | **未运行** | 走查全部在 PGlite 上完成 |
| `pg_dump` / `pg_restore` | **未运行** | 脚本按 PG 16 语法编写，只做了 `bash -n` 语法检查 |
| 备份/初始化脚本对真库的行为 | **未运行** | 只用替身命令验证了「argv 不含口令」与分支逻辑，没连过真库 |
| PGPASSFILE 的 0600 强制 | **未验证** | Windows 上 `chmod` 是空操作（`stat` 恒为 644），只能在 POSIX 上判 |
| Nginx + TLS + VPN | **未运行** | 配置文件未加载过，证书未签发 |
| 机构 SSO / 双因子 | **未实现** | 配置里只标了身份头应该落地的位置 |
| 备份保留策略 / 异地副本 | **未实施** | 只有单机脚本 |
| 真实资金渠道 | **未接入** | 仍然是 `local-mock`，不产生真实扣款/退款 |
| 压力/容量测试 | **未做** | 内测规模，未评估并发上限 |

**首次在隔离服务器上执行时，请按第 3–6 节逐条跑，并把 `drill-linux.sh` 的输出贴回台账。**
在此之前，本包的定位是「准备完毕、待实机验证」。


## 10. 生产口径开关矩阵

| 变量 | 生产（默认） | 演练 | 影响 |
|---|---|---|---|
| `NODE_ENV` | `production` | `staging` | production 会强制关闭演示 |
| `DEMO_OPS` | 留空 | `1` | 演示会话 / 演示写接口 / 模拟资金入口 |
| `HOST` | `127.0.0.1` | `127.0.0.1` | 不直接对外 |
| `SERVE_STATIC` | `1` | `1` | 静态页面 |
| `ALLOW_LOOPBACK_ORIGIN` | `0` | `0` | 仅同源反向代理 |
| `MOCK_REFUND_STORE` | `/var/lib/dsh-stage/...` | `/tmp/dsh-stage-drill/...` | 渠道证据台账 |

生产模式下实测：健康检查 `demoEnabled=false`，`POST /api/session` 返回 **403**，
演示控制台 `/console.html` 不提供（启动日志会说明「已忽略 DEMO_OPS」）。

## 11. 恢复联系人与升级路径

| 角色 | 联系人 | 联系方 |
|---|---|---|
| 内测运行负责人 | **待项目方填写** | — |
| 数据库/备份责任人 | **待项目方填写** | — |
| 应用升级/回滚决策 | **待项目方填写** | — |

升级路径（建议）：出现数据异常 → 先 `stage-backup.sh` 留证 → `stage-health.sh` 定位 →
需要回滚时 `stage-rollback.sh <备份> --yes` → 记录事故与恢复时长。
**本手册不提供真实联系人**，请项目方补齐后再交给值班同学。

## 12. 结论

- 已交付：可重复的环境配置、systemd/nginx 示例、预检 CLI、启动/停止/健康/备份/恢复/回滚脚本、
  双会话走查、跨平台演练（13/13）、密钥与依赖扫描（通过，且失败会 BLOCKED）。
- 已在本机证明：缺迁移不启动、迁移后启动、重启数据保留、备份恢复一致、生产模式关闭演示、
  日志脱敏、演练临时目录确实被删除、数据库口令不进子进程 argv。
- **未证明**：Linux 实机、真 PostgreSQL、pg_dump 恢复、备份/初始化脚本对真库的执行、
  PGPASSFILE 权限强制、Nginx/TLS/VPN、SSO、容量。
- 因此本包状态是 **「内测准备完成，待实机演练」**，不是「可直接生产」。
