-- ============================================================
-- Issue #6 · 001 初始结构
-- ------------------------------------------------------------
-- 目标：把「哪个校区 / 哪栋楼 / 这家店送不送这栋楼 / 送多少 / 多久」
-- 变成数据库里的事实，学生的门店列表与菜单全部由这些表算出。
--
-- 约定：
--   · 金额一律整数分（*_cents），不用浮点，避免 0.1+0.2 这类误差；
--   · 「可送」= shop_buildings 里有这一行；没有这一行就是不可送。
--     不用 fee = null 或 0 表示不可送 —— 0 元是合法的「免配送费」，
--     两者必须能被区分开，这是本轮的验收点之一；
--   · 楼栋 id 全局唯一，但两校可以重名（都叫「7 号楼」），
--     归属靠 buildings.site_id 判定，不靠名字。
-- ============================================================

create table if not exists sites (
  id    text primary key,
  name  text not null,
  city  text not null,
  /* 校区的展示顺序是业务属性，不靠 name 的排序规则碰运气 */
  sort  integer not null default 0,
  created_at timestamptz not null default now()
);

create table if not exists buildings (
  id         text primary key,
  site_id    text not null references sites(id) on delete cascade,
  name       text not null,
  short_name text not null,
  sort       integer not null default 0
);
create index if not exists buildings_site_idx on buildings(site_id);
-- 同一校区内不允许出现两栋同名的楼
create unique index if not exists buildings_site_name_uniq on buildings(site_id, name);

create table if not exists shops (
  id              text primary key,
  site_id         text not null references sites(id) on delete cascade,
  name            text not null,
  category        text not null,
  -- open=营业中 paused=暂停接单 closed=休息
  status          text not null default 'open'
                    check (status in ('open', 'paused', 'closed')),
  min_order_cents integer not null check (min_order_cents >= 0),
  notice          text not null default '',
  created_at      timestamptz not null default now()
);
create index if not exists shops_site_idx on shops(site_id);

-- 店 × 楼栋 = 一份配送约定。没有行 → 这家店不送这栋楼。
create table if not exists shop_buildings (
  shop_id            text not null references shops(id) on delete cascade,
  building_id        text not null references buildings(id) on delete cascade,
  delivery_fee_cents integer not null check (delivery_fee_cents >= 0),
  eta_minutes        integer not null check (eta_minutes > 0 and eta_minutes <= 180),
  primary key (shop_id, building_id)
);
create index if not exists shop_buildings_building_idx on shop_buildings(building_id);

create table if not exists dishes (
  id          text primary key,
  shop_id     text not null references shops(id) on delete cascade,
  name        text not null,
  category    text not null,
  spec        text not null default '标准份',
  price_cents integer not null check (price_cents > 0),
  sold_out    boolean not null default false,
  stock       integer not null default 0 check (stock >= 0),
  sort        integer not null default 0,
  created_at  timestamptz not null default now()
);
create index if not exists dishes_shop_idx on dishes(shop_id, sort);

-- 跨校区串号是这类查询最容易出的错：
-- 门店 id 与楼栋 id 分属两校时，必须在服务层就被拦住。
-- 这里再加一道库级保险：同一行的 shop 与 building 必须同属一个校区。
-- （用触发器而不是外键，因为条件跨两张表。）
create or replace function assert_shop_building_same_site() returns trigger as $$
declare
  shop_site    text;
  building_site text;
begin
  select site_id into shop_site from shops where id = new.shop_id;
  select site_id into building_site from buildings where id = new.building_id;
  if shop_site is null or building_site is null then
    raise exception 'shop_buildings 引用了不存在的门店或楼栋: % / %', new.shop_id, new.building_id
      using errcode = '23503';
  end if;
  if shop_site <> building_site then
    raise exception '门店 % 属于校区 %，楼栋 % 属于校区 %，不能建立配送关系',
      new.shop_id, shop_site, new.building_id, building_site
      using errcode = '23514';
  end if;
  return new;
end;
$$ language plpgsql;

drop trigger if exists shop_buildings_same_site on shop_buildings;
create trigger shop_buildings_same_site
  before insert or update on shop_buildings
  for each row execute function assert_shop_building_same_site();
