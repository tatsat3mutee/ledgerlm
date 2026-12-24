/**
 * @fileoverview Read another tool's SQLite database without changing it.
 *
 * OpenCode and Copilot CLI keep their databases in WAL mode, so recent writes sit in a
 * separate `-wal` file. Node's built-in SQLite reads both, without loading the file into
 * memory, and is used when the host has it. Otherwise the file is read into sql.js with the
 * committed WAL pages merged in; that path is limited to MAX_IN_MEMORY. A file that keeps
 * changing while it is read is an error, so the caller can keep what it has.
 */

const fs = require('fs');

const MAX_IN_MEMORY = 256 * 1024 * 1024;

let SQL = null;
/** Give this module the loaded sql.js (it loads asynchronously; reads are synchronous). */
function setSqlJs(sqlJs) { SQL = sqlJs; }

function nativeSqlite() {
  // Loading it prints an ExperimentalWarning on some Node versions; that is not our user's concern.
  const emit = process.emitWarning;
  try {
    process.emitWarning = () => {};
    return require('node:sqlite').DatabaseSync || null;
  } catch { return null; } finally { process.emitWarning = emit; }
}

/** SQLite's WAL checksum over 32-bit words, continuing from [s0, s1]. */
function walChecksum(buf, start, end, bigEndian, sum) {
  let [s0, s1] = sum;
  const read = bigEndian ? (i) => buf.readUInt32BE(i) : (i) => buf.readUInt32LE(i);
  for (let i = start; i < end; i += 8) {
    s0 = (s0 + read(i) + s1) >>> 0;
    s1 = (s1 + read(i + 4) + s0) >>> 0;
  }
  return [s0, s1];
}

function assertFits(bytes) {
  if (bytes > MAX_IN_MEMORY) throw new Error(`the database is too large to read (${Math.round(bytes / 1048576)} MB) without a newer VS Code`);
}

/** Apply every committed WAL frame to a copy of the main file. */
function mergeWal(main, wal) {
  if (wal.length < 32) return main;
  const magic = wal.readUInt32BE(0);
  if (magic !== 0x377f0682 && magic !== 0x377f0683) return main;
  const big = magic === 0x377f0683;
  const pageSize = wal.readUInt32BE(8);
  const salt = wal.subarray(16, 24);
  let sum = walChecksum(wal, 0, 24, big, [0, 0]);
  if (sum[0] !== wal.readUInt32BE(24) || sum[1] !== wal.readUInt32BE(28)) return main;
  const pages = new Map();
  let pending = [];
  let dbPages = 0;
  for (let at = 32; at + 24 + pageSize <= wal.length; at += 24 + pageSize) {
    if (!wal.subarray(at + 8, at + 16).equals(salt)) break; // left over from an earlier WAL
    sum = walChecksum(wal, at, at + 8, big, sum);
    sum = walChecksum(wal, at + 24, at + 24 + pageSize, big, sum);
    if (sum[0] !== wal.readUInt32BE(at + 16) || sum[1] !== wal.readUInt32BE(at + 20)) break; // half-written
    pending.push([wal.readUInt32BE(at), at + 24]);
    const committed = wal.readUInt32BE(at + 4);
    if (committed) {
      for (const [page, offset] of pending) pages.set(page, offset);
      pending = [];
      dbPages = committed;
    }
  }
  if (!dbPages) return main;
  assertFits(dbPages * pageSize);
  const out = Buffer.alloc(dbPages * pageSize);
  main.copy(out, 0, 0, Math.min(main.length, out.length));
  for (const [page, offset] of pages) {
    if (page <= dbPages) wal.copy(out, (page - 1) * pageSize, offset, offset + pageSize);
  }
  return out;
}

const readIfExists = (p) => { try { return fs.readFileSync(p); } catch (err) { if (err.code === 'ENOENT') return Buffer.alloc(0); throw err; } };

const sizeIfExists = (p) => { try { return fs.statSync(p).size; } catch (err) { if (err.code === 'ENOENT') return 0; throw err; } };

/** The file and its WAL from one moment: a checkpoint between the two reads would pair a new file with an old WAL. */
function readStable(file) {
  for (let attempt = 0; attempt < 3; attempt++) {
    assertFits(fs.statSync(file).size + sizeIfExists(file + '-wal'));
    const before = signature(file);
    const main = fs.readFileSync(file);
    const wal = readIfExists(file + '-wal');
    if (signature(file) === before) return { main, wal };
  }
  throw new Error('the database changed while it was being read; it will be read at the next sync');
}

function openInMemory(file) {
  if (!SQL) throw new Error('sql.js is not loaded');
  const { main, wal } = readStable(file);
  const merged = Buffer.from(mergeWal(main, wal));
  if (merged.length > 19) { merged[18] = 1; merged[19] = 1; } // an in-memory copy cannot run in WAL mode
  const db = new SQL.Database(merged);
  return {
    all(sql, params = []) {
      const stmt = db.prepare(sql);
      try {
        stmt.bind(params);
        const rows = [];
        while (stmt.step()) rows.push(stmt.getAsObject());
        return rows;
      } finally { stmt.free(); }
    },
    close: () => db.close(),
  };
}

function openNative(file) {
  const DatabaseSync = nativeSqlite();
  if (!DatabaseSync) return null;
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 1000');
    db.prepare('SELECT count(*) AS n FROM sqlite_master').get();
    return { all: (sql, params = []) => db.prepare(sql).all(...params), close: () => db.close() };
  } catch {
    // On Windows an open handle stops the other tool from replacing or deleting its own file.
    try { if (db) db.close(); } catch { /* never opened */ }
    return null;
  }
}

/** Changes whenever the database or its WAL changes. */
function signature(file) {
  const part = (p) => { try { const s = fs.statSync(p); return `${s.mtimeMs}:${s.size}`; } catch { return '-'; } };
  return part(file) + '|' + part(file + '-wal');
}

/** @returns {{all:(sql:string, params?:Array)=>Object[], close:()=>void}} */
function openSqliteFile(file, { native = true } = {}) {
  return (native && openNative(file)) || openInMemory(file);
}

// One handle per file for the length of a sync, so a session at a time can be read cheaply.
const shared = new Map();
function sharedSqliteFile(file) {
  if (!shared.has(file)) shared.set(file, openSqliteFile(file));
  return shared.get(file);
}
function closeSharedFiles() {
  for (const db of shared.values()) { try { db.close(); } catch { /* already closed */ } }
  shared.clear();
}

/** Column names of a table, or [] when it does not exist. */
const columnsOf = (db, table) => db.all(`PRAGMA table_info(${table})`).map((c) => c.name);

module.exports = { setSqlJs, openSqliteFile, sharedSqliteFile, closeSharedFiles, columnsOf, signature, mergeWal };
