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
const { getClientReport, assignClient, buildStatement, getStatement } = require('./compute/clients');
const { getSavings, HANDOFF_PROMPT } = require('./compute/savings');
const { getOverview, getSourceStatus } = require('./compute/overview');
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
const SYNC_KEYS = ['sources', 'claudeCodeHome', 'codexHome', 'opencodeHome', 'cacheWriteTtl', 'privacyMode', 'pricingOverridePath'];
/** Settings that only change how existing data is displayed. */
const DISPLAY_KEYS = ['clients', 'plans', 'statement.basis', 'statement.markupPercent', 'showEstimatedCost', 'budget.dailyUSD', 'budget.weeklyUSD'];
const READER_POLL_MS = 2000;
const COPILOT_LOG_SETTING = 'github.copilot.chat.agentDebugLog.fileLogging.enabled';

let db = null;
let writerLock = null;
let panel = null;
let sidebar = null;
let rpc = null;
let watcher = null;
let statusBar = null;
let outputChannel = null;
let syncing = false;
let syncQueued = null; // { manual } when a sync was requested while one was running
let readerTimer = null;
let lastFilter = {};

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
    privacyMode: readUserSetting('privacyMode', 'off'),
    pricingOverridePath: readUserSetting('pricingOverridePath', '') || undefined,
    'budget.dailyUSD': getConfigValue('budget.dailyUSD', 0),
    'budget.weeklyUSD': getConfigValue('budget.weeklyUSD', 0),
    debugLogging: getConfigValue('debugLogging', false),
  };
}

/**
 * A setting that affects billing. Only the user's own value is read (these settings are
 * application-scoped), so a repository's .vscode/settings.json can never change who is billed.
 */
function readUserSetting(key, fallback) {
  const i = vscode.workspace.getConfiguration(CONFIG_NS).inspect(key);
  return i && i.globalValue !== undefined ? i.globalValue : fallback;
}
const writeUserSetting = (key, value) => vscode.workspace.getConfiguration(CONFIG_NS).update(key, value, vscode.ConfigurationTarget.Global);
const readClients = () => ({ ...readUserSetting('clients', {}) });
const readMarkup = () => Number(readUserSetting('statement.markupPercent', 0)) || 0;
const readBasis = () => (readUserSetting('statement.basis', 'api') === 'plan' ? 'plan' : 'api');

const statementOptions = () => ({ markupPercent: readMarkup(), basis: readBasis(), plans: readUserSetting('plans', {}), includeEstimates: includeEstimates() });

/** Each tool's sessions, whether it is turned on, and whether Copilot is keeping logs at all. */
function sourceStatus(cfg) {
  const enabled = Array.isArray(cfg.sources) ? cfg.sources : [];
  return getSourceStatus(db).map((s) => ({
    ...s, enabled: enabled.includes(s.source),
    ...(s.source === 'copilot' ? { loggingOn: vscode.workspace.getConfiguration().get(COPILOT_LOG_SETTING) === true } : {}),
  }));
}

const includeEstimates = () => readConfig().showEstimatedCost !== false;
const pricingOptions = () => { const { cacheWriteTtl, pricingOverridePath } = readConfig(); return { cacheWriteTtl, pricingOverridePath }; };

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
  statusBar.text = '$(graph) LedgerLM';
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
    const hasFilter = lastFilter.source || lastFilter.fromTs !== undefined || lastFilter.toTs !== undefined;
    const scopeLabel = hasFilter ? 'Export format (the period and tool shown in the dashboard)' : 'Export format (all sources, all time)';
    const pick = await vscode.window.showQuickPick(['CSV', 'JSON'], { placeHolder: scopeLabel });
    if (!pick) return;
    try {
      await exportReport({ format: pick.toLowerCase(), ...(hasFilter ? lastFilter : {}) });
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
        sidebar = view;
        view.webview.options = { enableScripts: true };
        refreshSidebar();
        view.webview.onDidReceiveMessage(() => vscode.commands.executeCommand(COMMANDS.openPanel));
        view.onDidChangeVisibility(refreshSidebar);
        view.onDidDispose(() => { sidebar = null; });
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
  refreshSidebar();
  if (!statusBar || !db || !db.db) return;
  try {
    const b = getBudgetStatus(db, readConfig());
    const usd = (p) => (p.hasEstimates ? '≈' : '') + formatUSD(p.usd);
    statusBar.text = `$(graph) ${usd(b.day)} today`;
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
  const cfg = readConfig();
  const out = buildExport(db, { format: fmt, ...filter, privacyMode: cfg.privacyMode });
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
  const out = buildStatement(db, readClients(), {
    ...queries.normalizeFilter({ source, fromTs, toTs }),
    client: String(client || ''), format: fmt, ...statementOptions(),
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

  // Every page asks for this first, so it is also where the current filter is remembered for exports.
  handle('getStatus', (p) => {
    const cfg = readConfig();
    lastFilter = queries.normalizeFilter(p);
    return { showEstimatedCost: includeEstimates(), readOnly: !db.writable, redacted: cfg.privacyMode === 'redacted' };
  });
  handle('getOverview', (p) => {
    const cfg = readConfig();
    return {
      ...getOverview(db, { ...queries.normalizeFilter(p), compare: p.compare ? queries.normalizeFilter(p.compare) : undefined, bucket: p.bucket },
        { clients: readClients(), plans: readUserSetting('plans', {}), includeEstimates: includeEstimates() }),
      budget: getBudgetStatus(db, cfg),
      sources: sourceStatus(cfg),
      settings: { showEstimatedCost: includeEstimates() },
    };
  });
  handle('getModels', (p) => {
    const f = queries.normalizeFilter(p);
    return { models: queries.getModelBreakdown(db, f), cache: queries.getCacheStats(db, f) };
  });
  handle('openCopilotSetting', () => vscode.commands.executeCommand('workbench.action.openSettings', COPILOT_LOG_SETTING));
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
  handle('getClients', (p) => {
    const f = queries.normalizeFilter(p);
    const report = getClientReport(db, readClients(), f);
    // What each statement will say, which differs from the usage cost with plan shares or handling.
    for (const c of report.clients) c.charge = getStatement(db, readClients(), { ...f, client: c.client, ...statementOptions() }).total / 100;
    return { ...report, markupPercent: readMarkup(), basis: readBasis(), plans: { ...readUserSetting('plans', {}) } };
  });
  handle('setClient', async ({ workspace, client }) => {
    const next = assignClient(readClients(), workspace, client);
    await writeUserSetting('clients', next);
    return { ok: true };
  });
  handle('setBilling', async ({ basis, plan, monthly }) => {
    if (basis) await writeUserSetting('statement.basis', basis === 'plan' ? 'plan' : 'api');
    if (queries.SOURCES.includes(plan)) {
      const next = { ...readUserSetting('plans', {}) };
      if (monthly > 0) next[plan] = monthly; else delete next[plan];
      await writeUserSetting('plans', next);
    }
    return { ok: true };
  });
  handle('exportStatement', (p) => exportStatement(p));
  handle('getSavings', (p) => getSavings(db, {
    ...queries.normalizeFilter(p), includeEstimates: includeEstimates(), ...pricingOptions(),
  }));
  handle('copyHandoffPrompt', async () => { await vscode.env.clipboard.writeText(HANDOFF_PROMPT); return { ok: true }; });
  handle('openInstructionFile', async ({ path: file, line }) => {
    // Only files the savings report itself found, never an arbitrary path from the webview.
    const known = getSavings(db, pricingOptions()).files.find((f) => f.path === file);
    if (!known) return { opened: false };
    const at = new vscode.Position(Math.max(0, (Number(line) || 1) - 1), 0);
    await vscode.window.showTextDocument(vscode.Uri.file(known.path), { selection: new vscode.Range(at, at) });
    return { opened: true };
  });
  handle('copySessionId', async ({ sessionId }) => { await vscode.env.clipboard.writeText(String(sessionId || '').replace(/^[a-z]+:/, '')); return { ok: true }; });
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
  panel.onDidDispose(() => { if (rpc && rpc.dispose) rpc.dispose(); rpc = null; panel = null; lastFilter = {}; });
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

const escapeHtml = (v) => String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** The sidebar: this month at a glance, and a way into the dashboard. */
function sidebarHtml(webview) {
  const nonce = require('crypto').randomBytes(16).toString('base64');
  let content = '<p class="muted">Reading your logs.</p>';
  if (db && db.db) {
    const cfg = readConfig();
    const now = new Date();
    const o = getOverview(db, { fromTs: Math.floor(new Date(now.getFullYear(), now.getMonth(), 1).getTime() / 1000) }, { includeEstimates: includeEstimates() });
    const spent = o.totals.reduce((a, t) => a + t.cost_usd - (includeEstimates() ? 0 : t.estimate_usd), 0);
    const today = getBudgetStatus(db, cfg).day;
    const top = o.projects.rows.filter((p) => p.usd > 0).slice(0, 4);
    content = `<p class="muted">${escapeHtml(now.toLocaleDateString(undefined, { month: 'long' }))}, so far</p><p class="amount">${formatUSD(spent)}</p>
      <dl><div><dt>Today</dt><dd>${formatUSD(today.usd)}</dd></div>${top.map((p) => `<div><dt>${escapeHtml(p.project)}</dt><dd>${formatUSD(p.usd)}</dd></div>`).join('')}</dl>`;
  }
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <style>
    body{--gold:#e5ac6c;--gold-fill:#e5ac6c;margin:0;padding:14px 20px;font:13px/1.5 var(--vscode-font-family);color:var(--vscode-foreground)}
    body.vscode-light{--gold:#8a5712;--gold-fill:#c4853a}body.vscode-high-contrast,body.vscode-high-contrast-light{--gold:var(--vscode-foreground)}
    p,dl,dd{margin:0}.muted{color:var(--vscode-descriptionForeground)}
    .amount{font-size:30px;font-weight:600;line-height:1.2;width:fit-content;padding-bottom:4px;color:var(--gold);border-bottom:4px double currentColor}
    dl{margin:16px 0}dl div{display:flex;justify-content:space-between;gap:12px;padding:5px 0;border-bottom:1px solid var(--vscode-widget-border,rgba(128,128,128,.3))}
    dt{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}dd{font-weight:600;font-variant-numeric:tabular-nums}
    button{width:100%;height:28px;font:inherit;cursor:pointer;border:1px solid var(--vscode-contrastBorder,transparent);border-radius:2px;font-weight:600;color:#1d1408;background:var(--gold-fill)}
    button:hover{background:color-mix(in srgb,var(--gold-fill) 86%,var(--vscode-foreground))}
    button:focus-visible{outline:1px solid var(--vscode-focusBorder);outline-offset:2px}
  </style></head><body>
    ${content}
    <button id="open" type="button">Open dashboard</button>
    <script nonce="${nonce}">
      const api = acquireVsCodeApi();
      document.getElementById('open').addEventListener('click', () => api.postMessage('open'));
    </script>
  </body></html>`;
}

function refreshSidebar() {
  if (!sidebar || !sidebar.visible) return;
  try { sidebar.webview.html = sidebarHtml(sidebar.webview); } catch (err) { logger.warn('sidebar update failed', err.message); }
}

function deactivate() {
  shutdown();
}

module.exports = { activate, deactivate };
