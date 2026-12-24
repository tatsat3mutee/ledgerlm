/**
 * @fileoverview Cost per client. A client map (`ledgerLM.clients`) links project folders to
 * client names; usage in a folder, or any folder inside it, belongs to that client.
 *
 * The map lives in VS Code settings rather than the database, so it survives a database
 * rebuild and can be edited from a window that is read-only.
 */

const { getWorkspaceBreakdown } = require('../db/queries');
const { csvEscape } = require('./exportReport');
const { redactWorkspace } = require('./privacy');
const { dayKey, formatTokens, formatUSD } = require('../shared/formatters');

const SOURCE_NAMES = { claudeCode: 'Claude Code', copilot: 'GitHub Copilot', codex: 'Codex CLI', opencode: 'OpenCode' };
const MAX_NAME = 80;
const SUM_KEYS = ['calls', 'sessions', 'input_tokens', 'cache_read_tokens', 'cache_write_tokens', 'output_tokens',
  'cost_usd', 'estimate_usd', 'billed_calls', 'estimate_calls', 'unpriced_calls'];

/** One spelling per folder. Windows paths ignore case, because their drives do. */
function normalizeFolder(p) {
  const s = String(p || '').trim().replace(/\\/g, '/').replace(/(.)\/+$/, '$1');
  return /^[A-Za-z]:/.test(s) ? s.toLowerCase() : s;
}

const cleanName = (name) => String(name || '').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);

/** Last folder name, which is all a client should see of a local path. */
function projectName(workspace) {
  const parts = String(workspace || '').replace(/\\/g, '/').split('/').filter(Boolean);
  return (parts[parts.length - 1] || '').replace(/\.code-workspace$/i, '') || 'Unknown folder';
}

function entriesOf(map) {
  return Object.entries(map && typeof map === 'object' ? map : {})
    .filter(([folder, name]) => folder.trim() && typeof name === 'string')
    .map(([folder, name]) => ({ key: folder, folder: normalizeFolder(folder), name: cleanName(name) }))
    .sort((a, b) => b.folder.length - a.folder.length);
}

const contains = (folder, ws) => ws === folder || ws.startsWith(folder === '/' ? '/' : folder + '/');

/** Privacy mode stores a folder as a tag, so a link made before or after turning it on still has to match. */
const isTag = (s) => /^ws-[0-9a-f]{8}$/.test(s);
const sameFolder = (a, b) => a === b || ((isTag(a) || isTag(b)) && redactWorkspace(a) === redactWorkspace(b));

/** Client for a folder, or null. The closest mapped folder wins; an empty name means "no client". */
function resolveClient(workspace, map) {
  const ws = normalizeFolder(workspace);
  if (!ws) return null;
  const hit = entriesOf(map).find((e) => contains(e.folder, ws) || sameFolder(e.folder, ws));
  return (hit && hit.name) || null;
}

/** Return a new map with `workspace` linked to `client` (empty = no client). */
function assignClient(map, workspace, client) {
  const ws = normalizeFolder(workspace);
  if (!ws) throw new Error('This usage has no project folder, so it cannot be linked to a client.');
  const next = {};
  for (const [k, v] of Object.entries(map || {})) if (!sameFolder(normalizeFolder(k), ws)) next[k] = v;
  const name = cleanName(client);
  if (name) {
    // Reuse the existing spelling so "acme" and "Acme" do not become two clients.
    const same = entriesOf(next).find((e) => e.name.toLowerCase() === name.toLowerCase());
    next[workspace] = same ? same.name : name;
  } else if (resolveClient(workspace, next)) {
    next[workspace] = ''; // opt out of the client inherited from a parent folder
  }
  return next;
}

const zero = () => Object.fromEntries(SUM_KEYS.map((k) => [k, 0]));
function add(into, row) { for (const k of SUM_KEYS) into[k] += row[k] || 0; return into; }

/**
 * Usage grouped by client, plus the folders that have no client yet. With `billing` (the
 * statement options), each client also gets `charge`: the total its statement will show.
 * @returns {{clients:Array, unassigned:Array, names:string[]}}
 */
function getClientReport(db, map, opts = {}, billing = null) {
  const byClient = new Map();
  const unassigned = new Map();
  const usage = getWorkspaceBreakdown(db, opts);
  for (const row of usage) {
    const client = resolveClient(row.workspace, map);
    let folders = unassigned;
    if (client) {
      if (!byClient.has(client)) byClient.set(client, { client, ...zero(), folders: new Map() });
      add(byClient.get(client), row);
      folders = byClient.get(client).folders;
    }
    const key = normalizeFolder(row.workspace);
    if (!folders.has(key)) folders.set(key, { workspace: row.workspace || null, project: projectName(row.workspace), sources: [], ...zero() });
    const f = add(folders.get(key), row);
    if (!f.sources.includes(row.source)) f.sources.push(row.source);
  }
  const byCost = (a, b) => b.cost_usd - a.cost_usd || b.calls - a.calls;
  const chargeOf = (client) => (billing ? { charge: getStatement(db, map, { ...opts, ...billing, client }, usage).total / 100 } : {});
  return {
    clients: [...byClient.values()].map((c) => ({ ...c, ...chargeOf(c.client), folders: [...c.folders.values()].sort(byCost) })).sort(byCost),
    unassigned: [...unassigned.values()].sort(byCost),
    names: [...new Set(entriesOf(map).map((e) => e.name).filter(Boolean))].sort((a, b) => a.localeCompare(b)),
  };
}

/** Monthly plan prices by tool; anything that is not a positive number is ignored. */
function plansFor(plans) {
  return Object.fromEntries(Object.entries(plans || {}).filter(([s, v]) => SOURCE_NAMES[s] && Number.isFinite(v) && v > 0));
}

/** What a monthly price comes to over a period: each day costs its share of its own month. */
function planCost(monthly, fromTs, toTs) {
  const end = (toTs + 1) * 1000;
  let total = 0;
  for (let t = fromTs * 1000; t < end;) {
    const d = new Date(t);
    const [y, m, day] = [d.getFullYear(), d.getMonth(), d.getDate()];
    const next = new Date(y, m, day + 1).getTime();
    const fullDay = next - new Date(y, m, day).getTime();
    total += (monthly / new Date(y, m + 1, 0).getDate()) * ((Math.min(next, end) - t) / fullDay);
    t = next;
  }
  return total;
}

const cents = (usd) => Math.round((usd || 0) * 100);

/**
 * The figures on one client's statement. Amounts are rounded per line and the total is the
 * sum of those lines, so what the client adds up matches what is printed.
 *
 * With `basis: 'plan'`, a tool that has a monthly plan price is charged as this client's share
 * of that price: plan cost for the period x client's usage / all usage of the tool. Without a
 * start date a plan's period starts when anyone first used its tool, so it is the same for every
 * client and their shares add up to the plan.
 * @param {Array} [all] everyone's usage for the filter, when the caller already has it
 */
function getStatement(db, map, { client, markupPercent = 0, includeEstimates = true, basis = 'api', plans, ...filter }, all = getWorkspaceBreakdown(db, filter)) {
  const rows = all.filter((r) => resolveClient(r.workspace, map) === client);
  if (!rows.length) throw new Error(`No usage for ${client} in this period.`);
  const firstUse = (list) => Math.min(...list.map((r) => r.first_ts).filter(Number.isFinite));
  let firstTs = filter.fromTs ?? firstUse(rows);
  const lastTs = Math.min(filter.toTs ?? Infinity, Math.floor(Date.now() / 1000));
  const share = new Map(); // tool -> plan dollars per dollar of usage
  if (basis === 'plan') {
    for (const [source, monthly] of Object.entries(plansFor(plans))) {
      const ofTool = all.filter((r) => r.source === source);
      const used = ofTool.reduce((a, r) => a + r.cost_usd, 0);
      const start = filter.fromTs ?? firstUse(ofTool);
      if (!(used > 0) || !Number.isFinite(start)) continue;
      share.set(source, planCost(monthly, start, lastTs) / used);
      if (rows.some((r) => r.source === source)) firstTs = Math.min(firstTs, start);
    }
  }
  const lines = new Map();
  for (const r of rows) {
    const project = projectName(r.workspace);
    const key = project + '\0' + r.source;
    if (!lines.has(key)) lines.set(key, { project, source: r.source, tool: SOURCE_NAMES[r.source] || r.source, ...zero() });
    add(lines.get(key), r);
  }
  const items = [...lines.values()].map((l) => ({
    project: l.project,
    tool: l.tool,
    sessions: l.sessions,
    tokens: l.input_tokens + l.cache_read_tokens + l.cache_write_tokens + l.output_tokens,
    cents: share.has(l.source) ? cents(l.cost_usd * share.get(l.source)) : cents(includeEstimates ? l.cost_usd : l.cost_usd - l.estimate_usd),
    basis: share.has(l.source) ? 'Share of plan' : l.estimate_calls === 0 ? (l.billed_calls ? 'Metered' : 'No price')
      : !includeEstimates ? 'Estimate hidden' : l.billed_calls ? 'Metered and estimated' : 'Estimated',
  })).sort((a, b) => a.project.localeCompare(b.project) || b.cents - a.cents);
  const total = rows.reduce(add, zero());
  const subtotal = items.reduce((a, i) => a + i.cents, 0);
  const pct = Number.isFinite(markupPercent) ? Math.min(1000, Math.max(0, markupPercent)) : 0;
  const markup = Math.round(subtotal * pct / 100);
  const byPrice = rows.filter((r) => !share.has(r.source)).reduce(add, zero());
  return {
    client, items, subtotal, markupPercent: pct, markup, total: subtotal + markup,
    from: Number.isFinite(firstTs) ? dayKey(firstTs) : null, to: dayKey(lastTs),
    hasPlanShare: share.size > 0 && rows.some((r) => share.has(r.source)),
    hasMetered: byPrice.billed_calls > 0,
    hasEstimates: includeEstimates && byPrice.estimate_calls > 0,
    hiddenEstimates: !includeEstimates && byPrice.estimate_calls > 0,
    unpricedCalls: total.unpriced_calls, calls: total.calls,
  };
}

const usd = (c) => formatUSD(c / 100);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function statementNotes(s) {
  const notes = [];
  if (s.hasPlanShare) notes.push('Share of plan is this client’s part of a monthly AI subscription, in proportion to usage in this period.');
  if (s.hasEstimates) notes.push('Estimated amounts are the tokens used, priced at the provider’s public API rates. They are not a provider’s bill, and can differ from what was paid under a subscription.');
  if (s.hasMetered) notes.push('Metered amounts are GitHub Copilot credits at their list value. Credits included in a Copilot plan may already cover some of them.');
  if (s.hiddenEstimates) notes.push('Some usage has only an estimated cost and is left out of the amounts.');
  if (s.unpricedCalls) notes.push(`${s.unpricedCalls.toLocaleString('en-US')} of ${s.calls.toLocaleString('en-US')} AI requests have no known price and are not in the total.`);
  return notes;
}

function statementHtml(s) {
  const row = (i) => `<tr><td>${esc(i.project)}</td><td>${esc(i.tool)}</td><td class="n">${i.sessions}</td><td class="n">${formatTokens(i.tokens)}</td><td>${i.basis}</td><td class="n">${usd(i.cents)}</td></tr>`;
  const sum = (label, c, cls = '') => `<tr class="${cls}"><td colspan="5">${label}</td><td class="n">${usd(c)}</td></tr>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>AI usage statement: ${esc(s.client)}</title>
<style>
body{font:15px/1.5 system-ui,"Segoe UI",sans-serif;color:#1c1c1c;background:#fff;max-width:820px;margin:48px auto;padding:0 24px}
h1{font-size:26px;margin:0 0 4px}p{margin:0 0 6px}.meta{color:#555;margin-bottom:28px}
.scroll{overflow-x:auto}table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:9px 12px 9px 0;border-bottom:1px solid #ddd}
th{font-size:13px;color:#555;font-weight:600}.n{text-align:right;padding-right:0;padding-left:12px;font-variant-numeric:tabular-nums;white-space:nowrap}
td:nth-child(5),th:nth-child(5){padding-left:28px}tfoot td{border-bottom:0;padding-top:7px;padding-bottom:7px}tfoot .total td{font-weight:700;font-size:18px;border-top:2px solid #1c1c1c}
.notes{margin-top:28px;font-size:13px;color:#555}@media print{body{margin:0;max-width:none}}
</style></head><body>
<h1>AI usage statement</h1>
<div class="meta"><p>${esc(s.client)}</p><p>${s.from ? `${s.from} to ${s.to}` : `Up to ${s.to}`}</p></div>
<div class="scroll"><table>
<thead><tr><th>Project</th><th>AI tool</th><th class="n">Sessions</th><th class="n">Tokens</th><th>Cost basis</th><th class="n">Amount (USD)</th></tr></thead>
<tbody>${s.items.map(row).join('')}</tbody>
<tfoot>${s.markup ? sum('Subtotal', s.subtotal) + sum(`Handling (${s.markupPercent}%)`, s.markup) : ''}${sum('Total', s.total, 'total')}</tfoot>
</table></div>
<div class="notes">${statementNotes(s).map((n) => `<p>${esc(n)}</p>`).join('')}</div>
</body></html>
`;
}

function statementCsv(s) {
  const amount = (c) => (c / 100).toFixed(2);
  const lines = [['client', 'from', 'to', 'project', 'tool', 'sessions', 'tokens', 'cost_basis', 'amount_usd'],
    ...s.items.map((i) => [s.client, s.from, s.to, i.project, i.tool, i.sessions, i.tokens, i.basis, amount(i.cents)])];
  if (s.markup) lines.push([s.client, s.from, s.to, `Handling (${s.markupPercent}%)`, '', '', '', '', amount(s.markup)]);
  lines.push([s.client, s.from, s.to, 'Total', '', '', '', '', amount(s.total)]);
  return lines.map((l) => l.map(csvEscape).join(',')).join('\n') + '\n';
}

/** @returns {{data:string, filename:string, statement:Object}} */
function buildStatement(db, map, { format = 'html', ...opts }) {
  const statement = getStatement(db, map, opts);
  const slug = opts.client.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '') || 'client';
  const ext = format === 'csv' ? 'csv' : 'html';
  return {
    data: ext === 'csv' ? statementCsv(statement) : statementHtml(statement),
    filename: `ai-usage-${slug}-${statement.to}.${ext}`,
    statement,
  };
}

module.exports = { resolveClient, assignClient, getClientReport, getStatement, buildStatement, normalizeFolder, projectName, plansFor, planCost };
