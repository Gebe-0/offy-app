# `src/shared/` — Shared Infrastructure & Contracts

Foundation layer with zero upward imports (enforced by `.oxlintrc.json` `no-restricted-imports`).

## Submodules

- `api/` — HTTP client (`executeRequest.ts`), auth session bridge (`auth-session.ts`), and catalog/account endpoints. `X-Device-Fingerprint` is attached only to auth, billing, subscription, trial, and key routes.
- `contracts/` — Typed API and domain shapes (`api.generated.ts`, `track.ts`, `lyrics.ts`, `playlists.ts`, etc.).
- `storage/` — `linerDb` IndexedDB wrapper (`liner_db_v1`), disk-backed `audioCache.ts` (`liner-local://cached-audio/`), and `queryCache`.
- `utils/` — `cacheManager.ts` (uses registered feature hooks from `app/mainWindowServices.ts` to keep FSD acyclic), formatting, and helpers.
- `ui/` — Design-system primitives, icons, glass surfaces, and modals.

## Track Type Contract (`contracts/track.ts`)

| Type           | Usage                                                                              |
| -------------- | ---------------------------------------------------------------------------------- |
| `WireTrack`    | Raw API payload (`api.generated.ts` `Track`) as returned over HTTP                 |
| `Track`        | App-level track adding client `cover`, `audioVariant`, `unavailable`, and `plays`  |
| `ApiTrack`     | Search-hit track (`Track & { type?: "track" }`)                                    |
| `TrackDetails` | Full track page payload (`Track & { releaseDate?: string; description?: string }`) |

## Layer Rules

- `src/shared/**` must **never** import from `@/features`, `@/widgets`, or `@/app`.
- When shared infrastructure needs feature actions (e.g., cache cleanup or lyrics retention policy), expose a small hook registration function in `shared` and register the implementation from `src/app/` or the owning feature.
