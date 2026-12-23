# Security Policy

## Local-First Security Model

LedgerLM is designed for security-conscious and regulated enterprise environments:

- **Zero outbound network calls.** LedgerLM contains no telemetry, cloud sync, authentication, or remote API clients. All source parsing, pricing, storage, and rendering happen locally on the developer's machine.
- **Read-only source access.** AI tool logs are opened read-only and never modified or deleted.
- **Strict webview isolation.** Dashboard HTML runs under a restrictive Content Security Policy (`default-src 'none'`), escapes log-derived strings before rendering, and only allows opening log files recorded directly in LedgerLM's own database.
- **Safe exports.** CSV exports neutralize spreadsheet formula injection (`=`, `+`, `-`, `@`, tab, CR).
- **Optional privacy mode.** Set `ledgerLM.privacyMode` to `"redacted"` to leave out session titles and replace project folders with codes (`ws-<hash>`) in the dashboard, exports, client statements and the local database. The database still stores where each log file is, so that you can open it, and that path can include a folder name. A code is a short hash of the folder path, so someone who can guess the path can check their guess.
- **Offline pricing overrides.** `ledgerLM.pricingOverridePath` reads strictly from a local JSON file on disk—never from remote URLs.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report suspected vulnerabilities privately via [GitHub Security Advisories](https://github.com/tatsat3mutee/ledgerlm/security/advisories/new) or contact the repository maintainer directly. Include:

- Affected version and VS Code / OS version
- Steps to reproduce or a minimal proof of concept
- Impact assessment (e.g., local XSS, path handling, data leakage)

We aim to acknowledge reports within 3 business days and provide a remediation plan or fix promptly.
