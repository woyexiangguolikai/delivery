-- ============================================================
-- Issue #10 · 002 报价规则
-- ------------------------------------------------------------
-- 结算页要能「说清这笔钱是怎么来的」，所以包装费和优惠都落成数据，
-- 不写在代码里：
--   · 包装费：按单收取，金额挂在门店上（shops.packing_fee_cents）；
--   · 优惠：promotions 表，支持「满 X 减 Y」，可以挂门店也可以挂校区；
--   · 配送费：沿用 #6 的 shop_buildings.delivery_fee_cents；
--   · 起送价：沿用 shops.min_order_cents，按「商品小计」判断，
--     不含包装费与配送费（这条写进报价响应的 rules，页面与测试同一口径）。
--
-- 001 已经发布过，这里不改它，只追加。
-- ============================================================

alter table shops
  add column if not exists packing_fee_cents integer not null default 200
    check (packing_fee_cents >= 0);

create table if not exists promotions (
  id             text primary key,
  -- 二选一：挂门店，或挂整个校区（shop_id 为空时按校区生效）
  shop_id        text references shops(id) on delete cascade,
  site_id        text references sites(id) on delete cascade,
  name           text not null,
  kind           text not null check (kind in ('threshold_off')),
  threshold_cents integer not null check (threshold_cents >= 0),
  off_cents      integer not null check (off_cents > 0),
  active         boolean not null default true,
  created_at     timestamptz not null default now(),
  constraint promotions_scope_ck check (shop_id is not null or site_id is not null),
  -- 减免不能大于等于门槛，否则会出现「满 30 减 30」这种把商品白送的规则
  constraint promotions_off_lt_threshold_ck check (off_cents < threshold_cents)
);

create index if not exists promotions_shop_idx on promotions(shop_id) where active;
create index if not exists promotions_site_idx on promotions(site_id) where active;
