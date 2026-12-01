-- 006_oauth_connections.sql
-- Google & Discord OAuth2 sign-in and account connection tables

create table if not exists user_oauth_connections (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  provider text not null check (provider in ('google', 'discord')),
  provider_user_id text not null,
  email text,
  display_name text,
  avatar_url text,
  created_at timestamptz not null default now(),
  unique (provider, provider_user_id),
  unique (user_id, provider)
);

create index if not exists idx_user_oauth_connections_user_id
  on user_oauth_connections(user_id);

create table if not exists oauth_login_attempts (
  id uuid primary key default gen_random_uuid(),
  provider text not null check (provider in ('google', 'discord')),
  mode text not null default 'sign_in' check (mode in ('sign_in', 'connect')),
  user_id uuid references users(id) on delete cascade,
  secret_hash text,
  status text not null default 'pending' check (
    status in ('pending', 'ready', 'linked', 'failed', 'consumed')
  ),
  provider_user_id text,
  provider_email text,
  provider_email_verified boolean not null default false,
  provider_display_name text,
  provider_avatar_url text,
  reason text,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists idx_oauth_login_attempts_expires_at
  on oauth_login_attempts(expires_at);
