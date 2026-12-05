-- ============================================================
-- Issue #18 · 005 本地模拟支付
-- ------------------------------------------------------------
-- 两张表分工明确：
--   payment_attempts      每一次「发起支付」一行，记录这次尝试本身（含失败）
--   payment_transactions  有效成功流水，order_no 唯一 → 一个订单最多一条
-- 订单履约状态（orders.status）与支付尝试状态分开存，互不覆盖。
--
-- 唯一约束 order_no 是「并发/重复提交只成功一次」的最后一道防线：
-- 两个请求同时想落成功，数据库只放一个进去，另一个读到已存在的那条。
-- ============================================================

-- 订单状态增加「待商家接单」：支付成功后推进到这里
alter table orders drop constraint if exists orders_status_check;
alter table orders add constraint orders_status_check
  check (status in ('pending_payment', 'pending_acceptance', 'paid', 'cancelled'));

create sequence if not exists payment_txn_seq start 5001;

create table if not exists payment_attempts (
  id              bigserial primary key,
  order_no        text not null references orders(no) on delete cascade,
  student_id      text not null references students(id),
  -- 幂等键：同一订单 + 同一 token 只会有一条尝试（双击、超时重试都落在这里）
  client_token    text not null,
  status          text not null check (status in ('processing', 'succeeded', 'failed')),
  -- 金额取自下单快照，不接受客户端传入
  amount_cents    integer not null check (amount_cents > 0),
  gateway         text not null default 'local-mock',
  gateway_ref     text,
  failure_code    text,
  failure_message text,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (order_no, client_token)
);

create index if not exists payment_attempts_order_idx on payment_attempts(order_no, created_at);

create table if not exists payment_transactions (
  id           bigserial primary key,
  txn_no       text not null unique,
  -- 一个订单最多一条有效成功流水
  order_no     text not null unique references orders(no) on delete restrict,
  student_id   text not null references students(id),
  amount_cents integer not null check (amount_cents > 0),
  attempt_id   bigint not null references payment_attempts(id),
  gateway      text not null,
  created_at   timestamptz not null default now()
);

create index if not exists payment_transactions_student_idx on payment_transactions(student_id);
