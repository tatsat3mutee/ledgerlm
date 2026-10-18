/**
 * @fileoverview Bundled pricing lookups (Claude Code, Codex CLI). Returns $/Mtok rates
 * for an explicitly listed model id. Unlisted models return null so the caller can flag
 * them as unpriced instead of silently borrowing a related model's price.
 */

const crypto = require('crypto');
const claudeTable = require('../sources/claudeCode/pricing.json');
const openaiTable = require('../sources/codex/pricing.json');

function lookup(table, candidates) {
  for (const id of candidates) {
    if (!id) continue;
    const target = table.models[id] ? id : (table.aliases && table.aliases[id]);
    if (target && table.models[target]) return { ...table.models[target], model: target };
  }
  return null;
}

/** Normalize the many spellings of a Claude model id to the table's canonical form. */
function normalizeClaudeId(modelId) {
  let id = String(modelId).trim().toLowerCase();
  id = id.replace(/\[[^\]]*\]$/, '');                         // claude-sonnet-4-6[1m]
  id = id.replace(/^.*\//, '');                               // anthropic/claude-...
  id = id.replace(/^(?:[a-z]{2,4}\.)?anthropic\./, '');       // us.anthropic.claude-... (Bedrock)
  id = id.replace(/-v\d+(?::\d+)?$/, '');                     // ...-v1:0 (Bedrock)
  id = id.replace(/@\d{8}$/, '');                             // ...@20250514 (Vertex)
  id = id.replace(/-\d{8}$/, '');                             // ...-20250514
  id = id.replace(/-latest$/, '');
  return id.replace(/\./g, '-');                              // claude-opus-4.8 -> claude-opus-4-8
}

/**
 * @param {string} modelId e.g. "claude-opus-4-8", "claude-haiku-4-5-20251001"
 * @returns {{input:number, output:number, cacheRead:number, cacheWrite5m:number, cacheWrite1h:number, longContext?:Object, model:string}|null}
 */
function getClaudePricing(modelId) {
  if (!modelId) return null;
  return lookup(claudeTable, [normalizeClaudeId(modelId)]);
}

/**
 * @param {string} modelId e.g. "gpt-5.1-codex", "gpt-5-mini", "o4-mini"
 * @returns {{input:number, output:number, cacheRead:number, cacheWrite:number, longContext?:Object, model:string}|null}
 */
function getOpenAIPricing(modelId) {
  if (!modelId) return null;
  const id = String(modelId).trim().toLowerCase().replace(/^.*\//, '');
  return lookup(openaiTable, [id, id.replace(/-\d{4}-\d{2}-\d{2}$/, '')]);
}

/** Pricing provenance for docs/diagnostics. */
const PRICING_META = { claude: claudeTable._meta, openai: openaiTable._meta };

/**
 * Stable fingerprint of everything that affects estimated costs. When it changes,
 * stored costs are recalculated from stored token counts.
 */
function pricingSignature({ cacheWriteTtl } = {}) {
  return crypto.createHash('sha1')
    .update(JSON.stringify(claudeTable))
    .update(JSON.stringify(openaiTable))
    .update(cacheWriteTtl === '1h' ? '1h' : '5m')
    .digest('hex');
}

module.exports = { getClaudePricing, getOpenAIPricing, normalizeClaudeId, pricingSignature, PRICING_META };
