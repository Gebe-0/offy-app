-- 009_subscriptions_and_keys.sql
-- Sistema de assinaturas, planos editáveis, keys com hash SHA-256, pagamentos Mercado Pago e auditoria admin.

alter table users
  add column if not exists role text not null default 'user',
  add column if not exists subscription_expires_at timestamptz,
  add column if not exists subscription_lifetime boolean not null default false;

create table if not exists subscription_plans (
  code text primary key,
  label text not null,
  duration_days integer not null check (duration_days > 0),
  price_cents integer not null check (price_cents > 0),
  checkout_enabled boolean not null default true,
  sort_order integer not null default 0,
  updated_at timestamptz not null default now()
);

insert into subscription_plans (code, label, duration_days, price_cents, checkout_enabled, sort_order) values
  ('daily', 'Diária (1 dia)', 1, 290, false, 1),
  ('weekly', 'Semanal (7 dias)', 7, 590, false, 2),
  ('monthly', 'Mensal (30 dias)', 30, 1090, true, 3),
  ('quarterly', 'Trimestral (90 dias)', 90, 2990, true, 4),
  ('yearly', 'Anual (365 dias)', 365, 11990, true, 5)
on conflict (code) do nothing;

create table if not exists subscription_keys (
  id uuid primary key default gen_random_uuid(),
  code_hash text not null unique,
  code_prefix text not null,
  plan_code text not null references subscription_plans(code),
  duration_days integer not null check (duration_days > 0),
  note text,
  status text not null default 'active' check (status in ('active', 'redeemed', 'revoked')),
  created_by uuid references users(id) on delete set null,
  redeemed_by uuid references users(id) on delete set null,
  redeemed_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists idx_subscription_keys_status on subscription_keys(status, created_at desc);

create table if not exists subscription_payments (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  plan_code text not null references subscription_plans(code),
  provider text not null default 'mercadopago',
  provider_payment_id text not null unique,
  amount_cents integer not null,
  status text not null,
  created_at timestamptz not null default now()
);

create index if not exists idx_subscription_payments_user on subscription_payments(user_id, created_at desc);

create table if not exists admin_audit_logs (
  id uuid primary key default gen_random_uuid(),
  admin_user_id uuid references users(id) on delete set null,
  action text not null,
  target text,
  metadata jsonb not null default '{}'::jsonb,
  ip text,
  created_at timestamptz not null default now()
);

-- Promover conta principal do dono para admin + vitalício
update users
set role = 'admin', subscription_lifetime = true
where id = '3c0b43f0-3fd0-4f4e-b04d-7eb7b5997ed2'
   or lower(email) = 'gabrielbw95@gmail.com';
