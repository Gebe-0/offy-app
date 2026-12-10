# Storage

Where OFFY stores data on your device, what each "Clear cache" category deletes, and where
new features should store state.

See also: [README](../README.md) · [Privacy](./PRIVACY.md) · [Design](./DESIGN.md)

All paths below live under Electron's `userData` directory:

| OS      | Packaged `userData`                  | Development `userData`                       |
| :------ | :----------------------------------- | :------------------------------------------- |
| Linux   | `~/.config/OFFY`                     | `~/.config/@offy/client`                     |
| Windows | `%APPDATA%\OFFY`                     | `%APPDATA%\@offy\client`                     |
| macOS   | `~/Library/Application Support/OFFY` | `~/Library/Application Support/@offy/client` |

> [!NOTE]
> Internal storage identifiers retain the legacy `liner` prefix (`liner_db_v1`,
> `liner-local://`, `liner_*` `localStorage` keys) for backward compatibility so existing
> users do not lose cached data or preferences across updates.

## Disk Audio Cache: `userData/audio-cache/`

Managed by `electron/audio-cache/store.ts` and served via `liner-local://cached-audio/<trackId>`.

- Stores downloaded temporary audio files (`<sha1-20>.<ext>`) alongside an atomic
  `index.json`.
- Default limit: **3 GB** (`liner_audio_cache_limit_bytes`, minimum 250 MB, configurable in
  Settings → Cache & Storage). Exceeding the limit evicts least-recently-played files down
  to 90% of the cap.
- Moving temporary audio blobs out of IndexedDB into `userData/audio-cache/` prevents
  LevelDB compaction bloat and avoids touching Chromium's internal storage directories.

## IndexedDB: `liner_db_v1`

Managed by `src/shared/storage/linerDb.ts` (schema version 4). Each store sits behind a
bounded in-memory map:

| Store     | Key       | Holds                                                                                          | Memory cap (records) |
| :-------- | :-------- | :--------------------------------------------------------------------------------------------- | :------------------: |
| `audio`   | `trackId` | Legacy/web fallback audio blobs (Desktop Electron writes new blobs to `userData/audio-cache/`) |          3           |
| `tracks`  | `id`      | Track metadata stored alongside cached audio                                                   |         500          |
| `lyrics`  | `trackId` | Cached lyrics candidates and provider options                                                  |         100          |
| `artists` | `id`      | Cached artist detail payloads                                                                  |         100          |

## Files Managed by the Electron Main Process

| Path                                                 | Holds                                                                                                      | Code                               |
| :--------------------------------------------------- | :--------------------------------------------------------------------------------------------------------- | :--------------------------------- |
| `audio-cache/index.json`, `audio-cache/<hash>.<ext>` | Temporary 3 GB LRU audio cache                                                                             | `electron/audio-cache/store.ts`    |
| `auth/session.json`                                  | OFFY auth tokens, encrypted via OS keychain (`safeStorage`; never written if no real keyring is available) | `electron/auth-session-store.ts`   |
| `auth/youtube-session.json`                          | YouTube account tokens (same keychain rule)                                                                | `electron/auth-session-ipc.ts`     |
| `auth/spotify-session.json`                          | Spotify import session metadata (same keychain rule)                                                       | `electron/spotify-ipc.ts`          |
| `local-tracks/library.json`                          | Index of user-imported local audio files                                                                   | `electron/local-tracks/library.ts` |
| `local-tracks/audio/<hash>.<ext>`                    | Copies of imported local audio files                                                                       | `electron/local-tracks/library.ts` |
| `local-tracks/covers/<hash>.<ext>`                   | Embedded artwork extracted from local files                                                                | `electron/local-tracks/library.ts` |
| `saved-tracks/library.json`                          | Index of offline-saved liked/shared tracks (default 5 GB cap)                                              | `electron/saved-tracks/library.ts` |
| `saved-tracks/audio/<hash>.<ext>`                    | Offline-saved audio files                                                                                  | `electron/saved-tracks/library.ts` |
| `saved-tracks/covers/<hash>.<ext>`                   | Offline-saved cover artwork                                                                                | `electron/saved-tracks/library.ts` |
| `saved-tracks/lyrics/<hash>.json`                    | Offline-saved lyrics payloads                                                                              | `electron/saved-tracks/library.ts` |
| `window-bounds.json`                                 | Main window position, size, and remember-bounds preference                                                 | `electron/main.ts`                 |
| `overlay-settings.json`                              | Floating overlay position and settings                                                                     | `electron/overlay.ts`              |
| `gpu-safe-mode.flag`                                 | Crash sentinel disabling aggressive GPU flags after a renderer/GPU crash                                   | `electron/main.ts`                 |
| `Partitions/persist:spotify/`                        | Isolated Chromium partition for Spotify sign-in                                                            | `electron/spotify-ipc.ts`          |

Custom protocol `liner-local://` (`electron/local-tracks/protocol.ts`) serves five hosts:
`audio`, `cover`, `saved-audio`, `saved-cover`, and `cached-audio` (with HTTP Range support).

## `localStorage` & `sessionStorage`

Settings and small persisted state:

| Key                                                                                                                                  | Holds                                                                                         |
| :----------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------- |
| `liner_player_session_v2`, `liner_player_resume_v1`                                                                                  | Repeat, shuffle, volume, player preferences, and resume queue/position                        |
| `liner_lyrics_session_v1`                                                                                                            | Current lyrics track ID and per-track sync offsets (`{ currentLyricsTrackId, trackOffsets }`) |
| `liner_accent_v1`, `theme`                                                                                                           | Accent color preference and light/dark theme                                                  |
| `liner_shortcuts_settings_v1`                                                                                                        | Custom keyboard shortcuts                                                                     |
| `liner_overlay_settings_v1`                                                                                                          | Floating overlay settings                                                                     |
| `liner_discord_settings_v1`                                                                                                          | Discord Rich Presence preferences                                                             |
| `liner_youtube_preferences`, `liner_youtube_page_id`                                                                                 | YouTube playback preferences and selected brand channel                                       |
| `liner_audio_cache_limit_bytes`                                                                                                      | Temporary audio cache cap in bytes                                                            |
| `liner_save_liked_enabled`, `liner_saved_limit_bytes`, `liner_saved_sync_v1`, `liner_saved_claims_v1`, `liner_saved_sign_out_choice` | Offline saved-tracks sync state and preferences                                               |
| `liner_search_history`                                                                                                               | Recent searches                                                                               |
| `liner_locale`                                                                                                                       | Selected UI language                                                                          |
| `liner_lyrics_*`, `liner:artist:*`, `liner:search:*`, `liner:query:*`, `liner:cover:*`                                               | Small caches                                                                                  |
| `liner_cached_storage_analytics` (`sessionStorage`)                                                                                  | Cached storage breakdown for the current window session                                       |

Legacy keys `liner_auth_session` and `liner_youtube_tv_session` are migrated into the
encrypted main-process files on launch and removed from `localStorage`.

## Other Chromium Storage

- **CacheStorage (`liner-covers-v2`) & Service Worker (`cover-sw.js`)**: Cached cover artwork.
- **HTTP Cache (`Cache`) & V8 `Code Cache`**: Managed exclusively through Electron's
  `session.defaultSession` APIs (never unlinked directly on disk while Chromium is running).
- **In-memory caches**: `queryCache` (album/playlist pages, stale after 5 min, evicted after
  30 min) and `screenCache`.

## What "Clear Cache" Removes

Implemented in `clearStorageCategories` (`src/shared/utils/cacheManager.ts`) and
`electron/storage-ipc.ts`:

| Category                          | Removes                                                                                                                                |
| :-------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------- |
| **Audio (`audio`)**               | `userData/audio-cache/`, legacy IndexedDB `audio` and `tracks` stores, and Chromium HTTP cache                                         |
| **Covers (`covers`)**             | Cover registry, CacheStorage (`liner-covers-v2`), `liner:cover:*` keys, Service Worker cache, and HTTP cache                           |
| **Lyrics (`lyrics`)**             | In-memory `lyricsCache`, IndexedDB `lyrics` store, and `liner_lyrics_*` keys                                                           |
| **Metadata (`metadata`)**         | IndexedDB `artists` store, `queryCache`, `screenCache`, search history, and `liner:artist:*` / `liner:search:*` / `liner:query:*` keys |
| **All cache categories together** | All of the above plus drops IndexedDB cleanly via `session.defaultSession.clearStorageData({ storages: ["indexdb"] })`                 |
| **Local files (`local`)**         | Removes all imported files from `userData/local-tracks/` (only when explicitly selected)                                               |
| **Liked offline (`liked`)**       | Removes downloaded offline files for liked tracks from `userData/saved-tracks/` without unliking tracks on your account                |
| **Shared offline (`shared`)**     | Removes shared offline files from `userData/saved-tracks/` without modifying playlists                                                 |

Never removed by cache clears: auth sessions (`auth/*`), `liner_locale`, `theme`,
`liner_accent_v1`, shortcuts/overlay/Discord settings, and V8 `Code Cache`.

## Where to Put New Data

- **Large ephemeral blobs (re-downloadable)**: Main-process folder under `userData` with an
  LRU cap (like `userData/audio-cache/`), served via `liner-local://`.
- **Structured caches**: IndexedDB (`liner_db_v1`) or CacheStorage, wired into a
  `clearStorageCategories` bucket.
- **Settings**: Zustand `persist` store with a versioned key (`liner_<name>_v1` or
  `offy_<name>_v1`) and a migration function when schema changes.
- **Secrets (tokens, sessions)**: Main process encrypted via `safeStorage` (never
  `localStorage`, never plaintext fallback).
- **Irreplaceable user data**: Main-process files under `userData` (e.g. `local-tracks/`).
