-- ============================================================
-- Issue #12 · 003 待支付订单
-- ------------------------------------------------------------
-- 订单是「成交那一刻的合同」，所以这里存的是快照，不是外键引用：
--   · shop_id / building_id / site_id 只作为编号留存，不建外键 ——
--     门店改名、楼栋调整配送范围都不该让历史订单查不出来；
--   · 菜名、规格、成交单价、数量逐行存，菜单改价或下架不影响已有订单；
--   · 包装费、配送费、优惠规则与合计一起存，金额能逐项复盘；
--   · quote_snapshot 存下当时的完整报价（含效规则与未生效原因），
--     出争议时能还原「为什么是这个价」。
--
-- 防重复提交靠唯一约束：同一学生 + 同一 client_token 只允许一笔订单。
-- 双击、超时重试都会撞上这个约束，服务端把已有订单原样返回。
-- ============================================================

create table if not exists students (
  id         text primary key,
  name       text not null,
  note       text not null default '',
  created_at timestamptz not null default now()
);

create sequence if not exists order_no_seq start 1001;

create table if not exists orders (
  id             bigserial primary key,
  no             text not null unique,

  student_id     text not null references students(id),
  -- 幂等键：同一个学生的同一次提交只产生一笔订单
  client_token   text not null,
  status         text not null default 'pending_payment'
                   check (status in ('pending_payment', 'cancelled', 'paid')),

  -- 归属与交付位置（只存编号 + 当时的名称，不建外键）
  site_id        text not null,
  site_name      text not null,
  building_id    text not null,
  building_name  text not null,
  shop_id        text not null,
  shop_name      text not null,

  -- 金额快照，全部整数分
  subtotal_cents integer not null check (subtotal_cents >= 0),
  packing_cents  integer not null check (packing_cents >= 0),
  delivery_cents integer not null check (delivery_cents >= 0),
  discount_cents integer not null default 0 check (discount_cents >= 0),
  total_cents    integer not null check (total_cents >= 0),

  -- 生效的优惠规则（没有就是空）
  discount_rule_id   text,
  discount_rule_name text,

  quote_snapshot jsonb not null,
  created_at     timestamptz not null default now(),

  unique (student_id, client_token),
  -- 合计必须等于四项相减：金额不许「各存各的」
  constraint orders_total_ck check (
    total_cents = subtotal_cents + packing_cents + delivery_cents - discount_cents)
);

create index if not exists orders_student_idx on orders(student_id, created_at desc);

create table if not exists order_items (
  id               bigserial primary key,
  order_id         bigint not null references orders(id) on delete cascade,
  dish_id          text not null,
  name             text not null,
  spec             text not null default '',
  qty              integer not null check (qty > 0),
  unit_price_cents integer not null check (unit_price_cents > 0),
  line_total_cents integer not null check (line_total_cents > 0),
  sort             integer not null default 0,
  constraint order_items_line_ck check (line_total_cents = unit_price_cents * qty)
);

create index if not exists order_items_order_idx on order_items(order_id, sort);
