-- ============================================================
-- Issue #6 · 001 演示数据（全部为虚构内容，仅供本地验收）
-- ------------------------------------------------------------
-- 两个虚构校区，各自都有一栋「7 号楼」——同名、不同 id、不同门店。
-- 覆盖的验收场景：
--   1. 星湖 7 号楼 → 星湖的三家店；云谷 7 号楼 → 云谷的三家店，互不串号；
--   2. 湘里小炒在 7 号楼「免配送费」，在 11 号楼没有配送关系（不可送）；
--   3. 川味小馆只送 3 号楼，从 7 号楼点进去必须是「不配送到此楼栋」；
--   4. 粥小铺初始为 paused，首页可送店数与店内营业状态要一起变；
--   5. 小炒黄牛肉（xh-xiang-beef）是改价用的固定靶子；
--   6. 辣椒炒肉售罄、珍珠奶茶只剩 3 份，用来验证售罄/库存字段确实下发了。
-- ============================================================

truncate table shop_buildings, dishes, shops, buildings, sites cascade;

-- ---------------- 校区 ----------------
insert into sites (id, name, city, sort) values
  ('xh', '星湖校区', '临港（虚构）', 1),
  ('yg', '云谷校区', '临港（虚构）', 2);

-- ---------------- 楼栋（两校都有 7 号楼） ----------------
insert into buildings (id, site_id, name, short_name, sort) values
  ('xh-b7',  'xh', '7 号楼',  '7 号楼',  7),
  ('xh-b3',  'xh', '3 号楼',  '3 号楼',  3),
  ('xh-b11', 'xh', '11 号楼', '11 号楼', 11),
  ('yg-b7',  'yg', '7 号楼',  '7 号楼',  7),
  ('yg-b2',  'yg', '2 号楼',  '2 号楼',  2),
  ('yg-b9',  'yg', '9 号楼',  '9 号楼',  9);

-- ---------------- 门店 ----------------
insert into shops (id, site_id, name, category, status, min_order_cents, notice) values
  ('xh-xiang', 'xh', '湘里小炒',   '小炒', 'open',   2000, '现炒现做，高峰期约 20 分钟'),
  ('xh-mai',   'xh', '麦香面馆',   '面食', 'open',   1500, ''),
  ('xh-nai',   'xh', '云间奶茶',   '饮品', 'open',   1200, '到店自取可减 2 元'),
  ('xh-chuan', 'xh', '川味小馆',   '小炒', 'open',   2500, '只送 3 号楼'),
  ('xh-zhou',  'xh', '粥小铺',     '粥品', 'paused', 1000, '设备检修，暂停接单'),
  ('yg-mixian','yg', '云谷米线',   '米线', 'open',   1800, ''),
  ('yg-jian',  'yg', '煎饼铺',     '小吃', 'open',    800, ''),
  ('yg-kafei', 'yg', '云谷咖啡',   '饮品', 'open',   1500, '');

-- ---------------- 配送关系（店 × 楼栋） ----------------
-- 湘里小炒：7 号楼免配送费 → 3 号楼 2 元 → 11 号楼不可送（故意留空）
-- 川味小馆：只有 3 号楼一行 → 从 7 号楼点进去必须被拦
insert into shop_buildings (shop_id, building_id, delivery_fee_cents, eta_minutes) values
  ('xh-xiang', 'xh-b7',    0, 15),
  ('xh-xiang', 'xh-b3',  200, 20),
  ('xh-mai',   'xh-b7',  200, 12),
  ('xh-mai',   'xh-b11', 300, 25),
  ('xh-nai',   'xh-b7',  100, 10),
  ('xh-nai',   'xh-b3',  100, 14),
  ('xh-chuan', 'xh-b3',  300, 22),
  ('xh-zhou',  'xh-b7',  100, 18),
  ('yg-mixian','yg-b7',  100, 16),
  ('yg-mixian','yg-b2',  200, 20),
  ('yg-jian',  'yg-b7',    0, 10),
  ('yg-jian',  'yg-b9',  200, 18),
  ('yg-kafei', 'yg-b7',  300, 14);

-- ---------------- 菜品 ----------------
insert into dishes (id, shop_id, name, category, spec, price_cents, sold_out, stock, sort) values
  ('xh-xiang-beef', 'xh-xiang', '小炒黄牛肉', '招牌', '标准份',   2600, false, 20, 1),
  ('xh-xiang-jut',  'xh-xiang', '辣椒炒肉',   '招牌', '标准份',   2200, true,   0, 2),
  ('xh-xiang-rice', 'xh-xiang', '米饭',       '主食', '一碗',      200, false, 99, 3),

  ('xh-mai-niu',    'xh-mai',   '牛肉面',     '汤面', '大碗',     1800, false, 30, 1),
  ('xh-mai-fan',    'xh-mai',   '番茄鸡蛋面', '汤面', '大碗',     1400, false, 30, 2),
  ('xh-mai-add',    'xh-mai',   '加面',       '加料', '一份',      300, false, 50, 3),

  ('xh-nai-zhen',   'xh-nai',   '珍珠奶茶',   '奶茶', '中杯 / 常温', 1300, false, 3, 1),
  ('xh-nai-mei',    'xh-nai',   '杨枝甘露',   '果茶', '中杯 / 冰',   1600, false, 12, 2),

  ('xh-chuan-shui', 'xh-chuan', '水煮肉片',   '招牌', '标准份',   3200, false, 15, 1),
  ('xh-chuan-ma',   'xh-chuan', '麻婆豆腐',   '招牌', '标准份',   1800, false, 15, 2),

  ('xh-zhou-pi',    'xh-zhou',  '皮蛋瘦肉粥', '粥品', '大碗',     1200, false, 20, 1),
  ('xh-zhou-nan',   'xh-zhou',  '南瓜粥',     '粥品', '大碗',      900, false, 20, 2),

  ('yg-mixian-suan','yg-mixian','酸辣米线',   '招牌', '大碗',     1900, false, 25, 1),
  ('yg-mixian-fan', 'yg-mixian','番茄米线',   '招牌', '大碗',     1800, false, 25, 2),

  ('yg-jian-za',    'yg-jian',  '杂粮煎饼',   '招牌', '一套',      900, false, 40, 1),
  ('yg-jian-dan',   'yg-jian',  '加蛋',       '加料', '一个',      200, false, 40, 2),

  ('yg-kafei-mei',  'yg-kafei', '美式咖啡',   '咖啡', '中杯',     1200, false, 30, 1),
  ('yg-kafei-na',   'yg-kafei', '拿铁',       '咖啡', '中杯',     1600, false, 30, 2);
