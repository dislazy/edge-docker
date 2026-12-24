-- EdgeOne PG: 镜像同步历史表
-- 在 EdgeOne PG 控制台的 SQL 编辑器执行（幂等，可重复执行）

create table if not exists public.docker_sync_history (
  id bigserial primary key,
  key text not null unique,
  source text not null,
  target_name text not null,
  region text not null default 'shanghai',
  namespace text not null default 'mirco_service',
  platform text not null default 'linux/amd64',
  sync_status text not null default '',
  sync_message text not null default '',
  synced_at timestamptz,
  updated_at timestamptz not null default now()
);

-- 兼容已有表：幂等新增同步结果字段
alter table public.docker_sync_history add column if not exists sync_status text not null default '';
alter table public.docker_sync_history add column if not exists sync_message text not null default '';
alter table public.docker_sync_history add column if not exists synced_at timestamptz;

create unique index if not exists docker_sync_history_key_uidx
  on public.docker_sync_history (key);

create index if not exists docker_sync_history_updated_at_idx
  on public.docker_sync_history (updated_at desc);

-- 初始历史数据（来源：blob 导出，共 36 条）
insert into public.docker_sync_history
  (key, source, target_name, region, namespace, platform, updated_at)
values
  ('nginx', 'nginx:stable-alpine', 'nginx:stable-alpine', 'shanghai', 'mirco_service', 'linux/amd64', '2026-12-08T10:19:14.841Z'),
  ('nvcr.io/nvidia/l4t-jetpack', 'nvcr.io/nvidia/l4t-jetpack:r36.4.0', 'nvidia-l4t-jetpack:r36.4.0', 'shanghai', 'mirco_service', 'linux/amd64', '2026-12-03T10:08:10.116Z'),
  ('ghcr.io/dislazy/uptime-kuma-go', 'ghcr.io/dislazy/uptime-kuma-go:3.1.1', 'uptime-kuma-go:3.1.1', 'shanghai', 'mirco_service', 'linux/amd64', '2026-11-21T14:51:38.748Z'),
  ('louislam/uptime-kuma', 'louislam/uptime-kuma:2.5.12', 'uptime-kuma:2.5.12', 'shanghai', 'mirco_service', 'linux/amd64', '2026-11-19T13:03:12.949Z'),
  ('gotify/server', 'gotify/server:3.1.1', 'gotify-server:3.1.1', 'shanghai', 'mirco_service', 'linux/amd64', '2026-11-16T02:19:44.068Z'),
  ('ghcr.io/mhsanaei/3x-ui', 'ghcr.io/mhsanaei/3x-ui:v3.11.0', '3x-ui:v3.11.0', 'shanghai', 'mirco_service', 'linux/amd64', '2026-10-31T07:16:35.795Z'),
  ('henrygd/beszel-agent', 'henrygd/beszel-agent:0.21.1', 'beszel-agent:0.21.1', 'shanghai', 'mirco_service', 'linux/amd64', '2026-10-31T07:07:52.822Z'),
  ('henrygd/beszel', 'henrygd/beszel:0.21.1', 'beszel:0.21.1', 'shanghai', 'mirco_service', 'linux/amd64', '2026-10-31T07:06:57.417Z'),
  ('headscale/headscale', 'headscale/headscale:v0.29.7', 'headscale:v0.29.7', 'shanghai', 'mirco_service', 'linux/amd64', '2026-10-31T07:05:22.263Z'),
  ('mattermost/mattermost-team-edition', 'mattermost/mattermost-team-edition:release-12.1', 'mattermost-team-edition:release-12.1', 'shanghai', 'mirco_service', 'linux/amd64', '2026-10-31T06:38:20.895Z'),
  ('monica', 'monica:4.1.2-fpm', 'monica:4.1.2-fpm', 'shanghai', 'mirco_service', 'linux/amd64', '2026-10-22T13:28:57.673Z'),
  ('kodcloud/kodbox', 'kodcloud/kodbox:1.70.03', 'kodbox:1.70.03', 'shanghai', 'mirco_service', 'linux/amd64', '2026-10-22T12:25:05.666Z'),
  ('golang', 'golang:1.27.2', 'golang:1.27.2', 'shanghai', 'mirco_service', 'linux/amd64', '2026-10-18T04:58:30.327Z'),
  ('vaultwarden/server', 'vaultwarden/server:1.37.4', 'bitwarden:1.37.4', 'shanghai', 'mirco_service', 'linux/amd64', '2026-10-12T07:59:45.172Z'),
  ('authelia/authelia', 'authelia/authelia:4.39.27', 'authelia:4.39.27', 'shanghai', 'mirco_service', 'linux/amd64', '2026-09-16T09:10:22.230Z'),
  ('node', 'node:20-alpine', 'node:20-alpine', 'shanghai', 'mirco_service', 'linux/amd64', '2026-07-24T13:27:46.387Z'),
  ('redis', 'redis:8.6', 'redis:8.6', 'shanghai', 'mirco_service', 'linux/amd64', '2026-07-14T08:33:22.351Z'),
  ('ssliunian/derper', 'ssliunian/derper:v1.98.5', 'derper:v1.98.5', 'shanghai', 'mirco_service', 'linux/amd64', '2026-06-26T10:34:52.000Z'),
  ('ssliunian/openvpn', 'ssliunian/openvpn:latest', 'openvpn:latest', 'shanghai', 'mirco_service', 'linux/amd64', '2026-06-26T07:47:47.000Z'),
  ('ghcr.io/home-assistant/home-assistant', 'ghcr.io/home-assistant/home-assistant:stable', 'home-assistant:stable', 'shanghai', 'mirco_service', 'linux/amd64', '2026-06-24T10:39:45.000Z'),
  ('codercom/code-server', 'codercom/code-server:4.121.0-39', 'code-server:4.121.0-39', 'shanghai', 'mirco_service', 'linux/amd64', '2026-05-25T06:23:07.000Z'),
  ('nikolaik/python-nodejs', 'nikolaik/python-nodejs:python3.11-nodejs20', 'python-nodejs:python3.11-nodejs20', 'shanghai', 'mirco_service', 'linux/amd64', '2026-04-27T07:20:06.000Z'),
  ('zhulinsen/daily_stock_analysis', 'zhulinsen/daily_stock_analysis:latest', 'daily_stock_analysis:latest', 'shanghai', 'mirco_service', 'linux/amd64', '2026-04-23T14:57:38.000Z'),
  ('openilink/openilink-hub', 'openilink/openilink-hub:0.1.31', 'openilink-hub:0.1.31', 'shanghai', 'mirco_service', 'linux/amd64', '2026-04-13T05:50:13.000Z'),
  ('ghcr.io/mtvpls/moontvplus', 'ghcr.io/mtvpls/moontvplus:latest', 'moontvplus:latest', 'shanghai', 'mirco_service', 'linux/amd64', '2026-03-17T03:59:39.000Z'),
  ('alpine/openclaw', 'alpine/openclaw:2026.3.12', 'openclaw:2026.3.12', 'shanghai', 'mirco_service', 'linux/amd64', '2026-03-13T07:09:27.000Z'),
  ('calciumion/new-api', 'calciumion/new-api:v0.10.9', 'new-api:v0.10.9', 'shanghai', 'mirco_service', 'linux/amd64', '2026-02-24T03:26:26.000Z'),
  ('stirlingtools/stirling-pdf', 'stirlingtools/stirling-pdf:2.5.3-ultra-lite', 'stirling-pdf:2.5.3-ultra-lite', 'shanghai', 'mirco_service', 'linux/amd64', '2026-02-24T03:17:40.000Z'),
  ('su3817807/ctyun', 'su3817807/ctyun:latest', 'ctyun:latest', 'shanghai', 'mirco_service', 'linux/amd64', '2026-01-01T01:08:03.000Z'),
  ('hezhizheng/go-wxpush', 'hezhizheng/go-wxpush:v3', 'go-wxpush:v3', 'shanghai', 'mirco_service', 'linux/amd64', '2025-12-31T10:36:03.000Z'),
  ('ghcr.io/hkuds/lightrag', 'ghcr.io/hkuds/lightrag:latest', 'lightrag:latest', 'shanghai', 'mirco_service', 'linux/amd64', '2025-12-16T03:27:16.000Z'),
  ('infiniflow/ragflow', 'infiniflow/ragflow:v0.21.1', 'ragflow:v0.21.1', 'shanghai', 'mirco_service', 'linux/amd64', '2025-12-15T02:45:27.000Z'),
  ('idootop/migpt-next', 'idootop/migpt-next:latest', 'migpt-next:latest', 'shanghai', 'mirco_service', 'linux/amd64', '2025-12-12T09:41:12.000Z'),
  ('vllm/vllm-openai', 'vllm/vllm-openai:latest', 'vllm-openai:latest', 'shanghai', 'mirco_service', 'linux/amd64', '2025-12-09T09:25:36.000Z'),
  ('nvidia/cuda', 'nvidia/cuda:12.4.1-cudnn-runtime-ubuntu22.04', 'cuda:12.4.1-cudnn-runtime-ubuntu22.04', 'shanghai', 'mirco_service', 'linux/amd64', '2025-12-02T09:29:17.000Z'),
  ('lobehub/lobehub', 'lobehub/lobehub:2.0.0-next.144', 'lobehub:2.0.0-next.144', 'shanghai', 'mirco_service', 'linux/amd64', '2025-12-02T06:46:37.000Z')
on conflict (key) do update set
  source = excluded.source,
  target_name = excluded.target_name,
  region = excluded.region,
  namespace = excluded.namespace,
  updated_at = excluded.updated_at;
