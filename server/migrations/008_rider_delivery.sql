-- ============================================================
-- Issue #24 · 008 骑手履约：取餐、中转接力与送达
-- ------------------------------------------------------------
-- 三段角色在这里分开：
--   stations  中转站（属于校区）
--   riders    骑手（属于站点，兼职 / 全职）
--   rider_sessions 骑手会话（身份的唯一来源，HttpOnly cookie dsh_rid）
--
-- 履约拆成「任务」而不是一个字段：
--   delivery_tasks 一个订单最多两段，unique (order_no, segment) 是硬约束
--     segment 1  商家 → 学生（直送） 或 商家 → 中转站（接力一段）
--     segment 2  中转站 → 学生（接力二段，只有 relay 才有）
--   每段自己记骑手、取送点、取餐时间、完成时间 —— 后续按段核算薪酬就靠这张表。
--
-- 状态推进仍然只有一处真相：orders.status。任务状态只是它的细化，
-- 不另外存「餐品位置」：位置由状态 + 任务推出（见 repo.ts 的 itemLocation），
-- 两个字段各存一份必然漂移。
--
-- 并发与重复的兜底：
--   · 抢单    update ... where status='open'，影响 0 行就是没抢到
--   · 入站    同一事务里：一段完成 + 订单推进 + 二段任务插入（unique 兜底）
--   · 送达    (order_no, segment, event='delivered') 唯一索引 + 条件更新
-- ============================================================

create table if not exists stations (
  id         text primary key,
  site_id    text not null references sites(id) on delete cascade,
  name       text not null,
  sort       integer not null default 0,
  created_at timestamptz not null default now()
);

create index if not exists stations_site_idx on stations(site_id, sort);

create table if not exists riders (
  id          text primary key,
  name        text not null,
  -- 兼职 / 全职：两段都可以承担，差别只体现在薪酬核算口径
  employment  text not null check (employment in ('part_time', 'full_time')),
  station_id  text not null references stations(id) on delete restrict,
  active      boolean not null default true,
  created_at  timestamptz not null default now()
);

create index if not exists riders_station_idx on riders(station_id);

create table if not exists rider_sessions (
  id           text primary key,
  rider_id     text not null references riders(id) on delete cascade,
  created_at   timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

create index if not exists rider_sessions_rider_idx on rider_sessions(rider_id);

-- ---------------- 订单状态：加上履约的每一站 ----------------

alter table orders drop constraint if exists orders_status_check;
alter table orders add constraint orders_status_check
  check (status in (
    'pending_payment',     -- 待支付
    'pending_acceptance',  -- 已支付 · 待商家接单
    'preparing',           -- 商家已接单 · 制作中
    'ready',               -- 已出餐 · 待取（骑手还没接任务）
    'rider_assigned',      -- 骑手已接任务 · 还没从商家取走（学生仍看「已出餐待取」）
    'picked_up',           -- 一段骑手已从商家取餐（学生开始看「配送中」）
    'at_station',          -- 一段已入站 · 二段可抢（餐在中转站）
    'seg2_assigned',       -- 二段骑手已接任务 · 还没从站取走（餐仍在中转站）
    'seg2_picked_up',      -- 二段骑手已从站取走
    'delivered',           -- 已送达
    'paid',                -- 历史保留值，本轮不产生
    'cancelled'
  ));

-- ---------------- 配送任务（按段） ----------------

create table if not exists delivery_tasks (
  id           bigserial primary key,
  order_no     text not null references orders(no) on delete cascade,
  segment      smallint not null check (segment in (1, 2)),
  -- direct：一段直达学生；relay：一段到中转站，二段由站内骑手接力
  mode         text not null check (mode in ('direct', 'relay')),
  status       text not null default 'open'
                 check (status in ('open', 'claimed', 'picked_up', 'completed', 'cancelled')),

  rider_id     text references riders(id) on delete restrict,
  -- 一段 relay 在「确认入站」时写入；二段一开始就有
  station_id   text references stations(id) on delete restrict,

  -- 取送点（编号 + 当时的名字，任务历史不随改名变化）
  origin_kind  text not null check (origin_kind in ('shop', 'station')),
  origin_id    text not null,
  origin_name  text not null,
  dest_kind    text not null check (dest_kind in ('station', 'student')),
  dest_id      text not null,
  dest_name    text not null,

  claimed_at   timestamptz,
  picked_up_at timestamptz,
  completed_at timestamptz,
  created_at   timestamptz not null default now(),

  -- 一个订单每段最多一条：重复入站插不进第二个二段任务
  unique (order_no, segment),
  -- 任务状态与骑手绑定：claimed 之后必须有骑手
  constraint delivery_tasks_rider_ck check (status in ('open', 'cancelled') or rider_id is not null)
);

create index if not exists delivery_tasks_order_idx on delivery_tasks(order_no, segment);
create index if not exists delivery_tasks_open_idx on delivery_tasks(status, segment);

-- ---------------- 履约事件（按段留痕） ----------------

create table if not exists delivery_events (
  id          bigserial primary key,
  order_no    text not null,
  segment     smallint not null check (segment in (1, 2)),
  event       text not null check (event in ('claimed', 'picked_up', 'arrived_station', 'delivered')),
  from_status text not null,
  to_status   text not null,
  actor_id    text not null,
  actor_name  text not null,
  station_id  text,
  created_at  timestamptz not null default now(),
  -- 同一段同一事件最多一条：重复确认入站 / 重复送达都只留一次
  unique (order_no, segment, event)
);

create index if not exists delivery_events_order_idx on delivery_events(order_no, created_at);
