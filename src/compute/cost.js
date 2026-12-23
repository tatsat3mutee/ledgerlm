/**
 * @fileoverview Source-agnostic per-call cost computation.
 *
 * A normalized call is { inputFresh, cacheRead, cacheWrite, output } (token counts).
 * A pricing record is { input, output, cacheRead?, cacheWrite?, cacheWrite5m?,
 * cacheWrite1h?, longContext? } in USD per 1M tokens. When cache rates are omitted they
 * default to Anthropic's standard multipliers (read = 0.1x input, write = 1.25x input
 * for 5m / 2x for 1h). `longContext` overrides rates when the request's prompt
 * (fresh + cache read + cache write) exceeds its `threshold`.
 */

/**
 * @param {{inputFresh:number, cacheRead:number, cacheWrite:number, output:number}} call
 * @param {{input:number, output:number, cacheRead?:number, cacheWrite?:number, cacheWrite5m?:number, cacheWrite1h?:number, longContext?:Object}} pricing
 * @param {{cacheWriteTtl?:'5m'|'1h'}} [opts]
 * @returns {number} cost in USD
 */
function computeCallCost(call, pricing, opts = {}) {
  if (!pricing) return 0;
  const prompt = (call.inputFresh || 0) + (call.cacheRead || 0) + (call.cacheWrite || 0);
  const lc = pricing.longContext;
  const rates = lc && prompt > lc.threshold ? { ...pricing, ...lc } : pricing;

  const inputRate = rates.input || 0;
  const outputRate = rates.output || 0;
  const readRate = rates.cacheRead != null ? rates.cacheRead : inputRate * 0.1;
  const oneHour = opts.cacheWriteTtl === '1h';
  const tieredWrite = oneHour ? rates.cacheWrite1h : rates.cacheWrite5m;
  const writeRate = tieredWrite != null ? tieredWrite
    : rates.cacheWrite != null ? rates.cacheWrite
    : inputRate * (oneHour ? 2 : 1.25);

  // When the log says how long each cache write lasts, that beats the setting.
  const write = call.cacheWrite || 0;
  let writeCost = write * writeRate;
  if (call.cacheWrite1h != null) {
    const long = Math.min(write, call.cacheWrite1h);
    const rate = (tier, factor) => (rates[tier] != null ? rates[tier] : rates.cacheWrite != null ? rates.cacheWrite : inputRate * factor);
    writeCost = long * rate('cacheWrite1h', 2) + (write - long) * rate('cacheWrite5m', 1.25);
  }

  const cost =
    (call.inputFresh || 0) * inputRate +
    (call.cacheRead || 0) * readRate +
    writeCost +
    (call.output || 0) * outputRate;

  return (cost / 1e6) * (call.fast && pricing.fastMultiplier ? pricing.fastMultiplier : 1);
}

module.exports = { computeCallCost };
