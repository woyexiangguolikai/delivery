-- ============================================================
-- Issue #26 · 006 薪酬基础数据（全部虚构）
-- ------------------------------------------------------------
-- 单价：一段 2 元、二段 3 元、直送 4 元、全职月薪 4,500 元。
-- 生效日 2026-01-01，之后的验收只按这一版算；版本化本身在测试里单独验。
--
-- 站长：东门站、南门站、云谷站各一位，只能看/登记自己站点的人。
-- 第二位兼职骑手（小林）：直送单价需要一名兼职来体现 —— 全职只按月薪，
-- 不产生计件；用同一位兼职会让「5 元」那组数据的期间被直送污染。
-- ============================================================

delete from payroll_payouts;
delete from manager_sessions;
delete from station_managers;
delete from pay_rates;

insert into pay_rates (id, kind, amount_cents, effective_from, note) values
  ('rate-direct-2026', 'direct',  400, '2026-01-01', '直送 4 元/单'),
  ('rate-seg1-2026',   'seg1',    200, '2026-01-01', '一段 2 元/段'),
  ('rate-seg2-2026',   'seg2',    300, '2026-01-01', '二段 3 元/段'),
  ('rate-monthly-2026','monthly', 450000, '2026-01-01', '全职月薪 4,500 元');

-- 东门站配两位经办人：并发登记同一骑手的账要能验「两人同时登记余额仍准确」
insert into station_managers (id, name, station_id) values
  ('mgr-z1',  '东门站站长·何姐', 'xh-z1'),
  ('mgr-z1b', '东门站副站长·老郭', 'xh-z1'),
  ('mgr-z2',  '南门站站长·老吴', 'xh-z2'),
  ('mgr-yg',  '云谷站站长·阿良', 'yg-z1');

-- 第二名兼职骑手：直送那一笔由他来完成，兼职 A 的期间才只有一段/二段各一次
insert into riders (id, name, employment, station_id, active) values
  ('rider-e', '小林', 'part_time', 'xh-z1', true)
on conflict (id) do nothing;
