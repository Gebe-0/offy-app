# `electron/` — Main Process & Preload

Owns native desktop integration, security boundaries, local storage protocols, updater verification, and hardware/OS hooks for `@offy/client`.

## Module Map

| File / Folder                                   | Responsibility                                                                                            |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `main.ts`                                       | Entry point, single-instance lock, window creation, session CORS/CSP scoping, playback state bus          |
| `preload.ts`                                    | Sandboxed `contextBridge` (`window.electronAPI`) for main and overlay windows                             |
| `ipc-guard.ts`                                  | Centralized `handleTrusted` / `onTrusted` sender, frame, and app-origin checks                            |
| `auth-session-store.ts` & `auth-session-ipc.ts` | OS keyring-encrypted auth session persistence (memory-only when unavailable) and main-owned token refresh |
| `audio-cache/`                                  | Main-process disk audio cache (`userData/audio-cache/`, up to 3 GB LRU)                                   |
| `local-tracks/`                                 | Local file import, metadata extraction, and `liner-local://` custom protocol (local, saved, cached audio) |
| `saved-tracks/`                                 | Offline downloaded tracks persisted on disk                                                               |
| `storage-ipc.ts`                                | Storage stats and safe Chromium session / disk cache cleanup                                              |
| `updater-ipc.ts` & `release-verify.ts`          | Signed `electron-updater` flow with Ed25519 + SHA-256 verification                                        |
| `netdiag-ipc.ts` & `netprobe/`                  | Allowlisted network diagnostics and YouTube reachability probe                                            |
| `youtube/`                                      | Ephemeral `PoTokenService` (`partition: "potoken-ephemeral"`) with dedicated `potoken-preload-entry.ts`   |
| `overlay.ts`                                    | Floating mini-player overlay window lifecycle                                                             |
| `discord.ts`                                    | Discord Rich Presence IPC integration                                                                     |
| `touchbar.ts`, `thumbar.ts`, `sleep-blocker.ts` | Platform playback controls & display wake lock fed by `playback:state-changed`                            |
| `crypto.ts` & `signer.ts`                       | WebAssembly request signer with payload bounds and clock-skew clamping                                    |
| `snap-native.ts`                                | Loader/controller for Windows 11 DWM `native/snap-preview` add-on                                         |

## Security Invariants

1. Every IPC channel must register through `handleTrusted` or `onTrusted` from `ipc-guard.ts`.
2. Both `mainWindow` and `overlayWindow` run with `contextIsolation: true`, `nodeIntegration: false`, and `sandbox: true`.
3. `PoTokenService` never loads `preload.cjs`; it uses `potoken-preload.cjs` inside an ephemeral partition (`potoken-ephemeral`).
4. Raw `refreshToken` never leaves the main process; renderer receives redacted session objects and calls `auth:refresh`.

See [`../docs/adr/001-electron-security.md`](../docs/adr/001-electron-security.md) for full details.
