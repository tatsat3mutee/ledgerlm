/**
 * @fileoverview Single-writer lock for the shared database file.
 *
 * Every VS Code window runs its own extension host with its own in-memory sql.js copy.
 * If several windows wrote snapshots they would silently overwrite each other, so only
 * the window holding this lock syncs and persists; the others open the file read-only
 * and reload when it changes. A lock left by a crashed window is reclaimed when its
 * process no longer exists (same host) or its heartbeat is older than `staleMs`.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

class WriterLock {
  /**
   * @param {string} storageDir
   * @param {{staleMs?:number, heartbeatMs?:number, onLost?:() => void}} [opts]
   */
  constructor(storageDir, opts = {}) {
    this.lockPath = path.join(storageDir, 'ai-cost.db.lock');
    this.staleMs = opts.staleMs || 2 * 60 * 1000;
    this.heartbeatMs = opts.heartbeatMs || 30 * 1000;
    this.onLost = opts.onLost || null;
    // Also used in a file name (stale-lock rename), so it must be filename-safe on Windows.
    this.token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    this.held = false;
    this._timer = null;
  }

  _read() {
    try {
      const st = fs.statSync(this.lockPath);
      const info = JSON.parse(fs.readFileSync(this.lockPath, 'utf-8'));
      return { info, mtimeMs: st.mtimeMs };
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      return { info: {}, mtimeMs: 0 }; // unreadable/partial -> judged by age
    }
  }

  _isStale(entry) {
    const { info, mtimeMs } = entry;
    // A live writer refreshes the heartbeat every heartbeatMs, so an old heartbeat means the
    // writer is gone even if its PID has since been reused by another process.
    if (Date.now() - mtimeMs > this.staleMs) return true;
    if (info.host === os.hostname() && Number.isInteger(info.pid)) return !pidAlive(info.pid);
    return false;
  }

  /** @returns {boolean} true when this window is (now) the writer */
  tryAcquire() {
    if (this.held) return this.verify();
    fs.mkdirSync(path.dirname(this.lockPath), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.writeFileSync(this.lockPath, JSON.stringify({ pid: process.pid, host: os.hostname(), token: this.token, ts: Date.now() }), { flag: 'wx' });
        this.held = true;
        this._startHeartbeat();
        return true;
      } catch (err) {
        if (err.code !== 'EEXIST') return false;
        const entry = this._read();
        if (entry && entry.info.token === this.token) { this.held = true; this._startHeartbeat(); return true; }
        if (entry && !this._isStale(entry)) return false;
        // Move the stale lock aside atomically; if another window got there first, rename fails.
        const aside = `${this.lockPath}.stale-${this.token}`;
        try { fs.renameSync(this.lockPath, aside); } catch { continue; }
        try { fs.unlinkSync(aside); } catch { /* ignore */ }
      }
    }
    return false;
  }

  /** Confirm the lock file still carries our token (it may have been reclaimed). */
  verify() {
    if (!this.held) return false;
    const entry = this._read();
    if (entry && entry.info.token === this.token) return true;
    this._lose();
    return false;
  }

  _lose() {
    this.held = false;
    this._stopHeartbeat();
    if (this.onLost) this.onLost();
  }

  _startHeartbeat() {
    this._stopHeartbeat();
    this._timer = setInterval(() => {
      if (!this.verify()) return;
      const now = new Date();
      try { fs.utimesSync(this.lockPath, now, now); } catch { /* ignore */ }
    }, this.heartbeatMs);
    if (this._timer.unref) this._timer.unref();
  }

  _stopHeartbeat() {
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
  }

  release() {
    this._stopHeartbeat();
    if (!this.held) return;
    this.held = false;
    const entry = this._read();
    if (entry && entry.info.token === this.token) {
      try { fs.unlinkSync(this.lockPath); } catch { /* ignore */ }
    }
  }
}

module.exports = { WriterLock, pidAlive };
