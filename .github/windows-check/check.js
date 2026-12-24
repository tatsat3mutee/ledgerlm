// Drives the real VS Code on sample data: install 0.9.0, sync, update to 1.1.0, compare with a fresh
// install and the known totals, then click through the dashboard.
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawn, spawnSync } = require('child_process');
const root = path.resolve(__dirname, '..', '..');
const tools = path.resolve(root, '..', 'tools', 'node_modules');
const { downloadAndUnzipVSCode, resolveCliPathFromVSCodeExecutablePath } = require(path.join(tools, '@vscode/test-electron'));
const { chromium } = require(path.join(tools, 'playwright-core'));
const { writeSampleData } = require(path.join(root, 'scripts/sample-data.js'));
const { version } = require(path.join(root, 'package.json'));

const base = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'lg-'));
const home = path.join(base, 'home');
const shots = path.join(root, 'shots');
fs.mkdirSync(home); fs.mkdirSync(shots, { recursive: true });
const env = { ...process.env, HOME: home, USERPROFILE: home };
for (const k of ['XDG_DATA_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'COPILOT_HOME', 'ELECTRON_RUN_AS_NODE']) delete env[k];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed++; console.log(`::${ok ? 'notice' : 'error'} title=${ok ? 'PASS' : 'FAIL'}::${name}${detail ? ' | ' + detail : ''}`); };
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));

let exe; let cli; let port = 9333;
const profile = (name) => ({ user: path.join(base, name, 'user'), ext: path.join(base, name, 'ext') });
const flags = (p) => ['--user-data-dir', p.user, '--extensions-dir', p.ext];
function code(p, ...args) {
  const r = spawnSync([`"${cli}"`, ...args, ...flags(p)].join(' '), { env, shell: true, encoding: 'utf8' });
  console.log((r.stdout + r.stderr).trim()); return r.stdout;
}
const settingsFile = (p) => path.join(p.user, 'User', 'settings.json');
function settings(p, change) {
  const f = settingsFile(p); fs.mkdirSync(path.dirname(f), { recursive: true });
  const old = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {};
  fs.writeFileSync(f, JSON.stringify({ ...old, ...change }, null, 2));
}
const QUIET = { 'files.simpleDialog.enable': true, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'workbench.startupEditor': 'none', 'extensions.autoUpdate': false, 'window.autoDetectColorScheme': false, 'chat.disableAIFeatures': true };

async function open(p) {
  const at = ++port;
  const child = spawn(exe, [...flags(p), `--remote-debugging-port=${at}`, '--disable-gpu', '--skip-welcome', '--skip-release-notes', '--disable-workspace-trust', '--new-window'], { env, stdio: 'ignore' });
  const exited = new Promise((r) => child.on('exit', r));
  let browser;
  for (let i = 0; i < 60 && !browser; i++) { await sleep(1000); browser = await chromium.connectOverCDP(`http://127.0.0.1:${at}`).catch(() => null); }
  if (!browser) throw new Error('VS Code did not start');
  let page;
  for (let i = 0; i < 60 && !page; i++) { page = browser.contexts()[0].pages().find((x) => x.url().includes('workbench')); if (!page) await sleep(500); }
  await page.waitForSelector('.monaco-workbench .statusbar', { timeout: 60000 });
  const command = async (name) => {
    await page.keyboard.press('Escape'); await page.keyboard.press('F1');
    const input = page.locator('.quick-input-widget input').first(); await input.waitFor({ timeout: 10000 });
    await input.fill('>' + name); await sleep(1200); await page.keyboard.press('Enter');
  };
  const close = async () => {
    await command('File: Exit').catch(() => {});
    if (await Promise.race([exited.then(() => 'done'), sleep(20000)]) !== 'done') { console.log('did not exit by itself'); spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F']); }
    await browser.close().catch(() => {}); await sleep(1500);
  };
  return { page, command, close };
}

const store = (p) => path.join(p.user, 'User', 'globalStorage', 'tatsatp.ledgerlm', 'ai-cost.db');
async function totals(p) {
  if (!fs.existsSync(store(p))) return null;
  const SQL = await require(path.join(root, 'node_modules/sql.js'))();
  let db;
  try {
    db = new SQL.Database(fs.readFileSync(store(p)));
    const r = db.exec('SELECT source, COUNT(*), SUM(input_tokens), SUM(cache_read_tokens), SUM(cache_write_tokens), SUM(output_tokens), ROUND(SUM(cost_usd), 4) FROM llm_calls GROUP BY 1 ORDER BY 1');
    return r.length ? Object.fromEntries(r[0].values.map(([s, calls, input, read, write, output, usd]) => [s, { calls, input, read, write, output, usd }])) : null;
  } catch { return null; } finally { if (db) db.close(); }
}
/** Totals once they stop changing, or once `done` says they are right. */
async function settled(p, done, tries = 40) {
  let last = ''; let same = 0; let t = null;
  for (let i = 0; i < tries; i++) {
    t = await totals(p); const now = JSON.stringify(t);
    if (t && done && done(t)) return t;
    same = t && now === last ? same + 1 : 0; last = now;
    if (!done && same >= 4) return t;
    await sleep(2500);
  }
  return t;
}
const noUsd = (t) => t && Object.fromEntries(Object.keys(t).sort().map((s) => { const { calls, input, read, write, output } = t[s]; return [s, { calls, input, read, write, output }]; }));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const brief = (t) => (t ? Object.entries(t).map(([s, v]) => `${s} ${v.calls} calls${v.usd === undefined ? '' : ' $' + v.usd}`).join(', ') : 'none');

async function shot(page, name) {
  await page.screenshot({ path: path.join(shots, name + '.png') });
  const small = await page.screenshot({ type: 'jpeg', quality: 55 });
  const b64 = small.toString('base64');
  console.log(`IMG-BEGIN ${name}`); for (let i = 0; i < b64.length; i += 4000) console.log('IMG ' + b64.slice(i, i + 4000)); console.log(`IMG-END ${name}`);
}
async function frameWith(page, selector) {
  for (let i = 0; i < 60; i++) {
    for (const f of page.frames()) if (await f.locator(selector).count().catch(() => 0)) return f;
    await sleep(500);
  }
  throw new Error('no view with ' + selector);
}

(async () => {
  const truth = await writeSampleData(home);
  const claude = walk(path.join(home, '.claude')).filter((f) => f.endsWith('.jsonl') && !f.includes('subagents'));
  for (const f of claude.slice(0, 3)) {
    const copy = path.join(path.dirname(f), 'c0b1e5' + path.basename(f).slice(6));
    fs.copyFileSync(f, copy); fs.utimesSync(copy, new Date(), new Date(Date.now() + 5000));
  }
  const right = noUsd(truth);
  exe = await downloadAndUnzipVSCode('stable'); cli = resolveCliPathFromVSCodeExecutablePath(exe);

  // 0.9.0
  const up = profile('up'); settings(up, QUIET);
  const oldVsix = walk(path.resolve(root, '..', 'old', 'dist')).find((f) => f.endsWith('.vsix'));
  code(up, '--install-extension', oldVsix, '--force');
  check('0.9.0 is installed', /ledgerlm@0\.9\.0/i.test(code(up, '--list-extensions', '--show-versions')));
  let app = await open(up);
  const before = await settled(up);
  console.log('0.9.0 stored: ' + brief(before));
  check('0.9.0 stored usage', !!before, brief(before));
  await app.close();

  // Codex archives two sessions, one compressed
  const [a, b] = walk(path.join(home, '.codex', 'sessions')); const archive = path.join(home, '.codex', 'archived_sessions');
  fs.mkdirSync(archive); fs.renameSync(a, path.join(archive, path.basename(a)));
  fs.writeFileSync(path.join(archive, path.basename(b) + '.zst'), zlib.zstdCompressSync(fs.readFileSync(b))); fs.renameSync(b, path.join(base, 'moved-away.jsonl'));

  // Update, and a fresh install beside it
  const fresh = profile('fresh'); settings(fresh, QUIET);
  const vsix = path.join(root, 'dist', `ledgerlm-${version}.vsix`);
  for (const p of [up, fresh]) code(p, '--install-extension', vsix, '--force');
  check(`${version} replaced 0.9.0`, new RegExp(`ledgerlm@${version}`, 'i').test(code(up, '--list-extensions', '--show-versions')));
  const ok = (t) => same(noUsd(t), right);
  app = await open(fresh); const clean = await settled(fresh, ok); await app.close();
  app = await open(up); const after = await settled(up, ok);
  check('fresh install matches the known totals', ok(clean), `${brief(clean)}; known: ${brief(right)}`);
  check('update from 0.9.0 equals a fresh install', same(after, clean), brief(after));

  // npm run install:vscode, with `code` on the PATH as on a normal computer
  const npm = spawnSync('npm run install:vscode', { cwd: root, shell: true, encoding: 'utf8', env: { ...process.env, Path: `${path.dirname(cli)};${process.env.Path || process.env.PATH}` } });
  console.log(npm.stdout + npm.stderr); check('npm run install:vscode works', npm.status === 0);

  // The dashboard
  const { page, command } = app; const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.setViewportSize({ width: 1280, height: 900 }).catch(() => {});
  await command('LedgerLM: Open Dashboard');
  const ui = await frameWith(page, '#tab-overview');
  await ui.locator('#windowSel').selectOption('0'); await sleep(1500);
  const usd = Object.values(after).reduce((s, v) => s + v.usd, 0);
  const amount = await ui.locator('#amount').innerText();
  check('Overview shows the stored total', Math.abs(Number(amount.replace(/[^0-9.]/g, '')) - usd) < 0.02, `${amount} vs $${usd.toFixed(2)}`);
  await ui.locator('#syncBtn').click(); await sleep(4000);
  check('Sync finishes', (await ui.locator('#syncBtn').innerText()) === 'Sync');
  for (const t of ['clients', 'savings', 'sessions', 'models', 'tools', 'overview']) {
    await ui.locator('#tab-' + t).click(); await sleep(900);
    const text = (await ui.locator('#page-' + t).innerText()).trim(); const status = await ui.locator('#status:not(.hidden)').allInnerTexts();
    check(`tab ${t} opens`, text.length > 60 && !status.length, status.join(' '));
  }
  await shot(page, 'overview-dark');
  await ui.locator('#tab-clients').click(); await sleep(700);
  const input = ui.locator('#unassignedTable input.client-input').first(); const ws = await input.getAttribute('data-ws');
  await input.fill('Acme'); await input.press('Enter');
  await ui.locator('#clientsTable [data-act=statement][data-format=html]').first().waitFor({ timeout: 10000 });
  const linked = JSON.parse(fs.readFileSync(settingsFile(up), 'utf8'))['ledgerLM.clients'];
  check('linking a project to a client works', !!linked && Object.values(linked).includes('Acme'), `folder kept as ${JSON.stringify(Object.keys(linked || {})).replaceAll(base, '<temp>').replaceAll(base.replaceAll('\\', '\\\\'), '<temp>')}, sent ${String(ws).replace(base, '<temp>')}`);
  await shot(page, 'clients-dark');
  for (const format of ['html', 'csv']) {
    await ui.locator(`#clientsTable [data-act=statement][data-format=${format}]`).first().click();
    await page.locator('.quick-input-widget input').first().waitFor({ timeout: 10000 }); await sleep(1500); await page.keyboard.press('Enter'); await sleep(2500);
    const file = fs.readdirSync(home).find((f) => f.endsWith('.' + format)); const text = file ? fs.readFileSync(path.join(home, file), 'utf8') : '';
    check(`${format} statement saves`, text.includes('Acme') && !text.includes(home), file || 'no file');
  }
  await page.locator('.activitybar [aria-label*="LedgerLM"]').first().click();
  let side = '';
  for (let i = 0; i < 20 && !/\$\d/.test(side); i++) {
    await sleep(500);
    for (const f of page.frames()) if (f !== ui && !(await f.locator('.monaco-workbench, iframe').count().catch(() => 1))) side = (await f.locator('body').innerText().catch(() => '')) || side;
  }
  check('sidebar shows a total', /\$\d/.test(side), side.replace(/\s+/g, ' ').slice(0, 160));
  await ui.locator('#tab-overview').click();
  let light = '';
  for (const theme of ['Default Light Modern', 'Light Modern', 'Default Light+', 'Visual Studio Light', 'Light 2026']) {
    settings(up, { 'workbench.colorTheme': theme }); await sleep(3000);
    if (await ui.locator('body.vscode-light').count()) { light = theme; break; }
  }
  check('follows a light theme', !!light, light); await shot(page, 'overview-light');
  const toasts = (await page.locator('.notifications-toasts .notification-list-item-message').allInnerTexts()).filter((t) => /ledgerlm/i.test(t));
  check('no LedgerLM error message', !toasts.some((t) => /fail|error|could not|unreadable/i.test(t)) && !errors.length, [...toasts, ...errors].join(' / ').replaceAll(base, '<temp>'));
  await app.close();
  console.log(failed ? `${failed} checks failed` : 'all checks passed'); process.exit(failed ? 1 : 0);
})().catch((err) => { check('the run finished', false, String(err.stack || err).replace(/\n/g, ' ').slice(0, 900)); process.exit(1); });
