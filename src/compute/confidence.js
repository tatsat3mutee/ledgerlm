/**
 * @fileoverview One rule for how trustworthy an aggregated cost is, shared by sync
 * (lifetime session rows) and queries (window-aware aggregates).
 *
 * Each call has a cost_status:
 *   billed   - metered cost (Copilot AI credits)
 *   estimate - API list-price estimate (bundled tables, or recorded by OpenCode)
 *   unpriced - tokens only, no reliable cost (unknown model, missing credit data, $0 recorded)
 */

/**
 * @param {{billedCalls?:number, estimateCalls?:number, unpricedCalls?:number}} counts
 * @returns {'billed'|'estimate'|'partial'|'none'}
 */
function costConfidence({ billedCalls = 0, estimateCalls = 0, unpricedCalls = 0 } = {}) {
  if (billedCalls + estimateCalls === 0) return 'none';
  if (unpricedCalls > 0) return 'partial';
  if (estimateCalls > 0) return 'estimate';
  return 'billed';
}

/** SQL equivalent of costConfidence() over llm_calls rows aliased as `c`. */
const CONFIDENCE_SQL = `CASE
  WHEN COALESCE(SUM(c.cost_status IN ('billed','estimate')),0) = 0 THEN 'none'
  WHEN SUM(c.cost_status = 'unpriced') > 0 THEN 'partial'
  WHEN SUM(c.cost_status = 'estimate') > 0 THEN 'estimate'
  ELSE 'billed' END`;

module.exports = { costConfidence, CONFIDENCE_SQL };
