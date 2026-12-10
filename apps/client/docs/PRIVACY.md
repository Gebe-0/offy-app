# Privacy

What the OFFY desktop app sends off your device, to whom, and when. This describes the
code in `apps/client`. What the OFFY server does with the data it receives is outside
the scope of this document.

If you change what the app sends, update this file in the same pull request.

See also: [README](../README.md) · [Storage](./STORAGE.md) · [Security](../SECURITY.md)

## Summary

- **No third-party analytics or automatic crash reporting.** The telemetry client is a
  stub that sends nothing. Error reports are only copied to your clipboard when you click
  "Copy error details".
- **Catalog reads and audio streaming run directly from your device.** Music searches and
  catalog pages go directly to YouTube Music (and SoundCloud for track searches). Radio
  requests ask the OFFY API first and fall back to YouTube/SoundCloud on failure.
- **The OFFY API receives account, sync, lyrics, radio, Jam, and playback events:**
  sign-in, library and playlists, listening history/play events, lyrics lookups, Jam room
  sync, and realtime presence over WebSocket.
- **Hardware device fingerprint (trial anti-abuse):** A salted SHA-256 hash of your OS
  machine ID (`X-Device-Fingerprint`) is sent **only** on authentication, trial, and
  billing/subscription requests (`/v1/auth/*`, `/v1/billing/*`, `/v1/subscriptions*`,
  `/v1/trial*`, `/v1/keys*`) so the server can enforce one 24-hour free trial per device.
- **Your own audio files stay on the device.** File contents, names, and paths are never
  uploaded. Local tracks are blocked from Jam sessions, lyrics lookups, play events, and
  likes. Only title and artist tags are sent locally to Discord Rich Presence when enabled.

## OFFY API Server (`https://api.cloudfy.shop`)

Every HTTP request to `https://api.cloudfy.shop` carries:

- `Authorization: Bearer <accessToken>` when signed in;
- `X-Client-Version` (the desktop app version, e.g. `3.5.3`);
- `x-liner-signature`, `x-liner-timestamp`, and `x-liner-nonce` (HMAC-SHA256 request
  signature computed in-memory over method, path, timestamp, nonce, and body hash);
- `X-Device-Fingerprint` **only** on `/v1/auth/*`, `/v1/billing/*`, `/v1/subscriptions*`,
  `/v1/trial*`, and `/v1/keys*` requests (computed in `electron/device-fingerprint.ts` as
  `sha256("offy-hwid-v1:<platform>:<osMachineId>")` from Windows `MachineGuid`/`MachineId`,
  Linux `/etc/machine-id`, or macOS `IOPlatformUUID`).

What is sent, and when:

| Data                                                                                                                                                                                                            | When                                                                                    |
| :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------- |
| **Account credentials**: Email, password, username, display name                                                                                                                                                | Signing in, registering, or resetting password                                          |
| **Profile edits**: Username, display name, avatar URL, bio, visibility settings                                                                                                                                 | Saving profile changes                                                                  |
| **Library sync**: Liked tracks, saved albums/artists/playlists with metadata snapshots                                                                                                                          | Liking, saving, or editing playlists                                                    |
| **Play events**: Track ID, metadata snapshot, listened duration, completion/skip/loop/seek flags, source context                                                                                                | After 3 seconds of listening, on track change, and on app close (never for local files) |
| **Lyrics lookups**: Track ID, title, first artist, duration                                                                                                                                                     | When a track starts and for the next queued track (never for local files)               |
| **Radio requests & fallback reports**: Seed track ID, excluded history IDs; on fallback to YouTube/SoundCloud, `POST /v1/me/radio/:id/fallbacks` with `stationId`, `provider`, `reason`, and up to 50 track IDs | Starting or extending Radio                                                             |
| **Realtime WebSocket (`wss://api.cloudfy.shop/v1/realtime/ws`)**: Platform, client version, `np.update` (currently playing track ID, position, playback state), and notifications                               | While signed in                                                                         |
| **Jam sessions (`/v1/jam/*` HTTP + SSE)**: Room code, host permissions (`allowGuestControl`), queue items, playback state/position (local audio files are excluded)                                             | While hosting or joining a Jam session                                                  |
| **Cached track check**: YouTube video ID                                                                                                                                                                        | Checking server cache when signed in                                                    |

Playlist imports from Spotify, Apple Music, Deezer, SoundCloud, and YouTube match tracks
on your device; the OFFY server receives only the resulting playlist.

## YouTube and Google

The app communicates directly with YouTube Music from your IP address using its web and TV
client protocols:

- **Visitor data** from `youtube.com` at launch (anonymous session ID).
- **Search queries**, album/artist/playlist/radio pages, and video IDs for playback.
- **Audio streams** from `googlevideo.com`, with a Proof-of-Origin (PO) token minted in an
  isolated ephemeral hidden YouTube window (`potoken-ephemeral` partition).
- **Track titles and artists** during playlist imports or SoundCloud playback fallbacks.

If you sign in with your YouTube account (TV device-code sign-in):

- The app requests access to your YouTube / YouTube Music library and playback; Google can
  associate playback with your account or chosen brand channel.
- Tokens are stored in `userData/auth/youtube-session.json` encrypted with the OS keychain.
  If no real OS keychain is available (including Linux `basic_text`), tokens are kept in
  memory only and are never written in plaintext.
- Signing out revokes the token with Google.

## Spotify Account Integration

When you sign in to Spotify for playlist/liked-track import (`electron/spotify-ipc.ts`):

- An interactive login window runs inside an isolated `persist:spotify` Chromium partition.
- The app persists the `sp_dc` session cookie, intercepts Spotify Web Player `Authorization: Bearer`
  tokens, fetches public TOTP parameters from `open.spotify.com` / `open.spotifycdn.com`,
  and queries `api-partner.spotify.com` to read your profile, playlists, and liked tracks.
- Session metadata is stored in `userData/auth/spotify-session.json` encrypted with the OS
  keychain (memory-only when unavailable).

## Other Services

| Service                                                                                                                                                                          | What it receives                                                                                   | When                                                                                                        |
| :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------- |
| **SoundCloud**                                                                                                                                                                   | Free-text search queries (when searching tracks/all), pasted SoundCloud links, and stream requests | Searching tracks, pasting links, or playing SoundCloud tracks                                               |
| **Discord** (local Discord IPC)                                                                                                                                                  | Track title, artist, album, cover URL, playback timestamps, artist image                           | While Rich Presence is enabled (Settings → Discord). Local files share title and artist only, with no cover |
| **Apple Music, Deezer**                                                                                                                                                          | Pasted playlist links with anonymous guest tokens                                                  | Importing playlists                                                                                         |
| **Google Fonts**                                                                                                                                                                 | IP address and browser user agent                                                                  | At launch, to load fonts                                                                                    |
| **Image CDNs** (YouTube/Google, SoundCloud, Discord, `covers.offy.app`)                                                                                                          | Cover and avatar image requests (requesting WebP where supported)                                  | Displaying artwork and avatars                                                                              |
| **Release & Update Hosts** (`https://api.cloudfy.shop/releases`, fallback `https://api.github.com/repos/Gebe-0/offy-app/releases/latest`)                                        | IP address and user agent                                                                          | Update check 4 seconds after launch and manual checks                                                       |
| **Connectivity Diagnostics** (`api.cloudfy.shop`, `offy.app`, `google.com/generate_204`, `cloudflare.com/cdn-cgi/trace`, `tracert`/`traceroute` to allowlisted diagnostic hosts) | IP address                                                                                         | When connectivity checks run; results stay on your device                                                   |

## Your Own Audio Files

Files imported under "On this device" are copied into `userData/local-tracks/` and served
locally via `liner-local://`. Their ID is derived from file content. The app never uploads
these files or sends their metadata to the OFFY server, YouTube, or Jam rooms. Only title
and artist are shared locally with Discord Rich Presence when enabled.

## What Stays on Your Device

- Search history, preferences, playback queue, offline saved tracks, and audio/cover/lyrics
  caches. See [STORAGE.md](./STORAGE.md).
- Crash/error details on the error boundary screen remain local unless you copy and share
  them manually.
