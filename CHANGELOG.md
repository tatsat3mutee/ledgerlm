# Changelog

All notable changes.

## 1.1.0

This release brings together 1.0.0 and a separate line of work on privacy, pricing and automatic checks.

### Added
- **Privacy mode** (`ledgerLM.privacyMode`). Leaves out session titles, which come from your prompts, and replaces project folders with codes such as `ws-1a2b3c4d`, in the dashboard, exports, client statements and the database. Projects linked to a client keep their client. Folders that only inherited a client from a parent folder need linking again.
- **Your own prices** (`ledgerLM.pricingOverridePath`). Point it at a JSON file with negotiated rates or models LedgerLM does not know. It applies to Claude Code, Codex, OpenCode's estimates, and the Savings tab. See `docs/pricing-override.example.json`. A price you set also replaces the listed long-prompt price of that model, unless you give one.
- Keyboard shortcuts: `1` to `6` for the tabs, `/` to filter sessions, `r` to sync.
- Click a tool above the chart to see only that tool. Copy a session's ID from its details. Tool errors show as a share of calls.
- **New logo.** An L with the line an accountant draws under a final total, the same line the dashboard draws under your spend.
- **New colours.** Gold from the logo marks money spent, green marks money you could save, and each tool has its own colour. All were checked for colour blindness and contrast in dark and light themes, and high-contrast themes keep their own.
- Every change to `main` is now linted, tested and packaged on GitHub. Added `SECURITY.md` and `CONTRIBUTING.md`.

### Fixed
- Turning on privacy mode rebuilds the database file, so removed titles cannot be read back from it.
- Input and cache counts that grow while Claude Code streams a reply are kept at their final value, like output.
- Changed prices now also update OpenCode's estimates.
- Sessions from tools LedgerLM no longer supports, such as Gemini CLI, are removed.
- The export command uses the period and tool shown in the dashboard.
- **Updating no longer counts some usage twice.** This affected copied Claude Code sessions, forked Codex sessions, and Codex sessions that were archived or compressed since the last sync.
- **"Share of my plans" adds up for All time.** A plan is now charged from the first time anyone used its tool, for every client alike, so together their shares equal the plan.
- The comparison with the period before looks only at the tool you chose.
- A GPT model priced in the shared `models` block of your price file keeps its listed cache price in OpenCode and Savings. A model you price at 0 shows as free, not as "No price".
- Tools, skills and sub-agents are counted once when a Claude Code session is resumed.
- **Clients:** every project can be linked, not only the 50 most expensive. The tab also loads faster with many clients.
- One OpenCode database that cannot be read no longer hides the others. LedgerLM reports it and keeps the numbers it had. The same applies to a database that is busy during a sync. It also closes a database it could not read, so on Windows the other tool can still replace its own file.
- Renaming or moving an OpenCode session shows up here.
- Archived Codex sessions are read when there is no `sessions` folder. Compressed ones that cannot be opened are reported instead of skipped silently.
- Copilot chats are found even if VS Code never had a folder open.
- Sorting sessions by cache follows the percentage shown.
- Session titles no longer show the `<pasted_content>` tags that Claude Code puts around pasted text.

## 1.0.0

### Fixed - numbers that were wrong
- **Claude Code output was undercounted.** A reply is logged several times while it streams, with a growing output count. LedgerLM kept the first count; it now keeps the last.
- **Codex was overcounted.** Codex repeats usage records, and copies a session's history when it is forked or spawns a sub-agent. Both are now counted once.
- **OpenCode was missing.** OpenCode has kept its data in a SQLite database since version 1.2. LedgerLM now reads it, along with the older JSON files.
- **Copilot sub-agents were missing.** They have their own log files. Chats started without an open folder are now read too.
- **Resumed Claude Code sessions were counted twice.** A resumed session starts with a copy of the original.
- **One-hour cache writes** are priced at the one-hour rate when the log records it, and fast mode at its own price.
- **Cache breaks in Claude Code were missed**, because it records a re-sent prompt as cache writes.
- OpenCode records $0 when a subscription pays. Those calls are now estimated, like Claude Code and Codex.

### Added
- **Clients:** link projects to clients, see what each one cost, and save a statement to print or as a CSV. Charge at API prices, or as a share of your monthly plans.
- **Savings:** a dollar figure for each kind of waste, and a prompt that asks your agent for a handoff note so you can continue in a fresh session.
- **Copilot CLI** sessions, and archived or compressed Codex sessions.
- A forecast for the month, and a comparison with the period before.
- The sidebar shows this month, today, and your top projects.
- **Connected tools** shows what was found for each tool, and how to turn on Copilot's logs.
- Prices for Claude Opus 5.6, Sonnet 5.6, Fable 5.2, and Mythos 5.2, and GPT-6.3 Astra, 6.2 Sol, and 6.1 Terra.

### Changed
- **New dashboard.** It opens on this month's spend instead of all-time tokens. The daily chart has one scale and shows cost or tokens, not both on two hidden scales.
- Much faster on long histories.

### Upgrade notes
- Logs are read again once after updating. Expect your numbers to change: the old ones were wrong.

## 0.10.1

### Fixed
- **False "⚠ no price" on Copilot models.** Aborted or failed requests (no tokens used) and calls whose `copilotUsageNanoAiu` is an explicit `0` are now treated as a known $0 instead of unpriced, so models billed in credits no longer show the badge.
- **Clearer badge.** `⚠ no price` now means no call of that model has a reliable price; when only some calls are unpriced (e.g. logged before Copilot recorded credits) the row shows `⚠ N% unpriced` with exact counts in the tooltip.
- Parser version bump: logs are re-synced once to apply the new classification.

## 0.10.0

### Fixed - accuracy
- **One time-window contract everywhere.** Totals, sessions, latest session, per-model tables, cache-break stats, agent/tool usage, and exports are all aggregated from the calls inside the selected window. A session that crosses the window boundary now shows its in-window numbers (with the whole-session size noted) instead of lifetime totals, and exports reconcile exactly with the dashboard.
- **Cost confidence survives aggregation.** Every call is classified `billed`, `estimate`, or `unpriced`; per-source cards, totals, models, sessions, and exports derive `billed` / `estimate` / `partial` (lower bound, `≥`) / `none` from those counts. Copilot calls without credit data no longer appear as `$0.00`.
- **Explicit model pricing.** Bundled Anthropic and OpenAI tables now list exact model ids (with long-context tiers and per-model cache rates, verified 2026-10-18 against the official pricing pages) instead of substring "family" matching. Unlisted variants (e.g. `gpt-4o-mini-*`, a future `claude-sonnet-9`) are reported as unpriced rather than borrowing a related model's price.
- **Changing pricing inputs recalculates history.** Editing `ledgerLM.cacheWriteTtl` or shipping new price tables recalculates stored estimates from stored token counts (no log re-parsing).
- **Cache-break analysis per conversation stream.** Claude Code sub-agent and sidechain calls are no longer compared against the main conversation, and OpenCode messages are analyzed in chronological order.
- **Agent/tool usage filters by invocation time.** Tool, skill, hook, and sub-agent invocations are stored individually, so a window counts only invocations inside it. Claude Code tool calls are now counted from every line of a response that is split across several log lines (previously only the first line's tools were counted), tool errors are detected from `tool_result` blocks, and average durations ignore invocations without a reported duration.
- **`ledgerLM.showEstimatedCost` applies everywhere.** When off, estimates are excluded from the total-cost card, chart cost line, status bar, and budget alerts - not just individual cells.

### Fixed - reliability
- **Crash-safe persistence.** The database is written to a temp file, fsynced, then atomically renamed; an unreadable database is backed up and rebuilt instead of breaking activation.
- **Multiple VS Code windows.** A single-writer lock makes one window responsible for syncing; other windows open the data read-only (shown as a `read-only` badge), pick up new snapshots automatically, and take over if the writer closes, crashes, or stops refreshing its heartbeat.
- **Dashboard available during the first sync.** The panel answers from already-stored data while a long startup sync runs, then refreshes when it finishes.
- **Honest sync results.** Sync always ends with a completion or error notification (no stuck "Syncing…"), per-session failures are counted and reported with a link to the output channel, and a sync requested while one is running is queued instead of dropped.
- **Responsive extension host.** Large syncs yield to the event loop and persist on a timer instead of every 10 sessions.

### Changed - dashboard
- README screenshots refreshed for the new cost labels (`≥` lower bounds, estimates) and dashboard.
- Sessions are paged, searched, and sorted on the host (no silent 300/500 row cap).
- Session rows and sort headers are keyboard accessible (Enter/Space, arrow keys); "Open raw log" is a real button and only opens paths LedgerLM recorded.
- Webview requests time out instead of hanging, stale responses can no longer overwrite a newer filter, and custom date ranges are restored with the rest of the view state.
- Exports include `cost_confidence`, billed/estimate split, priced/unpriced call counts, in-window first/last call times, and lifetime totals, and neutralize spreadsheet formula injection.

### Upgrade notes
- The parser version is bumped, so existing logs are re-synced once. Sessions whose source logs were already deleted keep their tokens, costs, and tool counts; their per-call cache-break detail cannot be reconstructed and shows as zero breaks.

## 0.9.0

### Added - Codex CLI and OpenCode as sources
- **Codex CLI tracking** - reads rollout session files from `~/.codex/sessions/<Y>/<M>/<D>/rollout-*.jsonl` (`token_count` events, model from `turn_context`, workspace from `session_meta.cwd`). Codex doesn't record cost, so USD is an **≈ API-equivalent estimate** from a bundled OpenAI price table (GPT-5 family, codex-mini, GPT-4.1, o3/o4-mini). OpenAI caching is implicit: cached reads bill at ~10% of input and there is **no cache-write fee**. New setting `ledgerLM.codexHome` (or `$CODEX_HOME`).
- **OpenCode tracking** - reads session storage from `~/.local/share/opencode` (both the global and per-project `storage/session/` layouts). OpenCode records **cost and full token splits itself** (`tokens.{input,output,reasoning,cache.{read,write}}`) - the only estimate-class source with real cache-write counts. Session title/workspace come from `session/info/`. New setting `ledgerLM.opencodeHome`.
- **UI** - Codex (green) and OpenCode (amber) source filters, cards, chart series, legend entries, and source tags.

### Changed - filter controls
- **Source selector is now a dropdown** (All sources / Claude Code / Copilot / Codex / OpenCode) instead of a button row, keeping the toolbar compact with four sources.
- **Time window presets** are now 1h / 3h / 6h / 12h / 24h / 48h (plus All time, 7 days, and custom range).

### Removed - Gemini CLI source
- Gemini CLI tracking (parser, bundled price table, `ledgerLM.geminiCliHome` setting, UI series) has been removed in favor of the two new sources. Previously synced Gemini sessions disappear on the next full re-sync (parser version bump).

## 0.8.1

### Fixed - documentation
- Replaced broken README screenshots (previous captures were rendered at a narrow width) with proper full-width dashboard, light-theme, and Agents & Tools images.

## 0.8.0

### Changed - rebrand to LedgerLM
- **TokenLens is now LedgerLM.** New extension ID (`TatsatP.ledgerlm`), display name, dashboard title, activity-bar label, status bar, command titles, and output channel.
- Settings moved to the `ledgerLM.*` namespace. Existing `tokenLens.*` (and older `aiCostTracker.*`) values are still read as fallbacks, so no reconfiguration is needed.
- Legacy `tokenLens.*` commands remain registered as aliases.
- Export filenames now use the `ledgerlm-` prefix.

## 0.7.3

### Changed - metadata and content polish
- Updated Marketplace metadata wording for a cleaner, generic TokenLens description.
- Standardized README wording to a professional local-first tone.
- Replaced long-dash punctuation in key user-facing content with plain hyphen style.

## 0.7.2

### Fixed — layout & theming
- **Sessions table no longer overflows the window** — Title and Workspace columns now scale with the panel width, so Cost and When are always visible.
- **Light-theme readability** — badges (`⚠ no price`, `sub`) and all tile/bar backgrounds now derive from theme colors instead of dark-only values.
- Token deep dive: token types render as tiles (value + share), plus a colored cache-hit-rate bar.
- Zero-value cache-write tiles/columns are hidden for sources that never report them (Copilot, Gemini CLI).
- Session titles strip leading markdown (`**`, `#`, backticks) and clamp to one line.

## 0.7.1

### Changed — UI polish
- **Refreshed dashboard styling** — metric cards get a rounded look with a colored source accent and lift-on-hover; panel headers carry a small accent bar.
- **Stat tiles** — the Latest Session and Token deep-dive stats are now laid out as tidy responsive tiles instead of a flat row.
- **Latest Session panel** — clearer hero header with the source tag, title, and a "last active" time badge; accent-tinted border.
- **Token bar** — slightly taller, rounded, with crisper segment dividers.

### Fixed
- Gemini CLI session IDs now display without the internal `gm:` prefix in the Latest Session and session-detail views.

## 0.7.0

### Added — Gemini CLI as a third source
- **Gemini CLI tracking** — reads auto-saved session files from `~/.gemini/tmp/<project_hash>/chats/` (both the current `.jsonl` and legacy `.json` formats). Subagent transcripts are matched to their parent session. Workspace comes from the recorded `.project_root`.
- **Gemini cost estimates** — Gemini CLI doesn't record cost, so USD is an **≈ API-equivalent estimate** from a bundled Gemini price table (2.5 Pro/Flash/Flash-Lite, 2.0, 1.5 families). Gemini uses *implicit* caching: cached reads are billed at ~25% of input price and there is **no cache-write fee** — cache-write always shows 0 for this source. If you're on the free tier, the real cost is $0; hide estimates with `tokenLens.showEstimatedCost`.
- **New setting** `tokenLens.geminiCliHome` — override `~/.gemini` (or set `$GEMINI_CLI_HOME`).
- **UI** — Gemini CLI source filter, card, chart series (teal), legend entry, and source tag.
- **Marketplace icon** (`media/icon.png`, generated via `npm run make:icon`).

### Changed
- Display name is now **TokenLens — AI Usage & Cost**.
- Improved badge contrast (`sub` / `⚠` badges).
- Parser version bumped → first sync after upgrading re-reads all sessions once.

## 0.6.0

### Changed
- **Renamed to TokenLens** (display name, dashboard title, activity-bar, status bar, command titles).

### Added / Fixed
- **Cleaner titles** — a pasted URL no longer becomes the session title (leading URLs stripped, whitespace collapsed).
- **Richer Latest Session header** — shows the session id, started + last-active timestamps, and workspace chip alongside the title and source badge.
- **Cache-break token impact** — deep dive and expanded session rows now show how many fresh input tokens were re-sent on cache-break calls, including per-cause impact chips.
- **Richer expanded session rows** — expanded rows now include workspace, session id, started/last-active timestamps, and break-impact total above the per-model table.
- Removed the unreliable **Open Copilot chat** link; VS Code's internal chat-session URI can open a never-ending loading tab for local debug-log sessions, so TokenLens keeps the dependable **Open raw log** action.

## 0.5.0

### Added — cache-break cause classification
- Each cache break is now classified by **cause** — `model switch` / `sys-prompt change` / `tools changed` / `eviction (compaction/TTL)` — derived from the model id and Copilot's `systemPromptFile`/`toolsFile` sidecar references (the same signals VS Code's Cache Explorer uses).
- **Deep-dive panel** shows cache breaks by cause for the current window; **session detail** shows the per-session cause breakdown.
- See [docs/TOKENS-AND-CACHE.md](docs/TOKENS-AND-CACHE.md).

## 0.4.0

### Added — deeper VS Code integration
- **Persisted filters** — the selected time window, source, sort, and search now survive panel reloads and tab switches (webview state API).
- **Jump to source** — expand a session and click **Open raw log ↗** to open its JSONL in the editor.
- **Current-workspace marker** — sessions belonging to a folder open in this VS Code window are marked with a `●` accent chip (`workspace.workspaceFolders`).

### Fixed (0.3.1, folded in)
- Workspace shown as a **clean repo chip** (de-duplicated path, `.code-workspace` stripped) instead of raw nested paths.
- Per-model cost shows **`—`** for credit-less Copilot models instead of a misleading `$0.00`.
- Footer rewritten as a compact legend bar.

## 0.3.0

### Changed — cost you can trust
- **Token-first.** Cost is now shown only at the confidence level it deserves; tokens/cache stats are always exact.
- **Dropped the Copilot token-price fallback.** Copilot cost comes solely from premium-request **AI credits** (`copilotUsageNanoAiu`). Sessions without credit data show `—` (was a wrong ~37×-too-low number) or `≥` (floor) when only some calls carry credits.
- **Claude Code estimate** is clearly labeled `≈ … est` and can be hidden with `tokenLens.showEstimatedCost`.

### Added
- **Token deep-dive panel** — fresh/cached/cache-write/output proportion bar, cache efficiency, tokens served from cache, cache writes, and cache breaks.
- **Cache-break detection** per session (warm cache lost), aggregated over the time window; Copilot `systemPromptFile`/`toolsFile` captured for future cause classification.
- **Cost-confidence** model (`billed` / `partial` / `estimate` / `none`) on every session.
- **Documentation** — `docs/COST-METHODOLOGY.md`, `docs/TOKENS-AND-CACHE.md` (incl. relationship to VS Code's Agent Debug / Cache Explorer), `docs/ARCHITECTURE.md`.

### Fixed
- Workspace/repo names no longer show URL-encoding (`Sem%204` → `Sem 4`).
- Webview hardened: a failure in one panel can no longer blank the whole dashboard.

## 0.2.0

### Added
- **Time-window selector** (All / 6h / 12h / 24h / 48h / 72h / 7 days / custom) filtering every panel.
- **Per-model token split** (fresh/cached/cache-write/output) with color-coded cache-hit.
- **Sub-agent** and **unknown-model** badges.
- **Click-to-expand** session rows (inline per-model detail) and **sortable** columns.
- **Latest Session** panel.

### Fixed
- HiDPI canvas sizing bug that made the daily chart render oversized.

## 0.1.0

- Initial release. Unified Claude Code + Copilot tracking from local logs, sql.js storage, dashboard with cards/chart/tables, source filter, AI-credit cost for Copilot, API-equivalent estimate for Claude Code, budget alerts, live `fs.watch` tracking, CSV/JSON export.
