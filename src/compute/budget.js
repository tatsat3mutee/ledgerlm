/**
 * @fileoverview Budget tracking. Sums today's and this week's combined spend
 * (Copilot billed credits + API-equivalent estimates) and fires a one-shot alert per
 * period. When `showEstimatedCost` is off, estimates are excluded everywhere (dashboard,
 * status bar, and budgets) so only billed spend counts.
 */

const { dayKey, weekKey } = require('../shared/formatters');

function startOfDay(d = new Date()) {
  const s = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
  return Math.floor(s.getTime() / 1000);
}

function startOfWeek(d = new Date()) {
  const day = (d.getDay() + 6) % 7; // Monday = 0
  const s = new Date(d.getFullYear(), d.getMonth(), d.getDate() - day, 0, 0, 0, 0);
  return Math.floor(s.getTime() / 1000);
}

const includesEstimates = (config = {}) => config.showEstimatedCost !== false;

/** Sum cost + tokens over calls with ts >= fromTs. */
function rangeTotals(db, fromTs, { includeEstimates = true } = {}) {
  const row = db.queryOne(`
    SELECT COALESCE(SUM(CASE WHEN $est = 1 OR cost_status <> 'estimate' THEN cost_usd ELSE 0 END),0) AS usd,
           COALESCE(SUM(input_tokens + cache_read_tokens + cache_write_tokens + output_tokens),0) AS tokens,
           COALESCE(SUM(cost_status = 'estimate'),0) AS estimate_calls,
           COALESCE(SUM(cost_status = 'unpriced'),0) AS unpriced_calls
    FROM llm_calls WHERE ts IS NOT NULL AND ts >= $from
  `, { $from: fromTs, $est: includeEstimates ? 1 : 0 });
  return {
    usd: row.usd || 0,
    tokens: row.tokens || 0,
    hasEstimates: includeEstimates && row.estimate_calls > 0,
    excludedEstimates: !includeEstimates && row.estimate_calls > 0,
    hasUnpriced: row.unpriced_calls > 0,
  };
}

/** Snapshot for the dashboard / status bar. */
function getBudgetStatus(db, config = {}, now = new Date()) {
  const opts = { includeEstimates: includesEstimates(config) };
  const day = rangeTotals(db, startOfDay(now), opts);
  const week = rangeTotals(db, startOfWeek(now), opts);
  return {
    includeEstimates: opts.includeEstimates,
    day: { ...day, limit: config['budget.dailyUSD'] || 0 },
    week: { ...week, limit: config['budget.weeklyUSD'] || 0 },
  };
}

/**
 * Return alerts to fire (and record them so each period notifies once).
 * @returns {Array<{period:string, limit:number, spent:number}>}
 */
function checkBudgets(db, config = {}, now = new Date()) {
  const alerts = [];
  const nowSec = Math.floor(now.getTime() / 1000);
  const checks = [
    { kind: 'day', limit: config['budget.dailyUSD'] || 0, from: startOfDay(now), key: `day:${dayKey(nowSec)}:usd` },
    { kind: 'week', limit: config['budget.weeklyUSD'] || 0, from: startOfWeek(now), key: `week:${weekKey(nowSec)}:usd` },
  ];

  for (const c of checks) {
    if (!c.limit || c.limit <= 0) continue;
    const { usd } = rangeTotals(db, c.from, { includeEstimates: includesEstimates(config) });
    if (usd < c.limit) continue;
    const already = db.queryOne('SELECT 1 FROM budget_alerts WHERE period_key = $k', { $k: c.key });
    if (already) continue;
    db.run('INSERT OR REPLACE INTO budget_alerts (period_key, notified_at) VALUES ($k, $t)', {
      $k: c.key, $t: nowSec,
    });
    alerts.push({ period: c.kind, limit: c.limit, spent: usd });
  }
  return alerts;
}

module.exports = { getBudgetStatus, checkBudgets, rangeTotals, startOfDay, startOfWeek };
