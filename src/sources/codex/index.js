/**
 * @fileoverview Codex CLI source: discover rollout session files and parse usage.
 *
 * Layout:
 *   ~/.codex/sessions/<YYYY>/<MM>/<DD>/rollout-<ts>-<uuid>.jsonl
 *   ~/.codex/archived_sessions/rollout-<ts>-<uuid>.jsonl(.zst)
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
const { getCodexRoots } = require('./paths');

const SOURCE = 'codex';
const FILE_RE = /^rollout-(?:\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-)?([\w-]+)\.jsonl(\.zst)?$/;

const OLD_ID_RE = /^rollout-.*-([0-9a-fA-F-]{8,})\.jsonl(\.zst)?$/;

/** The id that versions before 1.0 stored this session under: only the last part of the file name. */
function oldSessionId(file) {
  const m = OLD_ID_RE.exec(path.basename(file));
  return m ? 'cx:' + m[1] : null;
}

/**
 * Discover Codex CLI sessions (one rollout file per session): the
 * sessions/<YYYY>/<MM>/<DD>/ tree, plus archived_sessions/ next to it.
 * @param {string} [override] ledgerLM.codexHome
 * @param {(path:string, message:string)=>void} [onFailure] told about sessions that cannot be read
 */
function discover(override, onFailure = () => {}) {
  const bySession = new Map();
  const unsupported = new Map(); // session -> compressed file this Node version cannot open
  const stack = getCodexRoots(override).map((dir) => ({ dir, depth: 0 })).reverse();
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
      if (!m) continue;
      if (m[2] && !zlib.zstdDecompressSync) { unsupported.set(m[1], path.join(dir, e.name)); continue; }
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
  const skipped = [...unsupported].filter(([id]) => !bySession.has(id)).map(([, file]) => file);
  if (skipped.length) onFailure(skipped[0], `${skipped.length} compressed session${skipped.length === 1 ? '' : 's'} cannot be opened by this version of VS Code. Update VS Code to include them.`);
  const out = [...bySession.values()];
  const files = new Map(out.map((d) => [d.sessionId.slice(3), d.sourcePath]));
  for (const d of out) d.parentFile = (id) => files.get(id) || null;
  return out;
}

/** Records of a rollout file; none if it was moved away since discovery. Throws if it is damaged. */
function readRecords(file) {
  let raw;
  try { raw = fs.readFileSync(file); } catch (err) { if (err.code === 'ENOENT') return []; throw err; }
  const text = (file.endsWith('.zst') ? zlib.zstdDecompressSync(raw) : raw).toString('utf-8');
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

/** The session this one was forked or spawned from, or null. */
function parentOf(meta) {
  const spawn = meta.source && meta.source.subagent && meta.source.subagent.thread_spawn;
  const id = meta.forked_from_id || meta.parent_thread_id || (spawn && spawn.parent_thread_id);
  return id ? String(id) : null;
}

/** The nearest session in this chain of forks, from `id` back to the original, whose log cannot be read; null if all can. */
function missingAncestor(id, parentFile) {
  const visited = new Set();
  while (id && !visited.has(id)) {
    visited.add(id);
    const file = parentFile ? parentFile(id) : null;
    if (!file) return id;
    let meta;
    try { meta = readRecords(file).find((r) => r.type === 'session_meta'); } catch { return id; }
    id = meta && meta.payload ? parentOf(meta.payload) : null;
  }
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
  const parentId = parentOf(meta);
  const forkedAt = Date.parse(metaTs);
  if (!parentId || !Number.isFinite(forkedAt)) return () => false;
  const file = parentFile ? parentFile(parentId) : null;
  let parent = null;
  try { if (file) parent = new Set(readRecords(file).map(usageIdentity).filter(Boolean)); } catch { /* as if the parent were gone */ }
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
 * @returns {{title:string|null, workspace:string|null, calls:Array, models:string[], firstTs:number|null, lastTs:number|null, hasCopies:boolean, missingAncestor:string|null}}
 *   `hasCopies`: usage was left out because it belongs to the session this one was forked from
 *   `missingAncestor`: only copies were found, and this session, which may own them, has no readable log
 */
function parse(mainPath, parentFile) {
  const result = { title: null, workspace: null, calls: [], models: [], firstTs: null, lastTs: null, hasCopies: false, missingAncestor: null };
  const models = new Set();
  let currentModel = null;
  let isReplay = null;
  let forkedFrom = null;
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
      forkedFrom = parentOf(p);
      seenAt();
      continue;
    }
    if (rec.type === 'turn_context') {
      if (p.model) currentModel = String(p.model);
      continue;
    }

    const isTokenCount = rec.type === 'event_msg' && p.type === 'token_count';
    if (isReplay && isReplay(rec)) {
      if (usageIdentity(rec)) result.hasCopies = true;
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
  if (result.hasCopies && !result.calls.length) result.missingAncestor = missingAncestor(forkedFrom, parentFile);
  return result;
}

function clean(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  if (/^<(environment_context|user_instructions|session_context)/i.test(t)) return null; // injected, not the user
  return t.slice(0, 200);
}

module.exports = { discover, parse, oldSessionId, SOURCE };
