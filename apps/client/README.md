<div align="center">

# OFFY Desktop

**Desktop music streaming player with syllable-synced lyrics, WebGL visuals, and real-time Jam sessions.**

[![Release](https://img.shields.io/github/v/release/Gebe-0/offy-app?style=flat-square&label=release&labelColor=0d0d10&color=7a4dff)](https://github.com/Gebe-0/offy-app/releases/latest) [![Downloads](https://img.shields.io/github/downloads/Gebe-0/offy-app/total?style=flat-square&label=downloads&labelColor=0d0d10&color=4d71ff)](https://github.com/Gebe-0/offy-app/releases) [![Platforms](<https://img.shields.io/badge/platforms-Windows%20(CI)%20·%20macOS%20·%20Linux-2ec4b6?style=flat-square&labelColor=0d0d10>)](https://github.com/Gebe-0/offy-app/releases/latest) [![License](https://img.shields.io/badge/license-source--available-534dff?style=flat-square&labelColor=0d0d10)](./LICENSE)

[Architecture](#architecture) • [Getting Started](#getting-started) • [Testing](#testing) • [Building](#building) • [Docs](#docs) • [Contributing](#contributing) • [License](#license)

</div>

---

> [!NOTE]
> OFFY Desktop connects to the OFFY API (`https://api.cloudfy.shop`) for accounts, catalog metadata, Jam sessions, and lyrics, while audio streams directly from YouTube / SoundCloud CDNs or local disk without proxying media through the backend. For the Portuguese ecosystem overview, see [DOCUMENTATION.md](../../DOCUMENTATION.md).

---

## Architecture

The renderer follows [Feature-Sliced Design](https://feature-sliced.design): imports point downward (`app` → `widgets` → `features` → `entities` → `shared`), enforced by `oxlint`. `apps/client` is a nested pnpm workspace (`pnpm-workspace.yaml` with `packages/*`).

```text
apps/client/
├── electron/
│   ├── main.ts                  # Main process entry: windows, lifecycle, session & protocol setup
│   ├── preload.ts               # Sandboxed contextBridge for main & overlay windows
│   ├── ipc-guard.ts             # Centralized sender/origin verification for all IPC channels
│   ├── auth-session-store.ts    # OS keyring-backed encrypted session store (no plaintext disk fallback)
│   ├── auth-session-ipc.ts      # Main-owned token refresh and auth IPC handlers
│   ├── audio-cache/             # Main-process disk audio cache (userData/audio-cache/)
│   ├── local-tracks/            # Imported local files & liner-local:// protocol
│   ├── saved-tracks/            # Offline saved tracks on disk
│   ├── youtube/                 # Ephemeral PoToken worker & YouTube fallback helpers
│   ├── storage-ipc.ts           # Cache stats & safe session/disk cleanup IPC
│   ├── updater-ipc.ts           # Signed electron-updater integration (release-verify.ts)
│   ├── netdiag-ipc.ts           # Allowlisted network diagnostics IPC
│   ├── overlay.ts               # Floating overlay player window
│   ├── discord.ts               # Discord Rich Presence IPC
│   ├── crypto.ts & signer.ts    # In-memory WebAssembly request signer
│   └── ...
├── native/snap-preview/         # Windows 11 DWM Composition N-API add-on
├── packages/                    # Local workspace packages (@liner/soundcloud, @liner/ytmusic)
├── scripts/                     # Build verification, native addon check, Ed25519 signing
├── src/
│   ├── app/                     # App shell, routes, providers, global styles, realtime sync
│   ├── widgets/                 # Screen blocks: sidebar, header, player bar, fullscreen player
│   ├── features/                # player, lyrics, library, search, jam, settings, overlay, auth, …
│   ├── entities/                # track, playlist, artist, user
│   ├── shared/                  # API client, storage, UI kit, contracts, utilities
│   ├── languages/               # Translations for 11 languages
│   └── main.tsx                 # Vite entry point
├── docs/                        # Design, storage, privacy, i18n, FAQ, security ADR
├── AGENTS.md                    # Agent & contributor quick contract
├── package.json
└── vite.config.ts
```

---

## Getting Started

### Prerequisites

- **Node.js** `v22+` and **pnpm** `v11.13.1` (pinned via `packageManager`)
- Windows 10/11, macOS, or Linux
- **Windows only (optional for dev, required for CI release):** Visual Studio 2022 Build Tools with **Desktop development with C++** and Windows 10/11 SDK to build `native/snap-preview`

### Setup

```bash
git clone https://github.com/Gebe-0/offy-app.git
cd offy-app/apps/client
pnpm install
```

### Environment Variables

| Variable                | Default                    | Purpose                                                                      |
| ----------------------- | -------------------------- | ---------------------------------------------------------------------------- |
| `VITE_API_URL`          | `https://api.cloudfy.shop` | Overrides the OFFY API origin in development or custom builds                |
| `OFFY_SIMULATE`         | _(unset)_                  | Dev-only fault injection (`youtube-timeout`, `youtube-blocked`, `offy-down`) |
| `OFFY_SIMULATE_COUNTRY` | _(unset)_                  | Dev-only country code override for the YouTube region probe                  |

### Running in Development

```bash
# Electron app with Vite hot reload
pnpm dev
```

---

## Testing

```bash
# Vitest unit & component tests
pnpm test

# Full CI gate: oxlint, Prettier check, TypeScript + Vite build, Vitest
pnpm check

# Build asset and native Windows add-on verification
node scripts/verify-build-assets.mjs
node scripts/verify-native-addon.cjs
```

---

## Building

CI (`.github/workflows/release.yml`) automatically builds, signs, and publishes **Windows** releases. **macOS** and **Linux** installers are built manually:

```bash
# Windows (.exe NSIS installer)
pnpm electron:build:win

# Linux (AppImage & .deb)
pnpm electron:build:linux

# macOS (.dmg & .zip, Intel + Apple Silicon; add --arm64 or --x64 for one)
pnpm electron:build:mac
```

Installers are placed in `release/`.

---

## Docs

- [AGENTS.md](./AGENTS.md): contributor & AI agent architecture contract
- [Electron Security ADR](./docs/adr/001-electron-security.md): sandboxing, IPC guards, PoToken isolation, and session security
- [Design guidelines](./docs/DESIGN.md): tokens, glass surfaces, motion, and shared UI blocks
- [Storage](./docs/STORAGE.md): where data lives on your device and what "Clear cache" removes
- [Privacy](./docs/PRIVACY.md): what the app sends off your device
- [Translations](./docs/I18N.md): adding strings, plurals, and languages
- [FAQ](./docs/FAQ.md): answers to common issues
- [Monorepo Documentation (PT-BR)](../../DOCUMENTATION.md): full product overview in Portuguese

---

## Contributing

Read [CONTRIBUTING.md](./CONTRIBUTING.md) and [AGENTS.md](./AGENTS.md) before opening a pull request. Report bugs via [GitHub Issues](https://github.com/Gebe-0/offy-app/issues) and security vulnerabilities via [SECURITY.md](./SECURITY.md).

---

## Special Thanks

- [`@braccato/core`](https://github.com/better-lyrics/braccato) & `@braccato/parsers` — Synced lyrics components and format parsers.
- [Kawarp](https://github.com/better-lyrics/kawarp) — WebGL background shader the fullscreen background is based on.
- [Lucide](https://lucide.dev) & [MingCute Icons](https://www.mingcute.com) — Icon collections.

---

## License

OFFY is distributed under the **OFFY Source-Available & Non-Commercial Contribution License**.

- **Allowed:** Personal non-commercial usage, local builds, and upstream contributions.
- **Prohibited:** Commercial distribution, public competing forks, or extracting core algorithms for third-party products.

See [LICENSE](./LICENSE) for details.
