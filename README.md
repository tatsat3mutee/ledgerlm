# LedgerLM - AI Usage & Cost

> AI usage and cost tracking for Claude Code, GitHub Copilot, Codex CLI, and OpenCode - fully local.

A VS Code extension that tracks **token usage for Claude Code, GitHub Copilot, Codex CLI, and OpenCode** in one place. LedgerLM is token-first, with cost shown only when the data is reliable. It includes a tabbed dashboard (Overview / Sessions / Models / Agents & Tools), time-window filtering, token/cache deep dives, cache-break impact, agent & tool usage analytics, budgets, live updates, and CSV/JSON export.

![LedgerLM demo - a tour of the Overview, Sessions, Models, and Agents & Tools tabs](https://raw.githubusercontent.com/tatsat3mutee/ledgerlm/main/media/demo.gif)

![LedgerLM dashboard - unified token, cache, and cost analytics for Claude Code, GitHub Copilot, Codex CLI, and OpenCode](https://raw.githubusercontent.com/tatsat3mutee/ledgerlm/main/media/dashboard-dark.png)

<sub>The LedgerLM panel: per-source cards, token & cache deep dive, latest session, budgets, daily usage chart, and a by-model breakdown. It also follows your VS Code light theme:</sub>

![LedgerLM dashboard in a light VS Code theme](https://raw.githubusercontent.com/tatsat3mutee/ledgerlm/main/media/dashboard-light.png)

## 100% local - no cloud, no telemetry

**Your data never leaves your machine.** LedgerLM reads the log files your AI tools already write to disk, computes everything **locally**, and stores results in a local SQLite file inside VS Code's own storage. There are **no servers, no accounts, no outbound network calls, and no telemetry**. Source logs are opened **read-only** and are never modified.

> Token-first by design. AI tools do not bill the same way - Copilot meters *premium-request credits*, Claude Code is commonly a *flat subscription*, and Codex rides on a *ChatGPT plan*. LedgerLM prioritizes **tokens and cache behavior** (always exact) and shows USD only when confidence is clear. See [Cost methodology](docs/COST-METHODOLOGY.md).

---

## Features

### Unified dashboard
- **Per-source cards** - tokens, cost (with confidence), credits, and cache-hit for Claude Code, Copilot, Codex, and OpenCode side by side.
- **Time window** - All time / 1h / 3h / 6h / 12h / 24h / 48h / 7 days / custom date range; filters every panel *and* the export the same way (by when each call happened). Sessions that cross the window boundary show their in-window part, with the whole-session size noted.
- **Source selector** - a dropdown to focus on one tool (Claude Code, Copilot, Codex, OpenCode) or all at once.
- **Daily chart** - stacked token bars per source + a combined cost line.

### Token & cache deep dive
- **Token breakdown** - fresh input · cached read · cache write · output, as a proportion bar with counts and %.
- **Cache efficiency**, **tokens served from cache**, **cache writes**, and **cache breaks** (when a warm prompt cache was lost). See [Tokens & cache](docs/TOKENS-AND-CACHE.md).
- **By-model table** - per-model token split + color-coded cache-hit; `sub` badge for sub-agent calls; `⚠ no price` / `⚠ N% unpriced` when some calls have no reliable price.

### Sessions
- **Latest Session** panel - the most recently active session in the window + per-model mini-table, auto-refreshing.
- **All sessions** - paged, searchable, sortable list; **click a row (or press Enter)** to expand an inline per-model breakdown. `sub` / `⚠` badges.

### Agents, tools, skills & hooks
- **Subagents** - which agents ran (and how often, across how many sessions).
- **Tools** - per-tool call counts, error counts, and average execution time.
- **Skills & hooks** - skill invocations and hook executions with timing, so you can spot slow hooks.

![LedgerLM Agents & Tools tab - subagent, tool, skill, and hook usage analytics](https://raw.githubusercontent.com/tatsat3mutee/ledgerlm/main/media/agents-tools.png)

### Cost - only when trustworthy
- **Copilot** -> premium-request **AI credits** (`copilotUsageNanoAiu`, $0.01/credit).
- **Claude Code / Codex** -> **≈ API-equivalent estimate** from bundled per-model price tables (you likely pay a flat subscription, so it is labeled `est`). Models not in the table are never priced by a "similar" model.
- **OpenCode** -> the **per-message cost OpenCode itself records** (provider list price) - shown as an estimate since it is not a bill.
- **`≥`** marks a lower bound (some calls have no reliable price); **`—`** means no reliable cost, so tokens are shown instead.
- **`ledgerLM.showEstimatedCost: false`** removes estimates everywhere - cells, totals, chart, status bar, and budgets.

### Budgets, live, export
- **Budget alerts** - daily/weekly USD thresholds; one VS Code warning per period; status bar shows today's tokens / USD.
- **Live tracking** - watches all log roots (`fs.watch`) and refreshes within ~2s as you work. With several VS Code windows open, one window syncs and the others show its results read-only.
- **Export** - CSV/JSON of exactly the sessions and numbers shown for the current window and source, including cost confidence and billed/estimate split.

---

## Where the data comes from / where it's stored

| | Claude Code | GitHub Copilot | Codex CLI | OpenCode |
|---|---|---|---|---|
| Source logs (read-only) | `~/.claude/projects/<cwd>/<uuid>.jsonl` (+ `…/<uuid>/subagents/agent-*.jsonl`) | VS Code `workspaceStorage/<hash>/GitHub.copilot-chat/debug-logs/<sid>/main.jsonl` (+ `system_prompt_*.json`, `tools_*.json`, `models.json`) | `~/.codex/sessions/<Y>/<M>/<D>/rollout-*.jsonl` | `~/.local/share/opencode/**/storage/session/message/<sid>/*.json` (+ `session/info/<sid>.json`) |
| Per-call usage | `message.usage.{input_tokens, cache_read_input_tokens, cache_creation_input_tokens, output_tokens}` | `attrs.{inputTokens, cachedTokens, outputTokens, copilotUsageNanoAiu, systemPromptFile, toolsFile}` | `token_count` events: `{input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens}` | `tokens.{input, output, reasoning, cache.{read, write}}` |
| Cost signal | bundled Anthropic price table → estimate | `copilotUsageNanoAiu` → credits → USD | bundled OpenAI price table → estimate | `cost` recorded per message → estimate |

Computed data lives in a local `sql.js` SQLite file under the extension's VS Code `globalStorage` (`ai-cost.db`), written atomically; a small `ai-cost.db.lock` file makes sure only one VS Code window writes it. Source logs are never modified. See [Architecture](docs/ARCHITECTURE.md).

## Cost per client

Open the **Clients** tab, type a client name next to a project, and press Enter. Folders inside that project follow it. **Save to print** gives you a statement for one client that you can print or save as a PDF; **Save CSV** gives you the same figures for a spreadsheet. Pick **Last month** first to get a monthly statement.

Statements show project names, tools, and amounts. They never include prompts, session titles, or folder paths. Claude Code, Codex, and OpenCode amounts are estimates at public API prices, and the statement says so.

LedgerLM reads the logs on one computer, so it covers one developer's work. It does not combine a team's usage yet.

## Savings

The **Savings** tab shows where tokens are being wasted and what to change. Each figure compares what a call cost with what it would have cost without the waste. Treat the total as an upper limit. See [Cost methodology](docs/COST-METHODOLOGY.md#savings).

## Privacy

LedgerLM is **local-first and offline by design**:

- **No network.** Nothing is uploaded, no analytics, no telemetry, no accounts or sign-in. The extension makes zero outbound requests.
- **Read-only.** Your AI tool logs, and the instruction files the Savings tab measures (`CLAUDE.md`, `AGENTS.md`, `.github/copilot-instructions.md`), are opened read-only; LedgerLM never edits or deletes them.
- **Local storage only.** All computed data stays in a SQLite file inside VS Code's `globalStorage` on your disk. Uninstalling clears it.
- **No bundled secrets.** Pricing tables ship with the extension; no API keys are used or required.
- **Open source.** Audit every line - see the [repository](https://github.com/tatsat3mutee/ledgerlm).

## Install / develop

```bash
npm install
npm test                 # vitest unit tests
node scripts/smoke.js    # end-to-end sync against your real logs, prints totals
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
| `ledgerLM.cacheWriteTtl` | `5m` | Cache-write pricing tier for Claude Code estimates (5-minute or 1-hour rate). Changing it recalculates stored estimates. |
| `ledgerLM.showEstimatedCost` | `true` | Include Claude Code / Codex / OpenCode estimates. Off → billed Copilot credits only, everywhere (including budgets). |
| `ledgerLM.budget.dailyUSD` / `weeklyUSD` | `0` | Spend thresholds (0 = off); same cost basis as `showEstimatedCost`. |
| `ledgerLM.clients` | `{}` | Project folders and the client each belongs to. Set from the Clients tab. |
| `ledgerLM.statement.markupPercent` | `0` | Percentage added to a client statement as a separate handling line. |
| `ledgerLM.debugLogging` | `false` | Verbose output channel. |

## Docs

- [Architecture](docs/ARCHITECTURE.md) — modules, data flow, schema.
- [Cost methodology](docs/COST-METHODOLOGY.md) — how cost is computed and the confidence levels.
- [Tokens & cache](docs/TOKENS-AND-CACHE.md) — token types, cache breaks, and the relationship to VS Code's Agent Debug / Cache Explorer.
- [Changelog](CHANGELOG.md).

## License

[MIT](LICENSE).
