/**
 * @fileoverview Copilot CLI sessions (also used by the Copilot app).
 *
 *   ~/.copilot/session-store.db                    one row per request, written as it happens
 *   ~/.copilot/session-state/<id>/events.jsonl     events; usage comes from, best first:
 *       session.usage_record   one per request
 *       session.shutdown       running totals per model, written when a session closes
 *
 * `inputTokens` includes cache reads and cache writes. Credits are in nano-AIU
 * (1e9 = 1 credit = $0.01), as in the VS Code logs.
 */

const fs = require('fs');
const path = require('path');
const { sharedSqliteFile, columnsOf } = require('../../utils/sqliteFile');

const TABLE = 'assistant_usage_events';
const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

function copilotHome() {
  return process.env.COPILOT_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '', '.copilot');
}

/** The session database and its rows per session, or null when there is none this version understands. */
function readStore(file) {
  if (!fs.existsSync(file)) return null;
  const db = sharedSqliteFile(file);
  const cols = columnsOf(db, TABLE);
  if (!['id', 'session_id', 'model', 'input_tokens', 'created_at'].every((c) => cols.includes(c))) return null;
  const rows = new Map();
  for (const r of db.all(`SELECT session_id, COUNT(*) AS n, MAX(id) AS newest FROM ${TABLE} GROUP BY session_id`)) {
    rows.set(String(r.session_id), { n: Number(r.n), newest: Number(r.newest) || 0 });
  }
  return { file, cols, rows };
}

/** @param {(path:string, message:string)=>void} [onFailure] told when the session database cannot be read */
function discover(onFailure = () => {}) {
  const home = copilotHome();
  const stateDir = path.join(home, 'session-state');
  const storeFile = path.join(home, 'session-store.db');
  let store = null;
  let fallback = false; // the event files stand in for an unreadable database, and can know less
  try {
    store = readStore(storeFile);
  } catch (err) {
    fallback = true;
    onFailure(storeFile, err.message);
  }
  const rows = store ? store.rows : new Map();
  let ids = [];
  try { ids = fs.readdirSync(stateDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { /* no event files */ }

  const out = [];
  for (const id of new Set([...ids, ...rows.keys()])) {
    const events = path.join(stateDir, id, 'events.jsonl');
    const hasEvents = fs.existsSync(events);
    const inStore = rows.get(id);
    if (!hasEvents && !inStore) continue;
    let signature;
    if (inStore) {
      const st = hasEvents ? fs.statSync(events) : { mtimeMs: 0, size: 0 };
      signature = { mtime: Math.max(Math.floor(st.mtimeMs), inStore.newest), size: st.size + inStore.n };
    }
    out.push({
      source: 'copilot',
      sessionId: 'cp:' + id,
      sourcePath: hasEvents ? events : store.file,
      logKey: `copilot-cli:${id}`,
      subFiles: [],
      signature,
      workspace: null,
      fallback,
      _cli: { id, events: hasEvents ? events : null, store: inStore ? store : null },
    });
  }
  return out;
}

function toCall(ts, model, u, aiu, extra = {}) {
  const read = num(u.cacheReadTokens);
  const write = num(u.cacheWriteTokens);
  return {
    ts, model: model || 'unknown',
    inputFresh: Math.max(0, num(u.inputTokens) - read - write),
    cacheRead: read, cacheWrite: write, output: num(u.outputTokens),
    aiu: typeof aiu === 'number' ? aiu : null,
    isSubagent: false, stream: 'main', ...extra,
  };
}

const seconds = (v) => {
  if (typeof v === 'number') return Math.floor(v > 1e12 ? v / 1000 : v);
  // SQLite's CURRENT_TIMESTAMP is UTC without saying so.
  const ms = Date.parse(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d+)?$/.test(v || '') ? v.replace(' ', 'T') + 'Z' : v);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
};

function storeCalls({ file, cols }, id) {
  const pick = (c) => (cols.includes(c) ? c : `NULL AS ${c}`);
  const rows = sharedSqliteFile(file).all(`SELECT model, created_at, input_tokens, ${['output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'total_nano_aiu'].map(pick).join(', ')}
    FROM ${TABLE} WHERE session_id = ? ORDER BY id`, [id]);
  return rows.map((r) => toCall(seconds(r.created_at), r.model, {
    inputTokens: r.input_tokens, outputTokens: r.output_tokens, cacheReadTokens: r.cache_read_tokens, cacheWriteTokens: r.cache_write_tokens,
  }, r.total_nano_aiu));
}

function parse(_path, info) {
  const result = { title: null, workspace: null, calls: [], models: [], firstTs: null, lastTs: null, toolEvents: [], toolUsage: [] };
  const records = [];
  const shutdowns = [];
  const totals = new Map(); // model -> running totals at the last shutdown
  const seen = new Set();
  const tools = new Map();

  let text = '';
  if (info.events) { try { text = fs.readFileSync(info.events, 'utf-8'); } catch { /* the store may still have rows */ } }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    const d = ev && ev.data;
    if (!d || typeof d !== 'object') continue;
    const ts = seconds(ev.timestamp);
    if (ev.type === 'session.start' && d.context && d.context.cwd) result.workspace = String(d.context.cwd);
    else if (ev.type === 'user.message' && !result.title && d.content) result.title = String(d.content).trim().slice(0, 200) || null;
    else if (ev.type === 'tool.execution_start' && d.toolName) {
      const event = { kind: 'tool', name: String(d.toolName), ts, isError: false, durMs: null };
      result.toolEvents.push(event);
      if (d.toolCallId) tools.set(d.toolCallId, event);
    } else if (ev.type === 'tool.execution_complete' && d.success === false && tools.has(d.toolCallId)) tools.get(d.toolCallId).isError = true;
    else if (ev.type === 'subagent.started') result.toolEvents.push({ kind: 'subagent', name: String(d.agentType || d.agentName || 'subagent'), ts, isError: false, durMs: null });
    else if (ev.type === 'session.usage_record' && d.usage) {
      const key = d.sourceSessionId && d.sequence ? `${d.sourceSessionId}:${d.sequence}` : ev.id;
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      if (d.sourceSessionId && d.sourceSessionId !== info.id) continue; // copied from the session that paid for it
      records.push(toCall(ts, d.usage.model, d.usage, d.usage.copilotUsage && d.usage.copilotUsage.totalNanoAiu));
    } else if (ev.type === 'session.shutdown' && d.modelMetrics && !records.length) {
      for (const [model, m] of Object.entries(d.modelMetrics)) {
        if (!m || !m.usage) continue;
        const now = { ...m.usage, aiu: m.totalNanoAiu };
        // A resumed session writes a new running total each time it closes. A lower total
        // means the counters restarted.
        const before = totals.get(model);
        const base = before && num(now.inputTokens) >= num(before.inputTokens) ? before : {};
        totals.set(model, now);
        const since = (k) => Math.max(0, num(now[k]) - num(base[k]));
        const u = { inputTokens: since('inputTokens'), outputTokens: since('outputTokens'), cacheReadTokens: since('cacheReadTokens'), cacheWriteTokens: since('cacheWriteTokens') };
        if (!u.inputTokens && !u.outputTokens) continue;
        // One total for many requests: it must not be read as one enormous prompt.
        shutdowns.push(toCall(ts, model, u, typeof now.aiu === 'number' ? since('aiu') : null, { rollup: true }));
      }
    }
  }

  const stored = info.store ? storeCalls(info.store, info.id) : [];
  result.calls = stored.length ? stored : records.length ? shutdowns.concat(records) : shutdowns;
  for (const c of result.calls) {
    if (c.ts == null) continue;
    if (result.firstTs == null || c.ts < result.firstTs) result.firstTs = c.ts;
    if (result.lastTs == null || c.ts > result.lastTs) result.lastTs = c.ts;
  }
  result.models = [...new Set(result.calls.map((c) => c.model))];
  return result;
}

module.exports = { discover, parse, copilotHome };
