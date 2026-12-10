# `scripts/` — Build, Verification & Release Scripts

Utility scripts run locally and by `.github/workflows/release.yml`:

| Script                    | Purpose                                                                                                                                                                       |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `verify-build-assets.mjs` | Checks required packaging icons (`build/icon.ico`, `build/icon.png`, `build/icon.icns`, and non-empty PNGs in `build/icons/`) using `import.meta.dirname`                     |
| `verify-native-addon.cjs` | Loads `native/snap-preview/build/Release/snap_preview.node` on Windows and asserts all 16 required N-API exports exist                                                        |
| `sign-release.mjs`        | Signs release `SHA256SUMS.txt` with Ed25519 (`OFFY_RELEASE_PRIVATE_KEY`, raw PEM or base64-encoded PKCS#8 PEM) and self-verifies against `RELEASE_SIGNING_PUBLIC_KEY_DER_HEX` |
| `build-native.cjs`        | Builds `native/snap-preview` via `node-gyp` on Windows (strict in `CI`, soft-warn locally)                                                                                    |

## Usage

```bash
node scripts/verify-build-assets.mjs
node scripts/verify-native-addon.cjs
```
