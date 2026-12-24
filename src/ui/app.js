/* LedgerLM webview (self-contained; no module imports). */
/* global acquireVsCodeApi */
(function () {
  'use strict';
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const $$ = (sel) => [...document.querySelectorAll(sel)];

  // --- RPC client matching shared/rpc.js on the host ---
  let nextId = 1;
  const pending = new Map();
  const listeners = new Map();
  window.addEventListener('message', (e) => {
    const m = e.data;
    if (!m) return;
    if (m.type === 'rpc:response') {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(new Error(m.error.message)); else p.resolve(m.result);
    } else if (m.type === 'rpc:notification') {
      (listeners.get(m.event) || []).forEach((cb) => { try { cb(m.data); } catch (err) { console.error('[ledgerlm] listener failed:', err); } });
    }
  });
  /** timeoutMs = 0 disables the timeout (for calls that wait on the user, e.g. a save dialog). */
  function call(method, params, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      const id = 'rpc:' + nextId++;
      const timer = timeoutMs > 0 ? setTimeout(() => { pending.delete(id); reject(new Error('it took too long to answer')); }, timeoutMs) : null;
      pending.set(id, { resolve, reject, timer });
      vscode.postMessage({ type: 'rpc:request', id, method, params });
    });
  }
  const on = (event, cb) => { if (!listeners.has(event)) listeners.set(event, []); listeners.get(event).push(cb); };

  // --- words and numbers ---
  const TOOLS = { claudeCode: 'Claude Code', copilot: 'Copilot', codex: 'Codex', opencode: 'OpenCode' };
  const COLOR = { claudeCode: 'var(--cc)', copilot: 'var(--cp)', codex: 'var(--cx)', opencode: 'var(--oc)' };
  const ORDER = Object.keys(TOOLS);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const usd = (n) => (!n ? '$0.00' : n > 0 && n < 0.01 ? 'under $0.01' : '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  const tok = (n) => !n ? '0' : n >= 1e9 ? (n / 1e9).toFixed(1) + 'B' : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e4 ? Math.round(n / 1e3) + 'K' : n.toLocaleString('en-US');
  const plural = (n, word, many) => `${n.toLocaleString('en-US')} ${n === 1 ? word : many || word + 's'}`;
  const tokensOf = (r) => (r.input_tokens || 0) + (r.cache_read_tokens || 0) + (r.cache_write_tokens || 0) + (r.output_tokens || 0);
  const key = (color) => `<i class="key" style="background:${color}"></i>`;
  const toolTag = (s) => `<span class="tool">${key(COLOR[s])}${TOOLS[s] || esc(s)}</span>`;
  function date(ts) {
    const d = new Date(ts * 1000);
    return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(d.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }) });
  }
  function ago(ts) {
    if (!ts) return 'never';
    const s = Date.now() / 1000 - ts;
    if (s < 90) return 'just now';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return plural(Math.round(s / 3600), 'hour') + ' ago';
    return date(ts);
  }
  /** "claude-opus-5-6" -> "Opus 5.6", "gpt-6.2-sol" -> "GPT-6.2 Sol"; anything else as it is. */
  function modelName(id) {
    const s = String(id || 'unknown').replace(/^.*\//, '').replace(/[-@]\d{8}$/, '').replace(/\[.*\]$/, '');
    const cap = (w) => w.charAt(0).toUpperCase() + w.slice(1);
    let m = /^claude-([a-z]+)-(\d+)(?:[-.](\d+))?$/.exec(s);
    if (m) return `${cap(m[1])} ${m[2]}${m[3] ? '.' + m[3] : ''}`;
    m = /^claude-(\d+)[-.](\d+)-([a-z]+)$/.exec(s);
    if (m) return `${cap(m[3])} ${m[1]}.${m[2]}`;
    m = /^gpt-([\d.]+[a-z]?)(?:-(.+))?$/.exec(s);
    if (m) return `GPT-${m[1]}${m[2] ? ' ' + m[2].split('-').map(cap).join(' ') : ''}`;
    return s;
  }
  /** A session's first prompt, without a leading link or markdown marks. */
  const cleanTitle = (t) => (t || '').replace(/^\s*https?:\/\/\S+\s*/i, '').replace(/^[#>\s]+/, '').replace(/\*\*|__|`/g, '').replace(/\s+/g, ' ').trim() || 'Untitled session';
  function projectName(ws) {
    const parts = String(ws || '').replace(/\\/g, '/').split('/').filter(Boolean);
    return (parts[parts.length - 1] || '').replace(/\.code-workspace$/i, '') || 'No folder';
  }

  // --- state ---
  const PAGE = 100;
  const saved = vscode.getState() || {};
  let tab = saved.tab || 'overview';
  let measure = saved.measure || 'cost';
  let sortKey = saved.sortKey || 'when';
  let sortDir = saved.sortDir || -1;
  let showEstimates = true;
  let page = 0;
  let sessions = [];
  let sessionTotal = 0;
  let lastOverview = null;
  let seq = 0;
  const expanded = new Set();
  const windowSel = $('windowSel'), fromDate = $('fromDate'), toDate = $('toDate'), sourceSel = $('sourceSel');
  if (saved.window && [...windowSel.options].some((o) => o.value === saved.window)) windowSel.value = saved.window;
  if (saved.from) fromDate.value = saved.from;
  if (saved.to) toDate.value = saved.to;
  sourceSel.value = saved.source || '';
  $('search').value = saved.search || '';
  const save = () => vscode.setState({ tab, measure, sortKey, sortDir, window: windowSel.value, from: fromDate.value, to: toDate.value, source: sourceSel.value, search: $('search').value });

  const visible = (r) => (showEstimates ? r.cost_usd || 0 : Math.max(0, (r.cost_usd || 0) - (r.estimate_usd || 0)));
  /** Cost of an aggregated row. "At least" when some calls have no price; "No price" when none has. */
  function costCell(r) {
    const known = (r.billed_calls || 0) + (showEstimates ? r.estimate_calls || 0 : 0);
    const missing = (r.unpriced_calls || 0) + (showEstimates ? 0 : r.estimate_calls || 0);
    if (!known) return `<span class="muted" title="${showEstimates ? 'These calls have no known price.' : 'Cost estimates are turned off.'}">No price</span>`;
    return missing ? `<span title="${plural(missing, 'call')} not included, because the price is ${showEstimates ? 'not known' : 'only an estimate'}">at least ${usd(visible(r))}</span>` : usd(visible(r));
  }

  // --- time periods ---
  const sec = (d) => Math.floor(d.getTime() / 1000);
  const monthStart = (offset) => { const n = new Date(); return new Date(n.getFullYear(), n.getMonth() + offset, 1); };
  function period() {
    const now = Math.floor(Date.now() / 1000);
    const v = windowSel.value;
    if (v === 'month') {
      const start = monthStart(0);
      const n = new Date();
      // The same days of last month, or all of it when last month was shorter.
      const same = new Date(n.getFullYear(), n.getMonth() - 1, n.getDate(), n.getHours(), n.getMinutes());
      const compareEnd = Math.min(sec(same), sec(start) - 1);
      const lastDay = new Date(n.getFullYear(), n.getMonth() + 1, 0).getDate();
      return { range: { fromTs: sec(start) }, compare: { fromTs: sec(monthStart(-1)), toTs: compareEnd }, against: `the same days in ${monthStart(-1).toLocaleDateString(undefined, { month: 'long' })}`,
        label: `${n.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })}, so far`, pace: { days: (now - sec(start)) / 86400, of: lastDay } };
    }
    if (v === 'lastMonth') {
      return { range: { fromTs: sec(monthStart(-1)), toTs: sec(monthStart(0)) - 1 }, compare: { fromTs: sec(monthStart(-2)), toTs: sec(monthStart(-1)) - 1 },
        against: monthStart(-2).toLocaleDateString(undefined, { month: 'long' }), label: monthStart(-1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' }) };
    }
    if (v === 'custom') {
      const f = fromDate.value ? sec(new Date(fromDate.value + 'T00:00:00')) : undefined;
      const t = toDate.value ? sec(new Date(toDate.value + 'T23:59:59')) : undefined;
      const compare = f && t && t > f ? { fromTs: f - (t - f) - 1, toTs: f - 1 } : undefined;
      return { range: { fromTs: f, toTs: t }, compare, against: 'the period before', label: f || t ? `${f ? date(f) : 'The start'} to ${t ? date(t) : 'today'}` : 'All time' };
    }
    const hours = Number(v);
    if (!hours) return { range: {}, label: 'All time' };
    const from = now - hours * 3600;
    return { range: { fromTs: from }, compare: { fromTs: from - hours * 3600, toTs: from - 1 }, against: `the ${hours === 24 ? '24 hours' : hours / 24 + ' days'} before`,
      label: hours === 24 ? 'Last 24 hours' : `Last ${hours / 24} days`, hourly: hours <= 24 };
  }
  const filter = () => ({ source: sourceSel.value || undefined, ...period().range });

  // --- loading ---
  function setStatus(msg, isError) {
    $('status').textContent = msg || '';
    $('status').classList.toggle('hidden', !msg);
    $('status').classList.toggle('error', !!(msg && isError));
  }
  const LOAD = {
    overview: async (current) => {
      const p = period();
      const data = await call('getOverview', { ...filter(), compare: p.compare, bucket: p.hourly ? 'hour' : 'day' });
      if (!current()) return;
      showEstimates = data.settings.showEstimatedCost;
      lastOverview = { data, p };
      renderOverview(data, p);
      // Working out savings reads every call, so the page does not wait for it.
      const savings = await call('getSavings', filter());
      if (current()) renderCuts(savings);
    },
    clients: async (current) => { const d = await call('getClients', filter()); if (current()) renderClients(d); },
    savings: async (current) => { const d = await call('getSavings', filter()); if (current()) renderSavings(d); },
    sessions: async (current) => {
      const d = await call('getSessions', { ...filter(), search: $('search').value.trim(), sort: sortKey, dir: sortDir > 0 ? 'asc' : 'desc', limit: PAGE, offset: page * PAGE });
      if (!current()) return;
      sessions = d.rows; sessionTotal = d.total;
      if (page && page * PAGE >= sessionTotal) { page = 0; load(); return; }
      renderSessions();
      expanded.forEach(loadDetail);
    },
    models: async (current) => { const d = await call('getModels', filter()); if (current()) renderModels(d); },
    tools: async (current) => { const d = await call('getToolUsage', filter()); if (current()) renderTools(d); },
  };
  async function load() {
    const mine = ++seq;
    const name = tab;
    try {
      const meta = await call('getStatus', filter());
      if (mine !== seq) return;
      showEstimates = meta.showEstimatedCost;
      $('readOnly').classList.toggle('hidden', !meta.readOnly);
      $('redacted').classList.toggle('hidden', !meta.redacted);
      renderFoot();
      await LOAD[name](() => mine === seq);
    } catch (err) {
      if (mine === seq) setStatus(`Could not load this page: ${err.message}. Try Sync, or see the LedgerLM output for details.`, true);
      console.error('[ledgerlm]', err);
    }
  }
  function renderFoot() {
    $('footCost').textContent = showEstimates
      ? 'Costs for Claude Code, Codex and OpenCode are estimates at public API prices, so they can differ from what a subscription costs you. Copilot costs are metered credits.'
      : 'Only metered Copilot credits are shown, because cost estimates are turned off in settings.';
  }

  // --- overview ---
  function renderOverview(d, p) {
    const spent = d.totals.reduce((a, t) => a + visible(t), 0);
    const tokens = d.totals.reduce((a, t) => a + tokensOf(t), 0);
    const everUsed = d.sources.some((s) => s.sessions > 0);
    $('empty').classList.toggle('hidden', everUsed);
    $('overviewBody').classList.toggle('hidden', !everUsed);
    if (!everUsed) { renderEmpty(d.sources); return; }

    $('period').textContent = p.label + (sourceSel.value ? `, ${TOOLS[sourceSel.value]} only` : '');
    const unpriced = d.totals.reduce((a, t) => a + (t.unpriced_calls || 0), 0);
    const words = !tokens;
    $('amount').classList.toggle('words', words);
    $('amount').textContent = words ? 'No AI use in this period.' : usd(spent);
    $('context').textContent = words ? 'Choose a longer period to see earlier work.' : contextLine(spent, d.previousUsd, p, unpriced);

    const read = d.totals.reduce((a, t) => a + (t.cache_read_tokens || 0), 0);
    const input = read + d.totals.reduce((a, t) => a + (t.input_tokens || 0) + (t.cache_write_tokens || 0), 0);
    const facts = [['Today', usd(d.budget.day.usd)], ['This week', usd(d.budget.week.usd)]];
    if (d.plansUsd) facts.push(['Your plans, each month', usd(d.plansUsd)]);
    if (d.clientCount) facts.push([`Work for ${plural(d.clientCount, 'client')}`, usd(d.clientUsd)]);
    if (input) facts.push(['Input read from cache', Math.round(read / input * 100) + '%']);
    facts.push(['Sessions', d.totals.reduce((a, t) => a + t.sessions, 0).toLocaleString('en-US')], ['Tokens', tok(tokens)]);
    $('facts').innerHTML = facts.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('');

    const budgets = [['Today', d.budget.day], ['This week', d.budget.week]].filter(([, b]) => b.limit > 0);
    $('budgets').classList.toggle('hidden', !budgets.length);
    $('budgets').innerHTML = budgets.map(([label, b]) => {
      const over = b.usd >= b.limit;
      return `<div><span>${label}: ${usd(b.usd)} of your ${usd(b.limit)} budget${over ? '. <strong>Over budget.</strong>' : ''}</span>
        <div class="meter ${over ? 'over' : ''}" role="progressbar" aria-label="${label}, budget used" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.min(100, Math.round(b.usd / b.limit * 100))}"><span style="width:${Math.min(100, b.usd / b.limit * 100)}%"></span></div></div>`;
    }).join('');

    renderChart(d.series, p);
    const list = (el, t, name, attrs) => {
      const amount = (r) => (spent > 0 ? r.usd : r.tokens);
      const max = Math.max(...t.rows.map(amount), 0) || 1;
      $(el).innerHTML = t.rows.length ? t.rows.map((r) => {
        const a = attrs ? attrs(r) : '';
        const label = name(r);
        return `<${a ? 'button type="button"' : 'div'} class="rank" ${a}><span class="name" title="${esc(label)}">${esc(label)}</span><span class="num">${spent > 0 ? usd(r.usd) : tok(r.tokens)}</span><span class="bar"><span style="width:${(amount(r) / max * 100).toFixed(1)}%"></span></span></${a ? 'button' : 'div'}>`;
      }).join('') + (t.more ? `<p class="muted">${plural(t.more, 'other')}: ${spent > 0 ? usd(t.moreUsd) : tok(t.moreTokens)}</p>` : '') : '<p class="muted">Nothing in this period.</p>';
    };
    list('topProjects', d.projects, (r) => r.project + (r.client ? `, for ${r.client}` : ''), (r) => (r.workspace ? `data-search="${esc(r.workspace)}" aria-label="See sessions in ${esc(r.project)}"` : ''));
    list('topModels', d.models, (r) => modelName(r.model));
    renderSources(d.sources);
  }

  function contextLine(spent, before, p, unpriced) {
    const parts = [];
    if (p.pace && p.pace.days >= 3 && spent > 0) parts.push(`On pace for about ${usd(spent / p.pace.days * p.pace.of)} by the end of the month.`);
    if (before > 0.005 && spent > 0) {
      const change = Math.round((spent / before - 1) * 100);
      parts.push(change === 0 ? `The same as ${p.against}.` : Math.abs(change) > 300 ? `${p.against.charAt(0).toUpperCase() + p.against.slice(1)} came to ${usd(before)}.` : `${Math.abs(change)}% ${change > 0 ? 'more' : 'less'} than ${p.against}.`);
    }
    if (unpriced) parts.push(`${plural(unpriced, 'call')} ${unpriced === 1 ? 'has' : 'have'} no known price and ${unpriced === 1 ? 'is' : 'are'} not included.`);
    return parts.join(' ');
  }

  const HELP = {
    claudeCode: 'No sessions found. LedgerLM looks in ~/.claude/projects.',
    copilot: 'No sessions found. In VS Code, Copilot only keeps usage logs when a setting is on. Copilot CLI needs no setup.',
    codex: 'No sessions found. LedgerLM looks in ~/.codex/sessions.',
    opencode: 'No sessions found. LedgerLM looks in ~/.local/share/opencode.',
  };
  function sourceRow(s) {
    if (s.enabled === false) return `<td>${toolTag(s.source)}</td><td class="wrap muted">Turned off in settings.</td>`;
    if (s.sessions) return `<td>${toolTag(s.source)}</td><td class="wrap">${plural(s.sessions, 'session')}, last used ${ago(s.last_ts)}</td>`;
    return `<td>${toolTag(s.source)}</td><td class="wrap muted">${HELP[s.source]}${s.source === 'copilot' && !s.loggingOn ? ' <button type="button" class="lnk" data-act="copilotSetting">Open the setting</button>' : ''}</td>`;
  }
  const renderSources = (list) => { $('sources').innerHTML = `<table><tbody>${list.map((s) => `<tr>${sourceRow(s)}</tr>`).join('')}</tbody></table>`; };
  function renderEmpty(list) {
    $('empty').innerHTML = `<h2>No AI use found on this computer yet</h2>
      <p>LedgerLM reads the logs your AI coding tools already keep. Use one of these, then press Sync.</p>
      <table><tbody>${list.map((s) => `<tr>${sourceRow(s)}</tr>`).join('')}</tbody></table>`;
  }

  function renderCuts(d) {
    const top = d.findings.filter((f) => FINDINGS[f.id] && f.usd >= 0.01).slice(0, 3);
    $('cutFirst').classList.toggle('hidden', !top.length);
    $('cuts').innerHTML = top.map((f) => `<li><span class="saving">${usd(f.usd)}</span><span>${FINDINGS[f.id].title}</span></li>`).join('');
  }

  // --- chart: one stacked column per day (or hour), one scale ---
  const pad2 = (n) => String(n).padStart(2, '0');
  const dayKey = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  function columns(series, p) {
    const hourly = !!p.hourly;
    const by = new Map();
    for (const r of series) {
      const x = by.get(r.day) || {};
      x[r.source] = measure === 'cost' ? visible(r) : r.tokens;
      by.set(r.day, x);
    }
    const keys = [...by.keys()].sort();
    if (!keys.length) return [];
    const at = (k) => new Date(hourly ? k + ':00:00' : k + 'T00:00:00');
    const start = p.range.fromTs ? new Date(p.range.fromTs * 1000) : at(keys[0]);
    const end = p.range.toTs ? new Date(Math.min(p.range.toTs * 1000, Date.now())) : new Date();
    const out = [];
    const day = hourly ? new Date(start.getFullYear(), start.getMonth(), start.getDate(), start.getHours()) : new Date(start.getFullYear(), start.getMonth(), start.getDate());
    for (let i = 0; day <= end && i < 4000; i++) {
      const k = hourly ? `${dayKey(day)}T${pad2(day.getHours())}` : dayKey(day);
      out.push({ from: new Date(day), to: new Date(day), values: by.get(k) || {} });
      if (hourly) day.setHours(day.getHours() + 1); else day.setDate(day.getDate() + 1);
    }
    // Long periods: group days so a column never gets thinner than it can be read.
    const size = [1, 7, 14, 30, 90].find((n) => out.length / n <= 62) || 365;
    if (size === 1) return out;
    const grouped = [];
    for (let i = out.length; i > 0; i -= size) {
      const part = out.slice(Math.max(0, i - size), i);
      const values = {};
      for (const c of part) for (const s of ORDER) if (c.values[s]) values[s] = (values[s] || 0) + c.values[s];
      grouped.unshift({ from: part[0].from, to: part[part.length - 1].to, values });
    }
    grouped.size = size;
    return grouped;
  }
  /** Four round steps that cover the largest value. */
  function ticks(max) {
    const step = Math.pow(10, Math.floor(Math.log10(max / 3)));
    const size = [1, 2, 2.5, 5, 10].map((n) => n * step).find((s) => s * 3 >= max) || step * 10;
    return [0, 1, 2, 3].map((i) => i * size).filter((v, i) => i === 0 || v - size < max);
  }
  const axis = (v) => (measure === 'tokens' ? tok(v) : '$' + (v >= 10 || v === 0 ? Math.round(v).toLocaleString('en-US') : v.toFixed(v < 1 && v % 0.1 > 1e-9 ? 2 : v % 1 ? 1 : 0)));
  const shown = (v) => (measure === 'cost' ? usd(v) : tok(v));

  function renderChart(series, p) {
    const cols = columns(series, p);
    const total = (c) => ORDER.reduce((a, s) => a + (c.values[s] || 0), 0);
    const used = ORDER.filter((s) => cols.some((c) => c.values[s] > 0));
    const unit = p.hourly ? 'hour' : cols.size === 7 ? 'week' : cols.size ? `${cols.size} days` : 'day';
    $('chartTitle').textContent = `${measure === 'cost' ? 'Cost' : 'Tokens'} per ${unit}`;
    $('legend').innerHTML = used.map((s) => `<li><button type="button" data-tool="${s}" aria-pressed="${sourceSel.value === s}" title="${sourceSel.value === s ? 'Show all tools' : `Show only ${TOOLS[s]}`}">${key(COLOR[s])}${TOOLS[s]} <b>${shown(cols.reduce((a, c) => a + (c.values[s] || 0), 0))}</b></button></li>`).join('');
    const max = Math.max(...cols.map(total), 0);
    const when = (c) => (p.hourly ? c.from.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric' })
      : c.from.getTime() === c.to.getTime() ? c.from.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })
        : `${c.from.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} to ${c.to.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}`);
    $('chartTable').innerHTML = max > 0 ? `<div class="scroll"><table><thead><tr><th>${p.hourly ? 'Hour' : 'Date'}</th>${used.map((s) => `<th class="num">${TOOLS[s]}</th>`).join('')}<th class="num">Total</th></tr></thead><tbody>${
      cols.filter((c) => total(c) > 0).reverse().map((c) => `<tr><td>${esc(when(c))}</td>${used.map((s) => `<td class="num">${shown(c.values[s] || 0)}</td>`).join('')}<td class="num">${shown(total(c))}</td></tr>`).join('')}</tbody></table></div>` : '';
    document.querySelector('.as-table').classList.toggle('hidden', !(max > 0));
    if (!(max > 0)) { $('chart').innerHTML = `<p class="muted">${series.length && measure === 'cost' ? 'This period has no priced use. Switch to tokens to see it.' : 'Nothing to draw for this period.'}</p>`; return; }

    const W = Math.max(280, Math.round($('chart').clientWidth || 800));
    const H = 210, L = 46, T = 8, B = 24;
    const steps = ticks(max);
    const top = steps[steps.length - 1];
    const y = (v) => T + (H - T - B) * (1 - v / top);
    const slot = (W - L) / cols.length;
    const w = Math.max(2, Math.min(24, slot * 0.66));
    let svg = steps.map((v) => `<line class="grid" x1="${L}" x2="${W}" y1="${Math.round(y(v)) + 0.5}" y2="${Math.round(y(v)) + 0.5}"/><text x="${L - 8}" y="${y(v) + 4}" text-anchor="end">${axis(v)}</text>`).join('');
    svg += cols.map((_, i) => `<rect class="band" data-i="${i}" x="${L + i * slot}" y="${T}" width="${slot}" height="${H - T - B}"/>`).join('');
    cols.forEach((c, i) => {
      const x = L + i * slot + (slot - w) / 2;
      const parts = used.filter((s) => c.values[s] > 0);
      let sum = 0;
      parts.forEach((s, j) => {
        const y0 = y(sum); sum += c.values[s];
        const y1 = y(sum);
        const base = j ? y0 - 2 : y0; // a 2px gap between tools
        const h = Math.max(j === parts.length - 1 ? 1 : 0, base - y1);
        if (h <= 0) return;
        const r = j === parts.length - 1 ? Math.min(4, w / 2, h) : 0;
        svg += `<path style="fill:${COLOR[s]};pointer-events:none" d="M${x},${base}v${-(h - r)}${r ? `q0,${-r} ${r},${-r}` : ''}h${w - 2 * r}${r ? `q${r},0 ${r},${r}` : ''}v${h - r}z"/>`;
      });
    });
    // Date labels: as many as fit, always including the last column.
    const every = Math.max(1, Math.ceil(cols.length / Math.max(2, Math.floor((W - L) / 76))));
    cols.forEach((c, i) => {
      if ((cols.length - 1 - i) % every) return;
      const x = L + (i + 0.5) * slot;
      const text = p.hourly ? c.from.toLocaleTimeString(undefined, { hour: 'numeric' }) : c.from.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
      svg += `<text x="${Math.min(x, W - 2)}" y="${H - 6}" text-anchor="${x > W - 24 ? 'end' : 'middle'}">${esc(text)}</text>`;
    });
    const high = cols.reduce((a, c) => (total(c) > total(a) ? c : a));
    $('chart').innerHTML = `<svg viewBox="0 0 ${W} ${H}" height="${H}" role="img" tabindex="0" aria-label="${esc(`${$('chartTitle').textContent}. Highest: ${shown(total(high))} on ${when(high)}. Use the left and right arrow keys to read each column.`)}">${svg}</svg>`;

    const el = $('chart').firstElementChild;
    const bands = [...el.querySelectorAll('.band')];
    let active = -1;
    const show = (i) => {
      bands.forEach((b, j) => b.classList.toggle('on', j === i));
      active = i;
      if (i < 0) { $('tip').classList.add('hidden'); return; }
      const c = cols[i];
      $('tip').innerHTML = `<strong>${esc(when(c))}</strong>` + (total(c) ? used.filter((s) => c.values[s]).map((s) => `<div>${key(COLOR[s])}${TOOLS[s]}<b>${shown(c.values[s])}</b></div>`).join('')
        + (used.filter((s) => c.values[s]).length > 1 ? `<div>Total<b>${shown(total(c))}</b></div>` : '') : '<div>No use</div>');
      $('tip').classList.remove('hidden');
      const box = bands[i].getBoundingClientRect(), t = $('tip').getBoundingClientRect();
      const left = box.right + 8 + t.width > window.innerWidth ? box.left - t.width - 8 : box.right + 8;
      $('tip').style.left = Math.max(4, left) + 'px';
      $('tip').style.top = Math.max(4, Math.min(box.top, window.innerHeight - t.height - 4)) + 'px';
    };
    el.addEventListener('pointermove', (e) => { const b = e.target.closest('.band'); const i = b ? Number(b.dataset.i) : -1; if (i !== active) show(i); });
    el.addEventListener('pointerleave', () => show(-1));
    el.addEventListener('blur', () => show(-1));
    el.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); show(Math.max(0, Math.min(cols.length - 1, active < 0 ? cols.length - 1 : active + (e.key === 'ArrowRight' ? 1 : -1)))); } else if (e.key === 'Escape') show(-1);
    });
  }
  $$('.toggle button').forEach((b) => b.addEventListener('click', () => {
    measure = b.dataset.measure;
    showMeasure(); save();
    if (lastOverview) renderChart(lastOverview.data.series, lastOverview.p);
  }));
  const showMeasure = () => $$('.toggle button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.measure === measure)));
  let resizeTimer = null;
  let width = window.innerWidth;
  window.addEventListener('resize', () => {
    if (window.innerWidth === width) return;
    width = window.innerWidth;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { if (tab === 'overview' && lastOverview) renderChart(lastOverview.data.series, lastOverview.p); }, 120);
  });
  window.addEventListener('scroll', () => $('tip').classList.add('hidden'), { passive: true });

  // --- clients ---
  const figures = (r) => `<td class="num">${r.sessions.toLocaleString('en-US')}</td><td class="num">${tok(tokensOf(r))}</td><td class="num">${costCell(r)}</td>`;
  const UNASSIGNED = 50;
  let lastClients = null;
  let showAllProjects = false;
  function renderClients(d) {
    // A background sync can redraw this table while someone is typing: keep their text and focus.
    const drafts = new Map($$('#unassignedTable input').map((i) => [i.dataset.ws, i.value]));
    const focused = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.ws : undefined;
    lastClients = d;
    const { clients, unassigned, names } = d;
    const shown = showAllProjects ? unassigned : unassigned.slice(0, UNASSIGNED);
    $('clientsNote').textContent = clients.length
      ? `${period().label}. A statement lists projects, tools and amounts. It never includes prompts or folder paths.${d.markupPercent > 0 ? ` It adds ${d.markupPercent}% handling as its own line.` : ''}`
      : names.length ? 'None of your clients has any use in this period.' : 'No clients yet. Give a project below a client name to start.';
    $('clientsTable').classList.toggle('hidden', !clients.length);
    document.querySelector('#clientsTable tbody').innerHTML = clients.map((c) => `<tr class="client-row"><td>${esc(c.client)}</td>${figures(c)}<td class="num charge">${usd(c.charge)}</td>
        <td><button type="button" class="lnk" data-act="statement" data-format="html" data-client="${esc(c.client)}">Save to print</button><button type="button" class="lnk" data-act="statement" data-format="csv" data-client="${esc(c.client)}">Save CSV</button></td></tr>`
      + c.folders.map((f) => `<tr class="folder-row"><td><span class="tool" title="${esc(f.workspace || '')}">${esc(f.project)}</span>${f.sources.map(toolTag).join('')}</td>${figures(f)}<td class="charge"></td>
        <td><button type="button" class="lnk" data-act="unassign" data-ws="${esc(f.workspace)}" aria-label="Remove ${esc(f.project)} from ${esc(c.client)}">Remove</button></td></tr>`).join('')).join('');
    const sum = clients.reduce((a, c) => { for (const k of Object.keys(c)) if (typeof c[k] === 'number') a[k] = (a[k] || 0) + c[k]; return a; }, {});
    document.querySelector('#clientsTable tfoot').innerHTML = clients.length > 1 ? `<tr><td>All clients</td>${figures(sum)}<td class="num charge">${usd(sum.charge)}</td><td></td></tr>` : '';
    // Shown only when it can differ from the cost.
    $('clientsTable').classList.toggle('no-charge', d.basis !== 'plan' && !(d.markupPercent > 0));
    $('clientNames').innerHTML = names.map((n) => `<option value="${esc(n)}"></option>`).join('');
    $('unassignedPanel').classList.toggle('hidden', !unassigned.length);
    document.querySelector('#unassignedTable tbody').innerHTML = shown.map((f) => `<tr>
        <td><span class="tool" title="${esc(f.workspace || '')}">${esc(f.project)}</span>${f.sources.map(toolTag).join('')}</td>${figures(f)}
        <td>${f.workspace ? `<input class="client-input" list="clientNames" maxlength="80" placeholder="Client name" aria-label="Client for ${esc(f.project)}" data-ws="${esc(f.workspace)}" /><button type="button" class="btn" data-act="assign">Assign</button>` : '<span class="muted">No folder was recorded</span>'}</td></tr>`).join('')
      + (shown.length < unassigned.length ? `<tr><td colspan="5" class="muted">Showing the ${UNASSIGNED} most expensive of ${unassigned.length.toLocaleString('en-US')} projects. <button type="button" class="lnk" data-act="showAll">Show all</button></td></tr>` : '');
    $$('#unassignedTable input').forEach((i) => {
      if (drafts.get(i.dataset.ws)) i.value = drafts.get(i.dataset.ws);
      if (focused && i.dataset.ws === focused) i.focus();
    });
    $$('input[name="basis"]').forEach((i) => { i.checked = i.value === d.basis; });
    $('plans').classList.toggle('hidden', d.basis !== 'plan');
    $$('[data-plan]').forEach((i) => { if (i !== document.activeElement) i.value = d.plans[i.dataset.plan] || ''; });
  }
  async function change(method, params, what) {
    try { await call(method, params); setStatus(''); } catch (err) { setStatus(`Could not save ${what}: ${err.message}`, true); return; }
    load();
  }
  function assignFrom(input) {
    const name = input.value.trim();
    if (!name) { input.focus(); return; }
    input.value = '';
    change('setClient', { workspace: input.dataset.ws, client: name }, 'the client');
  }
  $('page-clients').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    if (b.dataset.act === 'showAll') {
      showAllProjects = true;
      renderClients(lastClients);
      // The button is gone, so carry on from the first new project. A row without a folder has no input.
      const input = $$('#unassignedTable tbody tr').slice(UNASSIGNED).map((tr) => tr.querySelector('input')).find(Boolean);
      if (input) input.focus();
    } else if (b.dataset.act === 'assign') assignFrom(b.parentElement.querySelector('input'));
    else if (b.dataset.act === 'unassign') change('setClient', { workspace: b.dataset.ws, client: '' }, 'the client');
    else if (b.dataset.act === 'statement') call('exportStatement', { ...filter(), client: b.dataset.client, format: b.dataset.format }, 0).catch((err) => setStatus('Could not save the statement: ' + err.message, true));
  });
  $('page-clients').addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.matches('input.client-input')) assignFrom(e.target); });
  $('page-clients').addEventListener('change', (e) => {
    if (e.target.name === 'basis') change('setBilling', { basis: e.target.value }, 'the choice');
    else if (e.target.dataset.plan) change('setBilling', { plan: e.target.dataset.plan, monthly: Number(e.target.value) || 0 }, 'the price');
  });

  // --- savings ---
  const HANDOFF = '<button type="button" class="btn" data-act="handoff">Copy handoff prompt</button>';
  const FINDINGS = {
    context: { title: 'Long sessions carry too much history', action: HANDOFF,
      text: (f, d) => `${plural(f.calls, 'call')} each read more than ${d.limits.context.toLocaleString('en-US')} tokens of earlier conversation again. Ask the agent for a short handoff note, then continue in a new session.` },
    idle: { title: 'Coming back to a session after a break', action: HANDOFF,
      text: (f) => `${plural(f.calls, 'time')}, the history had dropped out of the cache and you paid full price to send it again. Before a long break, get a handoff note and start fresh when you return.` },
    model_switch: { title: 'Switching models in the middle of a session',
      text: (f) => `${plural(f.calls, 'switch', 'switches')} sent the whole history again, because each model has its own cache. Pick the model first, or start a new session for the other one.` },
    setup_change: { title: 'Tools or instructions changed in the middle of a session',
      text: (f) => `${plural(f.calls, 'change')} made the whole history be sent again. Turn tools on or off before you start.` },
    light: { title: 'Small jobs on your most expensive model',
      text: (f) => `${plural(f.sessionCount, 'short session')} used a top-price model for a small answer. This is the difference from a mid-price model. Check that its answers are good enough for you.` },
    files: { title: 'Large instruction files',
      text: (f, d) => `${plural(f.fileCount, 'file')} ${f.fileCount === 1 ? 'is' : 'are'} over ${d.limits.file.toLocaleString('en-US')} tokens and sent with every request. This is what trimming to that size would save. Start with the largest sections below.` },
  };
  function renderSavings(d) {
    const pct = d.spend > 0 ? Math.round(d.total / d.spend * 100) : 0;
    $('saveTotal').classList.toggle('words', !(d.total > 0));
    $('saveTotal').textContent = d.total > 0 ? `Up to ${usd(d.total)}` : 'Nothing to fix here';
    $('saveNote').textContent = d.total > 0 ? `${period().label}: ${pct < 1 ? 'under 1' : pct}% of the ${usd(d.spend)} spent. This is an estimate, and no token is counted twice.`
      : d.spend > 0 ? 'No avoidable spend found in this period.' : showEstimates ? 'No priced use in this period.' : 'Only metered Copilot use is counted, because cost estimates are turned off.';
    $('findings').innerHTML = d.findings.filter((f) => FINDINGS[f.id]).map((f) => {
      const t = FINDINGS[f.id];
      const top = f.sessions.map((s) => `<li>${usd(s.usd)}: ${esc(cleanTitle(s.title))} <span class="muted">in ${esc(s.project)}</span></li>`).join('');
      return `<div class="finding"><div class="saving">${usd(f.usd)}</div><div><h3>${t.title}</h3><p>${t.text(f, d)}</p>
        ${top ? `<details><summary>Most expensive sessions</summary><ul>${top}</ul></details>` : ''}${t.action || ''}</div></div>`;
    }).join('');
    $('filesPanel').classList.toggle('hidden', !d.files.length);
    const open = (f, text, line) => `<button type="button" class="lnk" data-act="openFile" data-path="${esc(f.path)}" ${line ? `data-line="${line}"` : `title="${esc(f.path)}"`}>${esc(text)}</button>`;
    document.querySelector('#filesTable tbody').innerHTML = d.files.map((f) => `<tr>
      <td>${open(f, f.name)} <span class="muted">in ${esc(f.project)}</span>${f.repeatedLines ? `<div class="muted">${plural(f.repeatedLines, 'repeated line')}</div>` : ''}</td>
      <td class="num">${tok(f.tokens)}</td><td class="num">${f.calls.toLocaleString('en-US')}</td><td class="num">${usd(f.cost)}</td>
      <td class="wrap">${f.sections.map((s) => `<div>${open(f, s.title, s.line)} <span class="muted">${tok(s.tokens)} tokens</span></div>`).join('')}</td></tr>`).join('');
  }
  $('page-savings').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    if (b.dataset.act === 'openFile') call('openInstructionFile', { path: b.dataset.path, line: Number(b.dataset.line) || 1 }, 0).catch((err) => setStatus('Could not open the file: ' + err.message, true));
    else if (b.dataset.act === 'handoff') {
      call('copyHandoffPrompt').then(() => {
        b.textContent = 'Copied. Paste it into the long session';
        setTimeout(() => { b.textContent = 'Copy handoff prompt'; }, 3000);
      }).catch((err) => setStatus('Could not copy: ' + err.message, true));
    }
  });

  // --- sessions ---
  const details = new Map();
  const fromCache = (r) => { const input = (r.input_tokens || 0) + (r.cache_read_tokens || 0) + (r.cache_write_tokens || 0); return input ? Math.round(r.cache_read_tokens / input * 100) + '%' : ''; };
  function renderSessions() {
    document.querySelector('#sessionsTable tbody').innerHTML = sessions.map((s) => {
      const open = expanded.has(s.session_id);
      return `<tr class="srow" data-id="${esc(s.session_id)}" tabindex="0" aria-expanded="${open}">
        <td class="title-cell" title="${esc(s.title || '')}">${esc(cleanTitle(s.title))}</td><td>${toolTag(s.source)}</td>
        <td class="proj-cell" title="${esc(s.workspace || '')}">${esc(projectName(s.workspace))}</td>
        <td class="num">${tok(tokensOf(s))}</td><td class="num">${fromCache(s)}</td><td class="num">${costCell(s)}</td><td>${ago(s.last_ts || s.end_time || s.start_time)}</td></tr>`
        + (open ? `<tr class="detail"><td colspan="7">${detail(s)}</td></tr>` : '');
    }).join('') || `<tr><td colspan="7" class="muted">${$('search').value.trim() ? 'No sessions match this filter.' : 'No sessions in this period.'}</td></tr>`;
    $$('#sessionsTable th[data-sort]').forEach((th) => {
      const active = th.dataset.sort === sortKey;
      th.textContent = th.textContent.replace(/ [▲▼]$/, '') + (active ? (sortDir > 0 ? ' ▲' : ' ▼') : '');
      th.setAttribute('aria-sort', active ? (sortDir > 0 ? 'ascending' : 'descending') : 'none');
    });
    const end = Math.min(sessionTotal, (page + 1) * PAGE);
    $('pageInfo').textContent = sessionTotal ? `${(page * PAGE + 1).toLocaleString('en-US')} to ${end.toLocaleString('en-US')} of ${sessionTotal.toLocaleString('en-US')}` : '';
    $('prevPage').disabled = !page;
    $('nextPage').disabled = end >= sessionTotal;
    $('pager').classList.toggle('hidden', sessionTotal <= PAGE);
  }
  const MODEL_HEAD = '<th class="num">Calls</th><th class="num">New input</th><th class="num">From cache</th><th class="num">Saved to cache</th><th class="num">Output</th><th class="num">Cost</th>';
  const modelCells = (m) => `<td class="num">${m.calls.toLocaleString('en-US')}</td><td class="num">${tok(m.input_tokens)}</td><td class="num">${tok(m.cache_read_tokens)}</td><td class="num">${tok(m.cache_write_tokens)}</td><td class="num">${tok(m.output_tokens)}</td><td class="num">${costCell(m)}</td>`;
  const sub = (m) => (m.has_subagent ? ' <span class="muted">includes sub-agents</span>' : '');
  function detail(s) {
    const models = details.get(s.session_id);
    if (!models) return '<span class="muted">Loading</span>';
    const facts = [`Started ${new Date(s.start_time * 1000).toLocaleString()}.`];
    if (s.lifetime_calls && s.lifetime_calls !== s.calls) facts.push(`Showing ${s.calls} of its ${s.lifetime_calls} calls, the ones in this period.`);
    if (s.cache_breaks) facts.push(`Its history was sent again in full ${plural(s.cache_breaks, 'time')}, ${tok(s.cache_break_tokens)} tokens in all.`);
    return `<p>${facts.join(' ')} <button type="button" class="lnk" data-act="openLog" data-id="${esc(s.session_id)}">Open the log</button> <button type="button" class="lnk" data-act="copyId" data-id="${esc(s.session_id)}">Copy session ID</button></p>
      <table><thead><tr><th>Model</th>${MODEL_HEAD}</tr></thead><tbody>${models.map((m) => `<tr><td title="${esc(m.model)}">${esc(modelName(m.model))}${sub(m)}</td>${modelCells(m)}</tr>`).join('')}</tbody></table>`;
  }
  async function loadDetail(id) {
    try { details.set(id, await call('getSessionModels', { sessionId: id, ...period().range })); } catch (err) { details.set(id, []); setStatus('Could not load the session: ' + err.message, true); }
    if (expanded.has(id) && tab === 'sessions') { const f = document.activeElement && document.activeElement.dataset.id; renderSessions(); refocus(f); }
  }
  const refocus = (id) => { if (!id) return; const r = document.querySelector(`#sessionsTable tr.srow[data-id="${CSS.escape(id)}"]`); if (r) r.focus(); };
  function toggleSession(id) {
    if (expanded.has(id)) expanded.delete(id); else { expanded.add(id); loadDetail(id); }
    renderSessions(); refocus(id);
  }
  const body = document.querySelector('#sessionsTable tbody');
  body.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (b && b.dataset.act === 'copyId') {
      // Stored ids start with the tool ("cc:"); the tools themselves only know the part after it.
      call('copySessionId', { sessionId: b.dataset.id }).then(() => { b.textContent = 'Copied'; setTimeout(() => { b.textContent = 'Copy session ID'; }, 2000); })
        .catch((err) => setStatus('Could not copy: ' + err.message, true));
      return;
    }
    if (b) { call('openLog', { sessionId: b.dataset.id }, 0).catch((err) => setStatus('Could not open the log: ' + err.message, true)); return; }
    const row = e.target.closest('tr.srow');
    if (row) toggleSession(row.dataset.id);
  });
  body.addEventListener('keydown', (e) => {
    const row = e.target.closest('tr.srow');
    if (!row || e.target !== row) return;
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleSession(row.dataset.id); } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const rows = $$('#sessionsTable tr.srow');
      const next = rows[rows.indexOf(row) + (e.key === 'ArrowDown' ? 1 : -1)];
      if (next) next.focus();
    }
  });
  const head = document.querySelector('#sessionsTable thead');
  const sortBy = (th) => {
    const k = th.dataset.sort;
    if (sortKey === k) sortDir = -sortDir; else { sortKey = k; sortDir = ['title', 'workspace', 'source'].includes(k) ? 1 : -1; }
    page = 0; save(); load();
  };
  head.addEventListener('click', (e) => { const th = e.target.closest('th[data-sort]'); if (th) sortBy(th); });
  head.addEventListener('keydown', (e) => { const th = e.target.closest('th[data-sort]'); if (th && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); sortBy(th); } });
  let searchTimer = null;
  $('search').addEventListener('input', () => { save(); clearTimeout(searchTimer); searchTimer = setTimeout(() => { page = 0; load(); }, 250); });
  $('prevPage').addEventListener('click', () => { if (page) { page--; load(); } });
  $('nextPage').addEventListener('click', () => { if ((page + 1) * PAGE < sessionTotal) { page++; load(); } });
  $$('[data-export]').forEach((b) => b.addEventListener('click', () => call('export', { format: b.dataset.export, ...filter() }, 0).catch((err) => setStatus('Could not export: ' + err.message, true))));

  // --- models and tools ---
  function renderModels({ models, cache }) {
    const total = models.reduce((a, m) => { for (const k of Object.keys(m)) if (typeof m[k] === 'number') a[k] = (a[k] || 0) + m[k]; return a; }, {});
    const parts = [['Read from cache', total.cache_read_tokens, 1], ['New input', total.input_tokens, 2], ['Saved to cache', total.cache_write_tokens, 3], ['Output', total.output_tokens, 4]];
    const all = tokensOf(total);
    const fill = (n) => `var(--t${n})`;
    $('tokBar').innerHTML = all ? parts.filter(([, v]) => v > 0).map(([n, v, o]) => `<span title="${n}: ${tok(v)}" style="width:${v / all * 100}%;background:${fill(o)}"></span>`).join('') : '';
    $('tokLegend').innerHTML = all ? parts.map(([n, v, o]) => `<li>${key(fill(o))}${n} <b>${tok(v || 0)}</b></li>`).join('') : '';
    $('tokenNote').textContent = all ? 'Reading from the cache is the cheap part. New input and output cost the most per token.' : 'No tokens in this period.';
    $('breakNote').textContent = cache.breaks ? `The cache was lost ${plural(cache.breaks, 'time')} in the middle of a session, so ${tok(cache.tokens)} tokens of history were sent again at full price.` : all ? 'The cache was never lost in the middle of a session.' : '';
    document.querySelector('#modelsTable tbody').innerHTML = models.map((m) => `<tr><td title="${esc(m.model)}">${esc(modelName(m.model))}${sub(m)}</td><td>${toolTag(m.source)}</td>${modelCells(m)}</tr>`).join('') || '<tr><td colspan="8" class="muted">No models in this period.</td></tr>';
    document.querySelector('#modelsTable tfoot').innerHTML = models.length > 1 ? `<tr><td>Total</td><td></td>${modelCells(total)}</tr>` : '';
  }
  function renderTools(rows) {
    const time = (r) => { if (!r.timed_calls) return ''; const ms = r.total_dur_ms / r.timed_calls; return ms < 1000 ? Math.round(ms) + ' ms' : (ms / 1000).toFixed(1) + ' s'; };
    const fillTable = (id, list, cells, cols, none) => { document.querySelector(`#${id} tbody`).innerHTML = list.map((r) => `<tr>${cells(r)}</tr>`).join('') || `<tr><td colspan="${cols}" class="muted">${none}</td></tr>`; };
    const n = (v) => `<td class="num">${(v || 0).toLocaleString('en-US')}</td>`;
    const errors = (r) => { const share = r.errors / r.calls * 100; return r.errors ? `${r.errors.toLocaleString('en-US')} <span class="muted">(${share < 1 ? 'under 1' : Math.round(share)}%)</span>` : '0'; };
    const tools = rows.filter((r) => r.kind === 'tool');
    fillTable('toolsTable', tools.slice(0, 40), (r) => `<td>${esc(r.name)}</td>${n(r.calls)}<td class="num">${errors(r)}</td><td class="num">${time(r)}</td>${n(r.sessions)}<td>${ago(r.last_ts)}</td>`, 6, 'No tools were used in this period.');
    fillTable('subagentsTable', rows.filter((r) => r.kind === 'subagent'), (r) => `<td>${esc(r.name)}</td>${n(r.calls)}${n(r.sessions)}<td>${ago(r.last_ts)}</td>`, 4, 'No sub-agents ran in this period.');
    fillTable('skillsTable', rows.filter((r) => r.kind === 'skill' || r.kind === 'hook'), (r) => `<td>${esc(r.name)}</td><td>${r.kind === 'skill' ? 'Skill' : 'Hook'}</td>${n(r.calls)}<td class="num">${time(r)}</td>`, 4, 'No skills or hooks ran in this period.');
  }

  // --- navigation and filters ---
  function showTab(name, focus) {
    tab = LOAD[name] ? name : 'overview';
    $$('#tabs button').forEach((b) => {
      const active = b.dataset.tab === tab;
      b.setAttribute('aria-selected', String(active));
      b.tabIndex = active ? 0 : -1;
      if (active && focus) b.focus();
    });
    $$('.tab-page').forEach((p) => p.classList.toggle('hidden', p.id !== 'page-' + tab));
    $('tip').classList.add('hidden');
    save();
  }
  const go = (name, focus) => { showTab(name, focus); load(); };
  $('tabs').addEventListener('click', (e) => { const b = e.target.closest('button[data-tab]'); if (b) go(b.dataset.tab); });
  $('tabs').addEventListener('keydown', (e) => {
    const names = $$('#tabs button').map((b) => b.dataset.tab);
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    go(names[(names.indexOf(tab) + step + names.length) % names.length], true);
  });
  $('page-overview').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.goto) go(b.dataset.goto);
    else if (b.dataset.tool) { sourceSel.value = sourceSel.value === b.dataset.tool ? '' : b.dataset.tool; filtersChanged(); }
    else if (b.dataset.search) { $('search').value = b.dataset.search; page = 0; go('sessions'); } else if (b.dataset.act === 'copilotSetting') call('openCopilotSetting').catch(() => {});
  });
  // 1 to 6 open the tabs, / goes to the session filter, r syncs.
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.target.closest('input, select, textarea')) return;
    const names = $$('#tabs button').map((b) => b.dataset.tab);
    if (names[e.key - 1]) go(names[e.key - 1], true);
    else if (e.key === '/') { e.preventDefault(); if (tab !== 'sessions') go('sessions'); $('search').focus(); } else if (e.key === 'r' && !$('syncBtn').disabled) $('syncBtn').click();
  });
  function filtersChanged() {
    $('customRange').classList.toggle('hidden', windowSel.value !== 'custom');
    page = 0; save(); load();
  }
  [windowSel, sourceSel, fromDate, toDate].forEach((el) => el.addEventListener('change', filtersChanged));
  $('syncBtn').addEventListener('click', () => call('triggerSync', undefined, 0).catch((err) => setStatus('Sync failed: ' + err.message, true)));

  on('syncStart', () => { $('syncBtn').disabled = true; $('syncBtn').textContent = 'Syncing'; });
  const synced = () => { $('syncBtn').disabled = false; $('syncBtn').textContent = 'Sync'; };
  on('syncComplete', (r) => {
    synced();
    setStatus(r && r.errors > 0 ? `${plural(r.errors, 'log')} could not be read. See the LedgerLM output for details.` : '', true);
    load();
  });
  on('syncError', (e) => { synced(); setStatus(`Sync failed: ${(e && e.message) || 'unknown error'}. See the LedgerLM output for details.`, true); });
  on('dataChanged', load);
  on('showTab', (name) => go(name));

  $('customRange').classList.toggle('hidden', windowSel.value !== 'custom');
  showMeasure();
  go(tab);
})();
