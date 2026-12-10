# Issue #30 交付说明：隔离服务器内测准备

基线 `9f20fba`（集成分支 `fix/issue-5-rider-segments-payroll`）。
本轮**只准备可重复的隔离内测包与演练材料**：没有登录项目方真实服务器、没有购买资源、
没有对公网部署。

## 一、交付物

| 交付 | 位置 | 状态 |
|---|---|---|
| 生产口径环境变量 | `ops/stage/env.stage.example` | 已写，未在实机加载 |
| 演练口径环境变量 | `ops/stage/env.drill.example` | 已写，本机演练用过 |
| 独立 PostgreSQL 初始化 | `ops/stage/pg-init.sh` | 已写，`bash -n` 通过，未在实机执行 |
| systemd 单元 | `ops/stage/dsh-campus.service` | 已写，未在实机加载 |
| Nginx + TLS + VPN 前置 | `ops/stage/nginx.stage.conf.example` | 已写，未加载 |
| 启动前检查（独立命令） | `src/preflight-cli.ts` + `npm run preflight` | **已运行**，6 项测试 |
| 启停与健康检查 | `stage-check/up/down/health.sh` | 脚本已写，逻辑由本机演练等价覆盖 |
| 备份 / 恢复 / 回滚 | `stage-backup/restore/rollback.sh` | 脚本已写，`pg_dump` 路径未执行 |
| Linux 实机演练 | `ops/stage/drill-linux.sh` | 已写，**未运行**（本机无 Linux） |
| 跨平台演练 | `scripts/stage-drill.ts` + `npm run stage:drill` | **已运行 12/12** |
| 双会话走查 | `scripts/stage-scenario.mjs` | **已运行 13 步全通过** |
| 密钥与依赖扫描 | `ops/stage/scan-secrets.sh` | **已运行**，无命中、生产依赖无漏洞 |
| 运行手册 | `ops/stage/runbook.md` | 已写（含「未运行部分」） |

## 二、实际运行环境

| 项 | 值 |
|---|---|
| OS | Windows（win32） |
| Node / npm / git | v22.23.4 / 10.9.9 / 2.55.0.windows.3 |
| 数据库 | PGlite（嵌入式 PostgreSQL，WASM） |
| psql / pg_dump | **无** |
| Linux 运行时 | **无**（WSL 被安全策略禁用，无 docker/podman） |

## 三、演练判据（本机实际输出）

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
[drill] 12/12 通过
```

走查（13 步，五个独立会话）：

| 链路 | 判据 | 结果 |
|---|---|---|
| 点餐 → 支付 → 接单 → 出餐 → 直送 | 状态 `delivered` | 通过 |
| 拒单 → 全额模拟退款 | `rejected` / `succeeded` / 已退 2,500 分 | 通过 |
| 已送达少餐部分退款 | 申请 `succeeded`、已退 2,300 分、剩余 0 | 通过 |
| 跨学生 / 跨门店 / 无会话 / 跨校区 | 404 / 404 / 401 / 409 | 通过 |
| 站长与骑手各看各的账 | 200 / 200 / 401 / 403 | 通过 |

## 四、备份恢复

- 本机：逻辑导出 18 张业务表 → JSON + 计数清单 → 新 PGlite 目录 → 迁移 → 导入 →
  **指纹逐项一致**（订单数/金额、支付笔数/金额、退款笔数/已退金额、售后笔数/已退、任务数）。
- Linux：`stage-backup.sh` 用 `pg_dump -Fc`，恢复一律进**新库**并与 `counts.txt` 比对；
  回滚把旧库改名为 `<db>_rollback_<ts>` 保留，不删除。
- 备份目录与退款台账都在临时/专用目录，不写工作区、不覆盖真实数据。

## 五、扫描与脱敏

```
[scan] 未发现疑似密钥（示范值与测试假值已排除）
[scan] 生产依赖漏洞：无
```

- 应用没有逐请求日志；启动日志只打印 host:port/db，密码替换为 `***`（T12 + 启动测试 4.4/4.5）。
- Nginx 访问日志格式不含 Cookie 与请求体；备份 0700、环境文件 0640、台账目录 0700。

## 六、回归

```bash
server/
npm run typecheck        # 0
npm test                 # 0 · 825/825
npm run test:page        # 0 · 371/371
npm run test:concurrency # 0 · 71/71
npm run test:startup     # 0 · 63/63（新增第六节 6 项：预检 CLI）
npm run stage:drill      # 0 · 12/12
```

## 七、明确未运行（不要当成已验证）

Linux 实机（systemd）、`drill-linux.sh`、真实 PostgreSQL 16、`pg_dump`/`pg_restore`、
Nginx/TLS/VPN、机构 SSO、备份异地副本、压力测试、真实资金渠道。
详见 `ops/stage/runbook.md` 第 9 节。

## 八、仍存在的限制

1. 生产模式**没有真实身份体系**：应用自带的是内测会话，机构 SSO 只标了落点，未实现。
2. 演示数据是虚构的，退款与工资都是模拟/登记值，不产生真实资金流。
3. 备份只有单机脚本，没有异地副本与保留策略。
4. `pg-init.sh` 只做角色/库/权限，PostgreSQL 的 `listen_addresses` 与 `pg_hba.conf` 仍需人工核对。
5. 健康检查只到「进程+DB+模式」，没有业务级探针（如「最近 5 分钟有无失败退款」）。
