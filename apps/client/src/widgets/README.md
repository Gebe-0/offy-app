# `src/widgets/` — Composed Screen Blocks

Self-contained UI blocks composed from features, entities, and shared primitives:

- `header/` — Top navigation bar, history buttons, search bar, and window controls.
- `sidebar/` — Primary navigation rail, library shortcuts, and active Jam indicator.
- `player-bar/` — Persistent bottom playback controls, seek bar, volume, and quick actions.
- `fullscreen-player/` — Fullscreen lyrics canvas, WebGL Kawarp shader backdrop, and controls.
- `queue-drawer/`, `modals/` — Overlay panels and application-wide dialogs.

## Layer Rules

- `widgets` may import from `features`, `entities`, `shared`, and `languages`.
- Avoid cycles with `features/navigation`: `AppFrame` imports `Header` and `Sidebar` directly from `@/widgets/*`, and `features/navigation` must not re-export widgets.
