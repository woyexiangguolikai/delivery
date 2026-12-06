-- ============================================================
-- Issue #21 · 007 商家接单与出餐
-- ------------------------------------------------------------
-- 三件事：
--   1. 商家身份：merchant_staff（门店员工）+ merchant_sessions（服务端会话）。
--      门店由「会话 → 员工 → 门店」推出，不接受客户端自报门店编号。
--   2. 履约状态：orders.status 增加 preparing（制作中）与 ready（已出餐待取），
--      与支付态（pending_payment / pending_acceptance）分开表达。
--   3. 操作台账：order_events 每次有效状态变更一行，记订单号、操作人、时间。
--
-- 并发只推进一次的兜底有两层，都落在数据库上：
--   · 状态推进用「条件更新」：update ... where status = 期望的旧值，
--     抢不到行锁的请求影响 0 行，于是不写事件；
--   · (order_no, event) 唯一索引：同一订单同一种事件最多一条，
--     即使应用层判断被绕过，也插不进第二条。
--
-- 支付相关表一行都不改：进入制作中/已出餐不触碰金额与成功流水。
-- ============================================================

-- ---------------- 商家身份 ----------------

create table if not exists merchant_staff (
  id         text primary key,
  shop_id    text not null references shops(id) on delete cascade,
  name       text not null,
  -- owner：店主；staff：店员。两者都能接单出餐，权限差异不在本轮范围
  role       text not null default 'staff' check (role in ('owner', 'staff')),
  created_at timestamptz not null default now()
);

create index if not exists merchant_staff_shop_idx on merchant_staff(shop_id);

/* 会话 id 由服务端生成，只写在 HttpOnly cookie 里。
   员工离职 / 门店停用直接删这一行，cookie 随即失效。 */
create table if not exists merchant_sessions (
  id           text primary key,
  staff_id     text not null references merchant_staff(id) on delete cascade,
  created_at   timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

create index if not exists merchant_sessions_staff_idx on merchant_sessions(staff_id);

-- ---------------- 订单履约状态 ----------------

alter table orders drop constraint if exists orders_status_check;
alter table orders add constraint orders_status_check
  check (status in (
    'pending_payment',     -- 待支付
    'pending_acceptance',  -- 已支付 · 待商家接单
    'preparing',           -- 商家已接单 · 制作中
    'ready',               -- 已出餐 · 待取（尚无骑手取餐）
    'paid',                -- 历史保留值，本轮不产生
    'cancelled'
  ));

/* 下单备注：学生对这一单的说明，商家在接单台上要看得见。
   快照语义与其它字段一致 —— 学生之后改不了，只能在下单时写一次。 */
alter table orders add column if not exists note text not null default '';

-- ---------------- 操作台账 ----------------

create table if not exists order_events (
  id          bigserial primary key,
  order_no    text not null references orders(no) on delete cascade,
  event       text not null check (event in ('accepted', 'served')),
  from_status text not null,
  to_status   text not null,
  actor_type  text not null check (actor_type in ('merchant')),
  actor_id    text not null,
  actor_name  text not null,
  shop_id     text not null,
  created_at  timestamptz not null default now()
);

create index if not exists order_events_order_idx on order_events(order_no, created_at);

/* 同一订单的同一事件只允许一条：并发接单 / 重复点击出餐的最后一道防线 */
create unique index if not exists order_events_once_idx on order_events(order_no, event);
