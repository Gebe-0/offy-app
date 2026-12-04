-- 010_trial_claims.sql
create table if not exists trial_claims (
  id                   uuid primary key default gen_random_uuid(),
  user_id              uuid unique references users(id) on delete set null,
  hwid_hash            text not null unique,
  email_canonical_hash text not null unique,
  oauth_subject_hash   text unique,
  ip_hash              text,
  ip_prefix_hash       text,
  granted_at           timestamptz not null default now(),
  expires_at           timestamptz not null,
  revoked_at           timestamptz,
  created_at           timestamptz not null default now()
);

create index if not exists idx_trial_claims_granted_at
  on trial_claims (granted_at desc);

create index if not exists idx_trial_claims_active
  on trial_claims (expires_at)
  where revoked_at is null;

create index if not exists idx_trial_claims_ip_recent
  on trial_claims (ip_hash, created_at desc)
  where ip_hash is not null;

create index if not exists idx_trial_claims_prefix_recent
  on trial_claims (ip_prefix_hash, created_at desc)
  where ip_prefix_hash is not null;
