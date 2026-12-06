-- ============================================================
-- Issue #24 · 005 本地测试站点与骑手（虚构）
-- ------------------------------------------------------------
-- 站点属于校区，骑手属于站点：跨站 / 跨校的授权判断都靠这两层关系。
--   xh-z1 星湖·东门站   rider-a（兼职）、rider-b（全职）
--   xh-z2 星湖·南门站   rider-c（全职）        ← 同校跨站，用来验「不能抢二段」
--   yg-z1 云谷·中心站   rider-d（全职）        ← 跨校，用来验「不能抢一段」
-- 兼职与全职都能承担任一段，差别只在薪酬口径（本轮不做薪酬）。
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

insert into riders (id, name, employment, station_id, active) values
  ('rider-a', '阿青', 'part_time', 'xh-z1', true),
  ('rider-b', '老周', 'full_time', 'xh-z1', true),
  ('rider-c', '小陈', 'full_time', 'xh-z2', true),
  ('rider-d', '阿海', 'full_time', 'yg-z1', true);
