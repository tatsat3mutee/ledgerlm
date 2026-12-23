/**
 * @fileoverview LedgerLM — extension entry point.
 * Wires the DB, sync engine, live watcher, budget alerts, status bar, and webview.
 */

const vscode = require('vscode');
const path = require('path');
const fs = require('fs');

const { Database } = require('./db/db');
const { WriterLock } = require('./db/lock');
const { fullSync } = require('./db/sync');
const queries = require('./db/queries');
const { getBudgetStatus, checkBudgets } = require('./compute/budget');
const { buildExport } = require('./compute/exportReport');
const { getClientReport, assignClient, buildStatement } = require('./compute/clients');
const { getSavings, HANDOFF_PROMPT } = require('./compute/savings');
const { Watcher } = require('./watch/watcher');
const { createHostRpc } = require('./shared/rpc');
const { setGlobalStorageBase } = require('./sources/copilot/paths');
const { formatUSD, formatTokens } = require('./shared/formatters');
const logger = require('./utils/logger');

const PANEL_VIEW_TYPE = 'ledgerLM.panel';
const CONFIG_NS = 'ledgerLM';
const LEGACY_CONFIG_NSES = ['tokenLens', 'aiCostTracker'];
const COMMANDS = {
  openPanel: 'ledgerLM.openPanel',
  refresh: 'ledgerLM.refresh',
  export: 'ledgerLM.export',
  legacyOpenPanel: 'tokenLens.openPanel',
  legacyRefresh: 'tokenLens.refresh',
  legacyExport: 'tokenLens.export',
};
const VIEWS = {
  panel: 'ledgerLMPanel',
};
/** Settings whose change requires a (re)sync or cost recalculation. */
const SYNC_KEYS = ['sources', 'claudeCodeHome', 'codexHome', 'opencodeHome', 'cacheWriteTtl'];
/** Settings that only change how existing data is displayed. */
const DISPLAY_KEYS = ['clients', 'statement.markupPercent', 'showEstimatedCost', 'budget.dailyUSD', 'budget.weeklyUSD'];
const READER_POLL_MS = 2000;

let db = null;
let writerLock = null;
let panel = null;
let rpc = null;
let watcher = null;
let statusBar = null;
let outputChannel = null;
let syncing = false;
let syncQueued = null; // { manual } when a sync was requested while one was running
let readerTimer = null;

function hasUserConfigValue(config, key) {
  const i = config.inspect(key);
  if (!i) return false;
  return i.globalValue !== undefined || i.workspaceValue !== undefined || i.workspaceFolderValue !== undefined;
}

function getConfigValue(key, fallback) {
  const modern = vscode.workspace.getConfiguration(CONFIG_NS);
  if (hasUserConfigValue(modern, key)) return modern.get(key, fallback);
  for (const ns of LEGACY_CONFIG_NSES) {
    const legacy = vscode.workspace.getConfiguration(ns);
    if (hasUserConfigValue(legacy, key)) return legacy.get(key, fallback);
  }
  return modern.get(key, fallback);
}

function readConfig() {
  return {
    sources: getConfigValue('sources', ['claudeCode', 'copilot', 'codex', 'opencode']),
    autoSyncOnStartup: getConfigValue('autoSyncOnStartup', true),
    liveTracking: getConfigValue('liveTracking', true),
    claudeCodeHome: getConfigValue('claudeCodeHome', '') || undefined,
    codexHome: getConfigValue('codexHome', '') || undefined,
    opencodeHome: getConfigValue('opencodeHome', '') || undefined,
    cacheWriteTtl: getConfigValue('cacheWriteTtl', '5m'),
    showEstimatedCost: getConfigValue('showEstimatedCost', true),
    'budget.dailyUSD': getConfigValue('budget.dailyUSD', 0),
    'budget.weeklyUSD': getConfigValue('budget.weeklyUSD', 0),
    debugLogging: getConfigValue('debugLogging', false),
  };
}

/**
 * Folder -> client map. Only the user setting is read (it is application-scoped), so a
 * repository's own .vscode/settings.json can never change who is billed.
 */
function readClients() {
  const i = vscode.workspace.getConfiguration(CONFIG_NS).inspect('clients');
  return { ...((i && i.globalValue) || {}) };
}

function readMarkup() {
  const i = vscode.workspace.getConfiguration(CONFIG_NS).inspect('statement.markupPercent');
  return Number(i && i.globalValue) || 0;
}

let ready = Promise.resolve();

async function activate(context) {
  outputChannel = vscode.window.createOutputChannel('LedgerLM');
  const config = readConfig();
  logger.initLogger(outputChannel, config.debugLogging);
  logger.log('activating', config);

  const storageDir = context.globalStorageUri.fsPath;
  setGlobalStorageBase(storageDir);
  writerLock = new WriterLock(storageDir, {
    onLost: () => { logger.warn('database writer lock lost; switching to read-only'); becomeReader(); },
  });
  db = new Database(storageDir, { writable: writerLock.tryAcquire() });
  db.persistGuard = () => writerLock.verify();

  // Status bar
  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.command = COMMANDS.openPanel;
  statusBar.text = '$(telescope) LedgerLM';
  statusBar.tooltip = 'Open LedgerLM';
  statusBar.show();
  context.subscriptions.push(statusBar);

  // `ready` = database loaded and readable. The startup sync runs afterwards without
  // blocking it, so dashboard requests are answered (from existing data) during a long
  // first sync; `syncComplete` refreshes the panel when the sync finishes.
  ready = db.init().then(() => {
    if (db.loadError) {
      logger.warn('database file was unreadable; kept a .corrupt backup and started fresh:', db.loadError.message);
      vscode.window.showWarningMessage('LedgerLM — the local database was unreadable, so it was rebuilt from your logs. A backup copy was kept.');
    }
    if (!db.writable) {
      logger.log('another VS Code window owns the database; this window is read-only');
      startReaderPolling();
    }
    updateStatusBar();
  }).catch(err => {
    logger.warn('init failed', err.stack || err.message);
    vscode.window.showErrorMessage('LedgerLM init failed: ' + err.message);
    throw err;
  });
  ready.then(async () => {
    const cfg = readConfig();
    if (cfg.liveTracking) startWatcher();
    if (cfg.autoSyncOnStartup) await runSync();
  }, () => { /* reported above */ });

  // Commands
  const openPanelCommand = async () => {
    showPanel(context);
  };
  const refreshCommand = async () => {
    await ready;
    await runSync({ manual: true });
  };
  const exportCommand = async () => {
    await ready;
    const pick = await vscode.window.showQuickPick(['CSV', 'JSON'], { placeHolder: 'Export format (all sources, all time)' });
    if (!pick) return;
    try {
      await exportReport({ format: pick.toLowerCase() });
    } catch (err) {
      vscode.window.showErrorMessage('LedgerLM — export failed: ' + err.message);
    }
  };

  context.subscriptions.push(
    vscode.commands.registerCommand(COMMANDS.openPanel, openPanelCommand),
    vscode.commands.registerCommand(COMMANDS.refresh, refreshCommand),
    vscode.commands.registerCommand(COMMANDS.export, exportCommand),
    vscode.commands.registerCommand(COMMANDS.legacyOpenPanel, openPanelCommand),
    vscode.commands.registerCommand(COMMANDS.legacyRefresh, refreshCommand),
    vscode.commands.registerCommand(COMMANDS.legacyExport, exportCommand)
  );

  // Sidebar view -> opens the full panel.
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(VIEWS.panel, {
      resolveWebviewView(view) {
        view.webview.options = { enableScripts: true };
        view.webview.html = sidebarHtml(view.webview);
        view.webview.onDidReceiveMessage(() => vscode.commands.executeCommand(COMMANDS.openPanel));
      }
    })
  );

  // React to config changes: re-sync/recalculate when inputs change, re-render when only display changes.
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(e => {
      const touched = (keys) => keys.some((k) => [CONFIG_NS, ...LEGACY_CONFIG_NSES].some((ns) => e.affectsConfiguration(`${ns}.${k}`)));
      if (!touched([...SYNC_KEYS, ...DISPLAY_KEYS, 'liveTracking', 'debugLogging'])) return;
      const cfg = readConfig();
      logger.setDebug(cfg.debugLogging);
      if (touched(['liveTracking', 'sources', 'claudeCodeHome', 'codexHome', 'opencodeHome'])) {
        if (cfg.liveTracking) startWatcher(); else stopWatcher();
      }
      ready.then(() => {
        if (touched(SYNC_KEYS)) runSync();
        else if (touched(DISPLAY_KEYS)) { updateStatusBar(); if (rpc) rpc.notify('dataChanged'); }
      }, () => {});
    })
  );

  context.subscriptions.push({ dispose: shutdown });
}

function shutdown() {
  stopWatcher();
  stopReaderPolling();
  if (db) {
    try { db.close(); } catch (err) { logger.warn('database close failed', err.message); }
    db = null;
  }
  if (writerLock) writerLock.release();
}

/** Make this window the database writer if possible. */
function ensureWriter() {
  if (db.writable) {
    if (writerLock.verify()) return true;
    becomeReader();
    return false;
  }
  if (!writerLock.tryAcquire()) return false;
  db.setWritable(true); // reloads the latest snapshot before any write
  stopReaderPolling();
  logger.log('this window is now the database writer');
  return true;
}

function becomeReader() {
  if (db) db.setWritable(false);
  startReaderPolling();
}

/** Read-only windows pick up the writer's snapshots and take over if the writer goes away. */
function startReaderPolling() {
  if (readerTimer) return;
  let ticks = 0;
  readerTimer = setInterval(() => {
    if (!db || db.writable) { stopReaderPolling(); return; }
    try {
      if (++ticks % 5 === 0 && writerLock.tryAcquire()) {
        db.setWritable(true);
        stopReaderPolling();
        logger.log('previous writer went away; this window is now the database writer');
        if (readConfig().liveTracking) runSync();
        return;
      }
      if (db.reloadIfChanged()) {
        updateStatusBar();
        if (rpc) rpc.notify('dataChanged');
      }
    } catch (err) {
      logger.warn('reload failed', err.message);
    }
  }, READER_POLL_MS);
}

function stopReaderPolling() {
  if (readerTimer) { clearInterval(readerTimer); readerTimer = null; }
}

function notify(event, data) {
  if (rpc) rpc.notify(event, data);
}

/**
 * Sync logs into the database. Never drops a request: one arriving mid-sync is queued
 * and runs right after. Always ends with a `syncComplete` or `syncError` notification.
 * @returns {Promise<Object>} outcome (also sent to the webview)
 */
async function runSync({ manual = false } = {}) {
  if (!db || !db.db) return { ok: false, error: 'LedgerLM is still starting' };
  if (syncing) {
    syncQueued = { manual: manual || !!(syncQueued && syncQueued.manual) };
    return { ok: true, queued: true };
  }
  syncing = true;
  notify('syncStart');
  try {
    if (!ensureWriter()) {
      const reloaded = db.reloadIfChanged();
      updateStatusBar();
      const outcome = { ok: true, readOnly: true, reloaded, synced: 0, skipped: 0, errors: 0, failures: [] };
      notify('syncComplete', outcome);
      if (manual) vscode.window.showInformationMessage('LedgerLM — another VS Code window keeps the data in sync; showing its latest results.');
      return outcome;
    }

    const cfg = readConfig();
    const result = await fullSync(db, cfg);
    try {
      const alerts = checkBudgets(db, cfg);
      if (alerts.length) db.persist();
      for (const a of alerts) {
        vscode.window.showWarningMessage(
          `LedgerLM: ${a.period === 'day' ? 'daily' : 'weekly'} budget of ${formatUSD(a.limit)} reached (${formatUSD(a.spent)} so far).`
        );
      }
    } catch (err) {
      logger.warn('budget check failed', err.message);
    }
    updateStatusBar();
    const outcome = { ok: result.errors === 0, ...result };
    notify('syncComplete', outcome);
    if (manual) reportSyncResult(result);
    return outcome;
  } catch (err) {
    logger.warn('sync failed', err.stack || err.message);
    notify('syncError', { message: err.message });
    if (manual) {
      vscode.window.showErrorMessage('LedgerLM — sync failed: ' + err.message, 'Show Log')
        .then((choice) => { if (choice) outputChannel.show(); });
    }
    return { ok: false, error: err.message };
  } finally {
    syncing = false;
    if (syncQueued) {
      const next = syncQueued;
      syncQueued = null;
      setImmediate(() => runSync(next));
    }
  }
}

function reportSyncResult(result) {
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const parts = [];
  if (result.synced > 0) parts.push(`synced ${plural(result.synced, 'session')}`);
  if (result.recalculated > 0) parts.push(`recalculated ${plural(result.recalculated, 'cost estimate')}`);
  if (result.errors > 0) {
    for (const f of result.failures) logger.warn('failed:', f.sessionId || f.source, f.path || '', f.message);
    vscode.window.showWarningMessage(
      `LedgerLM — ${parts.concat(`${plural(result.errors, 'item')} failed`).join(', ')}. See the LedgerLM output for details.`,
      'Show Log'
    ).then((choice) => { if (choice) outputChannel.show(); });
    return;
  }
  vscode.window.showInformationMessage(parts.length ? `LedgerLM — ${parts.join(', ')}` : 'LedgerLM — up to date');
}

function updateStatusBar() {
  if (!statusBar || !db || !db.db) return;
  try {
    const b = getBudgetStatus(db, readConfig());
    const usd = (p) => (p.hasEstimates ? '≈' : '') + formatUSD(p.usd);
    statusBar.text = `$(telescope) ${formatTokens(b.day.tokens)} tok · ${usd(b.day)} today`;
    const overDay = b.day.limit > 0 && b.day.usd >= b.day.limit;
    statusBar.backgroundColor = overDay ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    const basis = b.includeEstimates
      ? 'Includes Copilot billed credits and API-equivalent estimates (≈) for Claude Code, Codex, and OpenCode.'
      : 'Estimated costs are hidden (ledgerLM.showEstimatedCost); only billed Copilot credits are counted.';
    const lines = [
      `LedgerLM — today ${usd(b.day)} · ${formatTokens(b.day.tokens)} tokens`,
      `This week ${usd(b.week)} · ${formatTokens(b.week.tokens)} tokens`,
      basis,
    ];
    if (b.day.hasUnpriced || b.week.hasUnpriced) lines.push('Some calls have no reliable price and are counted as tokens only.');
    if (!db.writable) lines.push('Read-only: another VS Code window keeps the data in sync.');
    lines.push('Click to open.');
    statusBar.tooltip = lines.join('\n');
  } catch (err) {
    logger.warn('status bar update failed', err.message);
  }
}

function startWatcher() {
  if (!watcher) watcher = new Watcher(() => runSync());
  watcher.start(readConfig());
}
function stopWatcher() { if (watcher) watcher.stop(); }

/**
 * Export sessions (window/source-filtered) to a user-chosen file.
 * @returns {Promise<{ok:boolean, cancelled?:boolean, path?:string, rows?:number}>}
 */
async function exportReport({ format = 'csv', source, fromTs, toTs } = {}) {
  const fmt = String(format).toLowerCase() === 'json' ? 'json' : 'csv';
  const filter = queries.normalizeFilter({ source, fromTs, toTs });
  const out = buildExport(db, { format: fmt, ...filter });
  const uri = await vscode.window.showSaveDialog({
    defaultUri: vscode.Uri.file(path.join(require('os').homedir(), out.filename)),
    filters: fmt === 'csv' ? { CSV: ['csv'] } : { JSON: ['json'] },
  });
  if (!uri) return { ok: false, cancelled: true };
  await vscode.workspace.fs.writeFile(uri, Buffer.from(out.data, 'utf-8'));
  vscode.window.showInformationMessage(`LedgerLM — exported ${out.rows} session${out.rows === 1 ? '' : 's'} to ${uri.fsPath}`);
  return { ok: true, path: uri.fsPath, rows: out.rows };
}

/** Save one client's usage statement (HTML to print or save as PDF, or CSV). */
async function exportStatement({ client, format, source, fromTs, toTs } = {}) {
  const fmt = format === 'csv' ? 'csv' : 'html';
  const cfg = readConfig();
  const out = buildStatement(db, readClients(), {
    ...queries.normalizeFilter({ source, fromTs, toTs }),
    client: String(client || ''), format: fmt, markupPercent: readMarkup(), includeEstimates: cfg.showEstimatedCost !== false,
  });
  const uri = await vscode.window.showSaveDialog({
    defaultUri: vscode.Uri.file(path.join(require('os').homedir(), out.filename)),
    filters: fmt === 'csv' ? { CSV: ['csv'] } : { HTML: ['html'] },
  });
  if (!uri) return { ok: false, cancelled: true };
  await vscode.workspace.fs.writeFile(uri, Buffer.from(out.data, 'utf-8'));
  const open = fmt === 'html' ? ['Open in Browser'] : [];
  vscode.window.showInformationMessage(`LedgerLM — saved the statement for ${out.statement.client} to ${uri.fsPath}`, ...open)
    .then((choice) => { if (choice) vscode.env.openExternal(uri); });
  return { ok: true, path: uri.fsPath };
}

function showPanel(context) {
  if (panel) { panel.reveal(vscode.ViewColumn.One); return; }
  panel = vscode.window.createWebviewPanel(
    PANEL_VIEW_TYPE, 'LedgerLM', vscode.ViewColumn.One,
    { enableScripts: true, retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.file(path.join(context.extensionPath, 'src', 'ui'))] }
  );
  panel.webview.html = panelHtml(panel.webview, context);
  rpc = createHostRpc(panel.webview);

  // Handlers wait for the database so a panel opened during startup never sees an error.
  const handle = (method, fn) => rpc.handle(method, async (params) => { await ready; return fn(params || {}); });
  const includeEstimates = () => readConfig().showEstimatedCost !== false;

  handle('getDashboard', (p) => {
    const cfg = readConfig();
    const f = queries.normalizeFilter(p);
    const showEstimatedCost = cfg.showEstimatedCost !== false;
    return {
      totals: queries.getTotals(db, f),
      budget: getBudgetStatus(db, cfg),
      daily: queries.getDailySeries(db, f),
      models: queries.getModelBreakdown(db, f),
      latest: queries.getLatestSession(db, { ...f, includeEstimates: showEstimatedCost }),
      cache: queries.getCacheStats(db, f),
      settings: { showEstimatedCost },
      status: { readOnly: !db.writable, syncing },
      workspaceFolders: (vscode.workspace.workspaceFolders || []).map((wf) => wf.uri.fsPath),
    };
  });
  handle('getSessions', (p) => {
    const opts = {
      ...queries.normalizeFilter(p),
      search: typeof p.search === 'string' ? p.search.slice(0, 200) : '',
      sort: p.sort, dir: p.dir, limit: p.limit, offset: p.offset,
      includeEstimates: includeEstimates(),
    };
    return { rows: queries.getSessions(db, opts), total: queries.countSessions(db, opts) };
  });
  handle('getSessionModels', (p) => queries.getSessionModels(db, p.sessionId, queries.normalizeFilter(p)));
  handle('getToolUsage', (p) => queries.getToolUsage(db, queries.normalizeFilter(p)));
  handle('getClients', (p) => ({
    ...getClientReport(db, readClients(), queries.normalizeFilter(p)),
    markupPercent: readMarkup(),
  }));
  handle('setClient', async ({ workspace, client }) => {
    const next = assignClient(readClients(), workspace, client);
    await vscode.workspace.getConfiguration(CONFIG_NS).update('clients', next, vscode.ConfigurationTarget.Global);
    return { ok: true };
  });
  handle('exportStatement', (p) => exportStatement(p));
  handle('getSavings', (p) => getSavings(db, {
    ...queries.normalizeFilter(p), includeEstimates: includeEstimates(), cacheWriteTtl: readConfig().cacheWriteTtl,
  }));
  handle('copyHandoffPrompt', async () => { await vscode.env.clipboard.writeText(HANDOFF_PROMPT); return { ok: true }; });
  handle('openInstructionFile', async ({ path: file, line }) => {
    // Only files the savings report itself found, never an arbitrary path from the webview.
    const known = getSavings(db, { cacheWriteTtl: readConfig().cacheWriteTtl }).files.find((f) => f.path === file);
    if (!known) return { opened: false };
    const at = new vscode.Position(Math.max(0, (Number(line) || 1) - 1), 0);
    await vscode.window.showTextDocument(vscode.Uri.file(known.path), { selection: new vscode.Range(at, at) });
    return { opened: true };
  });
  handle('openLog', async ({ sessionId }) => {
    // Only open paths LedgerLM itself recorded, never an arbitrary path from the webview.
    const p = sessionId ? db.scalar('SELECT source_path FROM sessions WHERE session_id = $s', { $s: String(sessionId) }) : null;
    if (!p || !fs.existsSync(p)) {
      vscode.window.showWarningMessage('LedgerLM — log not found' + (p ? ': ' + p : '') + '. It may have been deleted; its stats are kept.');
      return { opened: false };
    }
    const uri = vscode.Uri.file(p);
    if (fs.statSync(p).isDirectory()) {
      await vscode.commands.executeCommand('revealFileInOS', uri);
      return { opened: true };
    }
    // Always try the editor first. VS Code opens large files fine (it only
    // disables tokenization/extension sync above ~50 MB); only fall back to
    // revealing on disk if the editor genuinely refuses the file.
    try {
      await vscode.commands.executeCommand('vscode.open', uri, { preview: true });
      return { opened: true };
    } catch (err) {
      try {
        await vscode.commands.executeCommand('revealFileInOS', uri);
        const sizeMB = Math.round(fs.statSync(p).size / (1024 * 1024));
        vscode.window.showInformationMessage(`LedgerLM — the editor could not open this ${sizeMB} MB log; revealed it in your file explorer instead.`);
        return { opened: true };
      } catch {
        vscode.window.showWarningMessage('LedgerLM — could not open log: ' + (err && err.message));
        return { opened: false };
      }
    }
  });
  handle('triggerSync', () => runSync({ manual: false }));
  handle('export', (p) => exportReport(p));

  if (syncing) rpc.notify('syncStart');
  panel.onDidDispose(() => { if (rpc && rpc.dispose) rpc.dispose(); rpc = null; panel = null; });
}

function panelHtml(webview, context) {
  const uiDir = path.join(context.extensionPath, 'src', 'ui');
  const cssUri = webview.asWebviewUri(vscode.Uri.file(path.join(uiDir, 'styles.css')));
  const jsUri = webview.asWebviewUri(vscode.Uri.file(path.join(uiDir, 'app.js')));
  let html = fs.readFileSync(path.join(uiDir, 'index.html'), 'utf-8');
  html = html.replace('{{css}}', cssUri.toString())
             .replace('{{js}}', jsUri.toString())
             .replace(/\{\{cspSource\}\}/g, webview.cspSource);
  return html;
}

function sidebarHtml(webview) {
  const nonce = require('crypto').randomBytes(16).toString('base64');
  return `<!DOCTYPE html><html><head><meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <style>
    body{display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;margin:0;padding:16px;text-align:center;font-family:var(--vscode-font-family);color:var(--vscode-foreground)}
    button{margin-top:10px;padding:6px 12px;cursor:pointer}
  </style></head><body>
    <h3>LedgerLM</h3>
    <p>Claude Code, Copilot, Codex, and OpenCode token usage.</p>
    <button id="open">Open Dashboard</button>
    <script nonce="${nonce}">
      const api = acquireVsCodeApi();
      document.getElementById('open').addEventListener('click', () => api.postMessage('open'));
    </script>
  </body></html>`;
}

function deactivate() {
  shutdown();
}

module.exports = { activate, deactivate };
