/**
 * @fileoverview Build CSV / JSON export payloads. Rows come from the same window-aware
 * session query as the dashboard, so an export always reconciles with what is shown.
 */

const { getExportRows } = require('../db/queries');
const { applyPrivacy, isRedacted } = require('./privacy');

const COLUMNS = [
  'source', 'session_id', 'title', 'workspace', 'start_time', 'end_time',
  'first_call_in_window', 'last_call_in_window',
  'calls', 'input_tokens', 'cache_read_tokens', 'cache_write_tokens', 'output_tokens',
  'cache_breaks', 'cache_break_tokens',
  'cost_usd', 'billed_usd', 'estimate_usd', 'ai_credits', 'cost_confidence',
  'billed_calls', 'estimate_calls', 'unpriced_calls',
  'lifetime_calls', 'lifetime_tokens',
];

const TIME_COLUMNS = { start_time: 'start_time', end_time: 'end_time', first_call_in_window: 'first_ts', last_call_in_window: 'last_ts' };

function csvEscape(v) {
  if (v === null || v === undefined) return '';
  let s = String(v);
  // Neutralize spreadsheet formula injection from log-derived text (titles, paths).
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function cell(row, col) {
  if (TIME_COLUMNS[col]) {
    const v = row[TIME_COLUMNS[col]];
    return v ? new Date(v * 1000).toISOString() : null;
  }
  if (col === 'billed_usd') return (row.cost_usd || 0) - (row.estimate_usd || 0);
  return row[col] === undefined ? null : row[col];
}

/**
 * @param {import('../db/db').Database} db
 * @param {{format:'csv'|'json', source?:string, fromTs?:number, toTs?:number, privacyMode?:'off'|'redacted'}} opts
 * @returns {{data:string, mimeType:string, filename:string, rows:number}}
 */
function buildExport(db, opts = {}) {
  const rawRows = getExportRows(db, opts);
  const rows = isRedacted(opts.privacyMode)
    ? rawRows.map((r) => ({ ...r, ...applyPrivacy(r, 'redacted') }))
    : rawRows;
  const stamp = new Date().toISOString().slice(0, 10);

  if (opts.format === 'csv') {
    const header = COLUMNS.join(',');
    const body = rows.map(r => COLUMNS.map(c => csvEscape(cell(r, c))).join(',')).join('\n');
    return { data: header + '\n' + (body ? body + '\n' : ''), mimeType: 'text/csv', filename: `ledgerlm-${stamp}.csv`, rows: rows.length };
  }

  const json = rows.map(r => {
    const o = {};
    for (const c of COLUMNS) o[c] = cell(r, c);
    return o;
  });
  return { data: JSON.stringify(json, null, 2), mimeType: 'application/json', filename: `ledgerlm-${stamp}.json`, rows: rows.length };
}

module.exports = { buildExport, csvEscape, COLUMNS };
