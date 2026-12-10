-- ============================================================
-- Issue #34 · 014 站长日终收退款对账
-- ------------------------------------------------------------
-- 这张表只解决两个「归日/归属」问题，不碰资金流程本身。
--
-- 一、订单归属哪个站
--   现有模型里订单只记 building_id，站点只记属于哪个校区，两者之间没有关系，
--   而拒单退款的订单根本没有配送任务（delivery_tasks.station_id 为空）。
--   所以补一张「站点负责哪些楼栋」：订单 → 楼栋 → 站点。
--   复合外键把「站点只能覆盖本校区的楼栋」交给数据库保证，不靠脚本自觉。
--
-- 二、资金动作什么时候成功
--   收款流水只在成功时写入，created_at 就是成功时刻；
--   退款不一样：refunds.created_at 是**申请**时间，updated_at 是最近一次触碰
--   （查渠道、改证据标记都会刷新），两者都不是「退款确认成功」的时刻。
--   对账必须按成功时刻归日，所以单独加 succeeded_at：
--     · 成功时写入（同一事务），此后不再变；
--     · 历史数据没有这个值的，一律留空 —— 对账里列为「待核对」，
--       不拿 created_at / updated_at 猜一个日期出来。
--
-- 为什么 payment_transactions 可以回填：这张表的语义就是「有效成功流水」，
-- 行只在成功那一刻插入，created_at 即成功时刻，回填不是猜测。
-- ============================================================

-- ---------------- 一、站点负责的楼栋 ----------------

-- 复合外键需要被引用侧有唯一索引；id 已是主键，这里补 (id, site_id) 形态
create unique index if not exists stations_id_site_uniq on stations(id, site_id);
create unique index if not exists buildings_id_site_uniq on buildings(id, site_id);

create table if not exists station_buildings (
  station_id  text not null,
  building_id text not null,
  site_id     text not null,
  primary key (station_id, building_id),
  -- 站点与楼栋必须同属一个校区：跨校区写不进来
  constraint station_buildings_station_fk
    foreign key (station_id, site_id) references stations(id, site_id) on delete cascade,
  constraint station_buildings_building_fk
    foreign key (building_id, site_id) references buildings(id, site_id) on delete cascade
);

create index if not exists station_buildings_building_idx on station_buildings(building_id);

-- ---------------- 二、资金动作的成功时刻 ----------------

alter table payment_transactions add column if not exists succeeded_at timestamptz;
alter table refunds              add column if not exists succeeded_at timestamptz;
alter table after_sales_refunds  add column if not exists succeeded_at timestamptz;

update payment_transactions set succeeded_at = created_at where succeeded_at is null;

create index if not exists payment_transactions_succeeded_idx
  on payment_transactions(succeeded_at);
create index if not exists refunds_succeeded_idx
  on refunds(succeeded_at);
create index if not exists after_sales_refunds_succeeded_idx
  on after_sales_refunds(succeeded_at);
