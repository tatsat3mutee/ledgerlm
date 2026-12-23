/**
 * @fileoverview Claude Code source: discover session transcripts and parse usage.
 *
 * Layout:
 *   ~/.claude/projects/<encoded-cwd>/<session-uuid>.jsonl          (main transcript)
 *   ~/.claude/projects/<encoded-cwd>/<session-uuid>/subagents/agent-*.jsonl  (sub-agents)
 *
 * Each assistant line carries message.usage:
 *   input_tokens (fresh, EXCLUDES cache), cache_read_input_tokens,
 *   cache_creation_input_tokens, output_tokens. Plus message.model, timestamp, cwd.
 */

const fs = require('fs');
const path = require('path');
const { getClaudeProjectsDir } = require('./paths');
const { aggregateToolEvents } = require('../toolEvents');

const SOURCE = 'claudeCode';

/**
 * Discover Claude Code sessions. One descriptor per <uuid>.jsonl, with any
 * sub-agent files attached so they sync together.
 * @param {string} [override] ledgerLM.claudeCodeHome
 */
function discover(override) {
  const projectsDir = getClaudeProjectsDir(override);
  if (!projectsDir) return [];

  const out = [];
  let projects;
  try {
    projects = fs.readdirSync(projectsDir, { withFileTypes: true }).filter(d => d.isDirectory());
  } catch {
    return out;
  }

  for (const proj of projects) {
    const projDir = path.join(projectsDir, proj.name);
    let entries;
    try { entries = fs.readdirSync(projDir, { withFileTypes: true }); } catch { continue; }

    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith('.jsonl')) continue;
      const uuid = e.name.slice(0, -'.jsonl'.length);
      const mainPath = path.join(projDir, e.name);
      const subDir = path.join(projDir, uuid, 'subagents');
      const subFiles = [];
      try {
        if (fs.existsSync(subDir)) {
          for (const s of fs.readdirSync(subDir)) {
            if (s.endsWith('.jsonl')) subFiles.push(path.join(subDir, s));
          }
        }
      } catch { /* ignore */ }

      out.push({
        source: SOURCE,
        sessionId: 'cc:' + uuid,
        sourcePath: mainPath,
        subFiles,
        projectDirName: proj.name,
      });
    }
  }
  return out;
}

/**
 * Parse a Claude Code session (main file + sub-agent files) into normalized calls.
 * Each call carries a `stream` key (main conversation, a sidechain, or a sub-agent file)
 * so cache behaviour is analyzed per conversation rather than across unrelated ones.
 * @param {string} mainPath
 * @param {string[]} [subFiles]
 * @returns {{title:string|null, workspace:string|null, calls:Array, models:string[], firstTs:number|null, lastTs:number|null, toolEvents:Array, toolUsage:Array}}
 */
function parse(mainPath, subFiles = []) {
  const result = { title: null, workspace: null, calls: [], models: [], firstTs: null, lastTs: null, toolEvents: [], toolUsage: [] };
  const models = new Set();
  const seen = new Map(); // dedupe assistant messages by message.id -> call object
  const toolUses = new Map(); // tool_use id -> event (to attach tool_result errors)

  parseFile(mainPath, false, result, models, seen, toolUses);
  for (const sf of subFiles) parseFile(sf, true, result, models, seen, toolUses);

  result.models = [...models];
  result.toolUsage = aggregateToolEvents(result.toolEvents);
  return result;
}

function parseFile(filePath, isSubagentFile, result, models, seen, toolUses) {
  let content;
  try { content = fs.readFileSync(filePath, 'utf-8'); } catch { return; }
  const fileStream = isSubagentFile ? 'sub:' + path.basename(filePath) : null;

  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }

    if (!result.workspace && ev.cwd) result.workspace = ev.cwd;

    if (ev.type === 'user' && ev.message) recordToolResults(ev.message.content, toolUses);

    // Title: first user prompt, else a summary line.
    if (!result.title) {
      if (ev.type === 'user') {
        const t = extractUserText(ev.message && ev.message.content);
        if (t) result.title = t;
      } else if (ev.type === 'summary' && ev.summary) {
        result.title = String(ev.summary).slice(0, 200);
      }
    }

    if (ev.type !== 'assistant' || !ev.message || !ev.message.usage) continue;
    const msg = ev.message;
    const id = msg.id || ev.uuid;
    const parsedTs = ev.timestamp ? Math.floor(Date.parse(ev.timestamp) / 1000) : null;
    const tsSec = Number.isFinite(parsedTs) ? parsedTs : null;
    const prevCall = id ? seen.get(id) : null;
    const repeated = !!prevCall;

    // One response is split across several lines sharing message.id, each carrying some
    // content blocks: record tool_use from every line, and merge usage so streaming
    // chunks carrying final output_tokens are not lost.
    recordToolUse(msg.content, tsSec, result.toolEvents, toolUses, repeated);
    const u = msg.usage;
    if (prevCall) {
      prevCall.inputFresh = Math.max(prevCall.inputFresh, u.input_tokens || 0);
      prevCall.cacheRead = Math.max(prevCall.cacheRead, u.cache_read_input_tokens || 0);
      prevCall.cacheWrite = Math.max(prevCall.cacheWrite, u.cache_creation_input_tokens || 0);
      prevCall.output = Math.max(prevCall.output, u.output_tokens || 0);
      if (tsSec != null) {
        if (result.firstTs == null || tsSec < result.firstTs) result.firstTs = tsSec;
        if (result.lastTs == null || tsSec > result.lastTs) result.lastTs = tsSec;
      }
      continue;
    }

    const model = msg.model || 'unknown';
    models.add(model);
    const call = {
      ts: tsSec,
      model,
      inputFresh: u.input_tokens || 0,
      cacheRead: u.cache_read_input_tokens || 0,
      cacheWrite: u.cache_creation_input_tokens || 0,
      output: u.output_tokens || 0,
      isSubagent: isSubagentFile || ev.isSidechain === true,
      stream: fileStream || (ev.isSidechain === true ? 'side:' + (ev.agentId || '') : 'main'),
    };
    result.calls.push(call);
    if (id) seen.set(id, call);

    if (tsSec != null) {
      if (result.firstTs == null || tsSec < result.firstTs) result.firstTs = tsSec;
      if (result.lastTs == null || tsSec > result.lastTs) result.lastTs = tsSec;
    }
  }
}

/**
 * Emit one event per tool_use block in an assistant message, de-duplicated by block id
 * (blocks without an id are only counted from the first line of a message).
 * Task -> subagent (named by input.subagent_type), Skill -> skill, everything else -> tool.
 */
function recordToolUse(content, tsSec, events, toolUses, repeatedMessage) {
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (!block || block.type !== 'tool_use' || !block.name) continue;
    if (block.id ? toolUses.has(block.id) : repeatedMessage) continue;
    let kind = 'tool';
    let name = block.name;
    if (name === 'Task') {
      kind = 'subagent';
      name = (block.input && (block.input.subagent_type || block.input.description)) || 'Task';
    } else if (name === 'Skill') {
      kind = 'skill';
      name = (block.input && (block.input.command || block.input.skill)) || 'Skill';
    }
    const event = { kind, name: String(name), ts: tsSec, isError: false, durMs: null };
    events.push(event);
    if (block.id) toolUses.set(block.id, event);
  }
}

/** Mark tool invocations whose tool_result reports an error. */
function recordToolResults(content, toolUses) {
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (!block || block.type !== 'tool_result' || !block.is_error) continue;
    const event = toolUses.get(block.tool_use_id);
    if (event) event.isError = true;
  }
}

/** User message content can be a string or an array of blocks. */
function extractUserText(content) {
  if (!content) return null;
  if (typeof content === 'string') return cleanPrompt(content);
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') {
        const t = cleanPrompt(block.text);
        if (t) return t;
      }
    }
  }
  return null;
}

/**
 * Return a human prompt title, or null for harness-injected wrappers
 * (system reminders, command output, IDE/selection notices) so the title
 * reflects what the user actually typed.
 */
function cleanPrompt(text) {
  const t = (text || '').trim();
  if (!t) return null;
  if (/^<(local-command|command-|ide_|system-reminder|user-prompt-submit|caveat)/i.test(t)) return null;
  return t.slice(0, 200);
}

module.exports = { discover, parse, SOURCE };
