-- ============================================================
-- Issue #36 · 015 学生在商家接单前取消订单
-- ------------------------------------------------------------
-- 这一轮只处理一种订单：学生本人的、已经支付成功、商家还没接单
-- （orders.status = 'pending_acceptance'）。
--
-- 为什么不再加一张取消表：
--   「谁在什么时候把单取消了、从哪个状态取消到哪个状态」本来就有地方放 ——
--   order_events 一行一条，和商家接单/出餐/拒单是同一条台账。
--   订单状态（cancelled）是履约结论，退款状态（refunds.status）是资金结论，
--   两者继续分开存：合并成一个值，就必然出现「已取消但没人知道钱退没退」。
--
-- 因此这里只放宽两处约束，把「学生」这个操作人放进去：
--   order_events.event       增加 'cancelled'
--   order_events.actor_type  增加 'student'
-- 其余结构（refunds.order_no 唯一 = 一单最多一条退款）直接沿用 #28：
--   学生取消产生的全额退款与商家拒单产生的退款是同一种单据，
--   金额同样只取原成功流水，不改写原收款记录。
-- ============================================================

-- 事件类型：接单 / 出餐 / 拒单 / 学生取消
alter table order_events drop constraint if exists order_events_event_check;
alter table order_events add constraint order_events_event_check
  check (event in ('accepted', 'served', 'rejected', 'cancelled'));

-- 操作人类型：商家员工 / 下单学生本人
alter table order_events drop constraint if exists order_events_actor_type_check;
alter table order_events add constraint order_events_actor_type_check
  check (actor_type in ('merchant', 'student'));

-- 学生端按「自己的单 + 时间」翻事件，已有 order_events_order_idx 覆盖；
-- 这里只补一条「按订单看取消事件」的窄索引，取消恢复与对账都会用到。
create index if not exists order_events_cancelled_idx
  on order_events(order_no) where event = 'cancelled';
