import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';

// Load the CommonJS modules through Node's require so they share one module cache
// (lets tests spy on a source parser exactly as sync.js sees it).
const require = createRequire(import.meta.url);
const { Database } = require('../src/db/db.js');
const { WriterLock } = require('../src/db/lock.js');
const { fullSync } = require('../src/db/sync.js');
const queries = require('../src/db/queries.js');
const { buildExport } = require('../src/compute/exportReport.js');
const { rangeTotals } = require('../src/compute/budget.js');
const claudeCode = require('../src/sources/claudeCode/index.js');

const sec = (iso) => Math.floor(Date.parse(iso) / 1000);
const T1 = '2026-01-10T10:00:00.000Z';
const T2 = '2026-01-12T10:00:00.000Z';
const T3 = '2026-01-12T10:01:00.000Z';

const user = (ts, text) => JSON.stringify({ type: 'user', cwd: 'C:\\work\\demo', timestamp: ts, message: { role: 'user', content: text } });
const toolResult = (ts, toolUseId, isError) => JSON.stringify({
  type: 'user', timestamp: ts, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, is_error: isError }] },
});
const assistant = (id, ts, model, usage, content) => JSON.stringify({
  type: 'assistant', cwd: 'C:\\work\\demo', timestamp: ts, message: { id, model, role: 'assistant', usage, content },
});

let tmp, storage, claudeHome, projDir, config;

function writeSession(uuid, lines) {
  fs.writeFileSync(path.join(projDir, uuid + '.jsonl'), lines.join('\n') + '\n');
}

function writeFixtures() {
  // Session A spans two days and includes an unlisted model -> partially priced.
  writeSession('aaaa-1111', [
    user(T1, 'Refactor the auth module'),
    assistant('a1', T1, 'claude-opus-4-8', { input_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 100 },
      [{ type: 'tool_use', id: 'tu1', name: 'Read', input: {} }]),
    toolResult(T1, 'tu1', true),
    assistant('a2', T2, 'claude-opus-4-8', { input_tokens: 2000, output_tokens: 200 },
      [{ type: 'tool_use', id: 'tu2', name: 'Read', input: {} }]),
    assistant('a3', T3, 'claude-unlisted-9', { input_tokens: 500, output_tokens: 50 }),
  ]);
  // Session B: one fully priced call on day 1 with cache writes (TTL-sensitive).
  writeSession('bbbb-2222', [
    user(T1, 'Write release notes'),
    assistant('b1', T1, 'claude-haiku-4-5-20251001', { input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 1000, output_tokens: 10 }),
  ]);
}

async function openDb(opts) {
  const db = new Database(storage, opts);
  await db.init();
  return db;
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ledgerlm-test-'));
  storage = path.join(tmp, 'storage');
  claudeHome = path.join(tmp, 'claude');
  projDir = path.join(claudeHome, 'projects', 'c--work-demo');
  fs.mkdirSync(projDir, { recursive: true });
  config = { sources: ['claudeCode'], claudeCodeHome: claudeHome, cacheWriteTtl: '5m' };
  writeFixtures();
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('sync + persistence', () => {
  it('persists atomically and survives a reopen', async () => {
    const db = await openDb();
    const result = await fullSync(db, config);
    expect(result).toMatchObject({ synced: 2, skipped: 0, errors: 0 });
    db.close();

    expect(fs.readdirSync(storage).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    const reopened = await openDb();
    expect(reopened.scalar('SELECT COUNT(*) FROM llm_calls')).toBe(4);
    expect(reopened.scalar('SELECT COUNT(*) FROM sessions')).toBe(2);
    reopened.close();
  });

  it('skips unchanged logs on a repeat sync and re-syncs changed ones', async () => {
    const db = await openDb();
    await fullSync(db, config);
    expect(await fullSync(db, config)).toMatchObject({ synced: 0, skipped: 2, errors: 0, recalculated: 0 });

    const file = path.join(projDir, 'bbbb-2222.jsonl');
    fs.appendFileSync(file, assistant('b2', T2, 'claude-haiku-4-5', { input_tokens: 5, output_tokens: 5 }) + '\n');
    expect(await fullSync(db, config)).toMatchObject({ synced: 1, skipped: 1 });
    expect(db.scalar("SELECT COUNT(*) FROM llm_calls WHERE session_id = 'cc:bbbb-2222'")).toBe(2);
    db.close();
  });

  it('recalculates stored estimates when the cache-write TTL changes, without re-parsing', async () => {
    const db = await openDb();
    await fullSync(db, config);
    const before = db.scalar("SELECT cost_usd FROM sessions WHERE session_id = 'cc:bbbb-2222'");

    const result = await fullSync(db, { ...config, cacheWriteTtl: '1h' });
    expect(result.synced).toBe(0);
    expect(result.recalculated).toBe(4);
    const after = db.scalar("SELECT cost_usd FROM sessions WHERE session_id = 'cc:bbbb-2222'");
    // Haiku 4.5 cache writes: $1.25 (5m) -> $2 (1h) per MTok on 1000 tokens.
    expect(after - before).toBeCloseTo((1000 * 0.75) / 1e6, 10);
    db.close();
  });

  it('reports per-session failures and keeps syncing the rest', async () => {
    const original = claudeCode.parse;
    vi.spyOn(claudeCode, 'parse').mockImplementation((p, subs) => {
      if (p.includes('aaaa-1111')) throw new Error('boom');
      return original(p, subs);
    });
    const db = await openDb();
    const result = await fullSync(db, config);
    expect(result.synced).toBe(1);
    expect(result.errors).toBe(1);
    expect(result.failures[0]).toMatchObject({ sessionId: 'cc:aaaa-1111', message: 'boom' });
    db.close();
  });
});

describe('window-aware queries', () => {
  let db;
  beforeEach(async () => {
    db = await openDb();
    await fullSync(db, config);
  });
  afterEach(() => db.close());

  it('filters every view by call timestamp and reports in-window vs lifetime numbers', () => {
    const win = { fromTs: sec(T2) - 3600 };
    const totals = queries.getTotals(db, win);
    expect(totals).toHaveLength(1);
    expect(totals[0]).toMatchObject({ calls: 2, sessions: 1, input_tokens: 2500 });

    const sessions = queries.getSessions(db, win);
    expect(sessions.map((s) => s.session_id)).toEqual(['cc:aaaa-1111']);
    expect(sessions[0]).toMatchObject({ calls: 2, lifetime_calls: 3, input_tokens: 2500 });
    expect(queries.countSessions(db, win)).toBe(1);

    const latest = queries.getLatestSession(db, win);
    expect(latest.session.session_id).toBe('cc:aaaa-1111');
    expect(latest.models.reduce((a, m) => a + m.calls, 0)).toBe(2);

    const day1 = queries.getTotals(db, { fromTs: sec(T1) - 60, toTs: sec(T1) + 60 });
    expect(day1[0]).toMatchObject({ calls: 2, sessions: 2 });
  });

  it('exports exactly what the dashboard shows for the same filter', () => {
    const win = { fromTs: sec(T2) - 3600 };
    const rows = JSON.parse(buildExport(db, { format: 'json', ...win }).data);
    const totals = queries.getTotals(db, win)[0];
    expect(rows).toHaveLength(1);
    expect(rows[0].input_tokens).toBe(totals.input_tokens);
    expect(rows[0].cost_usd).toBeCloseTo(totals.cost_usd, 10);
    expect(rows[0]).toMatchObject({ cost_confidence: 'partial', unpriced_calls: 1, lifetime_calls: 3 });

    const csv = buildExport(db, { format: 'csv' }).data.trim().split('\n');
    expect(csv).toHaveLength(3); // header + 2 sessions
    expect(csv[0]).toContain('cost_confidence');
  });

  it('carries cost confidence through aggregation', () => {
    const byId = Object.fromEntries(queries.getSessions(db).map((s) => [s.session_id, s]));
    expect(byId['cc:aaaa-1111']).toMatchObject({ cost_confidence: 'partial', has_unknown_model: 1, estimate_calls: 2, unpriced_calls: 1 });
    expect(byId['cc:bbbb-2222']).toMatchObject({ cost_confidence: 'estimate', has_unknown_model: 0 });
    expect(queries.getTotals(db)[0].cost_confidence).toBe('partial');

    const unlisted = queries.getModelBreakdown(db).find((m) => m.model === 'claude-unlisted-9');
    expect(unlisted).toMatchObject({ cost_usd: 0, cost_confidence: 'none', has_unknown_model: 1 });
  });

  it('filters tool usage by invocation time and records tool errors', () => {
    const all = queries.getToolUsage(db);
    expect(all).toEqual([expect.objectContaining({ kind: 'tool', name: 'Read', calls: 2, errors: 1, sessions: 1 })]);
    const recent = queries.getToolUsage(db, { fromTs: sec(T2) - 60 });
    expect(recent).toEqual([expect.objectContaining({ name: 'Read', calls: 1, errors: 0 })]);
  });

  it('pages, searches, and sorts sessions on the host', () => {
    expect(queries.getSessions(db, { limit: 1, offset: 1 })).toHaveLength(1);
    expect(queries.getSessions(db, { search: 'release' }).map((s) => s.session_id)).toEqual(['cc:bbbb-2222']);
    expect(queries.getSessions(db, { search: '100%' })).toHaveLength(0);
    const byTokens = queries.getSessions(db, { sort: 'tokens', dir: 'asc' }).map((s) => s.session_id);
    expect(byTokens).toEqual(['cc:bbbb-2222', 'cc:aaaa-1111']);
  });

  it('can exclude estimates from budget spend', () => {
    expect(rangeTotals(db, 0, { includeEstimates: true }).usd).toBeGreaterThan(0);
    expect(rangeTotals(db, 0, { includeEstimates: false })).toMatchObject({ usd: 0, excludedEstimates: true });
  });
});

describe('multi-window safety', () => {
  it('allows a single writer and reclaims a lock left by a dead process', () => {
    fs.mkdirSync(storage, { recursive: true });
    const a = new WriterLock(storage);
    const b = new WriterLock(storage);
    expect(a.tryAcquire()).toBe(true);
    expect(b.tryAcquire()).toBe(false);
    a.release();
    expect(b.tryAcquire()).toBe(true);
    b.release();

    fs.writeFileSync(path.join(storage, 'ai-cost.db.lock'), JSON.stringify({ pid: 2 ** 30, host: os.hostname(), token: 'dead' }));
    const c = new WriterLock(storage);
    expect(c.tryAcquire()).toBe(true);
    c.release();

    // A live PID (e.g. reused after a crash) with an old heartbeat is still stale.
    const lockPath = path.join(storage, 'ai-cost.db.lock');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'old' }));
    const old = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(lockPath, old, old);
    const d = new WriterLock(storage);
    expect(d.tryAcquire()).toBe(true);
    d.release();
  });

  it('lets a read-only window pick up the writer snapshots and never write', async () => {
    const writer = await openDb();
    await fullSync(writer, config);
    const reader = await openDb({ writable: false });
    expect(reader.scalar('SELECT COUNT(*) FROM sessions')).toBe(2);

    writeSession('cccc-3333', [assistant('c1', T2, 'claude-haiku-4-5', { input_tokens: 1, output_tokens: 1 })]);
    await fullSync(writer, config);
    expect(reader.reloadIfChanged()).toBe(true);
    expect(reader.scalar('SELECT COUNT(*) FROM sessions')).toBe(3);

    const size = fs.statSync(writer.dbPath).size;
    reader.run("DELETE FROM sessions");
    reader.persist();
    expect(fs.statSync(writer.dbPath).size).toBe(size);
    writer.close();
    reader.close();
  });

  it('stops writing when the persist guard says another window owns the file', async () => {
    const db = await openDb();
    db.persistGuard = () => false;
    const before = fs.statSync(db.dbPath).mtimeMs;
    db.run("INSERT INTO meta (key, value) VALUES ('x', 'y')");
    db.persist();
    expect(db.writable).toBe(false);
    expect(fs.statSync(db.dbPath).mtimeMs).toBe(before);
    db.close();
  });
});

describe('migration from older databases', () => {
  it('backfills cost status and expands tool_usage aggregates into events', async () => {
    const initSqlJs = require('sql.js');
    const SQL = await initSqlJs();
    const old = new SQL.Database();
    old.run(`CREATE TABLE sessions (session_id TEXT PRIMARY KEY, source TEXT NOT NULL, start_time INTEGER,
      input_tokens INTEGER DEFAULT 0, cache_read_tokens INTEGER DEFAULT 0, cache_write_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0,
      cost_usd REAL DEFAULT 0)`);
    old.run(`CREATE TABLE llm_calls (call_id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, source TEXT NOT NULL,
      ts INTEGER, model TEXT, input_tokens INTEGER DEFAULT 0, cache_read_tokens INTEGER DEFAULT 0, cache_write_tokens INTEGER DEFAULT 0,
      output_tokens INTEGER DEFAULT 0, cost_usd REAL DEFAULT 0, is_estimate INTEGER DEFAULT 0, is_subagent INTEGER DEFAULT 0)`);
    old.run(`CREATE TABLE tool_usage (session_id TEXT NOT NULL, source TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL,
      calls INTEGER DEFAULT 0, errors INTEGER DEFAULT 0, total_dur_ms INTEGER DEFAULT 0, last_ts INTEGER, PRIMARY KEY (session_id, kind, name))`);
    old.run("INSERT INTO sessions (session_id, source, start_time) VALUES ('cp:old', 'copilot', 100)");
    old.run("ALTER TABLE llm_calls ADD COLUMN ai_credits REAL DEFAULT 0");
    old.run("INSERT INTO llm_calls (session_id, source, ts, model, cost_usd, ai_credits) VALUES ('cp:old', 'copilot', 100, 'm', 0.5, 50)");
    old.run("INSERT INTO llm_calls (session_id, source, ts, model, cost_usd, ai_credits) VALUES ('cp:old', 'copilot', 100, 'm', 0, 0)");
    old.run("INSERT INTO tool_usage VALUES ('cp:old', 'copilot', 'tool', 'read_file', 3, 1, 30, 100)");
    fs.mkdirSync(storage, { recursive: true });
    fs.writeFileSync(path.join(storage, 'ai-cost.db'), Buffer.from(old.export()));
    old.close();

    const db = await openDb();
    expect(db.query('SELECT cost_status FROM llm_calls ORDER BY call_id').map((r) => r.cost_status)).toEqual(['billed', 'unpriced']);
    expect(db.scalar("SELECT COUNT(*) FROM sqlite_master WHERE name = 'tool_usage'")).toBe(0);
    expect(queries.getToolUsage(db)).toEqual([expect.objectContaining({ name: 'read_file', calls: 3, errors: 1, total_dur_ms: 30 })]);
    db.close();
  });
});

describe('enterprise readiness (privacy, overrides, pruning)', () => {
  it('scrubs prompt titles and hashes workspace paths in redacted mode and restores when turned off', async () => {
    const db = await openDb();
    await fullSync(db, config);
    expect(db.scalar("SELECT title FROM sessions WHERE session_id = 'cc:aaaa-1111'")).toMatch(/Refactor the auth module/);

    await fullSync(db, { ...config, privacyMode: 'redacted' });
    const redacted = db.queryOne("SELECT title, workspace FROM sessions WHERE session_id = 'cc:aaaa-1111'");
    expect(redacted.title).toBeNull();
    expect(redacted.workspace).toMatch(/^ws-[0-9a-f]{8}$/);

    // Exporting with privacyMode redacted stays clean.
    const exp = JSON.parse(buildExport(db, { format: 'json', privacyMode: 'redacted' }).data);
    expect(exp.every((r) => r.title === null && /^ws-[0-9a-f]{8}$/.test(r.workspace))).toBe(true);

    // Turning privacy mode back off re-syncs titles from existing logs.
    await fullSync(db, { ...config, privacyMode: 'off' });
    expect(db.scalar("SELECT title FROM sessions WHERE session_id = 'cc:aaaa-1111'")).toMatch(/Refactor the auth module/);
    db.close();
  });

  it('recalculates stored estimates when a local pricingOverridePath file changes', async () => {
    const overrideFile = path.join(tmp, 'enterprise-pricing.json');
    fs.writeFileSync(overrideFile, JSON.stringify({
      claude: { models: { 'claude-haiku-4-5': { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite5m: 0.5, cacheWrite1h: 1 } } },
    }));
    const db = await openDb();
    await fullSync(db, config);
    const before = db.scalar("SELECT cost_usd FROM sessions WHERE session_id = 'cc:bbbb-2222'");

    const res = await fullSync(db, { ...config, pricingOverridePath: overrideFile });
    expect(res.recalculated).toBe(4);
    const after = db.scalar("SELECT cost_usd FROM sessions WHERE session_id = 'cc:bbbb-2222'");
    expect(after).toBeLessThan(before);
    db.close();
  });

  it('sorts by the cache percentage the dashboard shows, which counts cache writes', async () => {
    const db = await openDb();
    const add = (id, input, read, write) => {
      db.run("INSERT INTO sessions (session_id, source) VALUES ($i, 'claudeCode')", { $i: id });
      db.run("INSERT INTO llm_calls (session_id, source, ts, input_tokens, cache_read_tokens, cache_write_tokens) VALUES ($i, 'claudeCode', 1, $a, $b, $c)", { $i: id, $a: input, $b: read, $c: write });
    };
    add('one-percent', 0, 10, 990);
    add('ninety-percent', 100, 900, 0);
    expect(queries.getSessions(db, { sort: 'cache', dir: 'desc' }).map((s) => s.session_id)).toEqual(['ninety-percent', 'one-percent']);
    db.close();
  });

  it('prunes sessions belonging to removed legacy sources', async () => {
    const db = await openDb();
    await fullSync(db, config);
    db.run("INSERT INTO sessions (session_id, source) VALUES ('gm:old-1', 'geminiCli')");
    db.run("INSERT INTO llm_calls (session_id, source, ts, model) VALUES ('gm:old-1', 'geminiCli', 100, 'gemini-2.5-pro')");
    db.run("INSERT INTO sync_log (file_path, session_id, source, mtime, size, parser_version) VALUES ('/old/gm.jsonl', 'gm:old-1', 'geminiCli', 1, 1, 1)");
    db.persist();

    const res = await fullSync(db, config);
    expect(res.pruned).toBe(1);
    expect(db.scalar("SELECT COUNT(*) FROM sessions WHERE source = 'geminiCli'")).toBe(0);
    expect(db.scalar("SELECT COUNT(*) FROM llm_calls WHERE source = 'geminiCli'")).toBe(0);
    expect(db.scalar("SELECT COUNT(*) FROM sync_log WHERE source = 'geminiCli'")).toBe(0);
    db.close();
  });
});
