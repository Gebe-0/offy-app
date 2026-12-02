begin;

alter table users
  add column if not exists profile_name_font text,
  add column if not exists telegram_handle text,
  add column if not exists profile_layout jsonb,
  add column if not exists profile_revision integer not null default 1,
  add column if not exists has_password boolean,
  add column if not exists password_changed_at timestamptz;

alter table users alter column has_password set default true;
alter table oauth_login_attempts add column if not exists requested_email text;
alter table playlists add column if not exists source_playlist_id uuid;

-- Invalidate attempts created before provider email was immutable.
update oauth_login_attempts set status = 'failed', reason = 'expired'
where status in ('pending', 'ready');

commit;
