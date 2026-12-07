-- ============================================================
-- Issue #28 修复 2 · 012 退款证据状态
-- ------------------------------------------------------------
-- 渠道证据不可用（受理台账读不出、记录不完整、对应关系对不上）时，
-- 业务不能假装「没收到」去补发，也不能假装「成功」。
-- 它只能停在处理中，并且需要一个能跨重启留下来的「待核实」标记，
-- 否则经办人刷新页面就看不到任何异常线索。
--
-- evidence_issue 空串 = 证据正常；非空 = 最近一次拿到的证据问题代号：
--   PARSE_FAILED / READ_FAILED:* / SHAPE_INVALID  台账本身读不出来
--   RECORD_MISSING / REF_MISSING / STATUS_UNKNOWN 记录不完整
--   TOKEN_MISMATCH / ORDER_MISMATCH / AMOUNT_MISMATCH / TXN_MISMATCH 对应关系不符
-- ============================================================

alter table refunds add column if not exists evidence_issue text not null default '';
