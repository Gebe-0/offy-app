alter table users
  add column if not exists is_disabled boolean not null default false,
  add column if not exists disabled_at timestamptz;
