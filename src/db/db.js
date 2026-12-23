/**
 * @fileoverview sql.js (pure-JS SQLite) connection manager.
 *
 * No native bindings, so it works on every VS Code platform. sql.js keeps the whole
 * database in memory; `persist()` snapshots it to disk atomically (temp file + fsync +
 * rename) so an interrupted write can never leave a truncated database behind.
 *
 * Only one VS Code window may write the file (see lock.js). Other windows open it
 * read-only and call `reloadIfChanged()` to pick up the writer's snapshots.
 */

const fs = require('fs');
const path = require('path');
const initSqlJs = require('sql.js');
const { setSqlJs } = require('../utils/sqliteFile');

const DB_FILENAME = 'ai-cost.db';

let _sqlPromise = null;
function loadSqlJs() {
  if (!_sqlPromise) _sqlPromise = initSqlJs();
  return _sqlPromise;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

class Database {
  /**
   * @param {string} storageDir - extension globalStorage path
   * @param {{writable?:boolean}} [opts]
   */
  constructor(storageDir, opts = {}) {
    this.dbPath = path.join(storageDir, DB_FILENAME);
    this.db = null;
    this.SQL = null;
    this.writable = opts.writable !== false;
    this._inTransaction = false;
    this._loadedSig = null;
    /** Optional () => boolean checked before every write (e.g. WriterLock#verify). */
    this.persistGuard = null;
  }

  async init() {
    this.SQL = await loadSqlJs();
    setSqlJs(this.SQL);
    this._load();
    if (this.writable) this._persist();
  }

  _fileSig() {
    try {
      const st = fs.statSync(this.dbPath);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return null;
    }
  }

  _load() {
    const sig = this._fileSig();
    let next;
    if (sig) {
      try {
        next = new this.SQL.Database(fs.readFileSync(this.dbPath));
        next.exec('SELECT count(*) FROM sqlite_master');
      } catch (err) {
        // A corrupt file must not brick the extension: keep a copy for diagnosis, start fresh.
        if (next) { try { next.close(); } catch { /* ignore */ } }
        if (this.writable) {
          try { fs.copyFileSync(this.dbPath, `${this.dbPath}.corrupt-${Date.now()}`); } catch { /* ignore */ }
        }
        next = new this.SQL.Database();
        this.loadError = err;
      }
    } else {
      next = new this.SQL.Database();
    }
    if (this.db) { try { this.db.close(); } catch { /* ignore */ } }
    this.db = next;
    const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf-8');
    this.db.exec(schema);
    this._migrate();
    this.db.exec('PRAGMA foreign_keys = ON;');
    this._loadedSig = sig;
  }

  /** Additive column migrations for DBs created before a column existed. */
  _migrate() {
    const addColumn = (table, col, def) => {
      const cols = this.query(`PRAGMA table_info(${table})`).map(r => r.name);
      if (!cols.includes(col)) this.db.run(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
    };
    addColumn('sessions', 'ai_credits', 'REAL DEFAULT 0');
    addColumn('llm_calls', 'ai_credits', 'REAL DEFAULT 0');
    addColumn('sessions', 'cost_confidence', "TEXT DEFAULT 'none'");
    addColumn('sessions', 'cache_breaks', 'INTEGER DEFAULT 0');
    addColumn('sessions', 'cache_break_causes_json', 'TEXT');
    addColumn('sessions', 'cache_break_tokens', 'INTEGER DEFAULT 0');
    addColumn('sessions', 'cache_break_token_causes_json', 'TEXT');
    const hadCostStatus = this.query('PRAGMA table_info(llm_calls)').some(r => r.name === 'cost_status');
    addColumn('llm_calls', 'cost_status', "TEXT DEFAULT 'unpriced'");
    if (!hadCostStatus) {
      // Best-effort backfill for rows whose source logs may no longer exist; bundled-table
      // sources are re-evaluated per model by the pricing recalculation in sync.js.
      this.db.run(`UPDATE llm_calls SET cost_status = CASE
        WHEN source = 'copilot' THEN CASE WHEN ai_credits > 0 THEN 'billed' ELSE 'unpriced' END
        WHEN cost_usd > 0 THEN 'estimate' ELSE 'unpriced' END`);
    }
    addColumn('llm_calls', 'cache_break', 'INTEGER DEFAULT 0');
    addColumn('llm_calls', 'cache_break_cause', 'TEXT');
    addColumn('llm_calls', 'cache_write_1h_tokens', 'INTEGER');
    addColumn('llm_calls', 'is_fast', 'INTEGER DEFAULT 0');
    addColumn('llm_calls', 'is_rollup', 'INTEGER DEFAULT 0');
    addColumn('llm_calls', 'message_id', 'TEXT');
    this.db.run('CREATE INDEX IF NOT EXISTS idx_calls_message ON llm_calls(message_id)');
    this._migrateToolUsage();
  }

  /**
   * tool_usage (per-session aggregates) was replaced by per-invocation tool_events.
   * Expand old aggregates so history survives even when the source log is gone; sessions
   * whose logs still exist are re-parsed with exact timestamps on the next sync.
   */
  _migrateToolUsage() {
    const exists = this.scalar("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tool_usage'");
    if (!exists) return;
    this.db.run(`WITH RECURSIVE n(i) AS (
        SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < (SELECT COALESCE(MAX(calls), 0) FROM tool_usage)
      )
      INSERT INTO tool_events (session_id, source, kind, name, ts, is_error, dur_ms)
      SELECT t.session_id, t.source, t.kind, t.name, t.last_ts,
        CASE WHEN n.i <= COALESCE(t.errors, 0) THEN 1 ELSE 0 END,
        CASE WHEN COALESCE(t.total_dur_ms, 0) > 0 THEN t.total_dur_ms / t.calls END
      FROM tool_usage t JOIN n ON n.i <= t.calls
      WHERE EXISTS (SELECT 1 FROM sessions s WHERE s.session_id = t.session_id)`);
    this.db.run('DROP TABLE tool_usage');
  }

  _assertReady() {
    if (!this.db) throw new Error('Database not initialized. Call init() first.');
  }

  run(sql, params) {
    this._assertReady();
    this.db.run(sql, params);
  }

  query(sql, params) {
    this._assertReady();
    const stmt = this.db.prepare(sql);
    try {
      if (params) stmt.bind(params);
      const rows = [];
      while (stmt.step()) rows.push(stmt.getAsObject());
      return rows;
    } finally {
      stmt.free();
    }
  }

  /** Visit rows as plain arrays, in column order. Much faster than query() for many rows. */
  each(sql, params, visit) {
    this._assertReady();
    const stmt = this.db.prepare(sql);
    try {
      if (params) stmt.bind(params);
      while (stmt.step()) visit(stmt.get());
    } finally {
      stmt.free();
    }
  }

  queryOne(sql, params) {
    const rows = this.query(sql, params);
    return rows.length ? rows[0] : null;
  }

  /** Run one statement for many parameter sets with a single prepared statement. */
  runMany(sql, paramsList) {
    this._assertReady();
    const stmt = this.db.prepare(sql);
    try {
      for (const params of paramsList) stmt.run(params);
    } finally {
      stmt.free();
    }
  }

  scalar(sql, params) {
    this._assertReady();
    const stmt = this.db.prepare(sql);
    try {
      if (params) stmt.bind(params);
      if (!stmt.step()) return null;
      const row = stmt.get();
      return row.length ? row[0] : null;
    } finally {
      stmt.free();
    }
  }

  getMeta(key) {
    const v = this.scalar('SELECT value FROM meta WHERE key = $k', { $k: key });
    return v == null ? null : String(v);
  }

  setMeta(key, value) {
    this.run('INSERT OR REPLACE INTO meta (key, value) VALUES ($k, $v)', { $k: key, $v: String(value) });
  }

  transaction(fn) {
    this._assertReady();
    if (this._inTransaction) return fn(this);
    this._inTransaction = true;
    this.db.run('BEGIN TRANSACTION;');
    try {
      const result = fn(this);
      this.db.run('COMMIT;');
      return result;
    } catch (err) {
      this.db.run('ROLLBACK;');
      throw err;
    } finally {
      this._inTransaction = false;
    }
  }

  /**
   * Switch between writer and read-only mode. Becoming the writer reloads the latest
   * snapshot first so another window's work is never overwritten.
   */
  setWritable(writable) {
    if (writable === this.writable) return;
    if (writable && this.SQL) this._load();
    this.writable = writable;
  }

  /** Read-only instances: reload when another window has written a newer snapshot. */
  reloadIfChanged() {
    if (this.writable || !this.SQL) return false;
    const sig = this._fileSig();
    if (!sig || sig === this._loadedSig) return false;
    this._load();
    return true;
  }

  persist() {
    this._persist();
  }

  _persist() {
    if (!this.db || !this.writable) return;
    if (this.persistGuard && !this.persistGuard()) {
      // Another window owns the file now; never overwrite its snapshot.
      this.writable = false;
      return;
    }
    const data = Buffer.from(this.db.export());
    // db.export() resets sql.js connection pragmas.
    this.db.exec('PRAGMA foreign_keys = ON;');
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    const tmp = `${this.dbPath}.${process.pid}.tmp`;
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, data, 0, data.length, 0);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    this._replace(tmp);
    this._loadedSig = this._fileSig();
  }

  /** rename() is atomic; retry briefly when Windows reports a transient lock (AV, indexer). */
  _replace(tmp) {
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmp, this.dbPath);
        return;
      } catch (err) {
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(err.code) || attempt >= 5) {
          try { fs.unlinkSync(tmp); } catch { /* ignore */ }
          throw err;
        }
        sleepSync(50 * (attempt + 1));
      }
    }
  }

  close() {
    try {
      this._persist();
    } finally {
      if (this.db) {
        this.db.close();
        this.db = null;
      }
    }
  }
}

module.exports = { Database, DB_FILENAME };
