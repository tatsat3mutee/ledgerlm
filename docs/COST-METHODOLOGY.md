# Cost methodology

AI coding tools don't bill the same way, so a single "cost" number is misleading unless you know where it comes from. This extension is **token-first**: tokens and cache stats are always exact, and a dollar figure is shown only at the confidence level it deserves.

## Confidence levels

Every LLM call is tagged with a `cost_status` when it is synced:

| Call status | Meaning |
|---|---|
| `billed` | Metered cost — a Copilot call carrying `copilotUsageNanoAiu`. |
| `estimate` | API list-price figure — Claude Code / Codex priced from the bundled tables, or OpenCode's recorded cost (its `$0` calls are priced from the tables). |
| `unpriced` | No trustworthy cost — unlisted model, Copilot call from a log that predates the credit field. Tokens still count. Calls that used no tokens at all (aborted/failed requests) are never unpriced: they certainly cost $0. |

Any aggregate (a source card, a session, a model row, the total, an export row) derives its `cost_confidence` from the call counts **inside the selected time window**:

| Level | Shown as | Rule |
|---|---|---|
| `billed` | `$X.XX` | Every call is billed. |
| `estimate` | `≈$X.XX est` | Every call is priced and at least one is an estimate. You may actually pay a flat subscription; this is "what the same tokens would cost on the API." |
| `partial` | `$X.XX ≥` (or `≈$X.XX est ≥`) | Some calls are priced and some are unpriced — the figure is a **lower bound**. Model rows show `⚠ N% unpriced`; rows where nothing is priced show `⚠ no price`. |
| `none` | `—` | No call is priced. Tokens are shown instead. |

> Wrong cost is worse than no cost. We deliberately show `—` or a `≥` lower bound rather than a fabricated number.

### Hiding estimates

`ledgerLM.showEstimatedCost: false` removes estimates **everywhere**: cost cells, the total-cost card, the daily chart's cost line, the status bar, and budget alerts. Only billed Copilot credits are counted; a row that mixes billed and estimated calls shows its billed part with `≥`. Exports always include the full split (`billed_usd`, `estimate_usd`, `cost_confidence`, and per-status call counts).

## How each source is priced

### GitHub Copilot — AI credits
Copilot meters usage in **premium-request credits**, surfaced per call as `copilotUsageNanoAiu` (nano-AI-units). At $0.01 per credit:

```
credits = copilotUsageNanoAiu / 1e9
USD     = copilotUsageNanoAiu / 1e11
```

Calls that carry this field (including an explicit `0`) → `billed`. Calls from logs that predate it → `unpriced`, so a session mixing both is `partial` and one with none is `none` (we do **not** fall back to the token prices in `models.json`, which are nominal and undercount badly — an earlier version did, and it reported ~37× too low). Aborted or failed requests that used no tokens are a known $0.

### Claude Code — API-equivalent estimate
Claude Code has no per-token bill. We estimate what the same usage *would* cost on the Anthropic API, from a bundled price table in [`src/sources/claudeCode/pricing.json`](../src/sources/claudeCode/pricing.json):

```
cost = fresh_input·input + cache_read·cacheRead
     + cache_write·(cacheWrite5m  or  cacheWrite1h)
     + output·output                    ÷ 1,000,000
```

- Rates are listed **per exact model id** (e.g. `claude-opus-4-8`, `claude-haiku-4-5`), including model-specific cache-read rates (some newer models discount cache hits below 0.1×). Ids are normalized before lookup — date suffixes (`-20251001`), Bedrock/Vertex forms, `[1m]`, and dotted versions (`claude-sonnet-4.6`) all resolve to the same entry.
- **Long-context tiers**: models priced by prompt length (e.g. Claude Haiku 5.5 above 100K prompt tokens; legacy Sonnet 4 / 4.5 above 200K) switch to their long-context rates when a call's full prompt (fresh + cache read + cache write) exceeds the threshold.
- The cache-write tier is selected with `ledgerLM.cacheWriteTtl` (5-minute or 1-hour rate). Changing it **recalculates** stored estimates from stored token counts.
- Unlisted models (e.g. `<synthetic>` entries, or a model newer than the table) are `unpriced`: they contribute tokens but **$0**, are flagged `⚠ no price`, and turn the aggregate into a `≥` lower bound. A related model's price is never borrowed.

All-priced sessions are tagged `estimate`.

### Codex CLI — API-equivalent estimate
Codex CLI records token counts per call (`token_count` events with `last_token_usage.{input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens}`) but **no cost**, so USD is estimated from a bundled OpenAI price table in [`src/sources/codex/pricing.json`](../src/sources/codex/pricing.json):

```
fresh_input = input_tokens − cached_input_tokens − cache_write_input_tokens   # input includes both
output      = output_tokens                                                  # already includes reasoning
cost = fresh_input·input$ + cached·cacheRead$ + cache_write·cacheWrite$ + output·output$   ÷ 1,000,000
```

- Rates are listed **per exact model id** (`gpt-5.1-codex`, `gpt-5-mini`, `o4-mini`, …). A trailing snapshot date (`gpt-4o-2024-08-06`) is stripped only when the dated id itself is not listed. Unlisted ids (including unknown variants such as `gpt-4o-mini-search-preview`) are `unpriced`.
- Models with long-context pricing switch rates above 272K input tokens. Models without a cached-input rate bill cached tokens at the input rate.
- OpenAI uses **implicit prompt caching**. Newer Codex versions log cache writes, which are priced at the model's cache-write rate; older ones do not, so cache-write is 0 there. The `cacheWriteTtl` setting does not apply.
- **ChatGPT-plan sign-in**: if you use Codex with a ChatGPT Plus/Pro plan, your real marginal cost is $0 — the estimate is the API-equivalent value of that usage, not a bill.

All-priced sessions are tagged `estimate`.

### OpenCode — cost recorded by the tool
OpenCode computes a per-message `cost` itself (from provider list prices via models.dev) and stores it alongside `tokens.{input, output, reasoning, cache.{read, write}}` in each assistant message. LedgerLM uses that figure **as-is** when it is above 0:

- `tokens.input` is already fresh input (cache reads are recorded separately), so no subtraction is applied.
- Cache reads **and writes** are both recorded.
- Free/subscription providers record `cost: 0`. Those calls are estimated from the bundled tables, or from your own prices. A model in neither is `unpriced`; a model you price at 0 is a known $0.

Because it is a list-price computation rather than a bill, priced calls are tagged `estimate`.

## Updating prices

Each table carries `_meta` provenance (`source` URL and `lastVerified` date). When prices change, add or edit the exact model ids under `models` in [`src/sources/claudeCode/pricing.json`](../src/sources/claudeCode/pricing.json) (Anthropic) or [`src/sources/codex/pricing.json`](../src/sources/codex/pricing.json) (OpenAI), update `lastVerified`, and confirm the numbers at <https://platform.claude.com/docs/en/about-claude/pricing> and <https://developers.openai.com/api/docs/pricing>. Use `aliases` for alternate ids of the same model. Stored estimates are recalculated automatically on the next sync because the tables' fingerprint changes. Copilot needs no maintenance, because it rides on the credit field in your logs. OpenCode uses the tables only for calls it recorded at $0.

## Caveats

- Credits/USD are only as complete as your logs: older Copilot sessions that predate `copilotUsageNanoAiu` show `—`/`≥`.
- The Claude Code, Codex, and OpenCode figures are API-list-price, not your actual subscription cost; treat them as a relative signal, not a bill. Regional/data-residency uplifts, and batch discounts are not modeled. Fast mode is priced only for models that list a fast rate; for others it is `unpriced`.
- When a Claude Code log says how long each cache write lasts, that decides its price. Only older logs, which do not say, use the `cacheWriteTtl` setting.

## Savings

Each saving is the call's cost minus the cost of the same call without the waste, both at list price, scaled to the cost recorded for that call. The rules never claim the same tokens twice, and calls with no reliable price are skipped.

| Finding | What is counted |
|---|---|
| Long sessions | Earlier conversation above 100,000 tokens, at the cache-read price. |
| Returning after a break | The previous prompt, sent again after 5 minutes or more idle: the price paid minus the cache-read price. |
| Model or tool change mid-session | The same calculation, when the model, system prompt, or tools changed. |
| Small jobs on a top-price model | Sessions of 5 calls or fewer and 1,500 output tokens or fewer, on a model at $4 or more per million input tokens, re-priced at Sonnet 5.6 or GPT-6.2 Sol. |
| Large instruction files | The part of each file above 1,500 tokens, at the cache-read price. File size is estimated at 4 characters per token and uses the file as it is today. |

A prompt that shrank by more than half was compacted or cleared on purpose, so it is not counted as waste. Sub-agent calls and Codex cache misses are not counted either. The cost of writing a handoff note, or of starting a new session, is not subtracted, so treat the total as an upper limit.

## Counting each call once

| Case | Rule |
|---|---|
| Claude Code logs one reply on several lines | One call per `message.id`, with the largest output count, because it grows while the reply streams. |
| A sub-agent's final output count was never logged (older Claude Code) | The text it wrote, at 4 characters per token, if that is more than the logged count. |
| A Claude Code session is resumed or forked | A `message.id` already counted in another session is skipped. Older files are read first. |
| Codex repeats a `token_count` | Skipped when the running total has not moved. |
| Codex writes a `token_usage_record` | Used instead of the `token_count` that follows it. |
| A Codex session is forked | Records found in the parent session are skipped. Without the parent's file, everything written in one burst at the fork is skipped. |
| Copilot CLI | One row per request from `session-store.db`; otherwise `session.usage_record` events; otherwise the running totals written when a session closes. |
| Cache writes with a recorded lifetime | Priced at the 5-minute or 1-hour rate the log gives. The `cacheWriteTtl` setting is used only when it gives none. |
| Fast mode in Claude Code | Priced at the model's fast rate. If there is no listed fast rate, the call is unpriced. Codex service tiers are not priced yet. |

## Share of a plan

`client's share = plan price for the period x client's usage / all usage of that tool`

The plan price for a period adds up each day's part of its own month, so a full calendar month costs exactly the monthly price. Usage is weighted by API price, not by token count, because output costs far more than cached input.
