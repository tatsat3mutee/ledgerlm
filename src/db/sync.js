/**
 * @fileoverview Unified sync engine. Discovers sessions from every enabled source,
 * parses changed files incrementally, computes per-call cost, and persists.
 *
 * All sources normalize to the same call shape, so everything below is source-agnostic
 * except the cost basis (Copilot: AI credits; Claude Code / Codex: bundled price
 * tables; OpenCode: cost recorded per message by the tool itself).
 */

const fs = require('fs');
const copilot = require('../sources/copilot');
const claudeCode = require('../sources/claudeCode');
const codex = require('../sources/codex');
const copilotCli = require('../sources/copilot/cli');
const opencode = require('../sources/opencode');
const { closeSharedFiles } = require('../utils/sqliteFile');
const { computeCallCost } = require('../compute/cost');
const { getClaudePricing, getOpenAIPricing, getModelPricing, pricingSignature } = require('../compute/pricing');
const { costConfidence, CONFIDENCE_SQL } = require('../compute/confidence');
const { applyPrivacy, normalizePrivacyMode, isRedacted } = require('../compute/privacy');
const log = require('../utils/logger');

const PARSER_VERSION = 14; // bump to force a full re-sync when parsing logic changes
const ALL_SOURCES = ['claudeCode', 'copilot', 'codex', 'opencode'];
const COST_SIGNATURE_KEY = 'cost_signature';
const PRIVACY_MODE_KEY = 'privacy_mode';
const MAX_REPORTED_FAILURES = 20;

const emptyCauses = () => ({ model_switch: 0, system_prompt_change: 0, tools_changed: 0, eviction: 0 });

const promptTokens = (c) => (c ? (c.inputFresh || 0) + (c.cacheRead || 0) + (c.cacheWrite || 0) : 0);

/**
 * Analyze cache breaks across a session's calls (in order). A break = a call that had a
 * warm cache available (previous call in the same conversation stream read from cache)
 * but itself read ~nothing from it. Calls are grouped by `stream` (main conversation vs.
 * each sub-agent) so unrelated conversations are never compared. Each call is annotated
 * with `cacheBreak` / `cacheBreakCause`.
 *
 * This mirrors what VS Code's Cache Explorer surfaces, derived from token counts + the
 * systemPromptFile/toolsFile sidecar references Copilot logs each request against.
 * @returns {{ total:number, causes:Object, tokens:number, tokenCauses:Object }}
 */
function analyzeCacheBreaks(calls) {
  const causes = emptyCauses();
  const tokenCauses = emptyCauses();
  let total = 0;
  let tokens = 0;
  const streams = new Map(); // stream -> { prev, prevHadCache }

  for (const c of calls) {
    if (c.rollup) continue; // many requests in one total: there is no single prompt to compare
    const key = c.stream || 'main';
    let s = streams.get(key);
    if (!s) { s = { prev: null, prevHadCache: false }; streams.set(key, s); }
    const prev = s.prev;
    // Claude Code reports a re-sent prompt as cache writes, Copilot as fresh input: count both.
    const resent = (c.inputFresh || 0) + (c.cacheWrite || 0);
    const denom = resent + (c.cacheRead || 0);
    const readRatio = denom > 0 ? (c.cacheRead || 0) / denom : 0;
    c.cacheBreak = false;
    c.cacheBreakCause = null;
    // Most of the previous prompt still came from cache: the call just added a lot of new text.
    const keptPrefix = (c.cacheRead || 0) >= 0.5 * promptTokens(prev);
    if (s.prevHadCache && !keptPrefix && denom > 2000 && readRatio < 0.05) {
      total++;
      let cause = 'eviction';
      if (prev && c.model !== prev.model) cause = 'model_switch';
      else if (prev && c.systemPromptFile && prev.systemPromptFile && c.systemPromptFile !== prev.systemPromptFile) cause = 'system_prompt_change';
      else if (prev && c.toolsFile && prev.toolsFile && c.toolsFile !== prev.toolsFile) cause = 'tools_changed';
      causes[cause]++;
      const tokenImpact = resent;
      tokens += tokenImpact;
      tokenCauses[cause] += tokenImpact;
      c.cacheBreak = true;
      c.cacheBreakCause = cause;
    }
    s.prevHadCache = (c.cacheRead || 0) > 0;
    s.prev = c;
  }
  return { total, causes, tokens, tokenCauses };
}

/**
 * Price one normalized call for its source. Sets `cost`, `credits`, and `costStatus`.
 *  - Copilot: premium-request AI credits (copilotUsageNanoAiu). USD = aiu/1e11,
 *    credits = aiu/1e9. A recorded value (including 0) is billed; calls from logs that
 *    predate the field are unpriced (we never guess).
 *  - OpenCode: the per-message cost OpenCode recorded (provider list price) -> estimate.
 *    It records $0 when a subscription pays, so those are estimated from the bundled tables,
 *    as for Claude Code and Codex; an unlisted model stays unpriced.
 *  - Claude Code / Codex: API-equivalent estimate from the bundled tables; models that
 *    are not explicitly listed are unpriced.
 * A call that used no tokens at all (e.g. an aborted or failed request) certainly cost
 * nothing, so it never counts as unpriced.
 */
function priceCall(source, call, config = {}) {
  const noTokens = !((call.inputFresh || 0) + (call.cacheRead || 0) + (call.cacheWrite || 0) + (call.output || 0));
  call.credits = (call.aiu || 0) / 1e9;
  if (source === 'copilot') {
    const metered = typeof call.aiu === 'number' && call.aiu >= 0;
    call.cost = metered ? call.aiu / 1e11 : 0;
    call.costStatus = metered || noTokens ? 'billed' : 'unpriced';
  } else if (source === 'opencode') {
    const pricing = call.cost > 0 ? null : getModelPricing(call.model, config);
    if (!(call.cost > 0)) call.cost = computeCallCost(call, pricing, { cacheWriteTtl: config.cacheWriteTtl });
    call.costStatus = call.cost > 0 || pricing || noTokens ? 'estimate' : 'unpriced';
  } else {
    const pricing = source === 'codex' ? getOpenAIPricing(call.model, config) : getClaudePricing(call.model, config);
    call.cost = computeCallCost(call, pricing, { cacheWriteTtl: config.cacheWriteTtl });
    // Fast mode costs more; without a listed fast price the cost is unknown, not standard.
    const priced = pricing && (!call.fast || pricing.fastMultiplier);
    if (!priced) call.cost = 0;
    call.costStatus = priced || noTokens ? 'estimate' : 'unpriced';
  }
  return call;
}

const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

let _syncing = false;

/**
 * Recalculate stored bundled-table estimates (Claude Code / Codex) from stored token
 * counts when the price tables or cache-write TTL changed since they were computed.
 * No log files are re-read.
 * @returns {number} calls recalculated
 */
function recalculateCosts(db, config = {}) {
  const sig = pricingSignature(config);
  if (db.getMeta(COST_SIGNATURE_KEY) === sig) return 0;

  const rows = db.query(`SELECT call_id, source, model, input_tokens, cache_read_tokens,
      cache_write_tokens, cache_write_1h_tokens, is_fast, output_tokens FROM llm_calls WHERE source IN ('claudeCode', 'codex')`);
  db.transaction(() => {
    db.runMany('UPDATE llm_calls SET cost_usd = $cost, cost_status = $status, is_estimate = $est WHERE call_id = $id',
      rows.map((r) => {
        const call = priceCall(r.source, {
          model: r.model, inputFresh: r.input_tokens, cacheRead: r.cache_read_tokens,
          cacheWrite: r.cache_write_tokens, cacheWrite1h: r.cache_write_1h_tokens, fast: !!r.is_fast, output: r.output_tokens,
        }, config);
        return { $cost: call.cost, $status: call.costStatus, $est: call.costStatus === 'estimate' ? 1 : 0, $id: r.call_id };
      }));
    refreshSessionCostTotals(db, "source IN ('claudeCode', 'codex')");
    // OpenCode mixes its own costs with estimates, and only its log says which is which.
    db.run("UPDATE sync_log SET parser_version = 0 WHERE source = 'opencode'");
    db.setMeta(COST_SIGNATURE_KEY, sig);
  });
  log.log('recalculated costs', { calls: rows.length });
  return rows.length;
}

/** Recompute lifetime session cost columns from their calls. */
function refreshSessionCostTotals(db, where) {
  db.run(`UPDATE sessions SET
      cost_usd = COALESCE((SELECT SUM(c.cost_usd) FROM llm_calls c WHERE c.session_id = sessions.session_id), 0),
      is_estimate = COALESCE((SELECT MAX(c.cost_status = 'estimate') FROM llm_calls c WHERE c.session_id = sessions.session_id), 0),
      has_unknown_model = COALESCE((SELECT MAX(c.cost_status = 'unpriced') FROM llm_calls c WHERE c.session_id = sessions.session_id), 0),
      cost_confidence = COALESCE((SELECT ${CONFIDENCE_SQL} FROM llm_calls c WHERE c.session_id = sessions.session_id), 'none')
    WHERE ${where}`);
}

/** Discover sessions for every enabled source; a failing source never blocks the others. */
function discoverAll(config, result) {
  const sources = Array.isArray(config.sources) ? config.sources : ALL_SOURCES;
  const plan = [
    ['claudeCode', () => claudeCode.discover(config.claudeCodeHome)],
    ['copilot', (onFailure) => copilot.discover(onFailure)],
    ['codex', (onFailure) => codex.discover(config.codexHome, onFailure)],
    ['opencode', (onFailure) => opencode.discover(config.opencodeHome, onFailure)],
  ];
  const descriptors = [];
  for (const [source, discover] of plan) {
    if (!sources.includes(source)) continue;
    try {
      descriptors.push(...discover((path, message) => recordFailure(result, { source, path, message })));
    } catch (err) {
      recordFailure(result, { source, message: 'discovery failed: ' + err.message });
    }
  }
  return descriptors;
}

function recordFailure(result, failure) {
  result.errors++;
  if (result.failures.length < MAX_REPORTED_FAILURES) result.failures.push(failure);
  log.warn('sync error', failure.sessionId || failure.source, failure.message);
}

/** Remove one session's stored usage. Its `sync_log` entries stay, because they are kept per file. */
function removeSession(db, sessionId) {
  for (const table of ['llm_calls', 'tool_events', 'sessions']) db.run(`DELETE FROM ${table} WHERE session_id = $id`, { $id: sessionId });
}

/**
 * Remove persisted sessions belonging to sources no longer supported by LedgerLM
 * (e.g. removed legacy adapters such as Gemini CLI).
 * @returns {number} deleted sessions
 */
function pruneRemovedSources(db) {
  const placeholders = ALL_SOURCES.map((_, i) => `$s${i}`).join(', ');
  const params = {};
  ALL_SOURCES.forEach((s, i) => { params[`$s${i}`] = s; });
  const stale = db.query(`SELECT session_id FROM sessions WHERE source NOT IN (${placeholders})`, params);
  if (!stale.length) return 0;
  db.transaction(() => {
    for (const row of stale) {
      removeSession(db, row.session_id);
      db.run('DELETE FROM sync_log WHERE session_id = $id', { $id: row.session_id });
    }
  });
  log.log('pruned removed sources', { sessions: stale.length });
  return stale.length;
}

/**
 * Reconcile stored session titles/workspaces with `ledgerLM.privacyMode`.
 * - Switching to "redacted" immediately scrubs stored titles and hashes workspace paths.
 * - Switching back to "off" marks sync_log stale so logs re-sync original metadata.
 * @returns {number} rows scrubbed or marked for re-sync
 */
function syncPrivacyMode(db, config = {}) {
  const mode = normalizePrivacyMode(config.privacyMode);
  const prev = normalizePrivacyMode(db.getMeta(PRIVACY_MODE_KEY));
  let changed = 0;

  if (isRedacted(mode)) {
    const rows = db.query('SELECT session_id, title, workspace FROM sessions');
    const toUpdate = [];
    for (const r of rows) {
      const next = applyPrivacy(r, 'redacted');
      if (r.title !== next.title || r.workspace !== next.workspace) {
        toUpdate.push({ $t: next.title, $w: next.workspace, $id: r.session_id });
      }
    }
    if (toUpdate.length || prev !== mode) {
      db.transaction(() => {
        if (toUpdate.length) {
          db.runMany('UPDATE sessions SET title = $t, workspace = $w WHERE session_id = $id', toUpdate);
        }
        db.setMeta(PRIVACY_MODE_KEY, mode);
      });
      changed = toUpdate.length;
      // SQLite keeps overwritten text in the file until its pages are rebuilt.
      if (changed) db.run('VACUUM');
    }
    return changed;
  }

  if (prev !== mode) {
    db.transaction(() => {
      db.run('UPDATE sync_log SET parser_version = 0');
      db.setMeta(PRIVACY_MODE_KEY, mode);
    });
    changed = 1;
  }
  return changed;
}

/**
 * @param {import('./db').Database} db
 * @param {{sources:string[], claudeCodeHome?:string, codexHome?:string, opencodeHome?:string, cacheWriteTtl?:string, privacyMode?:string, pricingOverridePath?:string}} config
 * @returns {Promise<{synced:number, skipped:number, errors:number, failures:Array<{sessionId?:string, source?:string, path?:string, message:string}>, recalculated:number, pruned:number, busy?:boolean}>}
 */
async function fullSync(db, config) {
  const result = { synced: 0, skipped: 0, errors: 0, failures: [], recalculated: 0, pruned: 0 };
  if (_syncing) return { ...result, busy: true };
  _syncing = true;

  try {
    result.pruned = pruneRemovedSources(db);
    result.recalculated = recalculateCosts(db, config);
    const privacyChanged = syncPrivacyMode(db, config);
    let dirty = result.pruned > 0 || result.recalculated > 0 || privacyChanged > 0;
    const descriptors = discoverAll(config, result);

    let lastYield = Date.now();
    let lastPersist = Date.now();
    for (const d of descriptors) {
      try {
        if (syncSession(db, d, config)) { result.synced++; dirty = true; }
        else result.skipped++;
      } catch (err) {
        recordFailure(result, { sessionId: d.sessionId, path: d.sourcePath, message: err.message });
      }
      // Keep the extension host responsive on large histories.
      if (Date.now() - lastYield > 25) { await yieldToEventLoop(); lastYield = Date.now(); }
      if (dirty && Date.now() - lastPersist > 15000) { db.persist(); lastPersist = Date.now(); dirty = false; }
    }
    if (dirty) db.persist();
  } finally {
    closeSharedFiles();
    _syncing = false;
  }
  log.log('fullSync done', { synced: result.synced, skipped: result.skipped, errors: result.errors, recalculated: result.recalculated, pruned: result.pruned });
  return result;
}

/** Combined mtime/size signature across a session's files (main + sub-agents). */
function fileSignature(paths) {
  let mtime = 0, size = 0;
  for (const p of paths) {
    try {
      const st = fs.statSync(p);
      mtime = Math.max(mtime, Math.floor(st.mtimeMs));
      size += st.size;
    } catch { /* missing file */ }
  }
  return { mtime, size };
}

/** Drop messages, and their tool use, already counted in another session: resuming or forking copies the history. */
function dropCopies(db, sessionId, parsed) {
  const ids = parsed.calls.map((c) => c.messageId).filter(Boolean);
  if (!ids.length) return;
  const counted = new Set(db.query(`SELECT message_id FROM llm_calls
    WHERE session_id <> $s AND message_id IN (SELECT value FROM json_each($ids))`, { $s: sessionId, $ids: JSON.stringify(ids) }).map((r) => r.message_id));
  if (!counted.size) return;
  const isNew = (x) => !counted.has(x.messageId);
  parsed.calls = parsed.calls.filter(isNew);
  parsed.toolEvents = parsed.toolEvents.filter(isNew);
  parsed.hasCopies = true;
}

/** Whether a Codex session's usage is stored, under its own id or the short one of older versions. */
function isStored(db, codexId) {
  return !!db.scalar('SELECT 1 FROM llm_calls WHERE session_id IN ($id, $old) LIMIT 1', { $id: 'cx:' + codexId, $old: codex.oldSessionId(`rollout--${codexId}.jsonl`) });
}

const tokensOf = (calls) => calls.reduce((a, c) => a + promptTokens(c) + (c.output || 0), 0);
const storedTokens = (db, sessionId) => db.scalar(`SELECT COALESCE(SUM(input_tokens + cache_read_tokens + cache_write_tokens + output_tokens), 0)
  FROM llm_calls WHERE session_id = $s`, { $s: sessionId });
const storedPath = (db, sessionId) => db.scalar('SELECT source_path FROM sessions WHERE session_id = $s', { $s: sessionId });

/** Sync one session; returns true if (re)synced, false if skipped/empty. */
function syncSession(db, d, config) {
  const files = [d.sourcePath, ...(d.subFiles || [])];
  const logKey = d.logKey || d.sourcePath;
  const sig = d.signature || fileSignature(files);
  if (sig.size === 0) return false;

  const existing = db.queryOne(
    'SELECT mtime, size, parser_version FROM sync_log WHERE file_path = $p',
    { $p: logKey }
  );
  if (existing && existing.mtime >= sig.mtime && existing.size === sig.size && existing.parser_version === PARSER_VERSION) {
    return false;
  }

  let parsed;
  if (d._cli) parsed = copilotCli.parse(d.sourcePath, d._cli);
  else if (d.source === 'copilot') parsed = copilot.parse(d.sourcePath, d.subFiles);
  else if (d.source === 'codex') parsed = codex.parse(d.sourcePath, d.parentFile);
  else if (d.source === 'opencode') parsed = opencode.parse(d.sourcePath, d.subFiles, d._info);
  else parsed = claudeCode.parse(d.sourcePath, d.subFiles);

  if (d.source === 'claudeCode') dropCopies(db, d.sessionId, parsed);
  // No usage at all can also mean an unreadable log, so what is stored stays. When everything was
  // a copy that is counted elsewhere, the rows an earlier version stored for this session have to go.
  const isCounted = parsed.hasCopies && (!parsed.missingAncestor || isStored(db, parsed.missingAncestor));
  if (!parsed.calls.length && !isCounted) return false;
  // A stand-in for a database that is unreadable today only counts when it knows more than that database told us.
  // An OpenCode session that already came from these JSON files never was in that database.
  const isStandIn = d.fallback && !(d.source === 'opencode' && storedPath(db, d.sessionId) === d.sourcePath);
  if (isStandIn && tokensOf(parsed.calls) <= storedTokens(db, d.sessionId)) return false;

  const replaceStored = (insert) => db.transaction(() => {
    removeSession(db, d.sessionId);
    const oldId = d.source === 'codex' ? codex.oldSessionId(d.sourcePath) : null;
    if (oldId) removeSession(db, oldId);
    insert();
    db.run(`INSERT OR REPLACE INTO sync_log (file_path, session_id, source, mtime, size, parser_version, synced_at)
      VALUES ($p, $s, $src, $mt, $sz, $pv, $now)`, {
      $p: logKey, $s: d.sessionId, $src: d.source,
      $mt: sig.mtime, $sz: sig.size, $pv: PARSER_VERSION,
      $now: Math.floor(Date.now() / 1000),
    });
  });
  if (!parsed.calls.length) { replaceStored(() => {}); return true; }

  const agg = {
    input: 0, cacheRead: 0, cacheWrite: 0, output: 0, cost: 0, credits: 0,
    calls: 0, models: new Set(), billedCalls: 0, estimateCalls: 0, unpricedCalls: 0,
  };

  for (const call of parsed.calls) {
    priceCall(d.source, call, config);
    agg.input += call.inputFresh;
    agg.cacheRead += call.cacheRead;
    agg.cacheWrite += call.cacheWrite;
    agg.output += call.output;
    agg.cost += call.cost;
    agg.credits += call.credits;
    agg.calls++;
    agg.models.add(call.model);
    if (call.costStatus === 'billed') agg.billedCalls++;
    else if (call.costStatus === 'estimate') agg.estimateCalls++;
    else agg.unpricedCalls++;
  }

  // Workspace: Claude Code and Codex resolve it during parse (cwd in the log);
  // Copilot and OpenCode resolve it during discovery.
  const rawWorkspace = d.source === 'claudeCode' ? (parsed.workspace || d.projectDirName)
    : d.source === 'codex' ? (parsed.workspace || d.workspace)
    : d.workspace || parsed.workspace;
  const meta = applyPrivacy({ title: parsed.title, workspace: rawWorkspace }, config && config.privacyMode);
  const breaks = analyzeCacheBreaks(parsed.calls);
  const confidence = costConfidence(agg);

  replaceStored(() => {
    db.run(`INSERT INTO sessions (
      session_id, source, title, workspace, start_time, end_time, models_json,
      total_calls, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens,
      cost_usd, ai_credits, is_estimate, cost_confidence, cache_breaks, cache_break_causes_json,
      cache_break_tokens, cache_break_token_causes_json, has_unknown_model, source_path, synced_at
    ) VALUES (
      $id, $src, $title, $ws, $st, $et, $models,
      $calls, $in, $cr, $cw, $out,
      $cost, $credits, $est, $conf, $breaks, $causes,
      $breakTokens, $tokenCauses, $unknown, $path, $now
    )`, {
      $id: d.sessionId,
      $src: d.source,
      $title: meta.title,
      $ws: meta.workspace,
      $st: parsed.firstTs,
      $et: parsed.lastTs,
      $models: JSON.stringify([...agg.models]),
      $calls: agg.calls,
      $in: agg.input,
      $cr: agg.cacheRead,
      $cw: agg.cacheWrite,
      $out: agg.output,
      $cost: agg.cost,
      $credits: agg.credits,
      $est: agg.estimateCalls > 0 ? 1 : 0,
      $conf: confidence,
      $breaks: breaks.total,
      $causes: JSON.stringify(breaks.causes),
      $breakTokens: breaks.tokens,
      $tokenCauses: JSON.stringify(breaks.tokenCauses),
      $unknown: agg.unpricedCalls > 0 ? 1 : 0,
      $path: d.sourcePath,
      $now: Math.floor(Date.now() / 1000),
    });

    db.runMany(`INSERT INTO llm_calls (
        session_id, source, ts, model, input_tokens, cache_read_tokens, cache_write_tokens,
        output_tokens, cost_usd, ai_credits, is_estimate, cost_status, is_subagent,
        cache_break, cache_break_cause, cache_write_1h_tokens, is_fast, is_rollup, message_id
      ) VALUES ($s, $src, $ts, $m, $in, $cr, $cw, $out, $cost, $credits, $est, $status, $sub, $brk, $cause, $cw1h, $fast, $rollup, $mid)`,
      parsed.calls.map((call) => ({
        $s: d.sessionId,
        $src: d.source,
        $ts: call.ts,
        $m: call.model,
        $in: call.inputFresh,
        $cr: call.cacheRead,
        $cw: call.cacheWrite,
        $out: call.output,
        $cost: call.cost,
        $credits: call.credits || 0,
        $est: call.costStatus === 'estimate' ? 1 : 0,
        $status: call.costStatus,
        $sub: call.isSubagent ? 1 : 0,
        $brk: call.cacheBreak ? 1 : 0,
        $cause: call.cacheBreakCause || null,
        $cw1h: call.cacheWrite1h ?? null,
        $fast: call.fast ? 1 : 0,
        $rollup: call.rollup ? 1 : 0,
        $mid: call.messageId || null,
      })));

    db.runMany(`INSERT INTO tool_events (session_id, source, kind, name, ts, is_error, dur_ms)
        VALUES ($s, $src, $kind, $name, $ts, $err, $dur)`,
      (parsed.toolEvents || []).map((e) => ({
        $s: d.sessionId,
        $src: d.source,
        $kind: e.kind,
        $name: e.name,
        $ts: e.ts,
        $err: e.isError ? 1 : 0,
        $dur: typeof e.durMs === 'number' ? e.durMs : null,
      })));
  });

  return true;
}

module.exports = { fullSync, syncSession, analyzeCacheBreaks, priceCall, recalculateCosts, pruneRemovedSources, syncPrivacyMode, PARSER_VERSION };
