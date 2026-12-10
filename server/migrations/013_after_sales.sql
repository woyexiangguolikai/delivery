-- ============================================================
-- Issue #31 · 013 已送达订单的少餐售后与本地模拟部分退款
-- ------------------------------------------------------------
-- 与 #28 的「接单前整单拒单」是两条独立链路：
--   拒单：pending_acceptance → rejected，一个订单一条退款（refunds.order_no 唯一）
--   售后：订单仍是 delivered，一次售后申请对应一笔部分退款（可以有多笔）
-- 所以不复用 refunds 表，另起一套；订单履约状态完全不参与。
--
-- 四张表分工：
--   after_sales_requests  申请本身（谁、为什么、多少钱、什么状态、谁处理的）
--   after_sales_items     申请了哪几行、各几份、每份对应原订单的第几个单元
--   after_sales_units     已占用的「单元」—— (line_id, unit_index) 主键，
--                         数据库层面保证同一份不会被两次申请同时占用
--   after_sales_refunds   这一笔售后的退款（渠道调用次数、证据状态）
--
-- 金额不是现算的：创建申请时按下单快照把「商品实付」分配到行、再分配到份，
-- 结果写进 after_sales_items.amount_cents 与 after_sales_requests.amount_cents。
-- 之后菜单改价、优惠规则变化都不影响已提交的申请。
-- ============================================================

create table if not exists after_sales_requests (
  id            bigserial primary key,
  request_no    text not null unique,
  order_no      text not null references orders(no) on delete cascade,
  student_id    text not null references students(id),
  shop_id       text not null,
  status        text not null check (status in (
                  'pending',      -- 待商家审核
                  'rejected',     -- 商家驳回（占用释放）
                  'processing',   -- 已同意，退款处理中
                  'succeeded',    -- 已退款
                  'failed')),     -- 退款明确失败
  reason        text not null,
  -- 这一笔申请应退的商品实付金额（分），创建时算好并冻结
  amount_cents  integer not null check (amount_cents > 0),
  qty_total     integer not null check (qty_total > 0),
  decided_by    text,
  decided_name  text,
  decided_at    timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

create index if not exists after_sales_order_idx on after_sales_requests(order_no, created_at);
create index if not exists after_sales_status_idx on after_sales_requests(status);
create index if not exists after_sales_shop_idx on after_sales_requests(shop_id, status);

create table if not exists after_sales_items (
  id           bigserial primary key,
  request_id   bigint not null references after_sales_requests(id) on delete cascade,
  line_id      bigint not null references order_items(id) on delete cascade,
  dish_id      text not null,
  dish_name    text not null,
  qty          integer not null check (qty > 0),
  -- 这一行退的份额对应原订单的第几个单元（1 起），按最前面的空位依次占用
  units        jsonb not null,
  amount_cents integer not null check (amount_cents >= 0)
);

create index if not exists after_sales_items_request_idx on after_sales_items(request_id);

-- 同一份商品只能被一条申请占用：并发抢最后一份时，数据库只放一个进来
create table if not exists after_sales_units (
  line_id     bigint not null references order_items(id) on delete cascade,
  unit_index  integer not null check (unit_index >= 1),
  request_id  bigint not null references after_sales_requests(id) on delete cascade,
  primary key (line_id, unit_index)
);

create index if not exists after_sales_units_request_idx on after_sales_units(request_id);

create sequence if not exists after_sales_seq start 9001;
create sequence if not exists after_sales_refund_seq start 9501;

create table if not exists after_sales_refunds (
  id              bigserial primary key,
  refund_no       text not null unique,
  request_id      bigint not null unique references after_sales_requests(id) on delete cascade,
  order_no        text not null references orders(no) on delete cascade,
  txn_id          bigint not null references payment_transactions(id) on delete restrict,
  amount_cents    integer not null check (amount_cents > 0),
  status          text not null check (status in ('processing', 'succeeded', 'failed')),
  gateway         text not null,
  gateway_ref     text,
  failure_code    text,
  failure_message text,
  gateway_calls   integer not null default 0,
  gateway_queries integer not null default 0,
  reused_count    integer not null default 0,
  evidence_issue  text not null default '',
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

create index if not exists after_sales_refunds_order_idx on after_sales_refunds(order_no);
