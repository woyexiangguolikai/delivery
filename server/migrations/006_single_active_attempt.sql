-- ============================================================
-- Issue #18 修复 · 006 同一订单只允许一条「确认中」尝试
-- ------------------------------------------------------------
-- 上一版的问题：A 返回 pending（确认中）后，用另一个 clientToken 的 B 再发起，
-- 会新插一条尝试并再扣一次款，库里出现两条不一致的活跃尝试。
--
-- 修法是把「一个订单同时最多一条 processing 尝试」变成数据库约束，
-- 而不是靠应用层先查再插 —— 并发下先查再插一定会有窗口。
-- 部分唯一索引正好表达这个约束：只对 status='processing' 的行生效。
--
-- 同时记两个可观察计数，验收时才数得清「渠道到底被调了几次」：
--   gateway_calls    真正向渠道发起扣款的次数
--   gateway_queries  向渠道查询既有支付结果的次数（不产生新扣款）
--   reused_count     有多少次请求被指回这条正在确认的尝试
-- ============================================================

alter table payment_attempts
  add column if not exists gateway_calls   integer not null default 0,
  add column if not exists gateway_queries integer not null default 0,
  add column if not exists reused_count    integer not null default 0;

create unique index if not exists payment_attempts_one_active_idx
  on payment_attempts (order_no)
  where status = 'processing';
