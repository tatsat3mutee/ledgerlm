/**
 * @fileoverview OpenCode's SQLite store (`opencode.db`, used since OpenCode 1.2).
 *
 *   session          id, parent_id, directory, title, time_updated
 *   message          id, session_id, data = { role, modelID, cost, tokens, time }
 *   session_v2       OpenCode 2.x sessions
 *   session_message  OpenCode 2.x messages: type, data = { model:{id}, cost, tokens }
 *
 * An upgraded database keeps its old tables, and some messages exist in both generations,
 * so messages are read from both and counted once by id.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { sharedSqliteFile, columnsOf } = require('../../utils/sqliteFile');

const SESSION_TABLES = ['session_v2', 'session'];
const MESSAGE_TABLES = ['message', 'session_message'];

/** Every opencode database in the data folder (release channels each have their own). */
function databaseFiles(dataDir) {
  if (!dataDir) return [];
  try {
    return fs.readdirSync(dataDir).filter((f) => /^opencode(-[\w.-]+)?\.db$/.test(f)).map((f) => path.join(dataDir, f));
  } catch { return []; }
}

const toSec = (ms) => (typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? Math.floor(ms > 1e12 ? ms / 1000 : ms) : null);

/** A number that changes when a message is added or removed, or the session is renamed or moved. */
const fingerprint = (...parts) => crypto.createHash('sha1').update(JSON.stringify(parts)).digest().readUIntBE(0, 6);

function discoverDatabase(file) {
  const db = sharedSqliteFile(file);
  const sessions = new Map();
  for (const table of SESSION_TABLES) {
    const cols = columnsOf(db, table);
    if (!cols.includes('id')) continue;
    const pick = (c) => (cols.includes(c) ? c : `NULL AS ${c}`);
    for (const s of db.all(`SELECT id, ${pick('parent_id')}, ${pick('directory')}, ${pick('title')} FROM ${table}`)) {
      if (!sessions.has(s.id)) sessions.set(s.id, s);
    }
  }
  const state = new Map(); // session id -> newest change and message count
  for (const table of MESSAGE_TABLES) {
    if (!columnsOf(db, table).includes('data')) continue;
    for (const r of db.all(`SELECT session_id, MAX(time_updated) AS newest, COUNT(*) AS n FROM ${table} GROUP BY session_id`)) {
      const s = state.get(r.session_id) || { newest: 0, n: 0 };
      state.set(r.session_id, { newest: Math.max(s.newest, Number(r.newest) || 0), n: s.n + Number(r.n) });
    }
  }
  const out = [];
  for (const [id, { newest, n }] of state) {
    const s = sessions.get(id) || {};
    out.push({
      source: 'opencode',
      sessionId: 'oc:' + id,
      sourcePath: file,
      logKey: `${file}#${id}`, // many sessions share one file
      subFiles: [],
      signature: { mtime: newest, size: fingerprint(n, s.title, s.directory) },
      workspace: s.directory || null,
      _info: { title: s.title ? String(s.title).slice(0, 200) : null, parentID: s.parent_id || null, dbSession: id },
    });
  }
  return out;
}

/** Messages of one session, in the shape of OpenCode's older JSON files. */
function readMessages(file, sessionId) {
  const db = sharedSqliteFile(file);
  const byId = new Map();
  for (const table of MESSAGE_TABLES) {
    const cols = columnsOf(db, table);
    if (!cols.includes('data')) continue;
    const type = cols.includes('type') ? 'type' : 'NULL AS type';
    for (const row of db.all(`SELECT id, ${type}, time_created, data FROM ${table} WHERE session_id = ?`, [sessionId])) {
      if (byId.has(row.id)) continue;
      let msg;
      try { msg = JSON.parse(typeof row.data === 'string' ? row.data : Buffer.from(row.data).toString('utf-8')); } catch { continue; }
      if (!msg || typeof msg !== 'object') continue;
      if (row.type) {
        // A compaction is a paid request too, although it is not a reply.
        if (row.type !== 'assistant' && row.type !== 'compaction') continue;
        msg = { role: 'assistant', modelID: msg.model && msg.model.id, cost: msg.cost, tokens: msg.tokens, time: msg.time };
      }
      byId.set(row.id, { ...msg, id: row.id, time: msg.time || { created: Number(row.time_created) } });
    }
  }
  return [...byId.values()];
}

module.exports = { databaseFiles, discoverDatabase, readMessages, toSec };
