/**
 * Dev-only preview: runs the real extension in Node with a small stand-in for VS Code, and
 * serves its dashboard on http://localhost:8099 (add ?theme=light for a light theme, /sidebar
 * for the sidebar). Not shipped in the VSIX.
 *   node scripts/ui-preview/server.js [home folder]     default: fresh sample data
 */
const Module = require('module');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { writeSampleData } = require('../sample-data');

const root = path.join(__dirname, '..', '..');
const given = process.argv[2];
const home = given ? path.resolve(given) : fs.mkdtempSync(path.join(os.tmpdir(), 'ledgerlm-preview-'));
process.env.HOME = home;
for (const k of ['USERPROFILE', 'XDG_DATA_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'COPILOT_HOME', 'APPDATA']) delete process.env[k];
os.homedir = () => home;

const events = [];
const settings = JSON.parse(process.env.LEDGERLM_SETTINGS || '{}'); // e.g. {"ledgerLM.privacyMode":"redacted"}
const onConfig = [];
const none = { dispose() {} };
const uri = (p) => ({ fsPath: p, toString: () => p });
const config = (ns) => ({
  get: (k, d) => settings[ns ? `${ns}.${k}` : k] ?? d,
  inspect: (k) => ({ globalValue: settings[`${ns}.${k}`] }),
  update: async (k, v) => { settings[`${ns}.${k}`] = v; events.push(['setting', k, v]); onConfig.forEach((f) => f({ affectsConfiguration: (s) => s === `${ns}.${k}` })); },
});
const message = (kind) => async (m) => { events.push([kind, m]); };
let receive;
let provider;
const pages = new Set();
const commands = {};
const webview = {
  cspSource: "'self'", asWebviewUri: (u) => '/ui/' + path.basename(u.fsPath),
  onDidReceiveMessage: (f) => { receive = f; return none; },
  postMessage: (m) => pages.forEach((r) => r.write(`data: ${JSON.stringify(m)}\n\n`)),
};
const vscode = {
  workspace: { getConfiguration: config, onDidChangeConfiguration: (f) => { onConfig.push(f); return none; }, workspaceFolders: [],
    fs: { writeFile: async (u, b) => { fs.writeFileSync(u.fsPath, b); events.push(['saved', u.fsPath]); } } },
  window: { createOutputChannel: () => ({ appendLine() {}, show() {} }), createStatusBarItem: () => ({ show() {} }),
    registerWebviewViewProvider: (_id, p) => { provider = p; return none; },
    createWebviewPanel: () => ({ webview, onDidDispose: () => none, reveal() {} }),
    showSaveDialog: async (o) => o.defaultUri, showInformationMessage: message('info'), showWarningMessage: message('warning'), showErrorMessage: message('error'),
    showTextDocument: async (u, o) => { events.push(['opened', u.fsPath, o.selection.start.line]); } },
  env: { clipboard: { writeText: async (t) => { events.push(['copied', t]); } }, openExternal() {} },
  commands: { registerCommand: (n, f) => { commands[n] = f; return none; }, executeCommand: async (...a) => { events.push(['command', ...a]); } },
  Uri: { file: uri }, StatusBarAlignment: { Right: 2 }, ViewColumn: { One: 1 }, ThemeColor: class {}, ConfigurationTarget: { Global: 1 },
  Position: class { constructor(line) { this.line = line; } }, Range: class { constructor(start) { this.start = start; } },
};
const load = Module._load;
Module._load = function (name, ...rest) { return name === 'vscode' ? vscode : load.call(this, name, ...rest); };

const THEMES = {
  dark: { foreground: '#cccccc', 'editor-background': '#1f1f1f', 'widget-border': '#3a3a3a', descriptionForeground: '#9d9d9d', errorForeground: '#f48771', 'textLink-foreground': '#4daafc', focusBorder: '#0078d4', 'input-background': '#313131', 'input-foreground': '#cccccc', 'input-border': '#3c3c3c', 'dropdown-background': '#313131', 'dropdown-foreground': '#cccccc', 'dropdown-border': '#3c3c3c', 'button-background': '#0078d4', 'button-foreground': '#ffffff', 'button-hoverBackground': '#026ec1', 'button-secondaryBackground': '#313131', 'button-secondaryForeground': '#cccccc', 'button-secondaryHoverBackground': '#3c3c3c', 'list-hoverBackground': '#2a2d2e', 'editorHoverWidget-background': '#202020', 'editorHoverWidget-border': '#454545', 'panelTitle-activeBorder': '#0078d4', 'font-family': '"Segoe UI", system-ui, sans-serif' },
  light: { foreground: '#3b3b3b', 'editor-background': '#ffffff', 'widget-border': '#e5e5e5', descriptionForeground: '#5f5f5f', errorForeground: '#c72e0f', 'textLink-foreground': '#005fb8', focusBorder: '#005fb8', 'input-background': '#ffffff', 'input-foreground': '#3b3b3b', 'input-border': '#cecece', 'dropdown-background': '#ffffff', 'dropdown-foreground': '#3b3b3b', 'dropdown-border': '#cecece', 'button-background': '#005fb8', 'button-foreground': '#ffffff', 'button-hoverBackground': '#0258a8', 'button-secondaryBackground': '#e5e5e5', 'button-secondaryForeground': '#3b3b3b', 'button-secondaryHoverBackground': '#cccccc', 'list-hoverBackground': '#f2f2f2', 'editorHoverWidget-background': '#f8f8f8', 'editorHoverWidget-border': '#c8c8c8', 'panelTitle-activeBorder': '#005fb8', 'font-family': '"Segoe UI", system-ui, sans-serif' },
};
function page(html, theme, extra = '') {
  const vars = Object.entries(THEMES[theme]).map(([k, v]) => `--vscode-${k}:${v}`).join(';');
  return html.replace(/<meta http-equiv="Content-Security-Policy"[\s\S]*?>/, '')
    .replace('</head>', `<style>:root{${vars}}body{background:var(--vscode-editor-background);color-scheme:${theme}}</style>${extra}</head>`).replace('<body>', `<body class="vscode-${theme}">`);
}
const API = `<script>window.acquireVsCodeApi=()=>({postMessage:m=>fetch('/message',{method:'POST',body:JSON.stringify(m)}),getState:()=>null,setState(){}});
new EventSource('/events').onmessage=e=>window.postMessage(JSON.parse(e.data),'*')</script>`;

(async () => {
  if (!given) await writeSampleData(home);
  const extension = require(path.join(root, 'src', 'extension.js'));
  await extension.activate({ subscriptions: [], globalStorageUri: uri(path.join(home, 'ledgerlm-storage')), extensionPath: root });
  await commands['ledgerLM.openPanel']();
  const side = { visible: true, webview: { cspSource: "'self'", options: {}, html: '', onDidReceiveMessage: () => none }, onDidChangeVisibility: () => none, onDidDispose: () => none };
  provider.resolveWebviewView(side);
  http.createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    const theme = searchParams.get('theme') === 'light' ? 'light' : 'dark';
    const html = (body) => { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(body); };
    if (pathname === '/events') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(':ok\n\n'); pages.add(res); req.on('close', () => pages.delete(res)); }
    else if (pathname === '/message') { let b = ''; req.on('data', (d) => { b += d; }).on('end', () => { receive(JSON.parse(b)); res.end(); }); }
    else if (pathname === '/log') res.end(JSON.stringify(events));
    else if (pathname.startsWith('/ui/')) { res.setHeader('content-type', pathname.endsWith('.css') ? 'text/css' : 'text/javascript'); res.end(fs.readFileSync(path.join(root, 'src', 'ui', path.basename(pathname)))); }
    else if (pathname === '/sidebar') html(page(side.webview.html, theme, API));
    else html(page(fs.readFileSync(path.join(root, 'src', 'ui', 'index.html'), 'utf8').replace('{{css}}', '/ui/styles.css').replace('{{js}}', '/ui/app.js'), theme, API));
  }).listen(8099, '127.0.0.1' /* this computer only, because it can show real logs */, () => console.log('LedgerLM preview on http://localhost:8099'));
})();
