-- ============================================================
-- Issue #21 · 004 本地测试商家员工（虚构）
-- ------------------------------------------------------------
-- 门店由服务端会话推出：merchant_sessions → merchant_staff → shop_id。
-- 客户端只说「我是哪个员工」，说不了「我是哪家店」——
-- 员工与门店的对应关系只存在于这张表里。
--
-- 故意让两家店各有员工：
--   xh-xiang（湘里小炒）两名员工，用于「两名本店员工同时接同一单」；
--   xh-mai（麦香面馆）一名员工，用于「另一家商户看不到、也动不了这家店的单」。
-- ============================================================

delete from merchant_sessions;
delete from merchant_staff;

insert into merchant_staff (id, shop_id, name, role) values
  ('staff-xiang-1', 'xh-xiang', '周师傅', 'owner'),
  ('staff-xiang-2', 'xh-xiang', '李姐',   'staff'),
  ('staff-mai-1',   'xh-mai',   '王师傅', 'owner');
