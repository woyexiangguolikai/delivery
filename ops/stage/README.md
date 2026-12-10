# ops/stage —— 隔离服务器内测包

先读 [runbook.md](runbook.md)。一句话版本：

- `env.stage.example` 是**生产口径**（演示全关）；`env.drill.example` 只用于内网走查。
- 启动顺序：`pg-init.sh` → 环境文件 → `db:migrate` → `db:seed` → `stage-check.sh` → `stage-up.sh` → `stage-health.sh`。
- 备份/恢复/回滚：`stage-backup.sh` / `stage-restore.sh <备份>` / `stage-rollback.sh <备份> --yes`。
- 本地可重复演练：`cd server && npm run stage:drill`（12 项判据）。
- Linux 实机演练：`ops/stage/drill-linux.sh`（**尚未在真实 Linux 上执行过**）。
- 依赖与密钥扫描：`ops/stage/scan-secrets.sh`。

**没有登录过任何真实服务器，也没有对公网部署。**
