-- ============================================================
-- Issue #10 · 002 报价规则的演示数据（虚构）
-- ------------------------------------------------------------
-- 包装费按门店不同，优惠同时存在「门店级」和「校区级」两种，
-- 这样报价里「取减免最大的一条」这条规则才有东西可验：
--   湘里小炒：买 1 份小炒黄牛肉（¥26）→ 只有校区券满 25 减 3 达标 → 减 ¥3
--             买 2 份（¥52）→ 门店券满 30 减 5 与校区券同时达标 → 取减 ¥5
-- ============================================================

update shops set packing_fee_cents = 200 where id = 'xh-xiang';
update shops set packing_fee_cents = 100 where id = 'xh-mai';
update shops set packing_fee_cents = 100 where id = 'xh-nai';
update shops set packing_fee_cents = 300 where id = 'xh-chuan';
update shops set packing_fee_cents = 100 where id = 'xh-zhou';
update shops set packing_fee_cents = 200 where id = 'yg-mixian';
update shops set packing_fee_cents = 100 where id = 'yg-jian';
update shops set packing_fee_cents = 100 where id = 'yg-kafei';

delete from promotions;

insert into promotions (id, shop_id, site_id, name, kind, threshold_cents, off_cents, active) values
  ('p-xiang-30-5',  'xh-xiang', null, '湘里小炒 满 30 减 5', 'threshold_off', 3000, 500, true),
  ('p-xh-2500-3',   null,       'xh', '星湖校区 满 25 减 3', 'threshold_off', 2500, 300, true),
  ('p-yg-jian-15-2','yg-jian',  null, '煎饼铺 满 15 减 2',   'threshold_off', 1500, 200, true),
  ('p-yg-2500-3',   null,       'yg', '云谷校区 满 25 减 3', 'threshold_off', 2500, 300, true),
  -- 一条永不适用的规则：门槛高且已停用，用来验证 active 过滤
  ('p-old-9999',    'xh-xiang', null, '旧活动（已停用）',   'threshold_off', 9900, 100, false);
