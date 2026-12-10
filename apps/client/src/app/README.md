# `src/app/` — Application Shell & Wiring

Top-level FSD layer. Composes providers, router, global styles, realtime sync, and cross-feature service wiring.

## Key Modules

- `App.tsx` — Root component, route tree, theme/query/toast providers, and keyboard shortcuts wiring.
- `mainWindowServices.ts` — Registers Electron IPC listeners and bridges feature-level storage/cleanup hooks (`registerStorageFeatureHooks`) so `src/shared/` stays free of upward imports.
- `useRealtimeSync.ts` — Subscribes to backend SSE / realtime updates for library, profile, and account sync.

## Layer Rules

- `app` may import from `widgets`, `features`, `entities`, `shared`, and `languages`.
- Nothing below `app` may import from `src/app/`.
