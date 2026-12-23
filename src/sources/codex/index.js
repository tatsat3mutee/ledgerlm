/**
 * @fileoverview Codex CLI source: discover rollout session files and parse usage.
 *
 * Layout:
 *   ~/.codex/sessions/<YYYY>/<MM>/<DD>/rollout-<ts>-<uuid>.jsonl
 *
 * Each line: { timestamp: ISO, type, payload }.
 *   - session_meta:  payload { id, timestamp, cwd, originator, cli_version }
 *   - turn_context:  payload { model, cwd, ... }  (model for subsequent calls)
 *   - event_msg:     payload.type === 'user_message'  -> { message } (title)
 *                    payload.type === 'token_count'   -> { info: { last_token_usage:
 *                      { input_tokens, cached_input_tokens, output_tokens,
 *                        reasoning_output_tokens, total_tokens }, ... } }
 *
 * OpenAI semantics: input_tokens INCLUDES cached reads (cached_input_tokens is a
 * subset), so fresh input = input - cached. output_tokens already includes
 * reasoning tokens. Caching is implicit server-side prompt caching: no cache-write
 * tokens and no write fee -> cacheWrite is always 0 for this source.
 * Codex does not record cost, so USD is always estimated from the bundled price table.
 */

const fs = require('fs');
const zlib = require('zlib');
const path = require('path');
const { getCodexSessionsDir } = require('./paths');

const SOURCE = 'codex';
const FILE_RE = /^rollout-(?:\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-)?([\w-]+)\.jsonl(\.zst)?$/;

/**
 * Discover Codex CLI sessions (one rollout file per session): the
 * sessions/<YYYY>/<MM>/<DD>/ tree, plus archived_sessions/ next to it.
 * @param {string} [override] ledgerLM.codexHome
 */
function discover(override) {
  const sessionsDir = getCodexSessionsDir(override);
  if (!sessionsDir) return [];

  const bySession = new Map();
  const stack = [sessionsDir, path.join(path.dirname(sessionsDir), 'archived_sessions')].map((dir) => ({ dir, depth: 0 })).reverse();
  while (stack.length) {
    const { dir, depth } = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (depth < 4) stack.push({ dir: path.join(dir, e.name), depth: depth + 1 });
        continue;
      }
      const m = FILE_RE.exec(e.name);
      if (!m || (m[2] && !zlib.zstdDecompressSync)) continue;
      const known = bySession.get(m[1]);
      // The same session can exist twice (archived, or compressed): the plain live copy wins.
      if (known && !(known.sourcePath.endsWith('.zst') && !m[2])) continue;
      bySession.set(m[1], {
        source: SOURCE,
        sessionId: 'cx:' + m[1],
        sourcePath: path.join(dir, e.name),
        subFiles: [],
        workspace: null, // resolved from session_meta.cwd during parse
      });
    }
  }
  const out = [...bySession.values()];
  const files = new Map(out.map((d) => [d.sessionId.slice(3), d.sourcePath]));
  for (const d of out) d.parentFile = (id) => files.get(id) || null;
  return out;
}

function readRecords(file) {
  let text;
  try {
    const raw = fs.readFileSync(file);
    text = (file.endsWith('.zst') ? zlib.zstdDecompressSync(raw) : raw).toString('utf-8');
  } catch { return []; }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { const rec = JSON.parse(line); if (rec && typeof rec === 'object') out.push(rec); } catch { /* half-written line */ }
  }
  return out;
}

const counters = (u) => (u ? [u.input_tokens, u.cached_input_tokens, u.cache_write_input_tokens, u.output_tokens, u.total_tokens].map((n) => n || 0).join() : '');
/** The same usage record has the same identity in a session and in a fork that copied it. */
function usageIdentity(rec) {
  const p = rec.payload || {};
  if (rec.type === 'token_usage_record') return p.response_id ? 'r:' + p.response_id : null;
  if (rec.type === 'event_msg' && p.type === 'token_count' && p.info) return `t:${counters(p.info.total_token_usage)}|${counters(p.info.last_token_usage)}`;
  return null;
}

const REPLAY_GAP_MS = 1000;
const REPLAY_MAX_MS = 5000;

/**
 * A forked or spawned session starts with a copy of its parent's history, usage included.
 * Copied records are written in one burst at the fork, or keep the parent's older times.
 * With the parent's file at hand only records found there are skipped; without it, the
 * whole burst is.
 */
function replayFilter(meta, metaTs, parentFile) {
  const parentId = meta.forked_from_id || meta.parent_thread_id
    || (meta.source && meta.source.subagent && meta.source.subagent.thread_spawn && meta.source.subagent.thread_spawn.parent_thread_id);
  const forkedAt = Date.parse(metaTs);
  if (!parentId || !Number.isFinite(forkedAt)) return () => false;
  const file = parentFile ? parentFile(String(parentId)) : null;
  const parent = file ? new Set(readRecords(file).map(usageIdentity).filter(Boolean)) : null;
  let last = forkedAt;
  let inBurst = true;
  return (rec) => {
    const at = Date.parse(rec.timestamp);
    if (!inBurst || !Number.isFinite(at)) return false;
    if (at >= forkedAt) {
      if (at - forkedAt > REPLAY_MAX_MS || at - last > REPLAY_GAP_MS) { inBurst = false; return false; }
      last = Math.max(last, at);
    }
    const id = usageIdentity(rec);
    return parent && id ? parent.has(id) : true;
  };
}

/**
 * Parse a Codex rollout file into normalized calls.
 * @param {string} mainPath
 * @param {(sessionId:string)=>string|null} [parentFile] finds another session's rollout file
 * @returns {{title:string|null, workspace:string|null, calls:Array, models:string[], firstTs:number|null, lastTs:number|null}}
 */
function parse(mainPath, parentFile) {
  const result = { title: null, workspace: null, calls: [], models: [], firstTs: null, lastTs: null };
  const models = new Set();
  let currentModel = null;
  let isReplay = null;
  let isSubagent = false;
  let previousTotal = null;
  let previousInfo = null;
  let hasUsageRecords = false;
  const seenResponses = new Set();

  const addCall = (ts, usage) => {
    const input = usage.input_tokens || 0; // includes cached reads and cache writes
    const cacheRead = Math.min(input, usage.cached_input_tokens || 0);
    const cacheWrite = Math.min(input - cacheRead, usage.cache_write_input_tokens || 0);
    const output = usage.output_tokens || 0; // already includes reasoning tokens
    if (!input && !output) return;
    const model = currentModel || 'unknown';
    models.add(model);
    result.calls.push({ ts, model, inputFresh: input - cacheRead - cacheWrite, cacheRead, cacheWrite, output, isSubagent });
  };

  for (const rec of readRecords(mainPath)) {
    const tsSec = rec.timestamp ? Math.floor(Date.parse(rec.timestamp) / 1000) : null;
    const ts = tsSec != null && !Number.isNaN(tsSec) ? tsSec : null;
    const p = rec.payload;
    if (!p || typeof p !== 'object') continue;

    const seenAt = () => {
      if (ts == null) return;
      if (result.firstTs == null || ts < result.firstTs) result.firstTs = ts;
      if (result.lastTs == null || ts > result.lastTs) result.lastTs = ts;
    };

    if (rec.type === 'session_meta') {
      if (isReplay) continue; // a fork also copies its parent's session_meta
      if (p.cwd) result.workspace = String(p.cwd);
      isSubagent = !!(p.parent_thread_id || (p.source && p.source.subagent));
      isReplay = replayFilter(p, rec.timestamp, parentFile);
      seenAt();
      continue;
    }
    if (rec.type === 'turn_context') {
      if (p.model) currentModel = String(p.model);
      continue;
    }

    const isTokenCount = rec.type === 'event_msg' && p.type === 'token_count';
    if (isReplay && isReplay(rec)) {
      if (isTokenCount && p.info && p.info.total_token_usage) previousTotal = counters(p.info.total_token_usage);
      if (p.type === 'user_message' && !result.title) result.title = clean(p.message); // named after what it continues
      continue;
    }
    seenAt();

    if (rec.type === 'token_usage_record') {
      // Newer versions write this once per response, before its token_count twin.
      if (!p.usage || typeof p.usage !== 'object') continue;
      hasUsageRecords = true;
      if (p.response_id) {
        if (seenResponses.has(p.response_id)) continue;
        seenResponses.add(p.response_id);
      }
      addCall(ts, p.usage);
      continue;
    }
    if (rec.type !== 'event_msg') continue;

    if (p.type === 'user_message' && !result.title) {
      const t = clean(p.message);
      if (t) result.title = t;
      continue;
    }
    if (!isTokenCount || hasUsageRecords) continue;
    const usage = p.info && p.info.last_token_usage;
    if (!usage || typeof usage !== 'object') continue; // rate-limit-only updates carry info: null
    // Codex repeats a token_count without a new request: the running total has not moved.
    const info = JSON.stringify(p.info);
    const total = p.info.total_token_usage ? counters(p.info.total_token_usage) : null;
    if (info === previousInfo || (total !== null && total === previousTotal)) continue;
    previousInfo = info;
    previousTotal = total;
    addCall(ts, usage);
  }

  result.models = [...models];
  return result;
}

function clean(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  if (/^<(environment_context|user_instructions|session_context)/i.test(t)) return null; // injected, not the user
  return t.slice(0, 200);
}

module.exports = { discover, parse, SOURCE };
