-- EdgeOne PG: 登录用户表（数据仍共用，仅多账号登录）
-- 在 EdgeOne PG 控制台的 SQL 编辑器执行（幂等，可重复执行）

create table if not exists public.docker_users (
  id bigserial primary key,
  username text not null unique,
  password_hash text not null,
  failed_attempts integer not null default 0,
  locked_until timestamptz,
  created_at timestamptz not null default now()
);

-- 兼容已有表：幂等新增登录保护字段
alter table public.docker_users add column if not exists failed_attempts integer not null default 0;
alter table public.docker_users add column if not exists locked_until timestamptz;
