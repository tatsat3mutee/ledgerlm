# Contributing to LedgerLM

Thanks for helping improve LedgerLM!

## Local Setup

```bash
npm ci
npm run lint
npm test
node scripts/smoke.js   # optional: test sync against your own local logs
npm run dev:vscode      # build .vsix and install locally
```

## Design Principles

- **100% local & offline by default.** Never add outbound network requests, telemetry, or credential handling to the default extension experience.
- **Token-first, honest cost.** Never fabricate or borrow a similar model's price; tag every call accurately (`billed`, `estimate`, or `unpriced`).
- **One filtering contract.** Windowed queries, charts, budgets, and exports must all aggregate from `llm_calls` / `tool_events` by timestamp.
- **Read-only source adapters.** Never modify upstream tool logs or databases.

## Adding a New AI Tool Adapter

1. Create `src/sources/<tool>/paths.js` (cross-platform path discovery with a configurable override setting) and `src/sources/<tool>/index.js` implementing `discover()` and `parse()`.
2. Emit normalized calls `{ ts, model, inputFresh, cacheRead, cacheWrite, output, aiu?, cost?, isSubagent, stream }` and optional `toolEvents`.
3. Register the source in `src/db/sync.js`, `src/db/queries.js`, `src/watch/watcher.js`, `src/extension.js`, `package.json`, and `src/ui/`.
4. Add unit test fixtures under `tests/fixtures/` and tests under `tests/<tool>.test.js`.
5. Bump `PARSER_VERSION` in `src/db/sync.js` if existing stored records need re-parsing.

## Pull Request Checklist

- `npm run lint` passes with zero errors
- `npm test` passes (include tests for new parser rules or edge cases)
- Update `CHANGELOG.md` and relevant docs under `docs/`
