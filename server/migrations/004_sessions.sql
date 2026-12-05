-- ============================================================
-- Issue #12 修复 · 004 服务端会话
-- ------------------------------------------------------------
-- 上一版把 X-Student-Id 当作身份，等于「客户端说自己是谁就是谁」。
-- 现在身份只来自这张表里的一条会话记录：
--   浏览器拿着 HttpOnly 会话 cookie（dsh_sid），服务端据此查出学生。
--   客户端改 URL、改请求体、改请求头都换不了会话身份 —— 它能拿到的
--   只有自己那一条 cookie。
--
-- 会话只在「显式开启的本机测试模式」下创建（POST /api/session），
-- 默认模式与生产模式没有任何创建入口，所以订单接口永远 401。
-- ============================================================

create table if not exists sessions (
  id           text primary key,
  student_id   text not null references students(id) on delete cascade,
  created_at   timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

create index if not exists sessions_student_idx on sessions(student_id);
