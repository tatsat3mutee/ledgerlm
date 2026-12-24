/**
 * @fileoverview Bundled pricing lookups (Claude Code, Codex CLI). Returns $/Mtok rates
 * for an explicitly listed model id. Unlisted models return null so the caller can flag
 * them as unpriced instead of silently borrowing a related model's price.
 */

const crypto = require('crypto');
const fs = require('fs');
const claudeTable = require('../sources/claudeCode/pricing.json');
const openaiTable = require('../sources/codex/pricing.json');
const log = require('../utils/logger');

let _overrideCache = { path: null, sig: null, data: null };

function normalizeTableOverrides(section) {
  if (!section || typeof section !== 'object') return { models: {}, aliases: {} };
  const models = section.models && typeof section.models === 'object' ? section.models : {};
  const aliases = section.aliases && typeof section.aliases === 'object' ? section.aliases : {};
  return { models, aliases };
}

/**
 * Load optional local pricing overrides from disk (strictly offline — no URLs).
 * Accepted shape:
 *   {
 *     "claude": { "models": { ... }, "aliases": { ... } },
 *     "openai": { "models": { ... }, "aliases": { ... } },
 *     "models": { ... },   // shared custom models applied to both tables
 *     "aliases": { ... }
 *   }
 * Cached by file path + mtime + size; invalid/missing files degrade safely to bundled tables.
 * `claude` and `openai` in the result are the bundled tables with the overrides applied.
 */
function loadPricingOverrides(overridePath) {
  const filePath = typeof overridePath === 'string' ? overridePath.trim() : '';
  if (!filePath) return null;
  let st;
  try {
    st = fs.statSync(filePath);
    if (!st.isFile()) return null;
  } catch {
    return null;
  }
  const sig = `${Math.floor(st.mtimeMs)}:${st.size}`;
  if (_overrideCache.path === filePath && _overrideCache.sig === sig) {
    return _overrideCache.data;
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') throw new Error('override file must contain a JSON object');
    const shared = normalizeTableOverrides(parsed);
    const claude = normalizeTableOverrides(parsed.claude);
    const openai = normalizeTableOverrides(parsed.openai);
    const data = {
      hash: crypto.createHash('sha1').update(raw).digest('hex'),
      claude: mergeTable(claudeTable, {
        models: { ...shared.models, ...claude.models },
        aliases: { ...shared.aliases, ...claude.aliases },
      }),
      openai: mergeTable(openaiTable, {
        models: { ...shared.models, ...openai.models },
        aliases: { ...shared.aliases, ...openai.aliases },
      }),
    };
    _overrideCache = { path: filePath, sig, data };
    return data;
  } catch (err) {
    log.warn('failed to load pricing overrides:', filePath, err.message);
    _overrideCache = { path: filePath, sig, data: null };
    return null;
  }
}

function isValidRate(rec) {
  return rec && typeof rec === 'object' && Number.isFinite(rec.input) && Number.isFinite(rec.output);
}

function mergeTable(base, override) {
  const models = { ...base.models };
  for (const [k, v] of Object.entries(override.models)) {
    const key = String(k).trim().toLowerCase();
    if (!key || !isValidRate(v)) continue;
    // The listed long-prompt rates belong to the listed price, so a new price replaces them too.
    const listed = { ...models[key] };
    delete listed.longContext;
    models[key] = { ...listed, ...v };
  }
  const aliases = { ...(base.aliases || {}) };
  for (const [k, v] of Object.entries(override.aliases)) {
    const key = String(k).trim().toLowerCase();
    const target = typeof v === 'string' ? v.trim().toLowerCase() : '';
    if (key && target) aliases[key] = target;
  }
  return { ...base, models, aliases };
}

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
 * @param {{pricingOverridePath?:string}} [opts]
 * @returns {{input:number, output:number, cacheRead:number, cacheWrite5m:number, cacheWrite1h:number, longContext?:Object, model:string}|null}
 */
function getClaudePricing(modelId, opts = {}) {
  if (!modelId) return null;
  const ov = opts && opts.pricingOverridePath ? loadPricingOverrides(opts.pricingOverridePath) : null;
  const table = ov ? ov.claude : claudeTable;
  const raw = String(modelId).trim().toLowerCase();
  return lookup(table, [raw, normalizeClaudeId(modelId)]);
}

/**
 * @param {string} modelId e.g. "gpt-5.1-codex", "gpt-5-mini", "o4-mini"
 * @param {{pricingOverridePath?:string}} [opts]
 * @returns {{input:number, output:number, cacheRead:number, cacheWrite:number, longContext?:Object, model:string}|null}
 */
function getOpenAIPricing(modelId, opts = {}) {
  if (!modelId) return null;
  const ov = opts && opts.pricingOverridePath ? loadPricingOverrides(opts.pricingOverridePath) : null;
  const table = ov ? ov.openai : openaiTable;
  const raw = String(modelId).trim().toLowerCase();
  const id = raw.replace(/^.*\//, '');
  return lookup(table, [raw, id, id.replace(/-\d{4}-\d{2}-\d{2}$/, '')]);
}

/**
 * Price of a model whose provider is not known from the tool, as in OpenCode. The shared
 * `models` block of a price file puts a model in both tables, but only its own provider's
 * table also lists its cache prices, so that one decides.
 * @param {string} modelId
 * @param {{pricingOverridePath?:string}} [opts]
 */
function getModelPricing(modelId, opts = {}) {
  const claude = getClaudePricing(modelId, opts);
  const isOpenAI = claude && !claudeTable.models[claude.model] && openaiTable.models[claude.model];
  if (claude && !isOpenAI) return claude;
  return getOpenAIPricing(modelId, opts) || claude;
}

/** Pricing provenance for docs/diagnostics. */
const PRICING_META = { claude: claudeTable._meta, openai: openaiTable._meta };

/**
 * Stable fingerprint of everything that affects estimated costs. When it changes,
 * stored costs are recalculated from stored token counts.
 */
function pricingSignature({ cacheWriteTtl, pricingOverridePath } = {}) {
  const ov = pricingOverridePath ? loadPricingOverrides(pricingOverridePath) : null;
  return crypto.createHash('sha1')
    .update(JSON.stringify(claudeTable))
    .update(JSON.stringify(openaiTable))
    .update(cacheWriteTtl === '1h' ? '1h' : '5m')
    .update(ov ? ov.hash : '')
    .digest('hex');
}

module.exports = { getClaudePricing, getOpenAIPricing, getModelPricing, normalizeClaudeId, loadPricingOverrides, pricingSignature, PRICING_META };
