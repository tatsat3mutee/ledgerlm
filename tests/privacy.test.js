import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';

const require = createRequire(import.meta.url);
const { Database } = require('../src/db/db.js');
const { fullSync } = require('../src/db/sync.js');
const { writeSampleData } = require('../scripts/sample-data.js');
const { getClientReport, resolveClient, assignClient } = require('../src/compute/clients.js');
const { getSavings } = require('../src/compute/savings.js');
const { redactWorkspace } = require('../src/compute/privacy.js');
const { getClaudePricing } = require('../src/compute/pricing.js');

const ENV = ['HOME', 'USERPROFILE', 'XDG_DATA_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'COPILOT_HOME', 'APPDATA'];
let dir, before, db;
const config = () => ({
  sources: ['claudeCode', 'codex', 'opencode'], claudeCodeHome: path.join(dir, '.claude'), codexHome: path.join(dir, '.codex'),
  opencodeHome: path.join(dir, '.local', 'share', 'opencode'), cacheWriteTtl: '5m',
});
const cost = (source) => db.scalar('SELECT SUM(cost_usd) FROM llm_calls WHERE source = $s', { $s: source });

beforeEach(async () => {
  before = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-privacy-'));
  await writeSampleData(dir);
  db = new Database(path.join(dir, 'storage'));
  await db.init();
});
afterEach(() => {
  db.close();
  for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('privacy mode', () => {
  it('leaves no prompt in the database file, and keeps totals and client links', async () => {
    await fullSync(db, config());
    const row = db.queryOne("SELECT title, workspace FROM sessions WHERE title IS NOT NULL AND workspace LIKE '%acme-api' LIMIT 1");
    const file = () => fs.readFileSync(path.join(dir, 'storage', fs.readdirSync(path.join(dir, 'storage')).find((f) => f.endsWith('.db'))));
    db.persist();
    expect(file().includes(row.title)).toBe(true);
    const clients = assignClient({}, row.workspace, 'Acme');
    const open = getClientReport(db, clients).clients[0];

    await fullSync(db, { ...config(), privacyMode: 'redacted' });
    expect(file().includes(row.title)).toBe(false);
    const hidden = getClientReport(db, clients).clients[0];
    expect(hidden.client).toBe('Acme');
    expect(hidden.cost_usd).toBeCloseTo(open.cost_usd, 9);
    expect(hidden.folders[0].project).toMatch(/^ws-[0-9a-f]{8}$/);
  });

  it('matches a client link made on either side of the switch, and replaces it rather than adding one', () => {
    const tag = redactWorkspace('/work/acme');
    expect(resolveClient('/work/acme', { [tag]: 'Acme' })).toBe('Acme');
    expect(resolveClient(tag, { '/work/acme': 'Acme' })).toBe('Acme');
    expect(resolveClient('/work/other', { [tag]: 'Acme' })).toBeNull();
    expect(assignClient({ '/work/acme': 'Acme' }, tag, 'Beta')).toEqual({ [tag]: 'Beta' });
    expect(assignClient({ '/work/acme': 'Acme' }, tag, '')).toEqual({});
    expect(resolveClient('/Work/acme', { '/work/acme': 'Acme' })).toBeNull(); // real paths keep their case
  });
});

describe('own prices', () => {
  const write = (table) => { const f = path.join(dir, 'prices.json'); fs.writeFileSync(f, JSON.stringify(table)); return f; };

  it('reach every tool and the savings report, and go back when the file is unset', async () => {
    // Under a subscription OpenCode records a cost of 0, so LedgerLM estimates it.
    const file = path.join(config().opencodeHome, 'opencode.db');
    const oc = new (await require('sql.js')()).Database(fs.readFileSync(file));
    oc.run("UPDATE message SET data = json_set(data, '$.cost', 0)");
    fs.writeFileSync(file, Buffer.from(oc.export()));
    oc.close();
    await fullSync(db, config());
    const listed = Object.fromEntries(['claudeCode', 'codex', 'opencode'].map((s) => [s, cost(s)]));
    const saved = getSavings(db, config()).spend;
    const models = Object.fromEntries(db.query('SELECT DISTINCT model FROM llm_calls').map((r) => [r.model.replace(/\./g, '-'), 1])
      .concat(db.query('SELECT DISTINCT model FROM llm_calls').map((r) => [r.model, 1])).map(([m]) => [m, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite5m: 0, cacheWrite1h: 0 }]));
    const free = { ...config(), pricingOverridePath: write({ models }) };
    await fullSync(db, free);
    expect(cost('claudeCode')).toBe(0);
    expect(cost('codex')).toBe(0);
    expect(listed.opencode).toBeGreaterThan(0.5);
    expect(cost('opencode')).toBe(0);
    expect(getSavings(db, free).total).toBeLessThan(saved / 100);
    await fullSync(db, config());
    for (const s of Object.keys(listed)) expect(cost(s)).toBeCloseTo(listed[s], 9);
  });

  it('replace the listed long-prompt price too', () => {
    const own = getClaudePricing('claude-haiku-5-5', { pricingOverridePath: write({ claude: { models: { 'claude-haiku-5-5': { input: 0.05, output: 0.2 } } } }) });
    expect(own).toMatchObject({ input: 0.05, output: 0.2, cacheRead: 0.01 });
    expect(own.longContext).toBeUndefined();
    expect(getClaudePricing('claude-haiku-5-5').longContext).toBeDefined();
  });
});
