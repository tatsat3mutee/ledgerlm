import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';

const require = createRequire(import.meta.url);
const { Database } = require('../src/db/db.js');
const { getOverview, getSourceStatus } = require('../src/compute/overview.js');
const { getStatement, getClientReport, planCost } = require('../src/compute/clients.js');

const at = (...a) => Math.floor(new Date(...a).getTime() / 1000);
let dir; let db; let n = 0;
function use(workspace, source, model, ts, usd, status = 'estimate') {
  const id = 'o' + n++;
  db.run('INSERT INTO sessions (session_id, source, workspace, total_calls) VALUES ($i,$s,$w,1)', { $i: id, $s: source, $w: workspace });
  db.run('INSERT INTO llm_calls (session_id, source, ts, model, input_tokens, cost_usd, cost_status) VALUES ($i,$s,$t,$m,100,$u,$st)', { $i: id, $s: source, $t: ts, $m: model, $u: usd, $st: status });
}
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-over-'));
  db = new Database(dir);
  await db.init();
  use('/w/acme', 'claudeCode', 'claude-sonnet-5-6', at(2026, 10, 10), 30);
  use('/w/acme', 'copilot', 'claude-sonnet-5.6', at(2026, 10, 10), 5, 'billed');
  use('/w/own', 'claudeCode', 'claude-opus-5-6', at(2026, 10, 20), 10);
  use('/w/own', 'claudeCode', 'claude-opus-5-6', at(2026, 9, 5), 20);
});
afterEach(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
const nov = { fromTs: at(2026, 10, 1), toTs: at(2026, 11, 1) - 1 };
const oct = { fromTs: at(2026, 9, 1), toTs: at(2026, 10, 1) - 1 };

describe('getOverview', () => {
  it('adds up the same way from every side', () => {
    const o = getOverview(db, { ...nov, compare: oct }, { clients: { '/w/acme': 'Acme' }, plans: { claudeCode: 100, copilot: 'x' } });
    expect(o.totals.reduce((a, t) => a + t.cost_usd, 0)).toBe(45);
    expect(o.projects.rows.map((p) => [p.project, p.client, p.usd])).toEqual([['acme', 'Acme', 35], ['own', null, 10]]);
    expect(o.models.rows.map((m) => m.usd)).toEqual([35, 10]); // Sonnet through two tools is one line
    expect(o.series.reduce((a, s) => a + s.cost_usd, 0)).toBe(45);
    expect(o).toMatchObject({ previousUsd: 20, clientUsd: 35, clientCount: 1, plansUsd: 100 });
  });
  it('leaves estimates out everywhere when they are turned off', () => {
    const o = getOverview(db, { ...nov, compare: oct }, { includeEstimates: false });
    expect(o.projects.rows.map((p) => p.usd)).toEqual([5, 0]);
    expect(o.previousUsd).toBe(0);
  });
  it('compares the chosen tool with the same tool, not with all of them', () => {
    use('/w/own', 'copilot', 'gpt-6.2-sol', at(2026, 9, 6), 7, 'billed');
    const o = getOverview(db, { ...nov, source: 'copilot', compare: { ...oct, source: undefined } });
    expect(o.previousUsd).toBe(7);
  });
  it('lists every tool, used or not', () => {
    expect(getSourceStatus(db).map((s) => [s.source, s.sessions])).toEqual([['claudeCode', 3], ['copilot', 1], ['codex', 0], ['opencode', 0]]);
  });
});

describe('charging a share of a plan', () => {
  it('costs a full month exactly the monthly price, and a day its share of its own month', () => {
    expect(planCost(100, nov.fromTs, nov.toTs)).toBeCloseTo(100, 6);
    expect(planCost(100, oct.fromTs, nov.toTs)).toBeCloseTo(200, 6);
    expect(planCost(100, at(2026, 1, 10), at(2026, 1, 11) - 1)).toBeCloseTo(100 / 28, 6);
  });
  it('splits the plan by usage, and keeps other tools at their own price', () => {
    const map = { '/w/acme': 'Acme', '/w/own': 'Own' };
    const s = (client) => getStatement(db, map, { client, ...nov, basis: 'plan', plans: { claudeCode: 100 } });
    expect(s('Acme').items.map((i) => [i.tool, i.cents, i.basis])).toEqual([['Claude Code', 7500, 'Share of plan'], ['GitHub Copilot', 500, 'Metered']]);
    expect(s('Own').total).toBe(2500); // 75 + 25 = the whole $100 plan
  });
  it('shares add up to the plan for all time, whenever each client started', () => {
    const map = { '/w/acme': 'Acme', '/w/own': 'Own' }; // Own starts in October, Acme in November
    const s = (client) => getStatement(db, map, { client, toTs: nov.toTs, basis: 'plan', plans: { claudeCode: 100 } });
    const claude = (client) => s(client).items.find((i) => i.tool === 'Claude Code').cents;
    expect(claude('Acme') + claude('Own')).toBe(Math.round(planCost(100, at(2026, 9, 5), nov.toTs) * 100));
    expect(claude('Acme')).toBe(claude('Own')); // $30 each
    expect(s('Acme').from).toBe('2026-10-05');
  });
  it('charges a plan only from the first use of its own tool', () => {
    use('/w/own', 'copilot', 'gpt-6.2-sol', at(2026, 0, 3), 1, 'billed'); // long before Claude Code
    const map = { '/w/acme': 'Acme', '/w/own': 'Own' };
    const s = (client) => getStatement(db, map, { client, toTs: nov.toTs, basis: 'plan', plans: { claudeCode: 100 } });
    const plan = (client) => s(client).items.find((i) => i.basis === 'Share of plan').cents;
    expect(plan('Acme') + plan('Own')).toBe(Math.round(planCost(100, at(2026, 9, 5), nov.toTs) * 100));
    expect([s('Acme').from, s('Own').from]).toEqual(['2026-10-05', '2026-01-03']);
  });
  it('works out every client’s charge from one reading of the usage', () => {
    const map = { '/w/acme': 'Acme', '/w/own': 'Own' };
    const billing = { basis: 'plan', plans: { claudeCode: 100 }, markupPercent: 10 };
    const query = vi.spyOn(db, 'query');
    const report = getClientReport(db, map, nov, billing);
    expect(query).toHaveBeenCalledTimes(1);
    expect(report.clients.map((c) => [c.client, c.charge])).toEqual(
      report.clients.map((c) => [c.client, getStatement(db, map, { ...nov, ...billing, client: c.client }).total / 100]));
  });
});
