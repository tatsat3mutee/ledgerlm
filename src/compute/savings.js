/**
 * @fileoverview Where tokens are being wasted, in dollars, and what to change.
 *
 * Each figure compares what a call cost with what the same call would have cost without the
 * waste, using the same price tables. The result is scaled to the cost recorded for the call,
 * so savings can never exceed spend. Rules never claim the same tokens twice:
 *   light    short jobs on a top-price model, re-priced on a mid-price one (whole call)
 *   resend   the warm prompt cache was lost, so history was paid for again at full price
 *   context  history beyond CONTEXT_LIMIT that is carried along on every call
 *   files    instruction files beyond FILE_LIMIT, on calls below CONTEXT_LIMIT
 * Calls with no reliable price are skipped rather than guessed.
 */

const fs = require('fs');
const path = require('path');
const { windowConds } = require('../db/queries');
const { computeCallCost } = require('./cost');
const { getClaudePricing, getOpenAIPricing } = require('./pricing');
const { projectName } = require('./clients');

const CONTEXT_LIMIT = 100000;   // tokens of history before a fresh session pays off
const FILE_LIMIT = 1500;        // tokens an instruction file may use before it is worth trimming
const IDLE_SECONDS = 300;       // prompt caches last at least 5 minutes
const LIGHT_CALLS = 5;
const LIGHT_OUTPUT = 1500;
const TOP_PRICE = 4;            // USD per 1M input tokens
const CHARS_PER_TOKEN = 4;
const MAX_FILE_BYTES = 1024 * 1024;

/** Files each tool adds to every request, relative to the project folder. */
const INSTRUCTION_FILES = {
  claudeCode: ['CLAUDE.md', '.claude/CLAUDE.md'],
  copilot: ['.github/copilot-instructions.md'],
  codex: ['AGENTS.md'],
  opencode: ['AGENTS.md'],
};

const pricingFor = (model) => getClaudePricing(model) || getOpenAIPricing(model);
const lighterModel = (model) => (getClaudePricing(model) ? 'claude-sonnet-5-6' : 'gpt-6.2-sol');
const promptOf = (c) => c.inputFresh + c.cacheRead + c.cacheWrite;

/** Size, largest sections, and repeated lines of one instruction file; null if unreadable. */
function readInstructionFile(file) {
  let text;
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
    text = fs.readFileSync(file, 'utf-8');
  } catch { return null; }
  const tokens = (s) => Math.round(s.length / CHARS_PER_TOKEN);
  const sections = [];
  const seen = new Map();
  let inCode = false;
  let current = { title: 'Top of file', line: 1, text: '' };
  text.split(/\r?\n/).forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) inCode = !inCode;
    const heading = !inCode && /^#{1,6}\s+(.+)/.exec(line);
    if (heading) {
      sections.push(current);
      current = { title: heading[1].trim().slice(0, 80), line: i + 1, text: '' };
    }
    current.text += line + '\n';
    const key = line.trim().toLowerCase().replace(/^[-*]\s+/, '');
    if (key.length >= 30) seen.set(key, (seen.get(key) || 0) + 1);
  });
  sections.push(current);
  return {
    tokens: tokens(text),
    repeatedLines: [...seen.values()].reduce((a, n) => a + n - 1, 0),
    sections: sections.map((s) => ({ title: s.title, line: s.line, tokens: tokens(s.text) }))
      .filter((s) => s.tokens > 0).sort((a, b) => b.tokens - a.tokens).slice(0, 3),
  };
}

function loadCalls(db, opts) {
  const { conds, params } = windowConds('c', opts);
  conds.push("c.cost_status <> 'unpriced'", 'c.cost_usd > 0');
  if (opts.includeEstimates === false) conds.push("c.cost_status = 'billed'");
  // LAG runs before the window filter, so the first call in the window still sees the one before it.
  return db.query(`
    SELECT c.*, s.title, s.workspace, s.total_calls AS session_calls, s.output_tokens AS session_output
    FROM (SELECT x.*,
        LAG(x.ts) OVER w AS prev_ts, LAG(x.model) OVER w AS prev_model, LAG(x.cache_read_tokens) OVER w AS prev_read,
        LAG(x.input_tokens + x.cache_read_tokens + x.cache_write_tokens) OVER w AS prev_prompt
      FROM llm_calls x WINDOW w AS (PARTITION BY x.session_id, x.is_subagent ORDER BY x.call_id)) c
    JOIN sessions s ON s.session_id = c.session_id
    WHERE ${conds.join(' AND ')}
  `, Object.keys(params).length ? params : undefined);
}

/** Why the previous prompt was paid for again on this call, or null if it was not (or nobody can act on it). */
function resendCause(row, call) {
  if (row.is_subagent || row.source === 'codex' || !row.prev_read || !row.prev_prompt) return null;
  const prompt = promptOf(call);
  if (prompt <= 2000 || call.cacheRead >= 0.5 * row.prev_prompt) return null;
  if (prompt < 0.5 * row.prev_prompt) return null; // compacted or cleared: re-sending was the point
  if (row.model !== row.prev_model) return 'model_switch';
  if (['system_prompt_change', 'tools_changed'].includes(row.cache_break_cause)) return 'setup_change';
  if (row.ts && row.prev_ts && row.ts - row.prev_ts >= IDLE_SECONDS) return 'idle';
  return null;
}

/** The call as it would have looked with the previous prompt still in the cache. */
function asCached(call, prevPrompt) {
  let move = Math.min(prevPrompt - call.cacheRead, call.cacheWrite + call.inputFresh);
  const next = { ...call, cacheRead: call.cacheRead + move };
  const fromWrite = Math.min(move, call.cacheWrite);
  next.cacheWrite -= fromWrite;
  next.inputFresh -= move - fromWrite;
  return next;
}

const without = (call, tokens) => ({ ...call, cacheRead: call.cacheRead - Math.min(tokens, call.cacheRead) });

/**
 * @param {{source?:string, fromTs?:number, toTs?:number, includeEstimates?:boolean, cacheWriteTtl?:string}} opts
 * @returns {{spend:number, total:number, findings:Array, files:Array}}
 */
function getSavings(db, opts = {}) {
  const findings = new Map();
  const files = new Map();
  let spend = 0;

  const record = (id, row, usd, tokens) => {
    if (!(usd > 0)) return;
    if (!findings.has(id)) findings.set(id, { id, usd: 0, calls: 0, tokens: 0, sessions: new Map() });
    const f = findings.get(id);
    f.usd += usd; f.calls++; f.tokens += tokens;
    const s = f.sessions.get(row.session_id) || { sessionId: row.session_id, title: row.title, project: projectName(row.workspace), usd: 0 };
    s.usd += usd;
    f.sessions.set(row.session_id, s);
  };
  const filesFor = (row) => {
    if (!row.workspace || !path.isAbsolute(row.workspace)) return [];
    return (INSTRUCTION_FILES[row.source] || []).map((name) => {
      const full = path.join(row.workspace, name);
      if (!files.has(full)) {
        const info = readInstructionFile(full);
        files.set(full, info && { path: full, name, project: projectName(row.workspace), ...info, calls: 0, cost: 0, saving: 0 });
      }
      return files.get(full);
    }).filter(Boolean);
  };

  for (const row of loadCalls(db, opts)) {
    spend += row.cost_usd;
    const pricing = pricingFor(row.model);
    if (!pricing) continue;
    const call = { inputFresh: row.input_tokens, cacheRead: row.cache_read_tokens, cacheWrite: row.cache_write_tokens, output: row.output_tokens };
    const list = (c, p = pricing) => computeCallCost(c, p, { cacheWriteTtl: opts.cacheWriteTtl });
    const base = list(call);
    if (!(base > 0)) continue;
    const saved = (alternative) => Math.max(0, base - alternative) * (row.cost_usd / base);

    if (row.session_calls <= LIGHT_CALLS && row.session_output <= LIGHT_OUTPUT && pricing.input >= TOP_PRICE) {
      record('light', row, saved(list(call, pricingFor(lighterModel(row.model)))), promptOf(call) + call.output);
      continue;
    }
    if (row.is_subagent) continue;

    const cause = resendCause(row, call);
    if (cause) {
      const warm = asCached(call, row.prev_prompt);
      record(cause, row, saved(list(warm)), warm.cacheRead - call.cacheRead);
      continue;
    }
    const over = promptOf(call) - CONTEXT_LIMIT;
    if (over > 0) record('context', row, saved(list(without(call, over))), Math.min(over, call.cacheRead));
    let removed = 0;
    for (const f of filesFor(row)) {
      f.calls++;
      f.cost += saved(list(without(call, f.tokens)));
      const extra = f.tokens - FILE_LIMIT;
      if (over > 0 || extra <= 0) continue;
      const before = list(without(call, removed));
      removed += extra;
      f.saving += Math.max(0, before - list(without(call, removed))) * (row.cost_usd / base);
    }
  }

  const list = [...findings.values()].map((f) => ({
    ...f, sessionCount: f.sessions.size,
    sessions: [...f.sessions.values()].sort((a, b) => b.usd - a.usd).slice(0, 3),
  }));
  const fileList = [...files.values()].filter(Boolean).sort((a, b) => b.cost - a.cost);
  const fileSaving = fileList.reduce((a, f) => a + f.saving, 0);
  if (fileSaving > 0) {
    const heavy = fileList.filter((f) => f.saving > 0);
    list.push({ id: 'files', usd: fileSaving, calls: heavy.reduce((a, f) => a + f.calls, 0), tokens: 0, sessionCount: 0, sessions: [], fileCount: heavy.length });
  }
  list.sort((a, b) => b.usd - a.usd);
  return { spend, total: list.reduce((a, f) => a + f.usd, 0), findings: list, files: fileList, limits: { context: CONTEXT_LIMIT, file: FILE_LIMIT } };
}

/** Paste into a long session to carry the work into a fresh, cheaper one. */
const HANDOFF_PROMPT = `Write a handoff note so I can continue this work in a new session. Keep it under 400 words and use these headings:
1. Goal: what we are trying to do.
2. Done: what is finished, with file paths.
3. Decisions: what we chose, and why.
4. Didn't work: what we tried that failed, so it isn't repeated.
5. Next step: the exact next thing to do.
Leave out anything a new session can find by reading the code. Don't change any files.`;

module.exports = { getSavings, readInstructionFile, HANDOFF_PROMPT, CONTEXT_LIMIT, FILE_LIMIT };
