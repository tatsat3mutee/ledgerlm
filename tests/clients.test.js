import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';

const require = createRequire(import.meta.url);
const { Database } = require('../src/db/db.js');
const { resolveClient, assignClient, getClientReport, getStatement, buildStatement } = require('../src/compute/clients.js');

let dir, db;
let n = 0;
function session(workspace, calls, source = 'claudeCode') {
  const id = 's' + n++;
  db.run('INSERT INTO sessions (session_id, source, title, workspace, total_calls) VALUES ($i,$s,$t,$w,$c)',
    { $i: id, $s: source, $t: 'secret prompt text', $w: workspace, $c: calls.length });
  for (const c of calls) {
    db.run(`INSERT INTO llm_calls (session_id, source, ts, model, input_tokens, output_tokens, cost_usd, cost_status)
      VALUES ($i,$s,$ts,'claude-opus-5-6',1000,10,$usd,$st)`, { $i: id, $s: source, $ts: c.ts ?? 1000, $usd: c.usd ?? 0, $st: c.status ?? 'estimate' });
  }
}
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-clients-'));
  db = new Database(dir);
  await db.init();
});
afterEach(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

describe('client map', () => {
  it('matches a folder and everything inside it, closest folder first', () => {
    const map = { '/work/acme': 'Acme', '/work/acme/side': 'Beta' };
    expect(resolveClient('/work/acme', map)).toBe('Acme');
    expect(resolveClient('/work/acme/api/src', map)).toBe('Acme');
    expect(resolveClient('/work/acme/side/x', map)).toBe('Beta');
    expect(resolveClient('/work/acme-two', map)).toBe(null); // not a sub-folder
    expect(resolveClient(null, map)).toBe(null);
  });
  it('treats Windows spellings of one folder as the same folder', () => {
    expect(resolveClient('c:/work/acme/api', { 'C:\\Work\\Acme\\': 'Acme' })).toBe('Acme');
  });
  it('keeps one spelling per client and can clear an inherited client', () => {
    let map = assignClient({}, '/a', '  Acme  Ltd ');
    map = assignClient(map, '/b', 'acme ltd');
    expect(map).toEqual({ '/a': 'Acme Ltd', '/b': 'Acme Ltd' });
    expect(assignClient(map, '/b', '')).toEqual({ '/a': 'Acme Ltd' });
    const inner = assignClient(map, '/a/own', '');
    expect(resolveClient('/a/own', inner)).toBe(null);
    expect(resolveClient('/a/other', inner)).toBe('Acme Ltd');
    expect(() => assignClient({}, null, 'Acme')).toThrow(/no project folder/);
  });
});

describe('client report and statement', () => {
  const map = { '/w/acme': 'Acme', '/w/beta': '=Beta <b>' };
  beforeEach(() => {
    session('/w/acme/api', [{ usd: 1.004 }, { usd: 2 }]);
    session('/w/acme/web', [{ usd: 0.004, status: 'billed' }, { status: 'unpriced' }], 'copilot');
    session('/w/beta', [{ usd: 5 }, { usd: 7, ts: 9000 }]);
    session('/w/own', [{ usd: 3 }]);
    session(null, [{ usd: 1 }]);
  });

  it('accounts for every dollar exactly once', () => {
    const r = getClientReport(db, map);
    expect(r.clients.map((c) => [c.client, +c.cost_usd.toFixed(3), c.sessions])).toEqual([['=Beta <b>', 12, 1], ['Acme', 3.008, 2]]);
    expect(r.unassigned.map((f) => [f.project, f.cost_usd])).toEqual([['own', 3], ['Unknown folder', 1]]);
    const all = [...r.clients, ...r.unassigned].reduce((a, x) => a + x.cost_usd, 0);
    expect(all).toBeCloseTo(db.scalar('SELECT SUM(cost_usd) FROM llm_calls'), 9);
  });
  it('respects the time window', () => {
    const r = getClientReport(db, map, { fromTs: 8000 });
    expect(r.clients).toHaveLength(1);
    expect(r.clients[0].cost_usd).toBe(7);
  });
  it('prints lines that add up to the total, with markup as its own line', () => {
    const s = getStatement(db, map, { client: 'Acme', markupPercent: 10 });
    expect(s.items.map((i) => [i.project, i.tool, i.cents, i.basis])).toEqual([
      ['api', 'Claude Code', 300, 'Estimated'], ['web', 'GitHub Copilot', 0, 'Metered']]);
    expect([s.subtotal, s.markup, s.total]).toEqual([300, 30, 330]);
    expect(s.unpricedCalls).toBe(1);
  });
  it('leaves estimates out when they are turned off', () => {
    const s = getStatement(db, map, { client: 'Acme', includeEstimates: false });
    expect(s.total).toBe(0);
    expect(s.hiddenEstimates).toBe(true);
  });
  it('never shows a client local paths or prompt text, and escapes names', () => {
    const { data, filename } = buildStatement(db, map, { client: '=Beta <b>' });
    expect(data).not.toContain('/w/');
    expect(data).not.toContain('secret prompt');
    expect(data).toContain('=Beta &lt;b&gt;');
    expect(filename).toMatch(/^ai-usage-beta-b-\d{4}-\d\d-\d\d\.html$/);
    expect(buildStatement(db, map, { client: '=Beta <b>', format: 'csv' }).data).toContain("'=Beta");
  });
  it('explains an empty period', () => {
    expect(() => getStatement(db, map, { client: 'Acme', fromTs: 5000 })).toThrow('No usage for Acme');
  });
});
