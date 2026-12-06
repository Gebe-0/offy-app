-- 012: Performance indexes, FK indexes, and bidirectional friend uniqueness

-- 1. GIN index for artist-based queries on tracks (/v1/me/wave, hidden artist filtering)
create index if not exists idx_tracks_artists_gin
  on tracks using gin (artists jsonb_path_ops);

-- 2. Missing FK indexes (prevent full table scans on DELETE FROM users & hot paths)
create index if not exists idx_subscription_keys_redeemed_by
  on subscription_keys (redeemed_by)
  where redeemed_by is not null;

create index if not exists idx_subscription_keys_created_by
  on subscription_keys (created_by)
  where created_by is not null;

create index if not exists idx_user_notifications_actor
  on user_notifications (actor_user_id)
  where actor_user_id is not null;

create index if not exists idx_oauth_login_attempts_user
  on oauth_login_attempts (user_id)
  where user_id is not null;

create index if not exists idx_admin_audit_logs_admin
  on admin_audit_logs (admin_user_id)
  where admin_user_id is not null;

create index if not exists idx_admin_audit_logs_created_at
  on admin_audit_logs (created_at desc);

-- 3. Hot-path query indexes
create index if not exists idx_refresh_tokens_active
  on refresh_tokens (user_id, created_at desc)
  where revoked_at is null;

create index if not exists idx_collections_kind_item
  on collections (kind, item_id);

create index if not exists idx_collections_user_kind_saved
  on collections (user_id, kind, saved_at desc);

create index if not exists idx_playlists_public_updated
  on playlists (updated_at desc)
  where is_public = true;

-- 4. Deduplicate any existing reversed friend_requests pairs prioritizing accepted > pending > newest
delete from friend_requests
where id in (
  select id from (
    select
      id,
      row_number() over (
        partition by least(requester_id, recipient_id), greatest(requester_id, recipient_id)
        order by (status = 'accepted') desc, (status = 'pending') desc, updated_at desc, id asc
      ) as rn
    from friend_requests
  ) ranked
  where rn > 1
);

create unique index if not exists uq_friend_requests_pair
  on friend_requests (least(requester_id, recipient_id), greatest(requester_id, recipient_id));
