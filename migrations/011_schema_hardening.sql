-- 011_schema_hardening.sql
alter table users
  add column if not exists last_client_version text;

-- Preserve financial records in subscription_payments when a user account is deleted
alter table subscription_payments
  alter column user_id drop not null;

alter table subscription_payments
  drop constraint if exists subscription_payments_user_id_fkey;

alter table subscription_payments
  add constraint subscription_payments_user_id_fkey
  foreign key (user_id) references users(id) on delete set null;

-- Missing high-frequency indexes
create index if not exists idx_users_lower_email
  on users (lower(email));

create index if not exists idx_playlist_items_track_id
  on playlist_items (track_id);
