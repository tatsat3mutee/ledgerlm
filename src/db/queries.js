/**
 * @fileoverview Read queries for the dashboard, status bar, and export.
 *
 * One filtering contract everywhere: every figure is aggregated from llm_calls whose
 * timestamp falls inside the window (`fromTs`/`toTs`, unix seconds), optionally limited
 * to one `source`. A session appears when it has at least one call in the window and its
 * numbers are the in-window part; lifetime totals are returned separately as
 * `lifetime_*`. With no window, calls with a null timestamp are included too.
 */

const { costConfidence } = require('../compute/confidence');

const SOURCES = ['claudeCode', 'copilot', 'codex', 'opencode'];
const CAUSES = ['model_switch', 'system_prompt_change', 'tools_changed', 'eviction'];
const MAX_PAGE = 500;

/** Sanitize filter input (it arrives from the webview). */
function normalizeFilter({ source, fromTs, toTs } = {}) {
  return {
    source: SOURCES.includes(source) ? source : undefined,
    fromTs: Number.isFinite(fromTs) ? Math.floor(fromTs) : undefined,
    toTs: Number.isFinite(toTs) ? Math.floor(toTs) : undefined,
  };
}

/** WHERE conditions for a table aliased `alias` with `source` and `ts` columns. */
function windowConds(alias, opts) {
  const { source, fromTs, toTs } = normalizeFilter(opts);
  const conds = [];
  const params = {};
  if (source) { conds.push(`${alias}.source = $source`); params.$source = source; }
  if (fromTs !== undefined) { conds.push(`${alias}.ts >= $from`); params.$from = fromTs; }
  if (toTs !== undefined) { conds.push(`${alias}.ts <= $to`); params.$to = toTs; }
  return { conds, params };
}

const whereOf = (conds) => (conds.length ? 'WHERE ' + conds.join(' AND ') : '');
const bindOf = (params) => (Object.keys(params).length ? params : undefined);

/** Aggregate columns over llm_calls aliased `c` (tokens, cost split, confidence inputs, cache breaks). */
const CALL_AGG = `
  COUNT(*) AS calls,
  COALESCE(SUM(c.input_tokens),0) AS input_tokens,
  COALESCE(SUM(c.cache_read_tokens),0) AS cache_read_tokens,
  COALESCE(SUM(c.cache_write_tokens),0) AS cache_write_tokens,
  COALESCE(SUM(c.output_tokens),0) AS output_tokens,
  COALESCE(SUM(c.cost_usd),0) AS cost_usd,
  COALESCE(SUM(CASE WHEN c.cost_status = 'estimate' THEN c.cost_usd ELSE 0 END),0) AS estimate_usd,
  COALESCE(SUM(c.ai_credits),0) AS ai_credits,
  COALESCE(SUM(c.cost_status = 'billed'),0) AS billed_calls,
  COALESCE(SUM(c.cost_status = 'estimate'),0) AS estimate_calls,
  COALESCE(SUM(c.cost_status = 'unpriced'),0) AS unpriced_calls,
  COALESCE(SUM(c.cache_break),0) AS cache_breaks,
  COALESCE(SUM(CASE WHEN c.cache_break = 1 THEN c.input_tokens + c.cache_write_tokens ELSE 0 END),0) AS cache_break_tokens,
  COALESCE(MAX(c.is_subagent),0) AS has_subagent,
  MIN(c.ts) AS first_ts,
  MAX(c.ts) AS last_ts,
  ${CAUSES.map((k) => `COALESCE(SUM(c.cache_break_cause = '${k}'),0) AS brk_${k},
  COALESCE(SUM(CASE WHEN c.cache_break_cause = '${k}' THEN c.input_tokens + c.cache_write_tokens ELSE 0 END),0) AS brk_tok_${k}`).join(',\n  ')}`;

/** Derive confidence/estimate/unknown flags and cause breakdowns for an aggregated row. */
function finishRow(row) {
  if (!row) return row;
  row.cost_confidence = costConfidence({
    billedCalls: row.billed_calls, estimateCalls: row.estimate_calls, unpricedCalls: row.unpriced_calls,
  });
  row.is_estimate = row.estimate_calls > 0 ? 1 : 0;
  row.has_unknown_model = row.unpriced_calls > 0 ? 1 : 0;
  const causes = {};
  const tokenCauses = {};
  for (const k of CAUSES) {
    causes[k] = row['brk_' + k] || 0;
    tokenCauses[k] = row['brk_tok_' + k] || 0;
    delete row['brk_' + k];
    delete row['brk_tok_' + k];
  }
  row.cache_break_causes = causes;
  row.cache_break_token_causes = tokenCauses;
  row.cache_break_causes_json = JSON.stringify(causes);
  row.cache_break_token_causes_json = JSON.stringify(tokenCauses);
  return row;
}

/** Model rows also expose the short token names used by the per-model tables. */
function finishModelRow(row) {
  finishRow(row);
  row.fresh = row.input_tokens;
  row.cached = row.cache_read_tokens;
  row.cache_write = row.cache_write_tokens;
  row.output = row.output_tokens;
  return row;
}

/** Per-source totals (window-aware). */
function getTotals(db, opts = {}) {
  const { conds, params } = windowConds('c', opts);
  return db.query(`
    SELECT c.source, COUNT(DISTINCT c.session_id) AS sessions, ${CALL_AGG}
    FROM llm_calls c ${whereOf(conds)}
    GROUP BY c.source
    ORDER BY c.source
  `, bindOf(params)).map(finishRow);
}

const SESSION_SORTS = {
  when: 'COALESCE(agg.last_ts, s.end_time, s.start_time, 0)',
  source: 's.source',
  title: "LOWER(COALESCE(s.title, ''))",
  workspace: "LOWER(COALESCE(s.workspace, ''))",
  tokens: '(agg.input_tokens + agg.cache_read_tokens + agg.cache_write_tokens + agg.output_tokens)',
  // The same share of the prompt as the percentage in the table (fromCache in ui/app.js).
  cache: 'COALESCE(agg.cache_read_tokens * 1.0 / NULLIF(agg.input_tokens + agg.cache_read_tokens + agg.cache_write_tokens, 0), 0)',
};

/** FROM clause: in-window per-session aggregates joined to session metadata. */
function sessionsFrom(opts) {
  const { conds, params } = windowConds('c', opts);
  const outer = [];
  const search = typeof opts.search === 'string' ? opts.search.trim().toLowerCase() : '';
  if (search) {
    outer.push("(LOWER(COALESCE(s.title, '')) LIKE $q ESCAPE '\\' OR LOWER(COALESCE(s.workspace, '')) LIKE $q ESCAPE '\\')");
    params.$q = '%' + search.replace(/[\\%_]/g, (m) => '\\' + m) + '%';
  }
  const sql = `
    FROM (SELECT c.session_id, ${CALL_AGG} FROM llm_calls c ${whereOf(conds)} GROUP BY c.session_id) agg
    JOIN sessions s ON s.session_id = agg.session_id
    ${whereOf(outer)}`;
  return { sql, params };
}

/**
 * Sessions with activity in the window, with in-window numbers plus lifetime totals.
 * @param {{source?:string, fromTs?:number, toTs?:number, search?:string, sort?:string,
 *          dir?:'asc'|'desc', limit?:number|null, offset?:number, includeEstimates?:boolean}} opts
 *        limit null = no limit (export).
 */
function getSessions(db, opts = {}) {
  const { sql, params } = sessionsFrom(opts);
  const costSort = opts.includeEstimates === false ? '(agg.cost_usd - agg.estimate_usd)' : 'agg.cost_usd';
  const order = opts.sort === 'cost_usd' ? costSort : (SESSION_SORTS[opts.sort] || SESSION_SORTS.when);
  const dir = opts.dir === 'asc' ? 'ASC' : 'DESC';
  let page = '';
  if (opts.limit !== null) {
    params.$limit = Math.min(MAX_PAGE, Math.max(1, Math.floor(opts.limit) || 100));
    params.$offset = Math.max(0, Math.floor(opts.offset) || 0);
    page = 'LIMIT $limit OFFSET $offset';
  }
  return db.query(`
    SELECT s.session_id, s.source, s.title, s.workspace, s.start_time, s.end_time, s.models_json,
           s.source_path, s.total_calls AS lifetime_calls,
           (s.input_tokens + s.cache_read_tokens + s.cache_write_tokens + s.output_tokens) AS lifetime_tokens,
           s.cost_usd AS lifetime_cost_usd, agg.*
    ${sql}
    ORDER BY ${order} ${dir}, s.session_id ${dir}
    ${page}
  `, bindOf(params)).map(finishRow);
}

/** Number of sessions matching the same filter as getSessions (for pagination). */
function countSessions(db, opts = {}) {
  const { sql, params } = sessionsFrom(opts);
  return db.scalar(`SELECT COUNT(*) ${sql}`, bindOf(params)) || 0;
}

/**
 * Cost + token series per source, by local day or hour (window-aware). SQL groups by quarter
 * hour, which every time zone lines up with, and the local date is worked out once per group.
 */
function getSeries(db, opts = {}) {
  const { conds, params } = windowConds('c', opts);
  conds.push('c.ts IS NOT NULL');
  const pad = (n) => String(n).padStart(2, '0');
  const labels = new Map();
  const label = (quarter) => {
    if (!labels.has(quarter)) {
      const d = new Date(quarter * 900000);
      const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      labels.set(quarter, opts.bucket === 'hour' ? `${day}T${pad(d.getHours())}` : day);
    }
    return labels.get(quarter);
  };
  const out = new Map();
  db.each(`
    SELECT c.source, c.ts / 900,
      SUM(c.cost_usd), SUM(CASE WHEN c.cost_status = 'estimate' THEN c.cost_usd ELSE 0 END),
      SUM(c.input_tokens + c.cache_read_tokens + c.cache_write_tokens + c.output_tokens)
    FROM llm_calls c ${whereOf(conds)}
    GROUP BY 1, 2
  `, bindOf(params), ([source, quarter, cost, estimate, tokens]) => {
    const day = label(quarter);
    const key = source + day;
    const row = out.get(key) || { source, day, cost_usd: 0, estimate_usd: 0, tokens: 0 };
    row.cost_usd += cost; row.estimate_usd += estimate; row.tokens += tokens;
    out.set(key, row);
  });
  return [...out.values()].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
}

const USAGE_COLUMNS = ['calls', 'input_tokens', 'cache_read_tokens', 'cache_write_tokens', 'output_tokens', 'cost_usd', 'estimate_usd', 'billed_calls', 'estimate_calls', 'unpriced_calls'];

/**
 * One pass over the window: usage per session and model, with the session's folder. The
 * Overview adds these up by tool, project, and model, so the three always agree.
 */
function getUsage(db, opts = {}) {
  const { conds, params } = windowConds('c', opts);
  const folders = new Map();
  db.each('SELECT session_id, workspace FROM sessions', undefined, ([id, ws]) => folders.set(id, ws));
  const rows = [];
  db.each(`
    SELECT c.session_id, c.source, c.model, COUNT(*), SUM(c.input_tokens), SUM(c.cache_read_tokens), SUM(c.cache_write_tokens), SUM(c.output_tokens),
      SUM(c.cost_usd), SUM(CASE WHEN c.cost_status = 'estimate' THEN c.cost_usd ELSE 0 END),
      SUM(c.cost_status = 'billed'), SUM(c.cost_status = 'estimate'), SUM(c.cost_status = 'unpriced')
    FROM llm_calls c ${whereOf(conds)}
    GROUP BY c.session_id, c.source, c.model
  `, bindOf(params), ([sessionId, source, model, ...values]) => {
    const row = { sessionId, source, model, workspace: folders.get(sessionId) || null };
    USAGE_COLUMNS.forEach((k, i) => { row[k] = values[i] || 0; });
    rows.push(row);
  });
  return rows;
}

/** Per-model breakdown with full token split (window-aware). */
function getModelBreakdown(db, opts = {}) {
  const { conds, params } = windowConds('c', opts);
  return db.query(`
    SELECT c.source, c.model, ${CALL_AGG}
    FROM llm_calls c ${whereOf(conds)}
    GROUP BY c.source, c.model
    ORDER BY SUM(c.cost_usd) DESC, SUM(c.input_tokens + c.cache_read_tokens + c.cache_write_tokens + c.output_tokens) DESC
  `, bindOf(params)).map(finishModelRow);
}

/** Per-model breakdown for a single session's in-window calls (for expandable rows). */
function getSessionModels(db, sessionId, opts = {}) {
  const { conds, params } = windowConds('c', { fromTs: opts.fromTs, toTs: opts.toTs });
  conds.unshift('c.session_id = $s');
  params.$s = String(sessionId || '');
  return db.query(`
    SELECT c.model, ${CALL_AGG}
    FROM llm_calls c ${whereOf(conds)}
    GROUP BY c.model
    ORDER BY SUM(c.cost_usd) DESC, SUM(c.input_tokens + c.cache_read_tokens + c.cache_write_tokens + c.output_tokens) DESC
  `, params).map(finishModelRow);
}

/** Most recently active session in the window (optionally per source) + its per-model breakdown. */
function getLatestSession(db, opts = {}) {
  const [session] = getSessions(db, { ...opts, search: undefined, sort: 'when', dir: 'desc', limit: 1, offset: 0 });
  if (!session) return null;
  return { session, models: getSessionModels(db, session.session_id, opts) };
}

/** Cache-break totals and per-cause breakdown for calls in the window. */
function getCacheStats(db, opts = {}) {
  const { conds, params } = windowConds('c', opts);
  const row = finishRow(db.queryOne(`
    SELECT COUNT(DISTINCT c.session_id) AS sessions, ${CALL_AGG}
    FROM llm_calls c ${whereOf(conds)}
  `, bindOf(params)));
  return {
    breaks: row.cache_breaks || 0,
    tokens: row.cache_break_tokens || 0,
    sessions: row.sessions || 0,
    causes: row.cache_break_causes,
    tokenCauses: row.cache_break_token_causes,
  };
}

/** Flat rows for export: exactly the sessions/numbers the dashboard shows for the filter. */
function getExportRows(db, opts = {}) {
  return getSessions(db, { ...opts, sort: 'when', dir: 'asc', limit: null });
}

/** Usage per project folder and tool (window-aware). A session belongs to exactly one folder. */
function getWorkspaceBreakdown(db, opts = {}) {
  const { conds, params } = windowConds('c', opts);
  return db.query(`
    SELECT s.workspace, c.source, COUNT(DISTINCT c.session_id) AS sessions, ${CALL_AGG}
    FROM llm_calls c JOIN sessions s ON s.session_id = c.session_id ${whereOf(conds)}
    GROUP BY s.workspace, c.source
    ORDER BY SUM(c.cost_usd) DESC
  `, bindOf(params)).map(finishRow);
}

/** Agent/tool/skill/hook usage from individual invocations inside the window. */
function getToolUsage(db, opts = {}) {
  const { conds, params } = windowConds('t', opts);
  return db.query(`
    SELECT t.kind, t.name,
      COUNT(*) AS calls,
      COALESCE(SUM(t.is_error),0) AS errors,
      COALESCE(SUM(t.dur_ms),0) AS total_dur_ms,
      COUNT(t.dur_ms) AS timed_calls,
      COUNT(DISTINCT t.session_id) AS sessions,
      MAX(t.ts) AS last_ts
    FROM tool_events t ${whereOf(conds)}
    GROUP BY t.kind, t.name
    ORDER BY COUNT(*) DESC, t.name ASC
  `, bindOf(params));
}

module.exports = {
  getTotals, getSessions, countSessions, getSeries, getUsage, USAGE_COLUMNS, getModelBreakdown,
  getSessionModels, getLatestSession, getCacheStats, getExportRows, getToolUsage,
  getWorkspaceBreakdown, windowConds, normalizeFilter, SOURCES,
};
