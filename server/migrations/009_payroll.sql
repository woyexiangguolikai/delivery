-- ============================================================
-- Issue #26 · 009 骑手薪酬：单价、站长身份、线下发薪
-- ------------------------------------------------------------
-- 应付不台账化，而是从「#24 的履约记录 × 当时生效的单价」推出来：
--   delivery_tasks 里每一段都有 order_no / rider_id / segment / mode / completed_at，
--   这就是计件的唯一事实来源。重算多少次结果都一样，重复送达也不会多算一笔。
--
-- 计件口径（兼职）：
--   segment 2              → 二段
--   segment 1 + mode relay  → 一段
--   segment 1 + mode direct → 直送
-- 月薪口径（全职）：每人每月一笔，单价取该月生效的 monthly 单价；
--   同月完成的段数作为工作量登记在旁边，不另算钱。
--
-- 单价按生效日期版本化：pay_rates(kind, effective_from) 唯一，
-- 某一段应付取「完成日期当天生效」的那一条 —— 之后再加新单价，
-- 历史应付不会变。日期一律按北京时间（+08:00）归期。
--
-- 发薪是另一张表：一笔线下实付一行，凭证号全局唯一（重复提交幂等），
-- 余额 = 应付 − 已实付，超额由服务端拒绝。两名经办人同时登记时，
-- 事务先锁骑手行再算余额，所以待付余额不会算错。
-- ============================================================

create table if not exists pay_rates (
  id             text primary key,
  -- direct 直送 / seg1 一段 / seg2 二段 / monthly 全职月薪
  kind           text not null check (kind in ('direct', 'seg1', 'seg2', 'monthly')),
  amount_cents   integer not null check (amount_cents > 0),
  -- 从哪一天起生效（含当天），北京时间的日期
  effective_from date not null,
  note           text not null default '',
  created_at     timestamptz not null default now()
);

-- 同一个计件项在同一天只能有一条单价，避免「两条都生效」时取谁全靠排序
create unique index if not exists pay_rates_kind_from_idx on pay_rates(kind, effective_from);

-- ---------------- 站长身份 ----------------

create table if not exists station_managers (
  id         text primary key,
  name       text not null,
  station_id text not null references stations(id) on delete cascade,
  created_at timestamptz not null default now()
);

create index if not exists station_managers_station_idx on station_managers(station_id);

create table if not exists manager_sessions (
  id           text primary key,
  manager_id   text not null references station_managers(id) on delete cascade,
  created_at   timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

create index if not exists manager_sessions_manager_idx on manager_sessions(manager_id);

-- ---------------- 线下实付 ----------------

create table if not exists payroll_payouts (
  id           bigserial primary key,
  rider_id     text not null references riders(id) on delete cascade,
  -- 工资期间：北京时间 YYYY-MM
  period       text not null check (period ~ '^[0-9]{4}-[0-9]{2}$'),
  amount_cents integer not null check (amount_cents > 0),
  paid_at      timestamptz not null default now(),
  -- 经办人（站长）与所属站点，按站点授权就靠这一列留痕
  handler_id   text not null,
  handler_name text not null,
  station_id   text not null references stations(id),
  -- 线下凭证编号：全局唯一，重复提交同一张凭证不会再记一笔
  voucher_no   text not null unique,
  note         text not null default '',
  created_at   timestamptz not null default now()
);

create index if not exists payroll_payouts_rider_idx on payroll_payouts(rider_id, period, paid_at);
create index if not exists payroll_payouts_voucher_idx on payroll_payouts(voucher_no);
