/* LedgerLM — webview app (self-contained; no module imports). */
/* global acquireVsCodeApi */
(function () {
  'use strict';
  const vscode = acquireVsCodeApi();

  // --- minimal RPC client matching shared/rpc.js host protocol ---
  const RPC_TIMEOUT_MS = 30000;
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
      m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
    } else if (m.type === 'rpc:notification') {
      (listeners.get(m.event) || []).forEach((cb) => { try { cb(m.data); } catch (err) { console.error('[ledgerlm] listener failed:', err); } });
    }
  });
  /** timeoutMs = 0 disables the timeout (for calls that wait on the user, e.g. a save dialog). */
  function call(method, params, timeoutMs = RPC_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const id = 'rpc:' + nextId++;
      const timer = timeoutMs > 0
        ? setTimeout(() => { pending.delete(id); reject(new Error('Request timed out: ' + method)); }, timeoutMs)
        : null;
      pending.set(id, { resolve, reject, timer });
      vscode.postMessage({ type: 'rpc:request', id, method, params });
    });
  }
  function on(event, cb) {
    if (!listeners.has(event)) listeners.set(event, []);
    listeners.get(event).push(cb);
  }

  // --- formatters ---
  const fmtUSD = (n) => (n == null || isNaN(n)) ? '$0.00' : (n > 0 && n < 0.01 ? '<$0.01' : '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  const fmtTok = (n) => !n ? '0' : n >= 1e9 ? (n / 1e9).toFixed(2) + 'B' : n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'K' : '' + n;
  const SRC = { claudeCode: 'Claude Code', copilot: 'Copilot', codex: 'Codex', opencode: 'OpenCode' };
  const SRC_ABBR = { claudeCode: 'cc', copilot: 'cp', codex: 'cx', opencode: 'oc' };
  const srcAbbr = (s) => SRC_ABBR[s] || 'cc';
  function when(ts) {
    if (!ts) return '—';
    const d = new Date(ts * 1000), diff = (Date.now() - d.getTime()) / 1000;
    if (diff < 3600) return Math.max(1, Math.round(diff / 60)) + 'm ago';
    if (diff < 86400) return Math.round(diff / 3600) + 'h ago';
    return d.toLocaleDateString();
  }
  function fmtDateTime(ts) { return ts ? new Date(ts * 1000).toLocaleString() : '—'; }
  /** Strip a leading URL/markdown so a pasted link or **bold** prompt doesn't become a messy title. */
  function cleanTitle(t) {
    if (!t) return '(untitled)';
    let s = t
      .replace(/^\s*https?:\/\/\S+\s*/i, '') // leading URL
      .replace(/^[#>\s]+/, '')                  // leading heading / quote markers
      .replace(/\*\*|__|`/g, '')                // bold markers and code ticks
      .replace(/\s+/g, ' ').trim();
    return s || '(untitled)';
  }
  function shortId(sessionId) { return String(sessionId || '').replace(/^(cc:|cp:|cx:|oc:)/, ''); }
  function cacheHit(fresh, cached) {
    const denom = (fresh || 0) + (cached || 0);
    return denom > 0 ? Math.round((cached / denom) * 100) : 0;
  }
  function cacheClass(pct) { return pct >= 70 ? 'cache-good' : pct >= 40 ? 'cache-mid' : 'cache-bad'; }
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  function subBadge(has) { return has ? ' <span class="badge-sub" title="includes sub-agent calls">sub</span>' : ''; }
  const CAUSE_LABELS = {
    model_switch: 'Model switch',
    system_prompt_change: 'Sys-prompt change',
    tools_changed: 'Tools changed',
    eviction: 'Eviction / compaction',
  };
  function impactChips(causes, tokenCauses) {
    if (!causes) return '';
    return Object.keys(CAUSE_LABELS)
      .filter((k) => causes[k] > 0)
      .map((k) => `<span class="cause-chip">${CAUSE_LABELS[k]} <strong>${causes[k]}</strong> <span class="muted">${fmtTok(tokenCauses && tokenCauses[k])} re-sent</span></span>`)
      .join('');
  }
  function parseCauses(json) { try { return JSON.parse(json || '{}'); } catch { return {}; } }
  /** ⚠ only when calls are unpriced: "no price" if none are priced, otherwise a partial-coverage note. */
  function unknownBadge(row) {
    const unpriced = row.unpriced_calls || 0;
    if (!unpriced) return '';
    const calls = row.calls || 0;
    const pct = calls ? Math.round((unpriced / calls) * 100) : 100;
    const why = 'counted as tokens only (e.g. logged before Copilot recorded credits, or a model missing from the price table)';
    if (unpriced >= calls) return ` <span class="badge-warn" title="No reliable price for any call — ${why}">⚠ no price</span>`;
    return ` <span class="badge-warn" title="${unpriced.toLocaleString()} of ${calls.toLocaleString()} calls have no reliable price — ${why}. Cost shown is a lower bound.">⚠ ${pct < 1 ? '<1' : pct}% unpriced</span>`;
  }

  // --- state ---
  const PAGE_SIZE = 100;
  const saved = vscode.getState() || {};
  let currentSource = saved.source || '';
  let sessions = [];
  let sessionTotal = 0;
  let page = 0;
  let toolUsage = [];
  let sortKey = saved.sortKey || 'when', sortDir = saved.sortDir || -1;
  let showEstimates = true;
  let cacheStats = { breaks: 0 };
  let openFolders = [];
  let readOnly = false;
  let dashSeq = 0, sessSeq = 0;
  const expanded = new Set();
  const sessionModelCache = new Map();

  function saveState() {
    vscode.setState({
      source: currentSource, window: windowSel.value, from: fromDate.value, to: toDate.value,
      sortKey, sortDir, search: $('search').value,
    });
  }
  /** Does a session's workspace fall under a folder currently open in VS Code? */
  function inCurrentWorkspace(ws) {
    if (!ws || !openFolders.length) return false;
    const n = ws.replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
    return openFolders.some((f) => {
      const ff = f.replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
      return n === ff || n.startsWith(ff + '/') || ff.startsWith(n + '/');
    });
  }

  /** Same rule as src/compute/confidence.js. */
  function confidenceOf(r) {
    const billed = r.billed_calls || 0, est = r.estimate_calls || 0, unpriced = r.unpriced_calls || 0;
    if (billed + est === 0) return 'none';
    if (unpriced > 0) return 'partial';
    if (est > 0) return 'estimate';
    return 'billed';
  }
  /** Sum aggregate rows (e.g. per-source totals) into one row with its own confidence. */
  function combineRows(rows) {
    const keys = ['calls', 'sessions', 'input_tokens', 'cache_read_tokens', 'cache_write_tokens', 'output_tokens',
      'cost_usd', 'estimate_usd', 'ai_credits', 'billed_calls', 'estimate_calls', 'unpriced_calls'];
    const out = {};
    for (const k of keys) out[k] = rows.reduce((a, r) => a + (r[k] || 0), 0);
    out.cost_confidence = confidenceOf(out);
    return out;
  }
  /** USD that is shown: estimates are dropped everywhere when ledgerLM.showEstimatedCost is off. */
  function visibleCost(r) { return showEstimates ? (r.cost_usd || 0) : Math.max(0, (r.cost_usd || 0) - (r.estimate_usd || 0)); }

  /** Render a cost cell for any aggregated row, honoring how trustworthy the figure is. */
  function costCell(r) {
    const conf = r.cost_confidence || confidenceOf(r);
    if (conf === 'none') return '<span class="muted" title="no reliable cost data — tokens only">—</span>';
    const floor = conf === 'partial' ? ' <span class="est" title="lower bound — some calls have no reliable price">≥</span>' : '';
    if ((r.estimate_calls || 0) > 0) {
      if (!showEstimates) {
        return (r.billed_calls || 0) > 0
          ? `${fmtUSD(visibleCost(r))} <span class="est" title="billed only — estimates hidden">≥</span>`
          : '<span class="muted" title="estimate hidden (ledgerLM.showEstimatedCost)">—</span>';
      }
      return `≈${fmtUSD(r.cost_usd)} <span class="est">est</span>${floor}`;
    }
    return fmtUSD(r.cost_usd) + floor;
  }

  const $ = (id) => document.getElementById(id);
  const windowSel = $('windowSel'), customRange = $('customRange'), fromDate = $('fromDate'), toDate = $('toDate');

  function windowRange() {
    const v = windowSel.value;
    if (v === 'custom') {
      const f = fromDate.value ? Math.floor(new Date(fromDate.value + 'T00:00:00').getTime() / 1000) : undefined;
      const t = toDate.value ? Math.floor(new Date(toDate.value + 'T23:59:59').getTime() / 1000) : undefined;
      return { fromTs: f, toTs: t };
    }
    if (v === 'month' || v === 'lastMonth') {
      const now = new Date(), back = v === 'lastMonth' ? 1 : 0;
      const start = (offset) => Math.floor(new Date(now.getFullYear(), now.getMonth() + offset, 1).getTime() / 1000);
      return back ? { fromTs: start(-1), toTs: start(0) - 1 } : { fromTs: start(0) };
    }
    const h = parseInt(v, 10);
    return h ? { fromTs: Math.floor(Date.now() / 1000) - h * 3600 } : {};
  }
  function params() { return Object.assign({ source: currentSource || undefined }, windowRange()); }
  function sessionParams() {
    return Object.assign(params(), {
      search: $('search').value.trim(),
      sort: sortKey, dir: sortDir > 0 ? 'asc' : 'desc',
      limit: PAGE_SIZE, offset: page * PAGE_SIZE,
    });
  }

  // --- wiring ---
  const sourceSel = $('sourceSel');
  sourceSel.addEventListener('change', () => {
    currentSource = sourceSel.value || '';
    page = 0;
    saveState();
    refresh();
  });
  windowSel.addEventListener('change', () => {
    customRange.classList.toggle('hidden', windowSel.value !== 'custom');
    page = 0;
    saveState();
    if (windowSel.value !== 'custom' || fromDate.value || toDate.value) refresh();
  });
  fromDate.addEventListener('change', () => { page = 0; saveState(); refresh(); });
  toDate.addEventListener('change', () => { page = 0; saveState(); refresh(); });
  $('syncBtn').addEventListener('click', () => {
    call('triggerSync', undefined, 0).catch((err) => setStatus('Sync failed: ' + err.message, true));
  });
  const doExport = (format) => call('export', Object.assign({ format }, params()), 0)
    .catch((err) => setStatus('Export failed: ' + err.message, true));
  $('exportCsvBtn').addEventListener('click', () => doExport('csv'));
  $('exportJsonBtn').addEventListener('click', () => doExport('json'));
  let searchTimer = null;
  $('search').addEventListener('input', () => {
    saveState();
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { page = 0; loadSessions(); }, 250);
  });
  $('prevPage').addEventListener('click', () => { if (page > 0) { page--; loadSessions(); } });
  $('nextPage').addEventListener('click', () => { if ((page + 1) * PAGE_SIZE < sessionTotal) { page++; loadSessions(); } });

  // --- tab navigation ---
  $('tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-tab]');
    if (!btn) return;
    [...$('tabs').children].forEach((b) => {
      b.classList.toggle('active', b === btn);
      b.setAttribute('aria-selected', b === btn ? 'true' : 'false');
    });
    document.querySelectorAll('.tab-page').forEach((p) => {
      p.classList.toggle('hidden', p.id !== 'page-' + btn.dataset.tab);
    });
    activeTab = btn.dataset.tab;
    loadTab();
  });

  function sortBy(th) {
    const key = th.dataset.sort;
    if (sortKey === key) sortDir = -sortDir; else { sortKey = key; sortDir = key === 'title' || key === 'workspace' || key === 'source' ? 1 : -1; }
    page = 0;
    saveState();
    loadSessions();
  }
  const sessionsHead = document.querySelector('#sessionsTable thead');
  sessionsHead.addEventListener('click', (e) => {
    const th = e.target.closest('th[data-sort]');
    if (th) sortBy(th);
  });
  sessionsHead.addEventListener('keydown', (e) => {
    const th = e.target.closest('th[data-sort]');
    if (th && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); sortBy(th); }
  });

  on('syncStart', () => setStatus('Syncing…'));
  on('syncComplete', (r) => {
    if (r && r.errors > 0) setStatus(`Synced with ${r.errors} error${r.errors === 1 ? '' : 's'} — see the LedgerLM output channel for details.`, true);
    else setStatus('');
    refresh();
  });
  on('syncError', (e) => setStatus('Sync failed: ' + ((e && e.message) || 'unknown error') + ' — see the LedgerLM output channel.', true));
  on('dataChanged', () => refresh());

  function setStatus(msg, isError) {
    const el = $('status');
    el.textContent = msg;
    el.classList.toggle('hidden', !msg);
    el.classList.toggle('error', !!(msg && isError));
  }

  function safe(label, fn) {
    try { fn(); } catch (err) { console.error('[ledgerlm] render ' + label + ' failed:', err); }
  }

  async function loadSessions() {
    const seq = ++sessSeq;
    try {
      const res = await call('getSessions', sessionParams());
      if (seq !== sessSeq) return; // a newer request superseded this one
      applySessions(res);
      safe('sessions', () => renderSessions());
    } catch (err) {
      if (seq === sessSeq) setStatus('Could not load sessions: ' + err.message, true);
    }
  }
  function applySessions(res) {
    sessions = (res && res.rows) || [];
    sessionTotal = (res && res.total) || 0;
    if (page > 0 && page * PAGE_SIZE >= sessionTotal) page = Math.max(0, Math.ceil(sessionTotal / PAGE_SIZE) - 1);
  }

  async function refresh() {
    const seq = ++dashSeq;
    const sseq = ++sessSeq;
    try {
      const p = params();
      const [dash, sess, tools] = await Promise.all([call('getDashboard', p), call('getSessions', sessionParams()), call('getToolUsage', p)]);
      if (seq !== dashSeq) return; // filters changed while loading; a newer refresh will render
      sessionModelCache.clear();
      if (sseq === sessSeq) applySessions(sess);
      toolUsage = tools || [];
      showEstimates = !dash.settings || dash.settings.showEstimatedCost !== false;
      readOnly = !!(dash.status && dash.status.readOnly);
      cacheStats = dash.cache || { breaks: 0 };
      openFolders = dash.workspaceFolders || [];
      $('readOnlyBadge').classList.toggle('hidden', !readOnly);
      safe('cards', () => renderCards(dash.totals || []));
      safe('deepdive', () => renderDeepDive(dash.totals || []));
      safe('latest', () => renderLatest(dash.latest));
      safe('budget', () => renderBudget(dash.budget));
      safe('models', () => renderModels(dash.models || []));
      safe('chart', () => renderChart(dash.daily || []));
      safe('sessions', () => renderSessions());
      safe('agents', () => renderAgents());
      loadTab();
      expanded.forEach((id) => loadSessionModels(id));
    } catch (err) {
      if (seq !== dashSeq) return;
      setStatus('Could not load data: ' + err.message, true);
      console.error('[ledgerlm] refresh failed:', err);
    }
  }

  // --- clients and savings: loaded only while their tab is open ---
  let activeTab = 'overview';
  let tabSeq = 0;
  async function loadTab() {
    const seq = ++tabSeq;
    const [method, render] = activeTab === 'clients' ? ['getClients', renderClients]
      : activeTab === 'savings' ? ['getSavings', renderSavings] : [];
    if (!method) return;
    try {
      const data = await call(method, params());
      if (seq === tabSeq) render(data);
    } catch (err) {
      if (seq === tabSeq) setStatus(`Could not load ${activeTab}: ${err.message}`, true);
    }
  }

  const rowTokens = (r) => fmtTok((r.input_tokens || 0) + (r.cache_read_tokens || 0) + (r.cache_write_tokens || 0) + (r.output_tokens || 0));
  const srcTags = (list) => list.map((s) => `<span class="src-tag ${srcAbbr(s)}">${SRC[s] || esc(s)}</span>`).join(' ');
  const figures = (r) => `<td class="num">${r.sessions}</td><td class="num">${rowTokens(r)}</td><td class="num">${costCell(r)}</td>`;
  const UNASSIGNED_ROWS = 50;

  function renderClients(data) {
    // A background sync can redraw this table while someone is typing: keep their text and focus.
    const drafts = new Map([...document.querySelectorAll('#unassignedTable input')].map((i) => [i.dataset.ws, i.value]));
    const focused = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.ws : undefined;
    const { clients, unassigned, names, markupPercent } = data;
    $('clientsNote').textContent = clients.length
      ? 'A statement lists projects, tools and amounts. It never includes prompts or folder paths.'
        + (markupPercent > 0 ? ` It adds ${markupPercent}% handling as its own line.` : '')
      : names.length ? 'None of your clients has usage in this time window.' : 'No clients yet. Give a project below a client name to start.';
    document.querySelector('#clientsTable').classList.toggle('hidden', !clients.length);
    document.querySelector('#clientsTable tbody').innerHTML = clients.map((c) => `<tr class="client-row">
        <td><strong>${esc(c.client)}</strong></td>${figures(c)}
        <td><button type="button" class="lnk" data-act="statement" data-format="html" data-client="${esc(c.client)}">Save to print</button>
          <button type="button" class="lnk" data-act="statement" data-format="csv" data-client="${esc(c.client)}">Save CSV</button></td></tr>`
      + c.folders.map((f) => `<tr class="folder-row"><td><span title="${esc(f.workspace || '')}">${esc(f.project)}</span> ${srcTags(f.sources)}</td>${figures(f)}
        <td><button type="button" class="lnk" data-act="unassign" data-ws="${esc(f.workspace)}" aria-label="Remove ${esc(f.project)} from ${esc(c.client)}">Remove</button></td></tr>`).join('')).join('');
    $('clientNames').innerHTML = names.map((n) => `<option value="${esc(n)}"></option>`).join('');
    $('unassignedPanel').classList.toggle('hidden', !unassigned.length);
    document.querySelector('#unassignedTable tbody').innerHTML = unassigned.slice(0, UNASSIGNED_ROWS).map((f) => `<tr>
        <td><span title="${esc(f.workspace || '')}">${esc(f.project)}</span> ${srcTags(f.sources)}</td>${figures(f)}
        <td>${f.workspace ? `<input class="sel client-input" list="clientNames" maxlength="80" placeholder="Client name" aria-label="Client for ${esc(f.project)}" data-ws="${esc(f.workspace)}" />
          <button type="button" class="btn" data-act="assign">Assign</button>` : '<span class="muted">No folder was recorded</span>'}</td></tr>`).join('')
      + (unassigned.length > UNASSIGNED_ROWS ? `<tr><td colspan="5" class="muted">Showing the ${UNASSIGNED_ROWS} most expensive of ${unassigned.length} projects.</td></tr>` : '');
    document.querySelectorAll('#unassignedTable input').forEach((i) => {
      if (drafts.get(i.dataset.ws)) i.value = drafts.get(i.dataset.ws);
      if (focused && i.dataset.ws === focused) i.focus();
    });
  }

  async function setClient(workspace, client) {
    try { await call('setClient', { workspace, client }); setStatus(''); }
    catch (err) { setStatus('Could not save the client: ' + err.message, true); return; }
    loadTab();
  }
  function assignFrom(input) {
    const name = input.value.trim();
    if (!name) { input.focus(); return; }
    input.value = '';
    setClient(input.dataset.ws, name);
  }
  $('page-clients').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    if (b.dataset.act === 'assign') assignFrom(b.parentElement.querySelector('input'));
    else if (b.dataset.act === 'unassign') setClient(b.dataset.ws, '');
    else if (b.dataset.act === 'statement') {
      call('exportStatement', Object.assign(params(), { client: b.dataset.client, format: b.dataset.format }), 0)
        .catch((err) => setStatus('Could not save the statement: ' + err.message, true));
    }
  });
  $('page-clients').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.matches('input.client-input')) assignFrom(e.target);
  });

  const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;
  const COPY_HANDOFF = '<button type="button" class="btn" data-act="handoff">Copy handoff prompt</button>';
  const FINDINGS = {
    context: {
      title: 'Long sessions carry too much history',
      text: (f, d) => `${plural(f.calls, 'call')} each re-read more than ${d.limits.context.toLocaleString()} tokens of earlier conversation. Ask the agent for a short handoff note, then continue in a new session.`,
      action: COPY_HANDOFF,
    },
    idle: {
      title: 'Coming back to a session after a break',
      text: (f) => `${plural(f.calls, 'time')}, the history had dropped out of the cache and you paid full price to send it again. Before a long break, get a handoff note and start fresh when you return.`,
      action: COPY_HANDOFF,
    },
    model_switch: {
      title: 'Switching models in the middle of a session',
      text: (f) => `${plural(f.calls, 'switch')}`.replace('switchs', 'switches') + ' re-sent the whole history, because each model has its own cache. Pick the model first, or start a new session for the other one.',
    },
    setup_change: {
      title: 'Tools or instructions changed in the middle of a session',
      text: (f) => `${plural(f.calls, 'change')} made the whole history be sent again. Turn tools on or off before you start.`,
    },
    light: {
      title: 'Small jobs on your most expensive model',
      text: (f) => `${plural(f.sessionCount, 'short session')} used a top-price model for a small answer. This is the difference from a mid-price model. Check that its answers are good enough for you.`,
    },
    files: {
      title: 'Large instruction files',
      text: (f, d) => `${plural(f.fileCount, 'file')} ${f.fileCount === 1 ? 'is' : 'are'} over ${d.limits.file.toLocaleString()} tokens and sent with every request. This is what trimming to that size would save. Start with the largest sections below.`,
    },
  };

  function renderSavings(d) {
    const pct = d.spend > 0 ? Math.round((d.total / d.spend) * 100) : 0;
    $('saveTotal').textContent = d.total > 0 ? `Up to ${fmtUSD(d.total)}` : 'Nothing to fix here';
    $('saveNote').textContent = d.total > 0 ? `That is ${pct < 1 ? 'under 1' : pct}% of the ${fmtUSD(d.spend)} in this time window. It is an estimate, and no token is counted twice.`
      : d.spend > 0 ? 'No avoidable spend found in this time window.'
        : showEstimates ? 'No priced usage in this time window.' : 'Only metered Copilot usage is counted, because cost estimates are turned off.';
    $('findings').innerHTML = d.findings.filter((f) => FINDINGS[f.id]).map((f) => {
      const t = FINDINGS[f.id];
      const top = f.sessions.map((s) => `<li>${esc(cleanTitle(s.title))} <span class="muted">${esc(s.project)}, ${fmtUSD(s.usd)}</span></li>`).join('');
      return `<div class="finding"><div class="finding-usd num">${fmtUSD(f.usd)}</div><div class="finding-body"><h3>${t.title}</h3><p>${t.text(f, d)}</p>
        ${top ? `<details><summary>Most expensive sessions</summary><ul>${top}</ul></details>` : ''}${t.action || ''}</div></div>`;
    }).join('');
    $('filesPanel').classList.toggle('hidden', !d.files.length);
    document.querySelector('#filesTable tbody').innerHTML = d.files.map((f) => `<tr>
      <td><button type="button" class="lnk" data-act="openFile" data-path="${esc(f.path)}" title="${esc(f.path)}">${esc(f.name)}</button> <span class="muted">${esc(f.project)}</span>
        ${f.repeatedLines ? `<div class="muted">${plural(f.repeatedLines, 'repeated line')}</div>` : ''}</td>
      <td class="num">${fmtTok(f.tokens)}</td><td class="num">${f.calls.toLocaleString()}</td><td class="num">≈${fmtUSD(f.cost)}</td>
      <td class="sections">${f.sections.map((s) => `<button type="button" class="lnk" data-act="openFile" data-path="${esc(f.path)}" data-line="${s.line}">${esc(s.title)}</button> <span class="muted">${fmtTok(s.tokens)}</span>`).join('<br>')}</td></tr>`).join('');
  }
  $('page-savings').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    if (b.dataset.act === 'openFile') {
      call('openInstructionFile', { path: b.dataset.path, line: Number(b.dataset.line) || 1 }, 0)
        .catch((err) => setStatus('Could not open the file: ' + err.message, true));
    } else if (b.dataset.act === 'handoff') {
      call('copyHandoffPrompt').then(() => {
        const label = b.textContent;
        b.textContent = 'Copied. Paste it into the long session';
        setTimeout(() => { b.textContent = label; }, 3000);
      }).catch((err) => setStatus('Could not copy: ' + err.message, true));
    }
  });

  function totalsForView(totals) { return totals.filter((t) => !currentSource || t.source === currentSource); }

  function renderAgents() {
    const rows = toolUsage || [];
    const by = (kind) => rows.filter((r) => r.kind === kind);
    const tools = by('tool'), hooks = by('hook'), agents = by('subagent'), skills = by('skill');
    const sumCalls = (list) => list.reduce((a, r) => a + (r.calls || 0), 0);
    const fmtWhen = (ts) => ts ? new Date(ts * 1000).toLocaleDateString() : '—';
    // Average over invocations that reported a duration (logs don't always include one).
    const fmtAvg = (r) => r.timed_calls > 0 ? Math.round(r.total_dur_ms / r.timed_calls).toLocaleString() + ' ms' : '—';

    $('agentCards').innerHTML = [
      { label: 'Tool calls', big: sumCalls(tools).toLocaleString(), sub: tools.length + ' distinct tools' },
      { label: 'Subagent runs', big: sumCalls(agents).toLocaleString(), sub: agents.length + ' distinct agents' },
      { label: 'Skill invocations', big: sumCalls(skills).toLocaleString(), sub: skills.length + ' distinct skills' },
      { label: 'Hook executions', big: sumCalls(hooks).toLocaleString(), sub: hooks.length + ' distinct hooks' },
    ].map((c) => `<div class="card"><div class="label">${c.label}</div><div class="big">${c.big}</div><div class="sub">${c.sub}</div></div>`).join('');

    const TOOL_ROWS = 40;
    document.querySelector('#subagentsTable tbody').innerHTML = agents.length
      ? agents.map((r) => `<tr><td>${esc(r.name)}</td><td class="num">${r.calls}</td><td class="num">${r.sessions}</td><td>${fmtWhen(r.last_ts)}</td></tr>`).join('')
      : '<tr><td colspan="4" class="muted">No subagent activity in this window.</td></tr>';
    document.querySelector('#toolsTable tbody').innerHTML = tools.length
      ? tools.slice(0, TOOL_ROWS).map((r) => `<tr><td>${esc(r.name)}</td><td class="num">${r.calls}</td><td class="num">${r.errors || 0}</td><td class="num">${fmtAvg(r)}</td><td class="num">${r.sessions}</td><td>${fmtWhen(r.last_ts)}</td></tr>`).join('')
        + (tools.length > TOOL_ROWS ? `<tr><td colspan="6" class="muted">Showing the ${TOOL_ROWS} most-used of ${tools.length} tools.</td></tr>` : '')
      : '<tr><td colspan="6" class="muted">No tool calls in this window.</td></tr>';
    const sk = skills.concat(hooks);
    document.querySelector('#skillsTable tbody').innerHTML = sk.length
      ? sk.map((r) => `<tr><td><span class="src-tag ${r.kind === 'skill' ? 'oc' : 'cp'}">${r.kind}</span></td><td>${esc(r.name)}</td><td class="num">${r.calls}</td><td class="num">${fmtAvg(r)}</td><td>${fmtWhen(r.last_ts)}</td></tr>`).join('')
      : '<tr><td colspan="5" class="muted">No skill or hook activity in this window.</td></tr>';
  }

  function renderCards(totals) {
    const view = totalsForView(totals);
    const all = combineRows(view);
    const tokens = all.input_tokens + all.cache_read_tokens + all.cache_write_tokens + all.output_tokens;
    const hit = cacheHit(all.input_tokens, all.cache_read_tokens);
    const subParts = [];
    if (all.ai_credits > 0) subParts.push(Math.round(all.ai_credits).toLocaleString() + ' Copilot credits');
    if (all.estimate_calls > 0) subParts.push(showEstimates ? 'incl. API-equivalent estimates' : 'estimates hidden');
    if (all.unpriced_calls > 0) subParts.push(`${all.unpriced_calls.toLocaleString()} call${all.unpriced_calls === 1 ? '' : 's'} unpriced`);
    if (!subParts.length) subParts.push(all.billed_calls > 0 ? 'billed' : 'no cost data');

    const cards = [
      { label: 'Total tokens', big: fmtTok(tokens), sub: all.calls + ' calls · ' + all.sessions + ' sessions' },
      { label: 'Total cost', big: costCell(all), sub: subParts.join(' · ') },
      { label: 'Cache hit rate', big: hit + '%', sub: fmtTok(all.cache_read_tokens) + ' cached input' },
      { label: 'Output tokens', big: fmtTok(all.output_tokens), sub: fmtTok(all.input_tokens) + ' fresh input' },
    ];
    let perSource = '';
    if (!currentSource) {
      perSource = totals.map((t) => {
        const tk = (t.input_tokens || 0) + (t.cache_read_tokens || 0) + (t.cache_write_tokens || 0) + (t.output_tokens || 0);
        const extra = t.source === 'copilot' && t.ai_credits > 0 ? Math.round(t.ai_credits).toLocaleString() + ' credits' : fmtTok(tk) + ' tokens';
        return `<div class="card src-${srcAbbr(t.source)}"><div class="label">${SRC[t.source] || t.source}${t.is_estimate ? '<span class="badge">est</span>' : ''}</div>
          <div class="big">${costCell(t)}</div><div class="sub">${extra} · ${t.sessions} sessions</div></div>`;
      }).join('');
    }
    $('cards').innerHTML = cards.map((c) => `<div class="card"><div class="label">${c.label}</div><div class="big">${c.big}</div><div class="sub">${c.sub}</div></div>`).join('') + perSource;
  }

  function renderDeepDive(totals) {
    const view = totalsForView(totals);
    const sum = (k) => view.reduce((a, t) => a + (t[k] || 0), 0);
    const fresh = sum('input_tokens'), cached = sum('cache_read_tokens'), cw = sum('cache_write_tokens'), out = sum('output_tokens');
    const total = fresh + cached + cw + out;
    const segs = [
      ['Fresh input', fresh, '#58a6ff'],
      ['Cached read', cached, '#3fb950'],
      ['Cache write', cw, '#d29922'],
      ['Output', out, '#a78bfa'],
    ];
    $('tokBar').innerHTML = total > 0
      ? segs.map(([, v, c]) => v > 0 ? `<span style="width:${(v / total * 100).toFixed(2)}%;background:${c}" title="${fmtTok(v)}"></span>` : '').join('')
      : '<span class="muted" style="padding:4px 8px">No token data in this window.</span>';
    $('tokLegend').innerHTML = segs.filter(([, v]) => v > 0 || total === 0).map(([n, v, c]) =>
      `<div class="tok-item" style="border-left-color:${c}">
        <span class="tok-name"><i class="dot" style="background:${c}"></i>${n}</span>
        <span class="tok-val">${fmtTok(v)}</span>
        <span class="tok-pct">${total ? (v / total * 100).toFixed(0) : 0}% of tokens</span>
      </div>`).join('');

    const efficiency = (fresh + cached) > 0 ? Math.round(cached / (fresh + cached) * 100) : 0;
    const lvl = efficiency >= 70 ? 'good' : efficiency >= 40 ? 'mid' : 'bad';
    $('hitRow').innerHTML = (fresh + cached) > 0
      ? `<span class="label">Cache hit rate</span><div class="hbar"><span class="hbar-${lvl}" style="width:${efficiency}%"></span></div><strong class="${cacheClass(efficiency)}">${efficiency}%</strong>`
      : '';
    const stats = [
      ['Served from cache', fmtTok(cached)],
      ...(cw > 0 ? [['Cache writes', fmtTok(cw)]] : []),
      ['Cache breaks', (cacheStats && cacheStats.breaks) || 0],
      ['Break impact', fmtTok((cacheStats && cacheStats.tokens) || 0)],
    ];
    $('tokStats').innerHTML = stats.map(([l, v]) => `<div><span class="label">${l}</span><span class="val">${v}</span></div>`).join('');

    const totalBreaks = (cacheStats && cacheStats.breaks) || 0;
    $('causeRow').innerHTML = totalBreaks > 0
      ? `<span class="muted">Cache-break token impact:</span> ${impactChips(cacheStats.causes, cacheStats.tokenCauses)}`
      : '<span class="muted">No cache breaks in this window — prompt caches stayed warm. 👍</span>';
  }

  function renderLatest(latest) {
    const panel = $('latestPanel');
    if (!latest || !latest.session) { panel.classList.add('hidden'); return; }
    panel.classList.remove('hidden');
    const s = latest.session;
    const tok = (s.input_tokens || 0) + (s.cache_read_tokens || 0) + (s.cache_write_tokens || 0) + (s.output_tokens || 0);
    const hit = cacheHit(s.input_tokens, s.cache_read_tokens);
    const stats = [
      ['Cost', costCell(s)],
      ['Tokens', fmtTok(tok)],
      ['Calls', s.calls],
      ['Cache hit', `<span class="${cacheClass(hit)}">${hit}%</span>`],
      ['Cache breaks', s.cache_breaks || 0],
      ['Break impact', fmtTok(s.cache_break_tokens || 0)],
    ];
    if (s.source === 'copilot' && s.ai_credits) stats.splice(1, 0, ['Credits', Math.round(s.ai_credits).toLocaleString()]);
    const models = (latest.models || []).map((m) => `<tr>
      <td>${esc(m.model)}${subBadge(m.has_subagent)}${unknownBadge(m)}</td><td class="num">${m.calls}</td>
      <td class="num">${fmtTok(m.fresh)}</td><td class="num">${fmtTok(m.cached)}</td>
      <td class="num">${fmtTok(m.output)}</td><td class="num">${costCell(m)}</td></tr>`).join('');
    const whenStr = when(s.last_ts || s.end_time || s.start_time);
    $('latestBody').innerHTML = `
      <div class="latest-head">
        <span class="src-tag ${srcAbbr(s.source)}">${SRC[s.source] || s.source}</span>
        <strong class="latest-title" title="${esc(s.title || '')}">${esc(cleanTitle(s.title))}</strong>
        <span class="latest-when" title="last active ${esc(fmtDateTime(s.end_time))}">${whenStr}</span>
      </div>
      <div class="latest-meta muted">
        ${wsChip(s.workspace)}
        <span>session <code>${esc(shortId(s.session_id))}</code></span>
        <span>started ${fmtDateTime(s.start_time)}</span>
        <span>last active ${fmtDateTime(s.end_time)}</span>
        ${lifetimeNote(s)}
      </div>
      <div class="ministats">${stats.map(([l, v]) => `<div><span class="label">${l}</span><span class="val">${v}</span></div>`).join('')}</div>
      <table class="mini"><thead><tr><th>Model</th><th class="num">Calls</th><th class="num">Fresh</th><th class="num">Cached</th><th class="num">Output</th><th class="num">Cost</th></tr></thead><tbody>${models}</tbody></table>`;
  }

  /** When the window covers only part of a session, say so and show the whole-session size. */
  function lifetimeNote(s) {
    if (!s.lifetime_calls || s.lifetime_calls === s.calls) return '';
    return `<span title="Numbers shown cover only the calls inside the selected time window.">in window: ${s.calls} of ${s.lifetime_calls} calls · whole session ${fmtTok(s.lifetime_tokens)} tokens</span>`;
  }

  function renderBudget(budget) {
    const section = $('budgetSection');
    if (!budget) { section.classList.add('hidden'); return; }
    const a = renderBudgetRow('budgetDay', 'Today', budget.day);
    const b = renderBudgetRow('budgetWeek', 'This week', budget.week);
    section.classList.toggle('hidden', !(a || b));
  }
  function renderBudgetRow(id, label, b) {
    const el = $(id);
    if (!b || !b.limit || b.limit <= 0) { el.classList.add('hidden'); return false; }
    el.classList.remove('hidden');
    const pct = Math.min(100, Math.round((b.usd / b.limit) * 100)), over = b.usd >= b.limit;
    const basis = b.hasEstimates ? ' <span class="est" title="includes API-equivalent estimates">est</span>'
      : b.excludedEstimates ? ' <span class="muted" title="estimates hidden — billed spend only">billed only</span>' : '';
    el.innerHTML = `<div><strong>${label}</strong> — ${b.hasEstimates ? '≈' : ''}${fmtUSD(b.usd)} of ${fmtUSD(b.limit)}${basis} ${over ? '⚠️' : ''}</div>
      <div class="bar ${over ? 'over' : ''}" role="progressbar" aria-label="${label} budget" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><span style="width:${pct}%"></span></div>`;
    return true;
  }

  function renderModels(models) {
    const tbody = document.querySelector('#modelsTable tbody');
    tbody.innerHTML = models.map((m) => {
      const hit = cacheHit(m.fresh, m.cached);
      const credits = m.source === 'copilot' && m.ai_credits ? ` <span class="est">${Math.round(m.ai_credits)}c</span>` : '';
      return `<tr>
        <td><span class="src-tag ${srcAbbr(m.source)}">${SRC[m.source] || m.source}</span></td>
        <td>${esc(m.model)}${subBadge(m.has_subagent)}${unknownBadge(m)}</td>
        <td class="num">${m.calls}</td>
        <td class="num">${fmtTok(m.fresh)}</td>
        <td class="num">${fmtTok(m.cached)}</td>
        <td class="num">${fmtTok(m.cache_write)}</td>
        <td class="num">${fmtTok(m.output)}</td>
        <td class="num"><span class="${cacheClass(hit)}">${hit}%</span></td>
        <td class="num">${costCell(m)}${credits}</td>
      </tr>`;
    }).join('') || '<tr><td colspan="9" class="muted">No data in this window — try “All time” or click Sync.</td></tr>';
  }

  function sessionTotalTokens(s) { return (s.input_tokens || 0) + (s.cache_read_tokens || 0) + (s.cache_write_tokens || 0) + (s.output_tokens || 0); }

  function renderSessions() {
    const tbody = document.querySelector('#sessionsTable tbody');
    let html = '';
    for (const s of sessions) {
      const tok = sessionTotalTokens(s);
      const hit = cacheHit(s.input_tokens, s.cache_read_tokens);
      const open = expanded.has(s.session_id);
      const label = 'Toggle per-model detail for ' + cleanTitle(s.title);
      html += `<tr class="srow ${open ? 'open' : ''}" data-id="${esc(s.session_id)}" tabindex="0" aria-expanded="${open}" aria-label="${esc(label)}">
        <td><span class="src-tag ${srcAbbr(s.source)}">${SRC[s.source] || s.source}</span></td>
        <td class="title" title="${esc(s.title || '')}">${open ? '▾ ' : '▸ '}${esc(cleanTitle(s.title))}${subBadge(s.has_subagent)}${s.has_unknown_model ? ` <span class="badge-warn" title="${(s.unpriced_calls || 0).toLocaleString()} of ${(s.calls || 0).toLocaleString()} calls have no reliable price — cost shown is a lower bound">⚠</span>` : ''}</td>
        <td class="ws">${wsChip(s.workspace)}</td>
        <td class="num">${fmtTok(tok)}</td>
        <td class="num"><span class="${cacheClass(hit)}">${hit}%</span></td>
        <td class="num">${costCell(s)}</td>
        <td>${when(s.last_ts || s.end_time || s.start_time)}</td></tr>`;
      if (open) html += `<tr class="detail-row" data-detail="${esc(s.session_id)}"><td colspan="7">${renderDetail(s.session_id)}</td></tr>`;
    }
    const emptyMsg = $('search').value.trim()
      ? 'No sessions match this filter.'
      : 'No sessions in this window — try “All time” or click Sync.';
    tbody.innerHTML = html || `<tr><td colspan="7" class="muted">${emptyMsg}</td></tr>`;
    updateSortIndicators();
    renderPager();
  }

  function renderPager() {
    const start = sessionTotal ? page * PAGE_SIZE + 1 : 0;
    const end = Math.min(sessionTotal, (page + 1) * PAGE_SIZE);
    $('pageInfo').textContent = sessionTotal
      ? `Showing ${start.toLocaleString()}–${end.toLocaleString()} of ${sessionTotal.toLocaleString()} sessions`
      : '';
    $('prevPage').disabled = page === 0;
    $('nextPage').disabled = end >= sessionTotal;
    $('pager').classList.toggle('hidden', sessionTotal <= PAGE_SIZE);
  }

  function renderDetail(id) {
    const models = sessionModelCache.get(id);
    if (!models) return '<span class="muted">Loading…</span>';
    if (!models.length) return '<span class="muted">No model data in this window.</span>';
    const s = sessions.find((x) => x.session_id === id);
    const detailMeta = s ? `<div class="detail-meta muted">
      ${wsChip(s.workspace)}
      <span>session <code>${esc(shortId(s.session_id))}</code></span>
      <span>started ${fmtDateTime(s.start_time)}</span>
      <span>last active ${fmtDateTime(s.end_time)}</span>
      <span>break impact <strong>${fmtTok(s.cache_break_tokens || 0)}</strong></span>
      ${lifetimeNote(s)}
    </div>` : '';
    const causeLine = s && s.cache_breaks > 0
      ? `<div class="cause-row"><span class="muted">${s.cache_breaks} cache break(s):</span> ${impactChips(parseCauses(s.cache_break_causes_json), parseCauses(s.cache_break_token_causes_json))}</div>`
      : '';
    const actions = `<div class="detail-actions">
      <button type="button" class="lnk" data-act="openLog" data-id="${esc(id)}">Open raw log ↗</button>
    </div>`;
    const hasCw = models.some((m) => (m.cache_write || 0) > 0);
    return `${detailMeta}<table class="mini"><thead><tr><th>Model</th><th class="num">Calls</th><th class="num">Fresh</th><th class="num">Cached</th>${hasCw ? '<th class="num">Cache wr</th>' : ''}<th class="num">Output</th><th class="num">Cache hit</th><th class="num">Cost</th></tr></thead><tbody>${
      models.map((m) => { const h = cacheHit(m.fresh, m.cached); return `<tr><td>${esc(m.model)}${subBadge(m.has_subagent)}${unknownBadge(m)}</td><td class="num">${m.calls}</td><td class="num">${fmtTok(m.fresh)}</td><td class="num">${fmtTok(m.cached)}</td>${hasCw ? `<td class="num">${fmtTok(m.cache_write)}</td>` : ''}<td class="num">${fmtTok(m.output)}</td><td class="num"><span class="${cacheClass(h)}">${h}%</span></td><td class="num">${costCell(m)}</td></tr>`; }).join('')
    }</tbody></table>${causeLine}${actions}`;
  }

  async function loadSessionModels(id) {
    const { fromTs, toTs } = windowRange();
    try {
      const models = await call('getSessionModels', { sessionId: id, fromTs, toTs });
      sessionModelCache.set(id, models || []);
    } catch (err) {
      sessionModelCache.set(id, []);
      setStatus('Could not load session detail: ' + err.message, true);
    }
    if (expanded.has(id)) renderSessions();
  }

  function toggleRow(row) {
    const id = row.dataset.id;
    if (expanded.has(id)) { expanded.delete(id); renderSessions(); }
    else {
      expanded.add(id);
      renderSessions();
      if (!sessionModelCache.has(id)) loadSessionModels(id);
    }
    const again = document.querySelector(`#sessionsTable tr.srow[data-id="${CSS.escape(id)}"]`);
    if (again) again.focus();
  }

  const sessionsBody = document.querySelector('#sessionsTable tbody');
  sessionsBody.addEventListener('click', (e) => {
    const lnk = e.target.closest('.lnk');
    if (lnk) {
      e.stopPropagation();
      if (lnk.dataset.act === 'openLog') {
        call('openLog', { sessionId: lnk.dataset.id }, 0).catch((err) => setStatus('Could not open log: ' + err.message, true));
      }
      return;
    }
    const row = e.target.closest('tr.srow');
    if (row) toggleRow(row);
  });
  sessionsBody.addEventListener('keydown', (e) => {
    if (e.target.closest('.lnk')) return;
    const row = e.target.closest('tr.srow');
    if (!row) return;
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleRow(row); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const rows = [...sessionsBody.querySelectorAll('tr.srow')];
      const next = rows[rows.indexOf(row) + (e.key === 'ArrowDown' ? 1 : -1)];
      if (next) next.focus();
    }
  });

  function updateSortIndicators() {
    document.querySelectorAll('#sessionsTable th[data-sort]').forEach((th) => {
      const base = th.textContent.replace(/[ ▲▼]+$/, '');
      const active = th.dataset.sort === sortKey;
      th.textContent = active ? base + (sortDir > 0 ? ' ▲' : ' ▼') : base;
      th.setAttribute('aria-sort', active ? (sortDir > 0 ? 'ascending' : 'descending') : 'none');
    });
  }

  /** Clean repo/workspace name: last path segment, de-duplicated, .code-workspace stripped. */
  function repoName(ws) {
    if (!ws) return '—';
    let parts = ws.replace(/\\/g, '/').split('/').filter(Boolean);
    parts = parts.filter((p, i) => i === 0 || p !== parts[i - 1]); // drop repeated segments
    let last = parts[parts.length - 1] || '';
    last = last.replace(/\.code-workspace$/i, '');
    return last || '—';
  }
  function wsChip(ws) {
    const here = inCurrentWorkspace(ws);
    const tip = (ws || '') + (here ? ' — open in this window' : '');
    return `<span class="ws-chip${here ? ' here' : ''}" title="${esc(tip)}">${here ? '● ' : ''}${esc(repoName(ws))}</span>`;
  }

  // --- canvas chart: stacked token bars per source + cost line ---
  function renderChart(daily) {
    const canvas = $('chart');
    const ctx = canvas.getContext('2d');
    const ratio = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const cssW = Math.max(320, Math.round(rect.width)), cssH = 150;
    canvas.width = Math.round(cssW * ratio); canvas.height = Math.round(cssH * ratio);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    const SRCS = ['claudeCode', 'copilot', 'codex', 'opencode'];
    const COLORS = { claudeCode: '#e07b4f', copilot: '#58a6ff', codex: '#3fb68b', opencode: '#e3b341' };
    const byDay = new Map();
    for (const r of daily) {
      if (!byDay.has(r.day)) byDay.set(r.day, { claudeCode: { t: 0, c: 0 }, copilot: { t: 0, c: 0 }, codex: { t: 0, c: 0 }, opencode: { t: 0, c: 0 } });
      const e = byDay.get(r.day);
      if (e[r.source]) { e[r.source].t += r.tokens || 0; e[r.source].c += visibleCost(r); }
    }
    const days = [...byDay.keys()].sort().slice(-30);
    $('chartNote').textContent = 'bars = tokens/day, line = ' + (showEstimates ? 'cost/day (incl. estimates)' : 'billed cost/day (estimates hidden)')
      + (byDay.size > 30 ? ' · last 30 active days' : '');
    if (!days.length) { ctx.fillStyle = '#888'; ctx.font = '12px sans-serif'; ctx.fillText('No daily data in this window.', 10, 24); return; }

    const sumT = (d) => SRCS.reduce((a, s) => a + byDay.get(d)[s].t, 0);
    const sumC = (d) => SRCS.reduce((a, s) => a + byDay.get(d)[s].c, 0);
    const maxTok = Math.max(1, ...days.map(sumT));
    const maxCost = Math.max(0.0001, ...days.map(sumC));
    const padB = 18, padT = 8, h = cssH - padB - padT, bw = cssW / days.length, barW = Math.min(22, bw * 0.6);

    days.forEach((d, i) => {
      const e = byDay.get(d), x = i * bw + (bw - barW) / 2;
      let y = padT + h;
      for (const s of SRCS) {
        const segH = (e[s].t / maxTok) * h;
        y -= segH;
        ctx.fillStyle = COLORS[s]; ctx.fillRect(x, y, barW, segH);
      }
    });
    ctx.strokeStyle = '#7ad17a'; ctx.lineWidth = 1.5; ctx.beginPath();
    days.forEach((d, i) => {
      const cost = sumC(d), x = i * bw + bw / 2, y = padT + h - (cost / maxCost) * h;
      i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
    });
    ctx.stroke();
    ctx.fillStyle = '#888'; ctx.font = '9px sans-serif';
    ctx.fillText(days[0].slice(5), 0, cssH - 4);
    ctx.fillText(days[days.length - 1].slice(5), cssW - 28, cssH - 4);
  }

  // Restore persisted filters (webview state survives reloads / tab hides).
  if (saved.window) { windowSel.value = saved.window; customRange.classList.toggle('hidden', saved.window !== 'custom'); }
  if (saved.from) fromDate.value = saved.from;
  if (saved.to) toDate.value = saved.to;
  if (saved.search) $('search').value = saved.search;
  sourceSel.value = currentSource;

  refresh();
})();
