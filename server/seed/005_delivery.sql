-- ============================================================
-- Issue #24 · 005 本地测试站点与骑手（虚构）
-- ------------------------------------------------------------
-- 站点属于校区，骑手属于站点：跨站 / 跨校的授权判断都靠这两层关系。
--   xh-z1 星湖·东门站   rider-a（兼职）、rider-b（全职）
--   xh-z2 星湖·南门站   rider-c（全职）        ← 同校跨站，用来验「不能抢二段」
--   yg-z1 云谷·中心站   rider-d（全职）        ← 跨校，用来验「不能抢一段」
-- 兼职与全职都能承担任一段，差别只在薪酬口径。
--
-- hired_on / left_on 决定月薪算在哪几个月：整月在职才出账，
-- 入职前与离职后的整月不出账；月中折算规则未定，只标注、不改钱。
-- 演示数据从 2026-01-01 开始，所以默认入职日就是这一天；演示数据里没人离职。
-- ============================================================

delete from rider_sessions;
delete from delivery_events;
delete from delivery_tasks;
delete from riders;
delete from stations;

insert into stations (id, site_id, name, sort) values
  ('xh-z1', 'xh', '星湖·东门站', 1),
  ('xh-z2', 'xh', '星湖·南门站', 2),
  ('yg-z1', 'yg', '云谷·中心站', 1);

-- 站点负责的楼栋：日终对账靠这条关系把订单归到站（#34）。
-- 同一个校区内不重叠，也不留空 —— 留空的楼栋会出现在「未归属站点」里。
insert into station_buildings (station_id, building_id, site_id) values
  ('xh-z1', 'xh-b7',  'xh'),
  ('xh-z1', 'xh-b3',  'xh'),
  ('xh-z2', 'xh-b11', 'xh'),
  ('yg-z1', 'yg-b7',  'yg'),
  ('yg-z1', 'yg-b2',  'yg'),
  ('yg-z1', 'yg-b9',  'yg');

insert into riders (id, name, employment, station_id, active, hired_on, left_on) values
  ('rider-a', '阿青', 'part_time', 'xh-z1', true, '2026-01-01', null),
  ('rider-b', '老周', 'full_time', 'xh-z1', true, '2026-01-01', null),
  ('rider-c', '小陈', 'full_time', 'xh-z2', true, '2026-01-01', null),
  ('rider-d', '阿海', 'full_time', 'yg-z1', true, '2026-01-01', null);
