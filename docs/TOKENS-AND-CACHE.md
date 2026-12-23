# Tokens & cache deep dive

Tokens are the exact, source-of-truth signal in this extension. This page explains the token types, how prompt caching shows up, what a "cache break" is, and how all of it relates to VS Code's built-in **Agent Debug / Cache Explorer**.

## Token types

Every LLM call is normalized to four token counts:

| Type | Claude Code field | Copilot derivation | Codex CLI derivation | OpenCode field | Meaning |
|---|---|---|---|---|---|
| **Fresh input** | `usage.input_tokens` | `inputTokens − cachedTokens` | `input_tokens − cached_input_tokens` | `tokens.input` | New prompt tokens processed at full price. |
| **Cached read** | `usage.cache_read_input_tokens` | `cachedTokens` | `cached_input_tokens` | `tokens.cache.read` | Prompt prefix served from cache (~0.1× input cost). |
| **Cache write** | `usage.cache_creation_input_tokens` | (not exposed) | always 0 (implicit caching, no write fee) | `tokens.cache.write` | Tokens written into the cache (1.25×/2× input). |
| **Output** | `usage.output_tokens` | `outputTokens` | `output_tokens` (includes reasoning) | `tokens.output` | Generated tokens (reasoning/thinking tokens bill as output). |

> Important difference: Anthropic's `input_tokens` and OpenCode's `tokens.input` **exclude** cached reads, while Copilot's `inputTokens` and Codex's `input_tokens` **include** them — so for those sources we subtract cached tokens to get fresh input. This is handled in each source parser.

## Cache hit & efficiency

```
cache hit / efficiency = cached_read / (fresh_input + cached_read)
```

Shown per session, per model, and overall, color-coded: **green ≥70%**, **amber 40–69%**, **red <40%**. High cache hit means the agent is reusing a stable prompt prefix; low or collapsing hit means the cache keeps getting invalidated.

## Cache breaks

A **cache break** is a call where a warm cache *was* available (the previous call **in the same conversation stream** read from cache) but this call read essentially nothing from it — the prefix was invalidated and re-sent at full price. We count one per such transition (on non-trivial requests, ≥2000 prompt tokens, cache-read ratio <5%). Claude Code's main conversation, each sidechain, and each sub-agent transcript are separate streams (they have separate prompt caches), so switching between them is never miscounted as a break; OpenCode messages are ordered by time before analysis. Each break is recorded on its call, so the counts and token impact shown always cover the selected time window.

Why caches break (prefix-cache rules: any byte change in the prefix invalidates everything after it):

| Cause | Signal in the logs |
|---|---|
| Model switch | `model` changed between consecutive calls |
| System prompt rebuilt | Copilot `systemPromptFile` changed (e.g. `system_prompt_0.json` → `system_prompt_1.json`) |
| Tools changed | Copilot `toolsFile` changed (`tools_0.json` → `tools_1.json`) |
| Compaction / eviction | History trimmed to fit context, or provider cache TTL expired (no other identifiable cause) |

The dashboard surfaces a **cache-breaks count** per session and in the deep-dive panel, **classified by cause** (`model switch` / `sys-prompt change` / `tools changed` / `eviction`). It also shows **cache-break token impact**: the fresh input and cache-write tokens on break calls (Claude Code records a re-sent prompt as cache writes), which approximates how many prompt tokens were re-sent at full price because the warm prefix was lost. Classification uses the model id plus Copilot's `systemPromptFile`/`toolsFile` sidecar references between consecutive calls. A call that read back at least half of the previous prompt is not a break, however much new text it added. Copilot shows more breaks than Claude Code because it rebuilds prompts/tools more often.

> **Codex CLI caveat:** OpenAI uses *implicit* prompt caching managed server-side — there are no explicit cache writes or TTLs to lose, so "cache break" semantics are weaker for this source. A drop to 0 cached tokens usually just means the implicit cache didn't match, not that a paid warm cache was evicted (and there's no cache-write fee to waste). Treat Codex cache-break counts as informational only. OpenCode's cache fields follow whichever provider the call went through, so Anthropic-backed calls have full cache-write semantics.

## Relationship to VS Code's Agent Debug / Cache Explorer

VS Code ships a built-in **Cache Explorer** under *Agent Debug Logs* for GitHub Copilot. It does **structural prefix diffing** — it compares the actual prompt content of consecutive requests, character by character, to show exactly which bytes changed and broke the cache. It reads the same per-session artifacts this extension does:

```
GitHub.copilot-chat/debug-logs/<session>/
├── main.jsonl            ← per-call events (token counts, systemPromptFile, toolsFile, requestShape)
├── models.json           ← model metadata
├── system_prompt_0.json  ← system-prompt snapshots (sidecar; referenced by systemPromptFile)
├── system_prompt_1.json
├── tools_0.json          ← tool-catalog snapshots (referenced by toolsFile)
├── tools_1.json
└── runSubagent-*.jsonl    ← sub-agent call streams
```

**How this extension differs and complements it:**

- **Cache Explorer:** precise, structural, but only for the current/recent Copilot sessions and Copilot only.
- **LedgerLM:** token-count + file-reference heuristics (less byte-precise), but adds **historical persistence** (survives log cleanup, stored in SQLite), **cross-session aggregates** (cache-break counts and token impact over a time window), and **cross-tool coverage** (Claude Code, Copilot, Codex, *and* OpenCode in one view).

Use Cache Explorer to debug *why a specific request* broke the cache; use LedgerLM to see *patterns and totals* over time and across all your AI tools.

### Roadmap

Cause classification (model switch / system-prompt change / tools change / eviction) is implemented as of 0.5.0. Token impact per cause is implemented as of 0.6.0. A future version could add byte-level structural prefix diffing (like Cache Explorer) by reading the `system_prompt_*.json` / `tools_*.json` sidecar contents.
