-- ============================================================
-- Issue #26 修复 1 · 010 骑手任职期间
-- ------------------------------------------------------------
-- 全职月薪原来是「这个月有完成的段才出账」，于是整月在职、一单没跑的人
-- 就凭空少了 4,500 元 —— 月薪不是计件的附属品，是「在职就有」的固定项。
--
-- 判断依据改成任职期间：
--   hired_on  入职日（含当天），默认 2026-01-01（演示数据从这天开始）
--   left_on   离职日（含当天），空 = 仍在职
--
-- 三种月份：
--   covered  整月在职          → 出这一笔月薪
--   partial  月中入职 / 离职    → 折算规则未定，不出账，只在明细里标注
--   outside  入职前 / 离职后    → 不出账
--
-- 月中折算怎么算（按天 / 按 21.75 / 按出勤）是经营政策，代码不替业务方定，
-- 所以这里既不猜也不四舍五入，只把「这个月只覆盖了一部分」这件事标出来。
-- ============================================================

alter table riders add column if not exists hired_on date not null default '2026-01-01';
alter table riders add column if not exists left_on  date;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'riders_employment_dates_chk'
  ) then
    alter table riders
      add constraint riders_employment_dates_chk
      check (left_on is null or left_on >= hired_on);
  end if;
end $$;

create index if not exists riders_hired_idx on riders(hired_on);
