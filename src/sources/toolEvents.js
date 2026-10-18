/**
 * @fileoverview Helpers for per-invocation tool/agent/skill/hook events emitted by parsers.
 * An event is { kind, name, ts, isError, durMs } (ts in unix seconds, durMs or null).
 */

/** Roll events up per kind+name (used for parser summaries and tests). */
function aggregateToolEvents(events) {
  const usage = new Map();
  for (const e of events) {
    const key = e.kind + ':' + e.name;
    let u = usage.get(key);
    if (!u) { u = { kind: e.kind, name: e.name, calls: 0, errors: 0, totalDurMs: 0, timedCalls: 0, lastTs: null }; usage.set(key, u); }
    u.calls += 1;
    if (e.isError) u.errors += 1;
    if (typeof e.durMs === 'number') { u.totalDurMs += e.durMs; u.timedCalls += 1; }
    if (e.ts != null && (u.lastTs == null || e.ts > u.lastTs)) u.lastTs = e.ts;
  }
  return [...usage.values()];
}

module.exports = { aggregateToolEvents };
