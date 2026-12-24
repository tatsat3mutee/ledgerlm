import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';

const require = createRequire(import.meta.url);
const { Database } = require('../src/db/db.js');
const { analyzeCacheBreaks, priceCall } = require('../src/db/sync.js');
const { getSavings, readInstructionFile } = require('../src/compute/savings.js');

let dir, db;
let n = 0;
/** calls: [fresh, cacheRead, cacheWrite, output, ts, model?] */
function session(calls, { workspace = '/none', source = 'claudeCode', scale = 1 } = {}) {
  const id = 's' + n++;
  const parsed = calls.map(([inputFresh, cacheRead, cacheWrite, output, ts, model = 'claude-opus-5-6']) =>
    priceCall(source === 'claudeCode' ? source : 'claudeCode', { inputFresh, cacheRead, cacheWrite, output, ts, model }));
  analyzeCacheBreaks(parsed);
  db.run('INSERT INTO sessions (session_id, source, title, workspace, total_calls, output_tokens) VALUES ($i,$s,$i,$w,$c,$o)',
    { $i: id, $s: source, $w: workspace, $c: calls.length, $o: calls.reduce((a, c) => a + c[3], 0) });
  for (const c of parsed) {
    db.run(`INSERT INTO llm_calls (session_id, source, ts, model, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, cost_usd, cost_status, cache_break, cache_break_cause)
      VALUES ($i,$s,$t,$m,$a,$b,$c,$d,$u,$st,$k,$q)`, { $i: id, $s: source, $t: c.ts, $m: c.model, $a: c.inputFresh, $b: c.cacheRead, $c: c.cacheWrite, $d: c.output,
      $u: c.cost * scale, $st: c.costStatus, $k: c.cacheBreak ? 1 : 0, $q: c.cacheBreakCause });
  }
  return id;
}
const found = (r, id) => r.findings.find((f) => f.id === id);
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-savings-'));
  db = new Database(dir);
  await db.init();
});
afterEach(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

describe('cache breaks reported as cache writes', () => {
  const warm = { model: 'm', inputFresh: 4, cacheRead: 90000, cacheWrite: 1000 };
  it('sees a Claude Code prompt that was written to cache again', () => {
    const r = analyzeCacheBreaks([warm, { model: 'm', inputFresh: 4, cacheRead: 0, cacheWrite: 92000 }]);
    expect(r).toMatchObject({ total: 1, tokens: 92004 });
  });
  it('does not blame a call that kept its history and only added a lot of text', () => {
    const r = analyzeCacheBreaks([{ model: 'm', inputFresh: 0, cacheRead: 3000, cacheWrite: 100 }, { model: 'm', inputFresh: 0, cacheRead: 3100, cacheWrite: 90000 }]);
    expect(r.total).toBe(0);
  });
});

describe('getSavings', () => {
  it('prices history paid for again after a break: 80K tokens at $5 write instead of $0.20 read', () => {
    session([[0, 70000, 10000, 2000, 1000], [0, 0, 82000, 100, 5000]]);
    const f = found(getSavings(db), 'idle');
    expect(f.calls).toBe(1);
    expect(f.tokens).toBe(80000);
    expect(f.usd).toBeCloseTo(80000 * (5 - 0.2) / 1e6, 9); // $0.384
  });
  it('names a model switch, and ignores a deliberate compaction', () => {
    session([[0, 70000, 10000, 2000, 1000], [0, 0, 82000, 100, 1010, 'claude-sonnet-5-6']]);
    session([[0, 70000, 10000, 2000, 1000], [0, 0, 20000, 100, 9000]]);
    const r = getSavings(db);
    expect(r.findings.map((f) => f.id)).toEqual(['model_switch']);
  });
  it('prices history carried above 100K at the cache-read rate', () => {
    session([[0, 250000, 0, 5000, 1000], [0, 90000, 0, 5000, 1001]]);
    const r = getSavings(db);
    expect(found(r, 'context').usd).toBeCloseTo(150000 * 0.2 / 1e6, 9);
    expect(found(r, 'context').calls).toBe(1);
  });
  it('re-prices short jobs on a top-price model and claims nothing else for them', () => {
    session([[0, 200000, 0, 1000, 1000]]);
    const r = getSavings(db);
    expect(r.findings.map((f) => f.id)).toEqual(['light']);
    expect(r.total).toBeCloseTo(r.spend / 2, 9); // Sonnet 5.6 is half of Opus 5.6 on every rate
  });
  it('scales to what was really paid', () => {
    session([[0, 250000, 0, 5000, 1000]], { scale: 0.5 });
    expect(getSavings(db).total).toBeCloseTo(0.5 * 150000 * 0.2 / 1e6, 9);
  });
  it('charges an instruction file only for the part above the limit', () => {
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'x'.repeat(21500 * 4));
    session([[0, 50000, 0, 3000, 1000], [0, 50000, 0, 3000, 1001]], { workspace: dir });
    const r = getSavings(db);
    expect(r.files[0]).toMatchObject({ name: 'CLAUDE.md', tokens: 21500, calls: 2 });
    expect(found(r, 'files').usd).toBeCloseTo(2 * 20000 * 0.2 / 1e6, 9);
    expect(r.files[0].cost).toBeCloseTo(2 * 21500 * 0.2 / 1e6, 9);
  });
  it('sees the call before the window, and hides estimates when asked', () => {
    session([[0, 70000, 10000, 2000, 1000], [0, 0, 82000, 100, 5000]]);
    expect(found(getSavings(db, { fromTs: 4000 }), 'idle').calls).toBe(1);
    expect(getSavings(db, { includeEstimates: false })).toMatchObject({ spend: 0, total: 0 });
  });
  it('never claims more than was spent, on random usage', () => {
    let seed = 7;
    const rnd = (max) => { seed = (seed * 48271) % 2147483647; return seed % max; };
    const models = ['claude-opus-5-6', 'claude-sonnet-4-5', 'claude-haiku-5-5'];
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'y'.repeat(60000));
    for (let s = 0; s < 150; s++) {
      let t = 1000;
      session(Array.from({ length: 1 + rnd(12) }, () => [rnd(3) ? rnd(500) : rnd(300000), rnd(3) ? rnd(300000) : 0, rnd(150000), rnd(4000), t += rnd(900), models[rnd(3)]]), { workspace: dir });
    }
    const r = getSavings(db);
    expect(r.findings.length).toBeGreaterThan(3);
    expect(r.total).toBeGreaterThan(0);
    expect(r.total).toBeLessThan(r.spend);
  });
});

describe('your own prices', () => {
  it('uses the listed cache price of a GPT model priced in the shared block', () => {
    const file = path.join(dir, 'prices.json');
    fs.writeFileSync(file, JSON.stringify({ models: { 'gpt-6.2-sol': { input: 4, output: 20 } } }));
    const opts = { pricingOverridePath: file };
    // 200K tokens read from cache, 100K more than needed, at $0.10 per 1M.
    const call = priceCall('codex', { model: 'gpt-6.2-sol', inputFresh: 0, cacheRead: 200000, cacheWrite: 0, output: 5000 }, opts);
    db.run("INSERT INTO sessions (session_id, source, workspace, total_calls, output_tokens) VALUES ('g', 'opencode', '/none', 9, 50000)");
    db.run(`INSERT INTO llm_calls (session_id, source, ts, model, cache_read_tokens, output_tokens, cost_usd, cost_status)
      VALUES ('g', 'opencode', 1000, 'gpt-6.2-sol', 200000, 5000, $c, 'estimate')`, { $c: call.cost });
    expect(found(getSavings(db, opts), 'context').usd).toBeCloseTo(0.01, 9);
  });
});

describe('readInstructionFile', () => {
  it('finds the biggest sections and repeated lines, ignoring # inside code', () => {
    const f = path.join(dir, 'A.md');
    const rule = 'Always run the full test suite before you commit.';
    fs.writeFileSync(f, `# Rules\n${rule}\n- ${rule}\n\`\`\`\n# not a heading\n\`\`\`\n## Style\n${'word '.repeat(200)}\n`);
    const r = readInstructionFile(f);
    expect(r.repeatedLines).toBe(1);
    expect(r.sections.map((s) => [s.title, s.line])).toEqual([['Style', 7], ['Rules', 1]]);
    expect(readInstructionFile(path.join(dir, 'missing.md'))).toBe(null);
  });
});
