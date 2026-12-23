import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';

const require = createRequire(import.meta.url);
const { Database } = require('../src/db/db.js');
const { fullSync, priceCall } = require('../src/db/sync.js');
const { openSqliteFile } = require('../src/utils/sqliteFile.js');
const { writeSampleData } = require('../scripts/sample-data.js');
const claudeCode = require('../src/sources/claudeCode/index.js');
const codex = require('../src/sources/codex/index.js');
const copilot = require('../src/sources/copilot/index.js');
const cli = require('../src/sources/copilot/cli.js');

const KEEP = ['HOME', 'USERPROFILE', 'XDG_DATA_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'COPILOT_HOME', 'APPDATA'];
let dir; let env;
beforeEach(() => {
  env = Object.fromEntries(KEEP.map((k) => [k, process.env[k]]));
  for (const k of KEEP) delete process.env[k];
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-read-'));
  process.env.HOME = dir;
});
afterEach(() => {
  for (const k of KEEP) { if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }
  fs.rmSync(dir, { recursive: true, force: true });
});
const write = (name, records) => {
  const f = path.join(dir, name);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return f;
};

describe('all four tools together', () => {
  it('counts every token exactly once, and a second sync changes nothing', async () => {
    const truth = await writeSampleData(dir);
    const db = new Database(path.join(dir, 'store'));
    await db.init();
    const first = await fullSync(db, {});
    expect(first.errors).toBe(0);
    const totals = () => Object.fromEntries(db.query(`SELECT source, COUNT(*) AS calls, SUM(input_tokens) AS input, SUM(cache_read_tokens) AS read,
      SUM(cache_write_tokens) AS write, SUM(output_tokens) AS output FROM llm_calls GROUP BY source`).map(({ source, ...t }) => [source, t]));
    expect(totals()).toEqual(truth);
    expect(await fullSync(db, {})).toMatchObject({ synced: 0, errors: 0 });
    expect(totals()).toEqual(truth);
    db.close();
  }, 30000);
});

describe('upgrading', () => {
  it('replaces Codex sessions stored under the old, shortened id', async () => {
    const file = write('.codex/sessions/2026/12/01/rollout-2026-12-01T10-00-00-0196a1b2-aaaa-bbbb-cccc-121212121212.jsonl',
      [{ timestamp: '2026-12-01T10:00:00Z', type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 10, output_tokens: 1 } } } }]);
    const db = new Database(path.join(dir, 'store'));
    await db.init();
    db.run("INSERT INTO sessions (session_id, source, source_path) VALUES ('cx:121212121212', 'codex', $p)", { $p: file });
    db.run("INSERT INTO llm_calls (session_id, source, input_tokens) VALUES ('cx:121212121212', 'codex', 10)");
    await fullSync(db, {});
    expect(db.query('SELECT session_id FROM sessions').map((r) => r.session_id)).toEqual(['cx:0196a1b2-aaaa-bbbb-cccc-121212121212']);
    expect(db.scalar('SELECT COUNT(*) FROM llm_calls')).toBe(1);
    db.close();
  });
});

describe('Claude Code', () => {
  const reply = (id, output, extra = {}, usage = {}) => ({ type: 'assistant', cwd: '/w', timestamp: '2026-12-01T10:00:00Z', ...extra,
    message: { id, model: 'claude-opus-5-6', role: 'assistant', content: extra.content || [], stop_reason: extra.stop || null, usage: { input_tokens: 1, output_tokens: output, ...usage } } });

  it('prices one-hour cache writes from the log, whatever the setting says', () => {
    const f = write('a.jsonl', [reply('m', 0, {}, { input_tokens: 0, cache_creation_input_tokens: 1000000, cache_creation: { ephemeral_5m_input_tokens: 400000, ephemeral_1h_input_tokens: 600000 } })]);
    const [call] = claudeCode.parse(f).calls;
    expect(priceCall('claudeCode', call, { cacheWriteTtl: '5m' }).cost).toBeCloseTo(0.4 * 5 + 0.6 * 8, 9);
  });
  it('charges fast mode double, and does not guess for a model without a fast price', () => {
    const f = write('b.jsonl', [reply('m', 1000000, {}, { input_tokens: 0, speed: 'fast' })]);
    const [call] = claudeCode.parse(f).calls;
    expect(priceCall('claudeCode', { ...call }).cost).toBeCloseTo(40, 9);
    expect(priceCall('claudeCode', { ...call, model: 'claude-haiku-4-5' })).toMatchObject({ cost: 0, costStatus: 'unpriced' });
  });
  it('uses the written text when a sub-agent never logged its final count', () => {
    const f = write('c.jsonl', [reply('m', 2, { isSidechain: true, content: [{ type: 'text', text: 'x'.repeat(4000) }] })]);
    expect(claudeCode.parse(f).calls[0].output).toBe(1000);
  });
});

describe('Codex', () => {
  const at = (s) => new Date(Date.parse('2026-12-01T10:00:00Z') + s * 1000).toISOString();
  const u = (n) => ({ input_tokens: n, cached_input_tokens: 0, output_tokens: 0, total_tokens: n });
  const count = (s, total, last) => ({ timestamp: at(s), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: u(total), last_token_usage: u(last) } } });
  const meta = (s, p = {}) => ({ timestamp: at(s), type: 'session_meta', payload: { id: 'x', cwd: '/w', ...p } });
  const sum = (r) => r.calls.reduce((a, c) => a + c.inputFresh, 0);

  it('uses the per-response record instead of its token_count twin', () => {
    const rec = (s, id, n) => ({ timestamp: at(s), type: 'token_usage_record', payload: { response_id: id, usage: { ...u(n), cache_write_input_tokens: 100 } } });
    const r = codex.parse(write('r.jsonl', [meta(0), rec(5, 'a', 1000), count(5, 1000, 1000), rec(9, 'b', 500), count(9, 1500, 500)]));
    expect(r.calls.map((c) => [c.inputFresh, c.cacheWrite])).toEqual([[900, 100], [400, 100]]);
  });
  it('skips history copied into a fork, but not new work at the same moment', () => {
    const parent = write('p.jsonl', [meta(-500), count(-400, 1000, 1000), count(-300, 3000, 2000)]);
    const fork = write('f.jsonl', [meta(0, { forked_from_id: 'P' }), count(0, 1000, 1000), count(0, 3000, 2000), count(0.5, 3700, 700), count(60, 4000, 300)]);
    expect(sum(codex.parse(fork, (id) => (id === 'P' ? parent : null)))).toBe(1000);
    expect(sum(codex.parse(fork, () => null))).toBe(300); // parent gone: drop the whole burst
  });
  it('reads a session once when it is both live and archived', () => {
    const name = 'rollout-2026-12-01T10-00-00-0196a1b2-aaaa-bbbb-cccc-121212121212.jsonl';
    write(`.codex/sessions/2026/12/01/${name}`, [meta(0), count(5, 10, 10)]);
    write(`.codex/archived_sessions/${name}`, [meta(0), count(5, 10, 10)]);
    const found = codex.discover();
    expect(found.map((d) => d.sessionId)).toEqual(['cx:0196a1b2-aaaa-bbbb-cccc-121212121212']);
    expect(found[0].sourcePath).toContain('sessions/2026');
  });
});

describe('Copilot', () => {
  const req = (span, n) => ({ ts: 1.8e12, type: 'llm_request', spanId: span, attrs: { model: 'gpt-6.2-sol', inputTokens: n, outputTokens: 1, copilotUsageNanoAiu: 1e9 } });
  it('includes sub-agent files, once per request, and chats with no folder open', () => {
    const logs = '.config/Code/User/globalStorage/github.copilot-chat/debug-logs/s1';
    write(`${logs}/main.jsonl`, [req('a', 10)]);
    write(`${logs}/runSubagent-explore-1.jsonl`, [req('b', 20), req('a', 10)]);
    fs.mkdirSync(path.join(dir, '.config/Code/User/workspaceStorage'), { recursive: true });
    const [d] = copilot.discover();
    const r = copilot.parse(d.sourcePath, d.subFiles);
    expect(r.calls.map((c) => [c.inputFresh, c.isSubagent])).toEqual([[10, false], [20, true]]);
  });

  const shutdown = (t, input, out, aiu) => ({ type: 'session.shutdown', timestamp: t, data: { modelMetrics: { 'gpt-6.2-sol': { usage: { inputTokens: input, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: out }, totalNanoAiu: aiu } } } });
  it('CLI: turns running totals into amounts, including after a restart', () => {
    write('.copilot/session-state/s2/events.jsonl', [
      { type: 'session.start', timestamp: '2026-12-01T10:00:00Z', data: { context: { cwd: '/w/app' } } },
      { type: 'user.message', data: { content: 'Fix it' } },
      shutdown('2026-12-01T11:00:00Z', 1000, 10, 2e9), shutdown('2026-12-02T11:00:00Z', 1500, 15, 3e9), shutdown('2026-12-03T11:00:00Z', 200, 2, 1e9)]);
    const [d] = cli.discover();
    const r = cli.parse(d.sourcePath, d._cli);
    expect(r).toMatchObject({ title: 'Fix it', workspace: '/w/app' });
    expect(r.calls.map((c) => [c.inputFresh, c.output, c.aiu, c.rollup])).toEqual([[1000, 10, 2e9, true], [500, 5, 1e9, true], [200, 2, 1e9, true]]);
  });
  it('CLI: prefers one record per request over the running totals', () => {
    const rec = (seq, src, n) => ({ type: 'session.usage_record', id: 'e' + seq + src, timestamp: '2026-12-01T10:30:00Z', data: { sourceSessionId: src, sequence: seq, usage: { model: 'gpt-6.2-sol', inputTokens: n, cacheReadTokens: 100, outputTokens: 5, copilotUsage: { totalNanoAiu: 1e9 } } } });
    write('.copilot/session-state/s3/events.jsonl', [rec(1, 's3', 1000), rec(1, 's3', 1000), rec(9, 'other', 7000), rec(2, 's3', 2000), shutdown('2026-12-01T11:00:00Z', 3000, 10, 2e9)]);
    const [d] = cli.discover();
    expect(cli.parse(d.sourcePath, d._cli).calls.map((c) => c.inputFresh)).toEqual([900, 1900]);
  });
});

describe('reading another tool’s live database', () => {
  let DatabaseSync = null;
  try { DatabaseSync = require('node:sqlite').DatabaseSync; } catch { /* older Node */ }
  it.runIf(DatabaseSync)('sees changes still waiting in the WAL, with or without native SQLite', async () => {
    const file = path.join(dir, 'live.db');
    const live = new DatabaseSync(file);
    live.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
    live.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const add = live.prepare('INSERT INTO t (v) VALUES (?)');
    for (let i = 0; i < 3000; i++) add.run('row ' + i + ' ' + 'x'.repeat(200));
    live.exec("BEGIN; INSERT INTO t (v) VALUES ('not committed')");
    expect(fs.statSync(file + '-wal').size).toBeGreaterThan(500000);
    const before = fs.readFileSync(file);
    await new Database(path.join(dir, 's')).init(); // loads sql.js
    for (const native of [true, false]) {
      const db = openSqliteFile(file, { native });
      expect(Number(db.all('SELECT COUNT(*) AS n FROM t')[0].n)).toBe(3000);
      expect(db.all('SELECT v FROM t WHERE id = ?', [2999])[0].v).toContain('row 2998');
      db.close();
    }
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    live.exec('ROLLBACK');
    live.close();
  });
});
