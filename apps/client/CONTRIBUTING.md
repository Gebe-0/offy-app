# Contributing to OFFY

This guide covers sending changes to [OFFY](https://github.com/Gebe-0/offy-app). For basic setup, see [README.md](./README.md) and [AGENTS.md](./AGENTS.md).

Read [LICENSE](./LICENSE) before opening a pull request. OFFY is source-available, not open-source. You may fork and modify the code to send a fix, feature, or docs improvement back to this repository. You may not publish a competing app, ship your own installer, or lift the signer, lyrics, shader, or interface work into another product. Sending a pull request grants the maintainers the rights described in section 3 of the license.

Questions and bug reports go in [Issues](https://github.com/Gebe-0/offy-app/issues). Longer design discussions go in [Discussions](https://github.com/Gebe-0/offy-app/discussions).

## What to send

A good change does one thing:

- A bug fix with a short note on how you reproduced it and how you verified the fix.
- A small feature that fits the existing app. If the behavior is new and user-visible, open an issue first.
- Documentation updates when code and docs diverge.

Avoid drive-by reformatting, unmotivated dependency bumps, or unrelated rewrites. Never commit `node_modules/`, `release/`, or secrets.

## Reporting a bug

Search open issues first. If opening a new issue, include:

- OFFY version (from Settings → About, or the commit hash)
- Operating system
- Steps to reproduce
- Expected vs. actual behavior

## Set up

You need **Node.js 22+** and **pnpm 11.13.1** (nested workspace under `apps/client/`).

```bash
git clone https://github.com/YOUR_NAME/offy-app.git
cd offy-app/apps/client
git remote add upstream https://github.com/Gebe-0/offy-app.git
pnpm install
pnpm dev
```

Useful commands inside `apps/client/`:

- `pnpm dev` — Electron app with Vite hot reload
- `pnpm test` — Vitest unit and component tests
- `pnpm lint` — `oxlint` (includes FSD layer boundary checks)
- `pnpm format` / `pnpm format:check` — Prettier formatting
- `pnpm check` — full CI validation (`lint`, `format:check`, `build`, `test`)

### Simulating outages

Set `OFFY_SIMULATE` before `pnpm dev`, or put it in `.env.local`, to test failure handling. Packaged builds ignore it.

| Value             | Effect                                                                                                                 |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `youtube-timeout` | Requests to YouTube hosts (`youtube.com`, `googlevideo.com`, `ytimg.com`, `ggpht.com`) hang until the caller gives up. |
| `youtube-blocked` | Requests to YouTube hosts fail at once, simulating a regional or ISP block.                                            |
| `youtube-refused` | YouTube responds, but `googlevideo.com` streams return HTTP 403.                                                       |
| `offy-timeout`    | Requests to `api.cloudfy.shop` and `VITE_API_URL` hang until the caller gives up.                                      |
| `offy-down`       | Requests to `api.cloudfy.shop` and `VITE_API_URL` fail at once.                                                        |

Combine values with commas, e.g. `OFFY_SIMULATE=offy-down,youtube-blocked`. `OFFY_SIMULATE_COUNTRY=RU` makes the network probe report that country. The switch lives in `electron/netsim/` and intercepts requests in the default Electron session.

### Packaging

Packaging is optional unless your change touches Electron packaging, icons, or native add-ons:

```bash
pnpm electron:build:win    # Windows NSIS installer
pnpm electron:build:linux  # AppImage and .deb (manual build)
pnpm electron:build:mac    # .dmg and .zip (manual build)
```

Installers land in `release/`. Do not commit that folder.

The request signer is already compiled into `electron/signer.ts`. Normal UI or Electron changes do not require rebuilding WebAssembly.

## Where things live

```text
electron/            Main process, preload, IPC guard, updater, disk audio cache, signer glue
native/snap-preview/ Windows 11 DWM Composition N-API add-on
packages/            Local workspace packages (@liner/soundcloud, @liner/ytmusic)
src/app/             App shell, routes, providers, realtime sync
src/widgets/         Composed screen blocks
src/features/        Product features (player, lyrics, library, jam, auth, settings, …)
src/entities/        Domain models and UI primitives
src/shared/          API client, storage, UI kit, contracts, utilities (no upward imports)
```

More guides in `docs/`:

- [DESIGN.md](./docs/DESIGN.md): tokens, glass surfaces, motion, and UI blocks.
- [STORAGE.md](./docs/STORAGE.md): on-disk storage locations and cache cleanup semantics.
- [PRIVACY.md](./docs/PRIVACY.md): network destinations and headers sent by the app.
- [I18N.md](./docs/I18N.md): adding strings, plurals, and languages.
- [FAQ.md](./docs/FAQ.md): common troubleshooting answers.
- [docs/adr/001-electron-security.md](./docs/adr/001-electron-security.md): Electron security architecture.

Report security issues privately via [SECURITY.md](./SECURITY.md).

## Tests

If you modify logic that already has tests, update them. When adding logic in a store, parser, or Electron main module, add a test next to it. Always run `pnpm check` before opening a pull request.

## Branch, commit, pull request

Start from an up-to-date `main`:

```bash
git fetch upstream
git checkout -b fix/short-name upstream/main
```

Use conventional commit prefixes (`feat(...)`, `fix(...)`, `docs(...)`, `refactor(...)`). Open your pull request against `Gebe-0/offy-app` `main` using this structure:

```markdown
## What

One or two sentences on the user-visible change.

## Why

The bug or gap being addressed. Link related issues.

## How

Which files changed and why this approach was chosen.

## Testing

Commands run (`pnpm check`) and manual verification steps.
```

Add a screenshot for UI changes. Keep one pull request focused on one problem.
