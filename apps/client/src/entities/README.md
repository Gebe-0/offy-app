# `src/entities/` — Domain Entities

Reusable domain models, selectors, and entity-level UI components shared across multiple features (such as track rows, playlist cards, artist chips, and user avatars).

## Layer Rules

- `entities` may import from `shared` and `languages`.
- `entities` must never import from `features`, `widgets`, or `app`.
