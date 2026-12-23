# Architecture

```mermaid
flowchart TB
    subgraph logs ["Local log files (read-only)"]
        CC["~/.claude/projects/**.jsonl<br/>Claude Code"]
        CP["workspaceStorage/**/main.jsonl + sidecars<br/>GitHub Copilot"]
        CX["~/.codex/sessions/**/rollout-*.jsonl<br/>Codex CLI"]
        OC["~/.local/share/opencode/opencode.db<br/>OpenCode"]
    end

    subgraph sources ["src/sources/* — discover() + parse()"]
        SCC["claudeCode/index.js"]
        SCP["copilot/index.js"]
        SCX["codex/index.js"]
        SOC["opencode/index.js"]
    end

    CC --> SCC
    CP --> SCP
    CX --> SCX
    OC --> SOC

    SCC --> NORM
    SCP --> NORM
    SCX --> NORM
    SOC --> NORM

    NORM["normalized call<br/>{ ts, model, inputFresh, cacheRead, cacheWrite,<br/>output, aiu?, cost?, systemPromptFile?, toolsFile?, isSubagent, stream }<br/>+ toolEvents { kind, name, ts, isError, durMs }"]

    NORM --> SYNC["src/db/sync.js<br/>per-call cost status + per-stream cache-break detection"]
    SYNC -.-> COST["src/compute/cost.js + pricing.js<br/>explicit Claude / OpenAI model tables"]
    SYNC -.-> AIU["AI credits<br/>Copilot, aiu / 1e11"]

    SYNC --> DB[("src/db/db.js — sql.js<br/>sessions · llm_calls · tool_events · sync_log · budget_alerts · meta")]
    LOCK["src/db/lock.js<br/>single-writer lock"] -.-> DB
    DB --> READ["src/db/queries.js · compute/budget.js ·<br/>compute/exportReport.js · watch/watcher.js"]
    READ --> RPC["postMessage RPC — src/shared/rpc.js"]
    RPC --> UI["src/ui/ webview<br/>overview · clients · savings · sessions · models · tools"]
```

## Modules

| Path | Responsibility |
|---|---|
| `src/extension.js` | Activation, writer/reader role, RPC handlers, status bar, budget alerts, watcher wiring, export command. |
| `src/sources/<source>/index.js` | Discover sessions and parse logs into the normalized call shape (+ tool events). |
| `src/sources/<source>/paths.js` | Resolve each tool's log location cross-platform. |
| `src/sources/opencode/database.js` | Read OpenCode's SQLite store, both table generations. |
| `src/sources/copilot/cli.js` | Copilot CLI: session store, usage records, and session totals. |
| `src/utils/sqliteFile.js` | Read another tool's live SQLite file, including its WAL, without changing it. |
| `src/sources/toolEvents.js` | Roll per-invocation tool events up into per-name summaries. |
| `src/sources/claudeCode/pricing.json` | Bundled Anthropic per-model prices with provenance (update when prices change). |
| `src/sources/codex/pricing.json` | Bundled OpenAI per-model prices with provenance (update when prices change). |
| `src/compute/cost.js` | Source-agnostic per-call cost from a pricing record (cache tiers, long-context tiers). |
| `src/compute/pricing.js` | Exact-id Claude + OpenAI pricing lookups and the pricing fingerprint. |
| `src/compute/confidence.js` | The single rule turning billed/estimate/unpriced call counts into a confidence level. |
| `src/compute/overview.js` | The Overview and sidebar numbers, from one pass over the window. |
| `src/compute/clients.js` | Folder-to-client links, cost per client, plan shares, and statements. |
| `src/compute/savings.js` | Avoidable spend, and the instruction files sent with every request. |
| `src/compute/budget.js` | Today/week spend (estimates optional) + one-shot budget alerts. |
| `src/compute/privacy.js` | Privacy mode: leaves out titles and turns folders into codes, at sync time and in exports. |
| `src/compute/exportReport.js` | CSV/JSON export rows (same query as the dashboard). |
| `src/db/db.js` | sql.js connection, atomic persistence, read-only reload, migrations. |
| `src/db/lock.js` | Single-writer lock shared by all VS Code windows. |
| `src/db/schema.sql` | Base schema. |
| `src/db/sync.js` | Incremental sync: discover → parse → price/cache-breaks → persist; cost recalculation. |
| `src/db/queries.js` | All read queries (one window/source filtering contract). |
| `src/watch/watcher.js` | `fs.watch` on all source roots → debounced re-sync (live tracking). |
| `src/shared/rpc.js` | postMessage request/response + notifications. |
| `src/shared/formatters.js` | Pure formatting (USD, tokens, day/week keys) shared host + webview. |
| `src/ui/` | Self-contained webview (no bundler): `index.html`, `app.js`, `styles.css`. |

## Design principles

- **Source-agnostic core.** Only the parsers and the pricing lookup branch per source; the DB, queries, dashboard, budgets, and export treat all data uniformly via the normalized call shape.
- **Token-first.** Tokens/cache are always exact; every call carries a cost status and aggregates carry a confidence level (see [cost methodology](COST-METHODOLOGY.md)).
- **One filtering contract.** Every number for a time window is aggregated from the calls (and tool events) whose timestamp is inside it. Sessions appear when they have in-window activity and show in-window numbers plus `lifetime_*` totals. Exports use the same query as the dashboard.
- **Incremental & local.** `sync_log` skips unchanged files by mtime+size+parser version; `PARSER_VERSION` bumps force a re-sync when parsing changes. A pricing fingerprint (price tables + cache-write TTL) stored in `meta` triggers recalculation of stored estimates from stored tokens. All computed data stays in a local SQLite file; source logs are read-only.
- **Safe persistence.** sql.js holds the database in memory; snapshots are written to a temp file, fsynced, and atomically renamed. One VS Code window holds `ai-cost.db.lock` and is the only writer; other windows are read-only, reload when the file changes, and take over when the writer's process is gone or its heartbeat is older than two minutes.
- **Responsive host.** Sync yields to the event loop between sessions and persists on a timer; the webview pages, searches, and sorts sessions on the host.

## Data model

- **`sessions`** — one row per session: metadata (source/workspace/title/time/source path) plus lifetime token/cost sums, `cost_confidence`, and cache-break totals.
- **`llm_calls`** — one row per LLM call: token split, `cost_usd`, `ai_credits`, `cost_status` (`billed`/`estimate`/`unpriced`), `is_subagent`, `cache_break`, `cache_break_cause`. All window-aware figures are aggregated from here.
- **`tool_events`** — one row per tool/skill/hook/sub-agent invocation: `ts`, `is_error`, `dur_ms`.
- **`sync_log`** — incremental-sync bookkeeping (file → mtime/size/parser_version).
- **`budget_alerts`** — fired-once markers per period.
- **`meta`** — key/value state (e.g. `cost_signature`).

Session ids are source-prefixed (`cc:<uuid>` / `cp:<sid>` / `cx:<uuid>` / `oc:<id>`) so sessions from different tools never collide.
