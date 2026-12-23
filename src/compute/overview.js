/**
 * @fileoverview The numbers behind the Overview tab and the sidebar: spend for a period,
 * the period it is compared with, a series for the chart, and where the money went.
 */

const { getSeries, getUsage, USAGE_COLUMNS } = require('../db/queries');
const { normalizeFolder, projectName, resolveClient, plansFor } = require('./clients');

const SOURCES = ['claudeCode', 'copilot', 'codex', 'opencode'];
const TOP = 7;

const costOf = (row, includeEstimates) => (includeEstimates ? row.cost_usd : row.cost_usd - row.estimate_usd) || 0;
const tokensOf = (r) => r.input_tokens + r.cache_read_tokens + r.cache_write_tokens + r.output_tokens;

/** Add usage rows up by `keyOf`, counting each session once per group. */
function rollUp(rows, keyOf, start) {
  const groups = new Map();
  for (const r of rows) {
    const key = keyOf(r);
    if (!groups.has(key)) groups.set(key, { row: { ...start(r), ...Object.fromEntries(USAGE_COLUMNS.map((k) => [k, 0])) }, sessions: new Set() });
    const g = groups.get(key);
    for (const k of USAGE_COLUMNS) g.row[k] += r[k];
    g.sessions.add(r.sessionId);
  }
  return [...groups.values()].map((g) => ({ ...g.row, sessions: g.sessions.size }));
}

/**
 * @param {{source?:string, fromTs?:number, toTs?:number, compare?:{fromTs:number, toTs:number}, bucket?:'hour'|'day'}} opts
 * @param {{clients?:Object, plans?:Object, includeEstimates?:boolean}} cfg
 */
function getOverview(db, opts, { clients = {}, plans = {}, includeEstimates = true } = {}) {
  const { compare, bucket, ...filter } = opts;
  const usage = getUsage(db, filter);
  const finish = (r) => ({ ...r, usd: costOf(r, includeEstimates), tokens: tokensOf(r) });
  const byCost = (a, b) => b.usd - a.usd || b.tokens - a.tokens;
  const projects = rollUp(usage, (r) => normalizeFolder(r.workspace), (r) => ({ workspace: r.workspace, project: projectName(r.workspace), client: resolveClient(r.workspace, clients) })).map(finish).sort(byCost);
  // The same model used through two tools is one line here.
  const models = rollUp(usage, (r) => String(r.model).toLowerCase().replace(/\./g, '-'), (r) => ({ model: r.model })).map(finish).sort(byCost);
  const top = (list) => {
    const rest = list.slice(TOP);
    return { rows: list.slice(0, TOP), more: rest.length, moreUsd: rest.reduce((a, r) => a + r.usd, 0), moreTokens: rest.reduce((a, r) => a + r.tokens, 0) };
  };
  return {
    totals: rollUp(usage, (r) => r.source, (r) => ({ source: r.source })),
    previousUsd: compare ? getSeries(db, { source: filter.source, ...compare }).reduce((a, r) => a + costOf(r, includeEstimates), 0) : null,
    series: getSeries(db, { ...filter, bucket }),
    projects: top(projects),
    models: top(models),
    clientUsd: projects.reduce((a, p) => a + (p.client ? p.usd : 0), 0),
    clientCount: new Set(projects.map((p) => p.client).filter(Boolean)).size,
    plansUsd: SOURCES.filter((s) => !filter.source || s === filter.source).reduce((a, s) => a + (plansFor(plans)[s] || 0), 0),
  };
}

/** Lifetime sessions and last activity per tool, for the "Connected tools" list. */
function getSourceStatus(db) {
  const rows = new Map(db.query('SELECT source, COUNT(DISTINCT session_id) AS sessions, MAX(ts) AS last_ts FROM llm_calls GROUP BY source').map((r) => [r.source, r]));
  return SOURCES.map((source) => ({ source, sessions: 0, last_ts: null, ...rows.get(source) }));
}

module.exports = { getOverview, getSourceStatus };
