# LedgerLM - AI Usage & Cost

> See what Claude Code, GitHub Copilot, Codex CLI, and OpenCode cost you, what each client cost you, and what to cut. Everything stays on your computer.

![LedgerLM overview: spend this month, cost per day by tool, and where it went](https://raw.githubusercontent.com/tatsat3mutee/ledgerlm/main/media/dashboard-dark.png)

LedgerLM is a VS Code extension. It reads the logs your AI coding tools already keep, so there is no account, no proxy, and no setup.

## What it does

- **Overview.** What you spent this month, where you are heading, how that compares with last month, and which projects and models it went on.
- **Clients.** Link projects to clients and see what each one cost across all four tools. Save a statement to print or as a CSV. Statements show projects, tools, and amounts, never prompts or folder paths.
- **Savings.** Dollar amounts for the waste you can fix: long sessions, returning after a break, switching models midway, small jobs on a top-price model, and large `CLAUDE.md` or `AGENTS.md` files.
- **Sessions, models, agents and tools.** Search and sort every session, and see tokens, cache use, tool errors, and sub-agents.
- **Budgets.** Set a daily or weekly amount and get one warning when you pass it.

![Cost per client, with statements to save](https://raw.githubusercontent.com/tatsat3mutee/ledgerlm/main/media/clients.png)

![Savings: what to change and what it would save](https://raw.githubusercontent.com/tatsat3mutee/ledgerlm/main/media/savings.png)

It follows your VS Code theme:

![LedgerLM in a light theme](https://raw.githubusercontent.com/tatsat3mutee/ledgerlm/main/media/dashboard-light.png)

## Charging clients

Open the **Clients** tab, type a client name next to a project, and press Enter. Folders inside that project follow it. Choose **Last month** for a monthly statement.

There are two ways to charge:

- **At API prices:** what the tokens would cost at the provider's public prices.
- **As a share of your plans:** enter what you pay each month for each tool, and each client is charged for their part of it, by usage. Use this if you are on a flat subscription.

LedgerLM reads the logs on one computer, so it covers one developer's work. It does not combine a team's usage.

## How accurate is it?

AI tools' logs are easy to miscount. LedgerLM handles the cases that commonly go wrong: replies logged several times while they stream, history copied when a session is resumed or forked, usage records that repeat, sub-agents with files of their own, and cache writes that cost more when they are kept for an hour.

`scripts/sample-data.js` writes logs for all four tools with known totals, and the tests check that every token is counted exactly once. You can run other trackers on the same folder to compare.

- **Claude Code, Codex, OpenCode:** estimates at public API prices, from bundled price tables. If you pay a flat subscription, your bill is different.
- **Copilot:** the credits Copilot records, at $0.01 each. Credits included in your plan may already cover them.
- **Models without a known price** are never guessed. Their tokens are counted, and the cost says "at least".

See [Cost methodology](docs/COST-METHODOLOGY.md) and [Tokens and cache](docs/TOKENS-AND-CACHE.md).

## Where the data comes from

| Tool | Read from |
|---|---|
| Claude Code | `~/.claude/projects`, including sub-agent files |
| GitHub Copilot in VS Code | Copilot's debug logs. Turn on `github.copilot.chat.agentDebugLog.fileLogging.enabled` for Copilot to keep them |
| Copilot CLI | `~/.copilot/session-store.db` and `~/.copilot/session-state` |
| Codex CLI | `~/.codex/sessions` and `~/.codex/archived_sessions` |
| OpenCode | `~/.local/share/opencode/opencode.db`, and the JSON files older versions wrote |

Results are kept in a small SQLite file in the extension's own VS Code storage.

## Privacy

LedgerLM is **local-first and offline by design**:

- **No network.** Nothing is uploaded, no analytics, no telemetry, no accounts or sign-in. The extension makes zero outbound requests.
- **Read-only.** Your AI tool logs, and the instruction files the Savings tab measures (`CLAUDE.md`, `AGENTS.md`, `.github/copilot-instructions.md`), are opened read-only; LedgerLM never edits or deletes them.
- **Local storage only.** All computed data stays in a SQLite file inside VS Code's `globalStorage` on your disk. Uninstalling clears it.
- **Privacy mode.** Set `ledgerLM.privacyMode` to `redacted` to leave out session titles and show project folders as codes, for example before sharing your screen or an export.
- **No bundled secrets.** Pricing tables ship with the extension; no API keys are used or required.
- **Open source.** Audit every line - see the [repository](https://github.com/tatsat3mutee/ledgerlm).

## Install / develop

```bash
npm install
npm test                 # vitest unit tests
node scripts/smoke.js    # end-to-end sync against your real logs, prints totals
node scripts/ui-preview/server.js   # the dashboard in a browser, with sample data
npm run dev:vscode       # package .vsix and install into VS Code
# or press F5 in VS Code for an Extension Development Host
```

Open the dashboard from the activity-bar icon, the status bar item, or `LedgerLM: Open Dashboard`.

## Settings

| Setting | Default | Description |
|---|---|---|
| `ledgerLM.sources` | `["claudeCode","copilot","codex","opencode"]` | Which tools to track. |
| `ledgerLM.autoSyncOnStartup` | `true` | Sync on VS Code start. |
| `ledgerLM.liveTracking` | `true` | Watch logs and refresh as you work. |
| `ledgerLM.claudeCodeHome` | `""` | Override `~/.claude` (or set `$CLAUDE_CONFIG_DIR`). |
| `ledgerLM.codexHome` | `""` | Override `~/.codex` (or set `$CODEX_HOME`). |
| `ledgerLM.opencodeHome` | `""` | Override `~/.local/share/opencode`. |
| `ledgerLM.cacheWriteTtl` | `5m` | Cache-write price for Claude Code when a log does not say how long the cache was kept. Newer logs do. |
| `ledgerLM.showEstimatedCost` | `true` | Include Claude Code / Codex / OpenCode estimates. Off → billed Copilot credits only, everywhere (including budgets). |
| `ledgerLM.privacyMode` | `off` | `redacted` leaves out session titles and replaces project folders with codes, everywhere. |
| `ledgerLM.pricingOverridePath` | `""` | A JSON file with your own model prices ([example](docs/pricing-override.example.json)). Applied at the next sync. |
| `ledgerLM.budget.dailyUSD` / `weeklyUSD` | `0` | Spend thresholds (0 = off); same cost basis as `showEstimatedCost`. |
| `ledgerLM.clients` | `{}` | Project folders and the client each belongs to. Set from the Clients tab. |
| `ledgerLM.plans` | `{}` | What you pay each month per tool, in USD. Used to charge clients a share of your plans. |
| `ledgerLM.statement.basis` | `api` | How statements are charged: `api` prices, or a share of your `plan`s. |
| `ledgerLM.statement.markupPercent` | `0` | Percentage added to a client statement as a separate handling line. |
| `ledgerLM.debugLogging` | `false` | Verbose output channel. |

## Docs

- [Architecture](docs/ARCHITECTURE.md) — modules, data flow, schema.
- [Cost methodology](docs/COST-METHODOLOGY.md) — how cost is computed and the confidence levels.
- [Tokens & cache](docs/TOKENS-AND-CACHE.md) — token types, cache breaks, and the relationship to VS Code's Agent Debug / Cache Explorer.
- [Contributing](CONTRIBUTING.md) and [security](SECURITY.md).
- [Changelog](CHANGELOG.md).

## License

[MIT](LICENSE).
