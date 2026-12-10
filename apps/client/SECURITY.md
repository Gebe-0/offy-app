# Security Policy

See also: [README](./README.md) · [Privacy](./docs/PRIVACY.md)

## Supported Versions

| Version                      | Supported |
| :--------------------------- | :-------- |
| Latest release (`3.5.x`)     | Yes       |
| Earlier releases (`< 3.5.0`) | No        |

## Scope

This policy covers the OFFY desktop client (`apps/client`), including:

- Electron main process, IPC trust boundaries (`electron/ipc-guard.ts`), and preload bridges
- Renderer Content Security Policy (`vite.csp.ts`) and isolated partitions (`potoken-ephemeral`, `persist:spotify`)
- In-memory WebAssembly request signer (`electron/crypto.ts`) and Ed25519 release verifier (`electron/release-verify.ts`)
- Local/saved/cached audio custom protocol (`liner-local://`) and OS keychain storage (`electron/auth-session-store.ts`)

## Reporting a Vulnerability

Do not open a public GitHub issue for security vulnerabilities. Report them privately via:

- [GitHub Security Advisories](https://github.com/Gebe-0/offy-app/security/advisories/new)
- Email: `support@offy.app`

Include reproduction steps, affected version, OS/platform, and impact assessment.

### Response Targets

- **Initial acknowledgment**: within 3 business days
- **Triage & severity assessment**: within 7 business days
- **Remediation**: critical/high issues are prioritized for the next patch release, with credit in release notes unless you prefer to stay anonymous.
