import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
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
const { getGlobalStoragePaths, setGlobalStorageBase } = require('../src/sources/copilot/paths.js');
const { getCodexRoots } = require('../src/sources/codex/paths.js');
const initSqlJs = require('sql.js');
const zlib = require('zlib');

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

const openStore = async () => {
  const db = new Database(path.join(dir, 'store'));
  await db.init();
  return db;
};
/** A session as versions before 1.0 stored it: no message ids, and an older parser version. */
function storeOldSession(db, id, source, file, calls = 1) {
  db.run('INSERT INTO sessions (session_id, source, source_path, total_calls) VALUES ($i, $s, $p, $n)', { $i: id, $s: source, $p: file, $n: calls });
  for (let i = 0; i < calls; i++) db.run('INSERT INTO llm_calls (session_id, source, input_tokens) VALUES ($i, $s, 10)', { $i: id, $s: source });
  db.run('INSERT INTO sync_log (file_path, session_id, source, mtime, size, parser_version) VALUES ($p, $i, $s, 1, 1, 10)', { $p: file, $i: id, $s: source });
}
const countCalls = (db) => db.scalar('SELECT COUNT(*) FROM llm_calls');

describe('upgrading', () => {
  it('clears a Claude Code session that turns out to be a full copy of another', async () => {
    const line = { type: 'assistant', cwd: '/w', timestamp: '2026-12-01T10:00:00Z', message: { id: 'm1', model: 'claude-opus-5-6', role: 'assistant', content: [], usage: { input_tokens: 10, output_tokens: 1 } } };
    const original = write('.claude/projects/w/original.jsonl', [line]);
    const copy = write('.claude/projects/w/copy.jsonl', [line]);
    fs.utimesSync(original, 1000, 1000);
    const db = await openStore();
    storeOldSession(db, 'cc:original', 'claudeCode', original);
    storeOldSession(db, 'cc:copy', 'claudeCode', copy);
    await fullSync(db, {});
    expect(countCalls(db)).toBe(1);
    expect(db.query('SELECT session_id FROM sessions').map((r) => r.session_id)).toEqual(['cc:original']);
    expect(await fullSync(db, {})).toMatchObject({ synced: 0, errors: 0 }); // the copy is not read again
    db.close();
  });

  const NAME = 'rollout-2026-12-01T10-00-00-0196a1b2-aaaa-bbbb-cccc-121212121212.jsonl';
  const FULL_ID = 'cx:0196a1b2-aaaa-bbbb-cccc-121212121212';
  const usage = (total, timestamp = '2026-12-01T10:00:00Z') => ({ timestamp, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: total }, last_token_usage: { input_tokens: 10, output_tokens: 1 } } } });
  it('replaces a Codex session that was archived since the old version read it', async () => {
    const live = path.join(dir, '.codex', 'sessions', '2026', '12', '01', NAME);
    write(`.codex/sessions/2026/12/02/${NAME.replaceAll('1212', '3434')}`, [usage(10)]);
    write(`.codex/archived_sessions/${NAME}`, [usage(10)]);
    const db = await openStore();
    storeOldSession(db, 'cx:121212121212', 'codex', live);
    await fullSync(db, {});
    expect(countCalls(db)).toBe(2);
    expect(db.scalar('SELECT COUNT(*) FROM sessions WHERE session_id = $i', { $i: FULL_ID })).toBe(1);
    expect(db.scalar("SELECT COUNT(*) FROM sessions WHERE session_id = 'cx:121212121212'")).toBe(0);
    db.close();
  });
  it.runIf(zlib.zstdCompressSync)('replaces a Codex session that was archived and compressed', async () => {
    const file = path.join(dir, '.codex', 'archived_sessions', NAME + '.zst');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, zlib.zstdCompressSync(Buffer.from(JSON.stringify(usage(10)) + '\n')));
    const db = await openStore();
    storeOldSession(db, 'cx:121212121212', 'codex', path.join(dir, '.codex', 'sessions', NAME));
    await fullSync(db, {});
    expect(db.query('SELECT session_id FROM llm_calls').map((r) => r.session_id)).toEqual([FULL_ID]);
    db.close();
  });
  const parent = '0196a1b2-aaaa-bbbb-cccc-343434343434';
  const writeFork = () => write(`.codex/sessions/2026/12/01/${NAME}`, [
    { timestamp: '2026-12-01T10:00:00Z', type: 'session_meta', payload: { id: 'x', cwd: '/w', forked_from_id: parent } }, usage(10)]);
  it('keeps a Codex fork when its parent’s usage is nowhere else', async () => {
    const fork = writeFork();
    const db = await openStore();
    storeOldSession(db, 'cx:121212121212', 'codex', fork);
    await fullSync(db, {});
    expect(countCalls(db)).toBe(1);
    db.close();
  });
  it('clears a Codex fork when its parent’s log is gone but its usage is stored', async () => {
    const fork = writeFork();
    const db = await openStore();
    storeOldSession(db, 'cx:343434343434', 'codex', '/gone.jsonl');
    storeOldSession(db, 'cx:121212121212', 'codex', fork);
    await fullSync(db, {});
    expect(db.query('SELECT session_id FROM llm_calls').map((r) => r.session_id)).toEqual(['cx:343434343434']);
    db.close();
  });
  it('follows a fork of a fork to the original before clearing it', async () => {
    const original = '0196a1b2-aaaa-bbbb-cccc-565656565656';
    write(`.codex/sessions/2026/12/01/rollout-2026-12-01T09-00-00-${parent}.jsonl`, [
      { timestamp: '2026-12-01T09:00:00Z', type: 'session_meta', payload: { id: parent, cwd: '/w', forked_from_id: original } }, usage(10, '2026-12-01T09:00:00Z')]);
    const fork = writeFork();
    const db = await openStore();
    storeOldSession(db, 'cx:121212121212', 'codex', fork);
    const owners = async () => { await fullSync(db, {}); return db.query('SELECT session_id FROM llm_calls').map((r) => r.session_id); };
    expect(await owners()).toEqual(['cx:121212121212']); // the original is gone, so nothing else has this usage
    write(`.codex/sessions/2026/12/01/rollout-2026-12-01T08-00-00-${original}.jsonl`, [usage(10, '2026-12-01T08:00:00Z')]);
    expect(await owners()).toEqual(['cx:' + original]);
    db.close();
  });
  it('clears a Codex fork that only holds its parent’s history', async () => {
    write(`.codex/sessions/2026/12/01/rollout-2026-12-01T09-00-00-${parent}.jsonl`, [usage(10, '2026-12-01T09:00:00Z')]);
    const fork = writeFork();
    const db = await openStore();
    storeOldSession(db, 'cx:121212121212', 'codex', fork);
    await fullSync(db, {});
    expect(db.query('SELECT session_id FROM llm_calls').map((r) => r.session_id)).toEqual(['cx:' + parent]);
    db.close();
  });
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
  it('counts tools, skills and sub-agents once when a session is resumed', async () => {
    const tool = (id, name) => ({ type: 'tool_use', id, name, input: { skill: 'review', subagent_type: 'explore' } });
    const history = [reply('m1', 5, { content: [tool('t1', 'Read'), tool('t2', 'Skill')] }), reply('m2', 5, { content: [tool('t3', 'Task')] })];
    const original = write('.claude/projects/w/original.jsonl', history);
    write('.claude/projects/w/resumed.jsonl', [...history, reply('m3', 5, { content: [tool('t4', 'Bash')] })]);
    fs.utimesSync(original, 1000, 1000);
    const db = await openStore();
    await fullSync(db, {});
    expect(db.query('SELECT session_id, name FROM tool_events ORDER BY event_id').map((r) => [r.session_id, r.name])).toEqual([
      ['cc:original', 'Read'], ['cc:original', 'review'], ['cc:original', 'explore'], ['cc:resumed', 'Bash']]);
    db.close();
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
  const ROLLOUT = 'rollout-2026-12-01T10-00-00-0196a1b2-aaaa-bbbb-cccc-121212121212.jsonl';
  it('reads and watches archived sessions when there is no sessions folder', () => {
    write(`.codex/archived_sessions/${ROLLOUT}`, [meta(0), count(5, 10, 10)]);
    expect(codex.discover().map((d) => d.sessionId)).toEqual(['cx:0196a1b2-aaaa-bbbb-cccc-121212121212']);
    const archive = path.join(dir, '.codex', 'archived_sessions');
    expect(getCodexRoots()).toEqual([archive]);
    expect(getCodexRoots(path.join(dir, '.codex', 'sessions'))).toEqual([archive]); // the setting may name that folder
  });
  it('reports compressed sessions this VS Code cannot open, and keeps what was stored', async () => {
    const file = write(`.codex/archived_sessions/${ROLLOUT}.zst`, [meta(0)]);
    const db = await openStore();
    storeOldSession(db, 'cx:121212121212', 'codex', file);
    const zstd = zlib.zstdDecompressSync;
    zlib.zstdDecompressSync = undefined;
    try {
      const result = await fullSync(db, {});
      expect(result).toMatchObject({ errors: 1, failures: [{ source: 'codex', path: file }] });
      expect(result.failures[0].message).toMatch(/1 compressed session/);
    } finally { zlib.zstdDecompressSync = zstd; }
    expect(countCalls(db)).toBe(1);
    db.close();
  });
  it.runIf(zlib.zstdDecompressSync)('reports a compressed session that is damaged', async () => {
    write(`.codex/archived_sessions/${ROLLOUT}.zst`, [{ not: 'zstd' }]);
    const db = await openStore();
    expect(await fullSync(db, {})).toMatchObject({ errors: 1, failures: [{ sessionId: 'cx:0196a1b2-aaaa-bbbb-cccc-121212121212' }] });
    db.close();
  });
  it('reads a session once when it is both live and archived', () => {
    const name = 'rollout-2026-12-01T10-00-00-0196a1b2-aaaa-bbbb-cccc-121212121212.jsonl';
    write(`.codex/sessions/2026/12/01/${name}`, [meta(0), count(5, 10, 10)]);
    write(`.codex/archived_sessions/${name}`, [meta(0), count(5, 10, 10)]);
    const found = codex.discover();
    expect(found.map((d) => d.sessionId)).toEqual(['cx:0196a1b2-aaaa-bbbb-cccc-121212121212']);
    expect(found[0].sourcePath).toContain(path.join('sessions', '2026'));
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

  it('finds chats with no folder open when VS Code never had a folder open', () => {
    const main = write('.config/Code/User/globalStorage/github.copilot-chat/debug-logs/s1/main.jsonl', [req('a', 10)]);
    expect(copilot.discover().map((d) => d.sourcePath)).toEqual([main]);
    expect(getGlobalStoragePaths()).toEqual([path.join(dir, '.config/Code/User/globalStorage/github.copilot-chat')]);
  });

  it('also reads the user folder this VS Code runs from, once', () => {
    const chat = (user, id) => write(`${user}/globalStorage/github.copilot-chat/debug-logs/${id}/main.jsonl`, [req(id, 10)]);
    const standard = chat('.config/Code/User', 's1');
    const custom = chat('custom/User', 's2');
    const found = () => copilot.discover().map((d) => d.sourcePath);
    try {
      setGlobalStorageBase(path.join(dir, 'custom/User/globalStorage/tatsatp.ledgerlm'));
      expect(found()).toEqual([standard, custom]);
      setGlobalStorageBase(path.join(dir, '.config/Code/User/globalStorage/tatsatp.ledgerlm'));
      expect(found()).toEqual([standard]);
    } finally { setGlobalStorageBase(null); }
  });
  it('settles when two project folders hold a log of the same chat', async () => {
    for (const hash of ['h1', 'h2']) write(`.config/Code/User/workspaceStorage/${hash}/GitHub.copilot-chat/debug-logs/s1/main.jsonl`, [req('a', 10)]);
    const db = await openStore();
    await fullSync(db, {});
    expect((await fullSync(db, {})).synced).toBe(0);
    db.close();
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

describe('OpenCode databases', () => {
  /** Write an OpenCode database holding one session with one 100-token reply. */
  async function writeDatabase(name, id, { title = 'First title', directory = '/w/app' } = {}) {
    const SQL = await initSqlJs();
    const db = new SQL.Database();
    db.run('CREATE TABLE session (id TEXT, parent_id TEXT, directory TEXT, title TEXT); CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)');
    db.run('INSERT INTO session VALUES (?, NULL, ?, ?)', [id, directory, title]);
    db.run('INSERT INTO message VALUES (?, ?, 1796119200000, 1796119200000, ?)', ['m-' + id, id, JSON.stringify({ role: 'assistant', modelID: 'claude-opus-5-6', cost: 1, tokens: { input: 100, output: 1 } })]);
    const file = path.join(dir, '.local', 'share', 'opencode', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.from(db.export()));
    db.close();
    return file;
  }
  const writeJson = (id, input, cost = 1) => write(`.local/share/opencode/storage/session/message/${id}/m1.json`, [{ role: 'assistant', modelID: 'claude-opus-5-6', cost, tokens: { input, output: 1 }, time: { created: 1796119200000 } }]);
  const stored = (db) => db.query('SELECT session_id, input_tokens FROM sessions ORDER BY session_id').map((r) => [r.session_id, r.input_tokens]);

  it('reports one unreadable database and still reads the rest', async () => {
    const db = await openStore();
    const bad = await writeDatabase('opencode.db', 'bad');
    fs.writeFileSync(bad, 'this is not a database, however long it goes on for');
    await writeDatabase('opencode-beta.db', 'good');
    writeJson('older', 50);
    const result = await fullSync(db, {});
    expect(result).toMatchObject({ errors: 1, failures: [{ source: 'opencode', path: bad }] });
    expect(stored(db)).toEqual([['oc:good', 100], ['oc:older', 50]]);
    db.close();
  });
  it('gives a JSON session its new price while an unrelated database cannot be read', async () => {
    const prices = path.join(dir, 'prices.json');
    const setPrice = (input) => fs.writeFileSync(prices, JSON.stringify({ claude: { models: { 'claude-opus-5-6': { input, output: 0 } } } }));
    fs.writeFileSync(await writeDatabase('opencode.db', 'bad'), 'this is not a database, however long it goes on for');
    writeJson('older', 1000, 0);
    const db = await openStore();
    const cost = async () => { await fullSync(db, { pricingOverridePath: prices }); return db.scalar('SELECT cost_usd FROM llm_calls'); };
    setPrice(1);
    expect(await cost()).toBeCloseTo(0.001, 8);
    setPrice(2);
    expect(await cost()).toBeCloseTo(0.002, 8);
    db.close();
  });
  it('keeps what a database said when it cannot be read later, instead of an old JSON copy', async () => {
    const db = await openStore();
    const file = await writeDatabase('opencode.db', 'moved');
    writeJson('moved', 50);
    await fullSync(db, {});
    fs.writeFileSync(file, 'broken');
    expect((await fullSync(db, {})).errors).toBe(1);
    expect(stored(db)).toEqual([['oc:moved', 100]]);
    db.close();
  });
  it('picks up a new title or folder when no message changed', async () => {
    const db = await openStore();
    await writeDatabase('opencode.db', 's');
    await fullSync(db, {});
    expect((await fullSync(db, {})).synced).toBe(0);
    await writeDatabase('opencode.db', 's', { title: 'Renamed' });
    await fullSync(db, {});
    expect(db.scalar('SELECT title FROM sessions')).toBe('Renamed');
    await writeDatabase('opencode.db', 's', { title: 'Renamed', directory: '/w/moved' });
    await fullSync(db, {});
    expect(db.scalar('SELECT workspace FROM sessions')).toBe('/w/moved');
    db.close();
  });
});

describe('reading another tool’s live database', () => {
  it('gives up on a file that changes during every attempt', async () => {
    await openStore().then((db) => db.close()); // loads sql.js
    const file = write('busy.db', [{}]);
    const read = fs.readFileSync;
    const spy = vi.spyOn(fs, 'readFileSync').mockImplementation((p, ...rest) => {
      const data = read(p, ...rest);
      if (p === file) fs.appendFileSync(file, 'x');
      return data;
    });
    try { expect(() => openSqliteFile(file, { native: false })).toThrow(/changed while it was being read/); } finally { spy.mockRestore(); }
  });
  it('refuses a WAL file that is too large to hold in memory', async () => {
    await openStore().then((db) => db.close());
    const file = write('small.db', [{}]);
    fs.writeFileSync(file + '-wal', '');
    fs.truncateSync(file + '-wal', 300 * 1024 * 1024);
    expect(() => openSqliteFile(file, { native: false })).toThrow(/too large/);
  });
  it('CLI: with a database too large to read, keeps stored requests until the event files know more', async () => {
    const store = write('.copilot/session-store.db', [{}]);
    fs.truncateSync(store, 300 * 1024 * 1024);
    const closed = (input) => ({ type: 'session.shutdown', timestamp: '2026-12-01T11:00:00Z', data: { modelMetrics: { 'gpt-6.2-sol': { usage: { inputTokens: input, outputTokens: 1 }, totalNanoAiu: 1 } } } });
    const db = await openStore();
    storeOldSession(db, 'cp:s9', 'copilot', store, 3); // 30 tokens
    write('.copilot/session-state/s9/events.jsonl', [closed(5)]);
    expect(await fullSync(db, {})).toMatchObject({ errors: 1, failures: [{ source: 'copilot', path: store }] });
    expect(countCalls(db)).toBe(3);
    write('.copilot/session-state/s9/events.jsonl', [closed(500)]);
    await fullSync(db, {});
    expect(db.scalar('SELECT SUM(input_tokens) FROM llm_calls')).toBe(500);
    db.close();
  });
  it('keeps Copilot CLI’s stored requests while its database is busy', async () => {
    const store = write('.copilot/session-store.db', [{}]);
    write('.copilot/session-state/s9/events.jsonl', [{ type: 'session.shutdown', timestamp: '2026-12-01T11:00:00Z', data: { modelMetrics: { 'gpt-6.2-sol': { usage: { inputTokens: 5, outputTokens: 1 }, totalNanoAiu: 1 } } } }]);
    const db = await openStore();
    storeOldSession(db, 'cp:s9', 'copilot', store, 3);
    const read = fs.readFileSync;
    const spy = vi.spyOn(fs, 'readFileSync').mockImplementation((p, ...rest) => {
      const data = read(p, ...rest);
      if (p === store) fs.appendFileSync(store, 'x');
      return data;
    });
    let result;
    try { result = await fullSync(db, {}); } finally { spy.mockRestore(); }
    expect(result).toMatchObject({ errors: 1, failures: [{ source: 'copilot', path: store }] });
    expect(countCalls(db)).toBe(3);
    db.close();
  });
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
