-- EdgeOne PG: 登录用户表（数据仍共用，仅多账号登录）
-- 在 EdgeOne PG 控制台的 SQL 编辑器执行（幂等，可重复执行）

create table if not exists public.docker_users (
  id bigserial primary key,
  username text not null unique,
  password_hash text not null,
  created_at timestamptz not null default now()
);
