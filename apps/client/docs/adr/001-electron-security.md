# ADR 001: Electron Desktop Security Architecture

- **Status:** Accepted (v3.5.4)
- **Scope:** `apps/client/electron/`, `apps/client/vite.config.ts`, `apps/client/vite.csp.ts`, `.github/workflows/release.yml`

## Context

OFFY Desktop renders a React SPA in Electron, authenticates users against `https://api.cloudfy.shop`, plays media from YouTube/SoundCloud/local files, and runs a hidden YouTube BotGuard worker (`PoTokenService`) for playback token minting. Previously, renderer windows disabled Chromium sandboxing (`sandbox: false`), shared `preload.cjs` with the third-party `youtube.com` PoToken window, fell back to plaintext/base64 auth session storage on disk when OS keyring encryption failed, and guarded IPC channels inconsistently.

## Decisions

1. **Sandboxed App Windows (`sandbox: true`):**
   - `mainWindow` and `overlayWindow` both run with `contextIsolation: true`, `nodeIntegration: false`, and `sandbox: true`.
   - Preload configuration flags (`--offy-hyprland`, `--offy-dev-origin=...`) are passed via `additionalArguments` instead of importing Node built-ins in preload.
   - Local file origin validation requires exact `dist/index.html` path matching.

2. **Isolated PoToken Worker (`partition: "potoken-ephemeral"`):**
   - `PoTokenService` runs in a dedicated non-persistent partition (`potoken-ephemeral`) using a minimal dedicated preload (`potoken-preload.cjs`) that only loads on `https://www.youtube.com` and exposes zero OFFY IPC APIs.
   - `setWindowOpenHandler`, `will-navigate`, `will-frame-navigate`, and `will-redirect` strictly lock the worker to `BOTGUARD_PAGE`.

3. **Centralized IPC Guard (`electron/ipc-guard.ts`):**
   - All main-process IPC channels register through `handleTrusted` / `onTrusted`, verifying `senderFrame` / `sender` belong to an allowed OFFY app origin (and restricting updater/window controls to `mainWindow`).
   - Session CORS and CSP header injection (`onBeforeSendHeaders` / `onHeadersReceived`) is scoped strictly to trusted app `webContents.id`s.

4. **Strict Keyring-Backed Auth Persistence:**
   - Auth sessions are encrypted via Electron `safeStorage` (and Linux `basic_text` backend is treated as unavailable).
   - When OS encryption is unavailable, `AuthSessionStore` never writes plaintext or base64 tokens to disk; the session remains memory-only (`auth:is-ephemeral`).
   - Raw `refreshToken` stays inside the main process; renderer receives redacted session objects (`refreshToken: ""`) and delegates refreshes to `auth:refresh`.

5. **Single Signed Update Mechanism:**
   - Dormant OTA bundle unpacking (`BundleManager` / `tar`) was removed.
   - Updates ship exclusively via `electron-updater` verified against Ed25519-signed `SHA256SUMS.txt` (`release-verify.ts`, `scripts/sign-release.mjs`), enforcing filename matching without single-entry bypasses.

6. **Bounded Native / Wasm & Network Surface:**
   - `electron/crypto.ts` clamps clock skew to ±24h, enforces payload byte caps, and checks `liner_alloc` for null pointers.
   - `electron/netdiag-ipc.ts` restricts diagnostics to an explicit host allowlist with TLS verification enabled (`rejectUnauthorized: true`) and cooldown/single-flight rate limiting.
   - `X-Device-Fingerprint` is restricted in `executeRequest.ts` to auth, trial, billing, subscription, and key endpoints.

## Consequences

- Compromising a third-party page inside `PoTokenService` cannot reach OFFY IPC bridges or default session storage.
- Credentials cannot silently leak as plaintext files on headless Linux or broken keyring setups.
- Any new IPC channel added outside `ipc-guard.ts` is an architecture violation caught in review.
