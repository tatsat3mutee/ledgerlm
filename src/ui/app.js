/* LedgerLM — webview app (self-contained; no module imports, zero network). */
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
  const SRCS = ['claudeCode', 'copilot', 'codex', 'opencode'];
  const srcAbbr = (s) => SRC_ABBR[s] || 'cc';
  function when(ts) {
    if (!ts) return '—';
    const d = new Date(ts * 1000), diff = (Date.now() - d.getTime()) / 1000;
    if (diff < 3600) return Math.max(1, Math.round(diff / 60)) + 'm ago';
    if (diff < 86400) return Math.round(diff / 3600) + 'h ago';
    return d.toLocaleDateString();
  }
  function fmtDateTime(ts) { return ts ? new Date(ts * 1000).toLocaleString() : '—'; }
  function cleanTitle(t) {
    if (!t) return '(untitled)';
    const s = t
      .replace(/^\s*https?:\/\/\S+\s*/i, '')
      .replace(/^[#>\s]+/, '')
      .replace(/\*\*|__|`/g, '')
      .replace(/\s+/g, ' ').trim();
    return s || '(untitled)';
  }
  function shortId(sessionId) { return String(sessionId || '').replace(/^(cc:|cp:|cx:|oc:)/, ''); }
  function cacheHit(fresh, cached) {
    const denom = (fresh || 0) + (cached || 0);
    return denom > 0 ? Math.round((cached / denom) * 100) : 0;
  }
  function cacheClass(pct) { return pct >= 70 ? 'cache-good' : pct >= 40 ? 'cache-mid' : 'cache-bad'; }
  function cacheLevel(pct) { return pct >= 70 ? 'good' : pct >= 40 ? 'mid' : 'bad'; }
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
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
  function unknownBadge(row) {
    const unpriced = row.unpriced_calls || 0;
    if (!unpriced) return '';
    const calls = row.calls || 0;
    const pct = calls ? Math.round((unpriced / calls) * 100) : 100;
    const why = 'counted as tokens only (e.g. logged before Copilot recorded credits, or a model missing from the price table)';
    if (unpriced >= calls) return ` <span class="badge-warn" title="No reliable price for any call — ${why}">⚠ no price</span>`;
    return ` <span class="badge-warn" title="${unpriced.toLocaleString()} of ${calls.toLocaleString()} calls have no reliable price — ${why}. Cost shown is a lower bound.">⚠ ${pct < 1 ? '<1' : pct}% unpriced</span>`;
  }
  function cssVar(name, fallback) {
    const v = getComputedStyle(document.body).getPropertyValue(name).trim();
    return v || fallback;
  }
  function palette() {
    return {
      claudeCode: cssVar('--cc', '#e07b4f'),
      copilot: cssVar('--cp', '#58a6ff'),
      codex: cssVar('--cx', '#3fb68b'),
      opencode: cssVar('--oc', '#e3b341'),
      costLine: cssVar('--good', '#4ade80'),
      grid: cssVar('--grid-line', 'rgba(128,128,128,.16)'),
      axis: cssVar('--vscode-descriptionForeground', '#8b949e'),
      accent: cssVar('--accent', '#a78bfa'),
    };
  }

  // --- state ---
  const PAGE_SIZE = 100;
  const saved = vscode.getState() || {};
  let currentSource = saved.source || '';
  let currentTab = saved.tab || 'overview';
  let sessions = [];
  let sessionTotal = 0;
  let page = 0;
  let toolUsage = [];
  let sortKey = saved.sortKey || 'when', sortDir = saved.sortDir || -1;
  let showEstimates = true;
  let privacyMode = 'off';
  let cacheStats = { breaks: 0 };
  let lastDaily = [];
  let lastModels = [];
  let lastTotals = [];
  let openFolders = [];
  let readOnly = false;
  let dashSeq = 0, sessSeq = 0;
  let chartHoverIdx = -1;
  let chartLayout = null;
  const expanded = new Set();
  const sessionModelCache = new Map();

  const $ = (id) => document.getElementById(id);
  const windowSel = $('windowSel'), customRange = $('customRange'), fromDate = $('fromDate'), toDate = $('toDate');
  const sourceSel = $('sourceSel');
  const syncBtn = $('syncBtn');

  function saveState() {
    vscode.setState({
      source: currentSource, tab: currentTab, window: windowSel.value,
      from: fromDate.value, to: toDate.value, sortKey, sortDir, search: $('search').value,
    });
  }
  function inCurrentWorkspace(ws) {
    if (!ws || !openFolders.length) return false;
    const n = ws.replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
    return openFolders.some((f) => {
      const ff = f.replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
      return n === ff || n.startsWith(ff + '/') || ff.startsWith(n + '/');
    });
  }

  function confidenceOf(r) {
    const billed = r.billed_calls || 0, est = r.estimate_calls || 0, unpriced = r.unpriced_calls || 0;
    if (billed + est === 0) return 'none';
    if (unpriced > 0) return 'partial';
    if (est > 0) return 'estimate';
    return 'billed';
  }
  function combineRows(rows) {
    const keys = ['calls', 'sessions', 'input_tokens', 'cache_read_tokens', 'cache_write_tokens', 'output_tokens',
      'cost_usd', 'estimate_usd', 'ai_credits', 'billed_calls', 'estimate_calls', 'unpriced_calls'];
    const out = {};
    for (const k of keys) out[k] = rows.reduce((a, r) => a + (r[k] || 0), 0);
    out.cost_confidence = confidenceOf(out);
    return out;
  }
  function visibleCost(r) { return showEstimates ? (r.cost_usd || 0) : Math.max(0, (r.cost_usd || 0) - (r.estimate_usd || 0)); }
  function totalTokOf(r) { return (r.input_tokens || 0) + (r.cache_read_tokens || 0) + (r.cache_write_tokens || 0) + (r.output_tokens || 0); }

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

  function windowRange() {
    const v = windowSel.value;
    if (v === 'custom') {
      const f = fromDate.value ? Math.floor(new Date(fromDate.value + 'T00:00:00').getTime() / 1000) : undefined;
      const t = toDate.value ? Math.floor(new Date(toDate.value + 'T23:59:59').getTime() / 1000) : undefined;
      return { fromTs: f, toTs: t };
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

  function setSource(src) {
    currentSource = src || '';
    sourceSel.value = currentSource;
    page = 0;
    updateSourceChip();
    saveState();
    refresh();
  }
  function toggleSource(src) {
    setSource(currentSource === src ? '' : src);
  }
  function updateSourceChip() {
    const chip = $('activeSourceChip');
    if (!currentSource) { chip.classList.add('hidden'); return; }
    chip.classList.remove('hidden');
    chip.textContent = `${SRC[currentSource] || currentSource} ×`;
  }

  function switchTab(tabName) {
    const btn = document.querySelector(`#tabs button[data-tab="${tabName}"]`);
    if (!btn) return;
    currentTab = tabName;
    [...$('tabs').children].forEach((b) => {
      b.classList.toggle('active', b === btn);
      b.setAttribute('aria-selected', b === btn ? 'true' : 'false');
    });
    document.querySelectorAll('.tab-page').forEach((p) => {
      p.classList.toggle('hidden', p.id !== 'page-' + tabName);
    });
    saveState();
    if (tabName === 'overview') safe('chart', () => renderChart(lastDaily));
  }

  // --- wiring ---
  sourceSel.addEventListener('change', () => setSource(sourceSel.value));
  $('activeSourceChip').addEventListener('click', () => setSource(''));
  windowSel.addEventListener('change', () => {
    customRange.classList.toggle('hidden', windowSel.value !== 'custom');
    page = 0;
    saveState();
    if (windowSel.value !== 'custom' || fromDate.value || toDate.value) refresh();
  });
  fromDate.addEventListener('change', () => { page = 0; saveState(); refresh(); });
  toDate.addEventListener('change', () => { page = 0; saveState(); refresh(); });
  syncBtn.addEventListener('click', () => {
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

  $('tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-tab]');
    if (btn) switchTab(btn.dataset.tab);
  });

  // Keyboard shortcuts: 1-4 tabs, / search, r sync (ignored inside inputs).
  document.addEventListener('keydown', (e) => {
    const tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || e.metaKey || e.ctrlKey || e.altKey) return;
    const tabMap = { '1': 'overview', '2': 'sessions', '3': 'models', '4': 'agents' };
    if (tabMap[e.key]) { switchTab(tabMap[e.key]); return; }
    if (e.key === '/') {
      e.preventDefault();
      switchTab('sessions');
      setTimeout(() => $('search').focus(), 0);
    } else if (e.key === 'r' || e.key === 'R') {
      call('triggerSync', undefined, 0).catch((err) => setStatus('Sync failed: ' + err.message, true));
    }
  });

  // Interactive source card + donut click-to-filter
  document.addEventListener('click', (e) => {
    const filterBtn = e.target.closest('[data-filter-source]');
    if (filterBtn) { toggleSource(filterBtn.dataset.filterSource); return; }
    const allTimeBtn = e.target.closest('[data-act="showAllTime"]');
    if (allTimeBtn) {
      windowSel.value = '0';
      customRange.classList.add('hidden');
      page = 0;
      saveState();
      refresh();
      return;
    }
    const copyBtn = e.target.closest('[data-copy]');
    if (copyBtn) {
      const val = copyBtn.dataset.copy;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(val).then(() => {
          const codeEl = copyBtn.querySelector('code');
          if (!codeEl) return;
          const prev = codeEl.textContent;
          codeEl.textContent = 'copied ✓';
          setTimeout(() => { codeEl.textContent = prev; }, 1200);
        }).catch(() => {});
      }
    }
  });

  function sortBy(th) {
    const key = th.dataset.sort;
    if (sortKey === key) sortDir = -sortDir;
    else { sortKey = key; sortDir = key === 'title' || key === 'workspace' || key === 'source' ? 1 : -1; }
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

  on('syncStart', () => { syncBtn.classList.add('syncing'); setStatus('Syncing logs…'); });
  on('syncComplete', (r) => {
    syncBtn.classList.remove('syncing');
    if (r && r.errors > 0) setStatus(`Synced with ${r.errors} error${r.errors === 1 ? '' : 's'} — see the LedgerLM output channel for details.`, true);
    else setStatus('');
    refresh();
  });
  on('syncError', (e) => {
    syncBtn.classList.remove('syncing');
    setStatus('Sync failed: ' + ((e && e.message) || 'unknown error') + ' — see the LedgerLM output channel.', true);
  });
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
      if (seq !== sessSeq) return;
      applySessions(res);
      safe('sessions', () => renderSessions());
      safe('tabCounts', () => updateTabCounts());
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
      if (seq !== dashSeq) return;
      sessionModelCache.clear();
      if (sseq === sessSeq) applySessions(sess);
      toolUsage = tools || [];
      showEstimates = !dash.settings || dash.settings.showEstimatedCost !== false;
      privacyMode = (dash.settings && dash.settings.privacyMode) || 'off';
      readOnly = !!(dash.status && dash.status.readOnly);
      cacheStats = dash.cache || { breaks: 0 };
      openFolders = dash.workspaceFolders || [];
      lastTotals = dash.totals || [];
      lastModels = dash.models || [];
      lastDaily = dash.daily || [];
      $('readOnlyBadge').classList.toggle('hidden', !readOnly);
      $('privacyBadge').classList.toggle('hidden', privacyMode !== 'redacted');
      updateSourceChip();
      safe('tabCounts', () => updateTabCounts());
      safe('cards', () => renderCards(lastTotals));
      safe('sourceStrip', () => renderSourceStrip(lastTotals));
      safe('insights', () => renderInsights(lastTotals, lastModels));
      safe('deepdive', () => renderDeepDive(lastTotals));
      safe('sourceMix', () => renderSourceMix(lastTotals));
      safe('latest', () => renderLatest(dash.latest));
      safe('budget', () => renderBudget(dash.budget));
      safe('models', () => renderModels(lastModels));
      safe('chart', () => renderChart(lastDaily));
      safe('sessions', () => renderSessions());
      safe('agents', () => renderAgents());
      expanded.forEach((id) => loadSessionModels(id));
    } catch (err) {
      if (seq !== dashSeq) return;
      setStatus('Could not load data: ' + err.message, true);
      console.error('[ledgerlm] refresh failed:', err);
    }
  }

  function updateTabCounts() {
    const setCount = (id, n) => {
      const el = $(id);
      if (!el) return;
      el.textContent = n > 0 ? n.toLocaleString() : '';
      el.classList.toggle('hidden', !(n > 0));
    };
    setCount('countSessions', sessionTotal);
    setCount('countModels', lastModels.length);
    setCount('countAgents', toolUsage.length);
  }

  function totalsForView(totals) { return totals.filter((t) => !currentSource || t.source === currentSource); }

  function ringGaugeSvg(pct) {
    const r = 19;
    const c = 2 * Math.PI * r;
    const offset = c * (1 - Math.max(0, Math.min(100, pct)) / 100);
    return `<svg class="ring-gauge" viewBox="0 0 48 48" aria-hidden="true">
      <circle class="ring-track" cx="24" cy="24" r="${r}"/>
      <circle class="ring-fill ring-${cacheLevel(pct)}" cx="24" cy="24" r="${r}"
        stroke-dasharray="${c.toFixed(1)}" stroke-dashoffset="${offset.toFixed(1)}"
        transform="rotate(-90 24 24)"/>
    </svg>`;
  }

  function renderCards(totals) {
    const view = totalsForView(totals);
    const all = combineRows(view);
    const tokens = totalTokOf(all);
    const hit = cacheHit(all.input_tokens, all.cache_read_tokens);
    const subParts = [];
    if (all.ai_credits > 0) subParts.push(Math.round(all.ai_credits).toLocaleString() + ' credits');
    if (all.estimate_calls > 0) subParts.push(showEstimates ? 'incl. est' : 'est hidden');
    if (all.unpriced_calls > 0) subParts.push(`${all.unpriced_calls.toLocaleString()} unpriced`);
    if (!subParts.length) subParts.push(all.billed_calls > 0 ? 'billed' : 'no cost data');

    const outRatio = tokens > 0 ? ((all.output_tokens / tokens) * 100).toFixed(1) : '0';
    $('cards').innerHTML = [
      `<div class="card">
        <div class="label">Total tokens</div>
        <div class="big">${fmtTok(tokens)}</div>
        <div class="sub">${all.calls.toLocaleString()} calls · ${all.sessions.toLocaleString()} sessions</div>
      </div>`,
      `<div class="card">
        <div class="label">Total cost</div>
        <div class="big">${costCell(all)}</div>
        <div class="sub">${subParts.join(' · ')}</div>
      </div>`,
      `<div class="card">
        <div class="card-kpi-row">
          <div>
            <div class="label">Cache hit rate</div>
            <div class="big">${hit}%</div>
            <div class="sub">${fmtTok(all.cache_read_tokens)} served cached</div>
          </div>
          ${ringGaugeSvg(hit)}
        </div>
      </div>`,
      `<div class="card">
        <div class="label">Output tokens</div>
        <div class="big">${fmtTok(all.output_tokens)}</div>
        <div class="sub">${outRatio}% of total · ${fmtTok(all.input_tokens)} fresh in</div>
      </div>`,
    ].join('');
  }

  function renderSourceStrip(totals) {
    const el = $('sourceStrip');
    if (!totals.length) { el.classList.add('hidden'); return; }
    el.classList.remove('hidden');
    const grandTok = totals.reduce((a, t) => a + totalTokOf(t), 0) || 1;
    el.innerHTML = totals.map((t) => {
      const tk = totalTokOf(t);
      const pct = Math.round((tk / grandTok) * 100);
      const hit = cacheHit(t.input_tokens, t.cache_read_tokens);
      const abbr = srcAbbr(t.source);
      const extra = t.source === 'copilot' && t.ai_credits > 0 ? Math.round(t.ai_credits).toLocaleString() + ' credits' : fmtTok(tk) + ' tok';
      const active = currentSource === t.source ? ' active' : '';
      return `<button type="button" class="src-card ${abbr}${active}" data-filter-source="${esc(t.source)}" title="Click to filter by ${esc(SRC[t.source] || t.source)}">
        <div class="src-card-top">
          <span class="src-name"><i class="dot ${abbr}"></i>${esc(SRC[t.source] || t.source)}${t.is_estimate ? '<span class="badge">est</span>' : ''}</span>
          <span class="src-share-pct">${pct}%</span>
        </div>
        <div class="src-cost">${costCell(t)}</div>
        <div class="src-meta">
          <span>${extra} · ${t.sessions} sess</span>
          <span class="${cacheClass(hit)}">${hit}% hit</span>
        </div>
        <div class="src-bar"><span style="width:${pct}%"></span></div>
      </button>`;
    }).join('');
  }

  function renderInsights(totals, models) {
    const el = $('insightsStrip');
    const view = totalsForView(totals);
    const all = combineRows(view);
    const pills = [];
    const hit = cacheHit(all.input_tokens, all.cache_read_tokens);

    if (all.cache_read_tokens > 0) {
      const cls = hit >= 70 ? 'good' : hit >= 40 ? 'info' : 'warn';
      pills.push(`<div class="insight-pill ${cls}"><span class="insight-dot"></span><span><strong>${fmtTok(all.cache_read_tokens)}</strong> tokens served from cache (${hit}% hit)</span></div>`);
    }
    if (cacheStats && cacheStats.breaks > 0) {
      const causes = cacheStats.causes || {};
      const topCause = Object.keys(CAUSE_LABELS).sort((a, b) => (causes[b] || 0) - (causes[a] || 0))[0];
      const topLabel = causes[topCause] > 0 ? ` · top: ${CAUSE_LABELS[topCause]}` : '';
      pills.push(`<div class="insight-pill warn"><span class="insight-dot"></span><span><strong>${cacheStats.breaks}</strong> cache break${cacheStats.breaks === 1 ? '' : 's'} re-sent <strong>${fmtTok(cacheStats.tokens || 0)}</strong>${topLabel}</span></div>`);
    }
    if (models && models.length) {
      const totalVisibleCost = models.reduce((a, m) => a + visibleCost(m), 0);
      const top = models[0];
      if (totalVisibleCost > 0 && visibleCost(top) > 0) {
        const share = Math.round((visibleCost(top) / totalVisibleCost) * 100);
        pills.push(`<div class="insight-pill info"><span class="insight-dot"></span><span>Top driver: <strong>${esc(top.model)}</strong> (${share}% of cost)</span></div>`);
      }
    }
    if (privacyMode === 'redacted') {
      pills.push('<div class="insight-pill good"><span class="insight-dot"></span><span>Privacy mode active: prompts stripped &amp; workspaces hashed</span></div>');
    }

    el.classList.toggle('hidden', !pills.length);
    el.innerHTML = pills.join('');
  }

  function renderSourceMix(totals) {
    const el = $('sourceMix');
    if (!totals.length) {
      el.innerHTML = '<div class="empty-state">No usage data in this window.</div>';
      return;
    }
    const p = palette();
    const grandTok = totals.reduce((a, t) => a + totalTokOf(t), 0);
    if (!grandTok) {
      el.innerHTML = '<div class="empty-state">No token activity yet.</div>';
      return;
    }
    const r = 56;
    const circ = 2 * Math.PI * r;
    let offset = 0;
    const segs = totals
      .slice()
      .sort((a, b) => totalTokOf(b) - totalTokOf(a))
      .map((t) => {
        const tk = totalTokOf(t);
        const frac = tk / grandTok;
        const len = frac * circ;
        const active = !currentSource || currentSource === t.source;
        const seg = `<circle class="donut-seg" cx="76" cy="76" r="${r}"
          stroke="${p[t.source] || p.accent}" opacity="${active ? 1 : 0.25}"
          stroke-dasharray="${len.toFixed(2)} ${(circ - len).toFixed(2)}"
          stroke-dashoffset="${(-offset).toFixed(2)}"
          data-filter-source="${esc(t.source)}">
          <title>${esc(SRC[t.source] || t.source)}: ${fmtTok(tk)} (${Math.round(frac * 100)}%)</title>
        </circle>`;
        offset += len;
        return { seg, t, tk, pct: Math.round(frac * 100) };
      });

    el.innerHTML = `
      <div class="donut-wrap">
        <svg viewBox="0 0 152 152" role="img" aria-label="Token share by source">
          <circle cx="76" cy="76" r="${r}" fill="none" stroke="rgba(128,128,128,.12)" stroke-width="18"/>
          ${segs.map((s) => s.seg).join('')}
        </svg>
        <div class="donut-center">
          <strong>${fmtTok(grandTok)}</strong>
          <span>total tokens</span>
        </div>
      </div>
      <div class="mix-legend">
        ${segs.map(({ t, tk, pct }) => `
          <button type="button" class="mix-item${currentSource === t.source ? ' active' : ''}" data-filter-source="${esc(t.source)}">
            <span class="mix-item-left"><i class="dot ${srcAbbr(t.source)}"></i>${esc(SRC[t.source] || t.source)}</span>
            <span class="mix-item-right"><strong>${pct}%</strong><span class="muted">${fmtTok(tk)}</span></span>
          </button>`).join('')}
      </div>`;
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
      ? segs.map(([n, v, c]) => v > 0 ? `<span style="width:${(v / total * 100).toFixed(2)}%;background:${c}" title="${n}: ${fmtTok(v)} (${(v / total * 100).toFixed(1)}%)"></span>` : '').join('')
      : '<span class="muted" style="padding:0 10px;line-height:14px;font-size:10px">No token data</span>';
    $('tokLegend').innerHTML = segs.filter(([, v]) => v > 0 || total === 0).map(([n, v, c]) =>
      `<div class="tok-item" style="border-left-color:${c}">
        <span class="tok-name"><i class="dot" style="background:${c}"></i>${n}</span>
        <span class="tok-val">${fmtTok(v)}</span>
        <span class="tok-pct">${total ? (v / total * 100).toFixed(1) : 0}% of tokens</span>
      </div>`).join('');

    const efficiency = (fresh + cached) > 0 ? Math.round(cached / (fresh + cached) * 100) : 0;
    const lvl = cacheLevel(efficiency);
    $('hitRow').innerHTML = (fresh + cached) > 0
      ? `<span class="label">Cache hit rate</span><div class="hbar"><span class="hbar-${lvl}" style="width:${efficiency}%"></span></div><strong class="${cacheClass(efficiency)}">${efficiency}%</strong>`
      : '';
    const stats = [
      ['Served cached', fmtTok(cached)],
      ...(cw > 0 ? [['Cache writes', fmtTok(cw)]] : []),
      ['Cache breaks', (cacheStats && cacheStats.breaks) || 0],
      ['Break impact', fmtTok((cacheStats && cacheStats.tokens) || 0)],
    ];
    $('tokStats').innerHTML = stats.map(([l, v]) => `<div><span class="label">${l}</span><span class="val">${v}</span></div>`).join('');

    const totalBreaks = (cacheStats && cacheStats.breaks) || 0;
    $('causeRow').innerHTML = totalBreaks > 0
      ? `<span class="muted">Break causes:</span> ${impactChips(cacheStats.causes, cacheStats.tokenCauses)}`
      : '<span class="muted">No cache breaks in this window — prompt caches stayed warm.</span>';
  }

  function renderLatest(latest) {
    const panel = $('latestPanel');
    if (!latest || !latest.session) { panel.classList.add('hidden'); return; }
    panel.classList.remove('hidden');
    const s = latest.session;
    const tok = totalTokOf(s);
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
    const sid = shortId(s.session_id);
    $('latestBody').innerHTML = `
      <div class="latest-head">
        <span class="src-tag ${srcAbbr(s.source)}">${SRC[s.source] || s.source}</span>
        <strong class="latest-title" title="${esc(s.title || '')}">${esc(cleanTitle(s.title))}</strong>
        <span class="latest-when" title="last active ${esc(fmtDateTime(s.end_time))}">${whenStr}</span>
      </div>
      <div class="latest-meta muted">
        ${wsChip(s.workspace)}
        <button type="button" class="copy-id" data-copy="${esc(sid)}" title="Click to copy session ID">session <code>${esc(sid)}</code></button>
        <span>started ${fmtDateTime(s.start_time)}</span>
        <span>last active ${fmtDateTime(s.end_time)}</span>
        ${lifetimeNote(s)}
      </div>
      <div class="ministats">${stats.map(([l, v]) => `<div><span class="label">${l}</span><span class="val">${v}</span></div>`).join('')}</div>
      <table class="mini"><thead><tr><th>Model</th><th class="num">Calls</th><th class="num">Fresh</th><th class="num">Cached</th><th class="num">Output</th><th class="num">Cost</th></tr></thead><tbody>${models}</tbody></table>`;
  }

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
    const rawPct = Math.round((b.usd / b.limit) * 100);
    const barPct = Math.min(100, rawPct);
    const over = b.usd >= b.limit;
    const basis = b.hasEstimates ? ' <span class="est" title="includes API-equivalent estimates">est</span>'
      : b.excludedEstimates ? ' <span class="muted" title="estimates hidden — billed spend only">billed only</span>' : '';
    const statusNote = over
      ? `<span class="budget-pct over">${rawPct}% · +${fmtUSD(b.usd - b.limit)} over</span>`
      : `<span class="budget-pct muted">${rawPct}% · ${fmtUSD(b.limit - b.usd)} left</span>`;
    el.innerHTML = `<div class="budget-head">
        <div><strong>${label}</strong> — ${b.hasEstimates ? '≈' : ''}${fmtUSD(b.usd)} of ${fmtUSD(b.limit)}${basis}</div>
        ${statusNote}
      </div>
      <div class="bar ${over ? 'over' : ''}" role="progressbar" aria-label="${label} budget" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${barPct}"><span style="width:${barPct}%"></span></div>`;
    return true;
  }

  function renderModels(models) {
    const tbody = document.querySelector('#modelsTable tbody');
    if (!models.length) {
      tbody.innerHTML = '<tr><td colspan="10"><div class="empty-state">No model data in this window. <button type="button" class="lnk" data-act="showAllTime">Show all time</button></div></td></tr>';
      return;
    }
    const maxTok = Math.max(1, ...models.map((m) => (m.fresh || 0) + (m.cached || 0) + (m.cache_write || 0) + (m.output || 0)));
    const totalTok = models.reduce((a, m) => a + (m.fresh || 0) + (m.cached || 0) + (m.cache_write || 0) + (m.output || 0), 0) || 1;
    tbody.innerHTML = models.map((m) => {
      const hit = cacheHit(m.fresh, m.cached);
      const tok = (m.fresh || 0) + (m.cached || 0) + (m.cache_write || 0) + (m.output || 0);
      const barW = Math.max(2, Math.round((tok / maxTok) * 100));
      const sharePct = Math.round((tok / totalTok) * 100);
      const abbr = srcAbbr(m.source);
      const credits = m.source === 'copilot' && m.ai_credits ? ` <span class="est">${Math.round(m.ai_credits)}c</span>` : '';
      return `<tr>
        <td><span class="src-tag ${abbr}">${SRC[m.source] || m.source}</span></td>
        <td>${esc(m.model)}${subBadge(m.has_subagent)}${unknownBadge(m)}</td>
        <td class="num">${m.calls.toLocaleString()}</td>
        <td class="num">${fmtTok(m.fresh)}</td>
        <td class="num">${fmtTok(m.cached)}</td>
        <td class="num">${fmtTok(m.cache_write)}</td>
        <td class="num">${fmtTok(m.output)}</td>
        <td><span class="share-cell"><span class="share-track"><span class="share-fill ${abbr}" style="width:${barW}%"></span></span><span class="share-val">${sharePct}%</span></span></td>
        <td class="num"><span class="${cacheClass(hit)}">${hit}%</span></td>
        <td class="num">${costCell(m)}${credits}</td>
      </tr>`;
    }).join('');
  }

  function renderAgents() {
    const rows = toolUsage || [];
    const by = (kind) => rows.filter((r) => r.kind === kind);
    const tools = by('tool'), hooks = by('hook'), agents = by('subagent'), skills = by('skill');
    const sumCalls = (list) => list.reduce((a, r) => a + (r.calls || 0), 0);
    const fmtWhen = (ts) => ts ? new Date(ts * 1000).toLocaleDateString() : '—';
    const fmtAvg = (r) => r.timed_calls > 0 ? Math.round(r.total_dur_ms / r.timed_calls).toLocaleString() + ' ms' : '—';

    $('agentCards').innerHTML = [
      { label: 'Tool calls', big: sumCalls(tools).toLocaleString(), sub: `${tools.length} distinct tools` },
      { label: 'Subagent runs', big: sumCalls(agents).toLocaleString(), sub: `${agents.length} distinct agents` },
      { label: 'Skill invocations', big: sumCalls(skills).toLocaleString(), sub: `${skills.length} distinct skills` },
      { label: 'Hook executions', big: sumCalls(hooks).toLocaleString(), sub: `${hooks.length} distinct hooks` },
    ].map((c) => `<div class="card"><div class="label">${c.label}</div><div class="big">${c.big}</div><div class="sub">${c.sub}</div></div>`).join('');

    const TOOL_ROWS = 40;
    const maxToolCalls = Math.max(1, ...tools.map((r) => r.calls || 0));
    document.querySelector('#subagentsTable tbody').innerHTML = agents.length
      ? agents.map((r) => `<tr><td>${esc(r.name)}</td><td class="num">${r.calls.toLocaleString()}</td><td class="num">${r.sessions}</td><td>${fmtWhen(r.last_ts)}</td></tr>`).join('')
      : '<tr><td colspan="4" class="muted">No subagent activity in this window.</td></tr>';
    document.querySelector('#toolsTable tbody').innerHTML = tools.length
      ? tools.slice(0, TOOL_ROWS).map((r) => {
        const w = Math.max(2, Math.round(((r.calls || 0) / maxToolCalls) * 100));
        const err = r.errors || 0;
        const errCell = err > 0 ? `<span class="err-pill">${err}</span>` : '<span class="muted">0</span>';
        return `<tr><td>${esc(r.name)}</td><td class="num">${r.calls.toLocaleString()}</td><td><span class="share-cell"><span class="share-track"><span class="share-fill" style="width:${w}%"></span></span></span></td><td class="num">${errCell}</td><td class="num">${fmtAvg(r)}</td><td class="num">${r.sessions}</td><td>${fmtWhen(r.last_ts)}</td></tr>`;
      }).join('')
        + (tools.length > TOOL_ROWS ? `<tr><td colspan="7" class="muted">Showing the ${TOOL_ROWS} most-used of ${tools.length} tools.</td></tr>` : '')
      : '<tr><td colspan="7" class="muted">No tool calls in this window.</td></tr>';
    const sk = skills.concat(hooks);
    document.querySelector('#skillsTable tbody').innerHTML = sk.length
      ? sk.map((r) => `<tr><td><span class="src-tag ${r.kind === 'skill' ? 'oc' : 'cp'}">${r.kind}</span></td><td>${esc(r.name)}</td><td class="num">${r.calls.toLocaleString()}</td><td class="num">${fmtAvg(r)}</td><td>${fmtWhen(r.last_ts)}</td></tr>`).join('')
      : '<tr><td colspan="5" class="muted">No skill or hook activity in this window.</td></tr>';
  }

  function renderSessions() {
    const tbody = document.querySelector('#sessionsTable tbody');
    let html = '';
    for (const s of sessions) {
      const tok = totalTokOf(s);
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
      : 'No sessions in this window. <button type="button" class="lnk" data-act="showAllTime">Show all time</button>';
    tbody.innerHTML = html || `<tr><td colspan="7"><div class="empty-state">${emptyMsg}</div></td></tr>`;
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
    const sid = shortId(id);
    const detailMeta = s ? `<div class="detail-meta muted">
      ${wsChip(s.workspace)}
      <button type="button" class="copy-id" data-copy="${esc(sid)}" title="Click to copy session ID">session <code>${esc(sid)}</code></button>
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
      if (lnk.dataset.act === 'openLog') {
        e.stopPropagation();
        call('openLog', { sessionId: lnk.dataset.id }, 0).catch((err) => setStatus('Could not open log: ' + err.message, true));
      }
      return;
    }
    if (e.target.closest('.copy-id')) { e.stopPropagation(); return; }
    const row = e.target.closest('tr.srow');
    if (row) toggleRow(row);
  });
  sessionsBody.addEventListener('keydown', (e) => {
    if (e.target.closest('.lnk') || e.target.closest('.copy-id')) return;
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

  function repoName(ws) {
    if (!ws) return '—';
    let parts = ws.replace(/\\/g, '/').split('/').filter(Boolean);
    parts = parts.filter((p, i) => i === 0 || p !== parts[i - 1]);
    let last = parts[parts.length - 1] || '';
    last = last.replace(/\.code-workspace$/i, '');
    return last || '—';
  }
  function wsChip(ws) {
    const here = inCurrentWorkspace(ws);
    const tip = (ws || '') + (here ? ' — open in this window' : '');
    return `<span class="ws-chip${here ? ' here' : ''}" title="${esc(tip)}">${here ? '● ' : ''}${esc(repoName(ws))}</span>`;
  }

  // --- interactive canvas chart: gridlines, axes, rounded stacked bars, cost line, hover tooltip ---
  function roundRectTop(ctx, x, y, w, h, r) {
    const rad = Math.min(r, w / 2, h);
    ctx.beginPath();
    ctx.moveTo(x, y + h);
    ctx.lineTo(x, y + rad);
    ctx.quadraticCurveTo(x, y, x + rad, y);
    ctx.lineTo(x + w - rad, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
    ctx.lineTo(x + w, y + h);
    ctx.closePath();
    ctx.fill();
  }

  function renderChart(daily) {
    const canvas = $('chart');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const ratio = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const cssW = Math.max(320, Math.round(rect.width || 640)), cssH = 200;
    canvas.width = Math.round(cssW * ratio);
    canvas.height = Math.round(cssH * ratio);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    const p = palette();
    const byDay = new Map();
    for (const r of daily || []) {
      if (!byDay.has(r.day)) byDay.set(r.day, { claudeCode: { t: 0, c: 0 }, copilot: { t: 0, c: 0 }, codex: { t: 0, c: 0 }, opencode: { t: 0, c: 0 } });
      const e = byDay.get(r.day);
      if (e[r.source]) { e[r.source].t += r.tokens || 0; e[r.source].c += visibleCost(r); }
    }
    const days = [...byDay.keys()].sort().slice(-30);
    $('chartNote').textContent = 'bars = tokens/day, line = ' + (showEstimates ? 'cost/day (incl. estimates)' : 'billed cost/day (estimates hidden)')
      + (byDay.size > 30 ? ' · last 30 active days' : '');
    if (!days.length) {
      chartLayout = null;
      ctx.fillStyle = p.axis;
      ctx.font = '12px sans-serif';
      ctx.fillText('No daily data in this window.', 16, cssH / 2);
      return;
    }

    const sumT = (d) => SRCS.reduce((a, s) => a + byDay.get(d)[s].t, 0);
    const sumC = (d) => SRCS.reduce((a, s) => a + byDay.get(d)[s].c, 0);
    const maxTok = Math.max(1, ...days.map(sumT));
    const maxCost = Math.max(0.01, ...days.map(sumC));

    const padL = 48, padR = 46, padT = 14, padB = 26;
    const plotW = cssW - padL - padR;
    const plotH = cssH - padT - padB;
    const bw = plotW / days.length;
    const barW = Math.min(28, Math.max(6, bw * 0.62));
    chartLayout = { days, byDay, padL, padR, padT, padB, plotW, plotH, bw, cssW, cssH, sumT, sumC, maxTok, maxCost };

    // Horizontal dashed gridlines + dual Y-axis ticks
    const ticks = 3;
    ctx.font = '10px sans-serif';
    ctx.textBaseline = 'middle';
    for (let t = 0; t <= ticks; t++) {
      const frac = t / ticks;
      const y = padT + plotH - frac * plotH;
      ctx.strokeStyle = p.grid;
      ctx.lineWidth = 1;
      ctx.setLineDash(t === 0 ? [] : [3, 4]);
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(cssW - padR, y);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = p.axis;
      ctx.textAlign = 'right';
      ctx.fillText(fmtTok(Math.round(maxTok * frac)), padL - 7, y);
      if (maxCost > 0.01) {
        ctx.textAlign = 'left';
        ctx.fillText('$' + (maxCost * frac).toFixed(maxCost < 5 ? 1 : 0), cssW - padR + 7, y);
      }
    }

    // Hover column highlight
    if (chartHoverIdx >= 0 && chartHoverIdx < days.length) {
      const hx = padL + chartHoverIdx * bw;
      ctx.fillStyle = 'rgba(167, 139, 250, 0.09)';
      ctx.fillRect(hx, padT, bw, plotH);
    }

    // Stacked bars with rounded top cap
    days.forEach((d, i) => {
      const e = byDay.get(d);
      const x = padL + i * bw + (bw - barW) / 2;
      const activeSrcs = SRCS.filter((s) => e[s].t > 0);
      let y = padT + plotH;
      activeSrcs.forEach((s, si) => {
        const segH = (e[s].t / maxTok) * plotH;
        y -= segH;
        ctx.fillStyle = p[s];
        ctx.globalAlpha = chartHoverIdx === -1 || chartHoverIdx === i ? 0.92 : 0.45;
        if (si === activeSrcs.length - 1) roundRectTop(ctx, x, y, barW, segH, 4);
        else ctx.fillRect(x, y, barW, segH);
      });
    });
    ctx.globalAlpha = 1;

    // Smooth cost line + node dots
    ctx.strokeStyle = p.costLine;
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    days.forEach((d, i) => {
      const cx = padL + i * bw + bw / 2;
      const cy = padT + plotH - (sumC(d) / maxCost) * plotH;
      i === 0 ? ctx.moveTo(cx, cy) : ctx.lineTo(cx, cy);
    });
    ctx.stroke();

    days.forEach((d, i) => {
      const cx = padL + i * bw + bw / 2;
      const cy = padT + plotH - (sumC(d) / maxCost) * plotH;
      const isActive = i === chartHoverIdx;
      if (isActive) {
        ctx.fillStyle = p.costLine;
        ctx.globalAlpha = 0.25;
        ctx.beginPath();
        ctx.arc(cx, cy, 8, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 1;
      }
      ctx.fillStyle = isActive ? p.costLine : cssVar('--card-bg', '#1e1e22');
      ctx.strokeStyle = p.costLine;
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.arc(cx, cy, isActive ? 4 : 2.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    });

    // Evenly spaced X-axis labels
    const labelCount = Math.min(days.length, Math.max(2, Math.floor(plotW / 76)));
    const step = days.length > 1 ? (days.length - 1) / (labelCount - 1) : 1;
    ctx.fillStyle = p.axis;
    ctx.font = '10px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const drawn = new Set();
    for (let k = 0; k < labelCount; k++) {
      const idx = Math.round(k * step);
      if (drawn.has(idx)) continue;
      drawn.add(idx);
      const cx = padL + idx * bw + bw / 2;
      ctx.fillText(days[idx].slice(5), cx, padT + plotH + 8);
    }
  }

  function updateChartTooltip(clientX) {
    const tt = $('chartTooltip');
    const canvas = $('chart');
    if (!tt || !canvas || !chartLayout) { if (tt) tt.classList.add('hidden'); return; }
    const rect = canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const { days, byDay, padL, bw, plotW, sumT, sumC } = chartLayout;
    if (x < padL || x > padL + plotW) {
      if (chartHoverIdx !== -1) { chartHoverIdx = -1; renderChart(lastDaily); }
      tt.classList.add('hidden');
      return;
    }
    const idx = Math.max(0, Math.min(days.length - 1, Math.floor((x - padL) / bw)));
    if (idx !== chartHoverIdx) { chartHoverIdx = idx; renderChart(lastDaily); }
    const day = days[idx];
    const e = byDay.get(day);
    const rows = SRCS.filter((s) => e[s].t > 0).map((s) =>
      `<div class="tt-row"><span class="tt-label"><i class="dot ${srcAbbr(s)}"></i>${SRC[s]}</span><span>${fmtTok(e[s].t)}</span></div>`
    ).join('');
    tt.innerHTML = `<div class="tt-date">${esc(day)}</div>
      ${rows}
      <div class="tt-row tt-total"><span>Total</span><span>${fmtTok(sumT(day))} · ${showEstimates ? '≈' : ''}${fmtUSD(sumC(day))}</span></div>`;
    tt.classList.remove('hidden');
    const ttW = tt.offsetWidth || 185;
    const rawLeft = padL + idx * bw + bw / 2 + 12;
    tt.style.left = (rawLeft + ttW > rect.width - 8 ? Math.max(4, rawLeft - ttW - 24) : rawLeft) + 'px';
  }

  const chartCanvas = $('chart');
  if (chartCanvas) {
    chartCanvas.addEventListener('mousemove', (e) => updateChartTooltip(e.clientX));
    chartCanvas.addEventListener('mouseleave', () => {
      chartHoverIdx = -1;
      const tt = $('chartTooltip');
      if (tt) tt.classList.add('hidden');
      renderChart(lastDaily);
    });
  }
  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => {
      if (currentTab === 'overview' && lastDaily.length) safe('chart', () => renderChart(lastDaily));
    });
    const wrap = $('chartWrap');
    if (wrap) ro.observe(wrap);
  }

  // Restore persisted state
  if (saved.window) { windowSel.value = saved.window; customRange.classList.toggle('hidden', saved.window !== 'custom'); }
  if (saved.from) fromDate.value = saved.from;
  if (saved.to) toDate.value = saved.to;
  if (saved.search) $('search').value = saved.search;
  sourceSel.value = currentSource;
  if (saved.tab) switchTab(saved.tab);
  updateSourceChip();

  refresh();
})();
