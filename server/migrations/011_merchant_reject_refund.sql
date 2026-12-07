-- ============================================================
-- Issue #28 · 011 商家拒单与本地模拟全额退款
-- ------------------------------------------------------------
-- 拒单只发生在「已支付、待商家接单」这一个状态：钱已经收了，餐还没做。
-- 所以拒单必须连带发起一笔全额退款，否则就是「收了钱、不发货、也没退」。
--
-- 两张表分工与支付侧一致：
--   order_events  —— 拒单这件事本身（谁、什么时候、为什么）
--   refunds       —— 退款这件事本身（状态、金额、渠道调用次数）
-- 订单状态（orders.status）与退款状态（refunds.status）分开存：
--   「商家已拒单」是履约结论，「退款处理中 / 已退 / 退款失败」是资金结论，
--   两者不能用一个字段同时表达 —— 合并成一个值，就必然出现
--   「已拒单但没人知道钱退没退」。
--
-- 金额只认原成功流水（payment_transactions.amount_cents = 学生实际支付的金额），
-- 不用菜单标价重算，也不改写那条原收款记录。
--   refunds.order_no 唯一 → 一个订单最多一条退款，重复拒单不会多退。
-- ============================================================

alter table orders drop constraint if exists orders_status_check;
alter table orders add constraint orders_status_check
  check (status in (
    'pending_payment',     -- 待支付
    'pending_acceptance',  -- 已支付 · 待商家接单
    'preparing',           -- 商家已接单 · 制作中
    'ready',               -- 已出餐 · 待取（骑手还没接任务）
    'rider_assigned',
    'picked_up',
    'at_station',
    'seg2_assigned',
    'seg2_picked_up',
    'delivered',
    'rejected',            -- 商家拒单（钱已收，走全额退款）
    'paid',                -- 历史保留值，本轮不产生
    'cancelled'
  ));

-- 拒单事件要带原因。事件表加两列：原因是给顾客看的说明，amount 留在 refunds。
alter table order_events add column if not exists reason text not null default '';
alter table order_events drop constraint if exists order_events_event_check;
alter table order_events add constraint order_events_event_check
  check (event in ('accepted', 'served', 'rejected'));

create sequence if not exists refund_seq start 7001;

create table if not exists refunds (
  id             bigserial primary key,
  refund_no      text not null unique,
  -- 一个订单最多一条退款：重复拒单 / 并发拒单的最后一道防线
  order_no       text not null unique references orders(no) on delete restrict,
  -- 退款关联的是「原成功支付流水」，不是订单快照的重新计算
  txn_id         bigint not null references payment_transactions(id) on delete restrict,
  -- 金额 = 原流水金额，学生实际付了多少就退多少
  amount_cents   integer not null check (amount_cents > 0),
  status         text not null check (status in ('processing', 'succeeded', 'failed')),
  gateway        text not null,
  gateway_ref    text,
  failure_code   text,
  failure_message text,
  -- 真正向渠道发起退款的次数（一条退款最多 1 次）
  gateway_calls  integer not null default 0,
  -- 结果未知时查询原退款的次数（查询不会产生第二次退款）
  gateway_queries integer not null default 0,
  -- 有多少次请求被指回这条「处理中」的退款
  reused_count   integer not null default 0,
  requested_by   text not null,
  requested_name text not null,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

create index if not exists refunds_order_idx on refunds(order_no);
create index if not exists refunds_status_idx on refunds(status);
