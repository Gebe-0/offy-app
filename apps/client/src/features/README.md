# `src/features/` — Product Features

Business domains organized by vertical slice (`ui/`, `store/`, `lib/`, `hooks/`):

- `auth/` — Login, registration (email allowlist in `emailDomain.ts`), OAuth callbacks, session lifecycle.
- `player/` — Web Audio playback engine, 10-band EQ, crossfade/prebuffer, queue, playback state sync.
- `lyrics/` — Syllable/line synced lyrics resolution, Canvas 2D renderer, and local lyrics cache policy.
- `library/`, `collection/`, `local-tracks/`, `saved-tracks/` — Liked songs, playlists, imported local files, and offline disk downloads.
- `jam/` — Real-time collaborative listening sessions (SSE + 4s polling fallback, local-track guard).
- `search/`, `home/`, `artist/`, `album/`, `covers/` — Discovery, catalog browsing, artist resolver, and WebP-aware cover rendering (`CoverImage`).
- `settings/`, `billing/`, `connectivity/`, `overlay/`, `navigation/` — Preferences, storage cleanup UI, subscriptions, outage modals, and mini-player controls.

## Layer Rules

- `features` may import from `entities`, `shared`, and `languages`.
- Keep cross-feature imports minimal and go through public `index.ts` entry points.
- Never import from `widgets` or `app` unless explicitly composing the frame shell (`features/navigation/ui/AppFrame.tsx`).
