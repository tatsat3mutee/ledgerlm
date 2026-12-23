/**
 * Write realistic sample logs for all four tools into a folder, with known totals.
 *   node scripts/sample-data.js <folder>
 * Used for screenshots, end-to-end checks, and comparing LedgerLM with other trackers.
 * Includes the cases that are easy to miscount: streamed replies, resumed sessions, sub-agents,
 * repeated and copied Codex records, and OpenCode's database.
 */
const fs = require('fs');
const path = require('path');

const DAY = 864e5;
const iso = (t) => new Date(t).toISOString();

async function writeSampleData(home, now = Date.now()) {
  let seed = 11;
  const rnd = (n) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  const id = (n) => `${String(n).padStart(8, '0')}-aaaa-4bbb-8ccc-${String(n * 7919).padStart(12, '0')}`;
  const work = path.join(home, 'work');
  const truth = {};
  const count = (tool, input, read, write, output) => {
    const t = truth[tool] || (truth[tool] = { calls: 0, input: 0, read: 0, write: 0, output: 0 });
    t.calls++; t.input += input; t.read += read; t.write += write; t.output += output;
  };
  const jsonl = (file, records) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  };
  const project = (name) => { const p = path.join(work, name); fs.mkdirSync(p, { recursive: true }); return p; };
  let n = 0;

  // --- Claude Code
  const claudeFile = (cwd, uuid) => path.join(home, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), uuid + '.jsonl');
  const TOOLS = ['Read', 'Edit', 'Bash', 'Grep', 'Write'];
  function claude(name, title, start, turns, opt = {}) {
    const cwd = project(name);
    const uuid = id(++n);
    const lines = opt.copyOf ? [...opt.copyOf] : [];
    if (!opt.copyOf) lines.push({ type: 'user', uuid: 'u' + n, sessionId: uuid, cwd, timestamp: iso(start), message: { role: 'user', content: title } });
    let prompt = opt.startAt || 17000;
    let t = start;
    let model = opt.model || 'claude-opus-5-6';
    let sub = null;
    for (let i = 0; i < turns; i++) {
      const gone = opt.breakAt === i;
      if (gone) { t += opt.gap || 45000; if (opt.switchTo) model = opt.switchTo; }
      const grow = (opt.step || 1500) + rnd(900);
      const read = i && !gone ? prompt : 0;
      const write = (read ? 0 : prompt) + grow;
      const output = 250 + rnd(1100);
      const mid = `msg_${n}_${i}`;
      const line = (out, content, stop) => ({
        type: 'assistant', uuid: `a${n}_${i}_${out}`, sessionId: uuid, requestId: 'req_' + mid, cwd, version: '2.1.340', timestamp: iso(t),
        message: { id: mid, type: 'message', model, role: 'assistant', stop_reason: stop, content,
          usage: { input_tokens: 4, cache_read_input_tokens: read, cache_creation_input_tokens: write,
            cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: write }, output_tokens: out } },
      });
      const tool = TOOLS[rnd(TOOLS.length)];
      lines.push(line(3, [{ type: 'text', text: 'Working on it.' }], null), line(output, [{ type: 'tool_use', id: `tu${n}_${i}`, name: tool, input: {} }], 'tool_use'));
      if (rnd(12) === 0) lines.push({ type: 'user', uuid: `r${n}_${i}`, sessionId: uuid, cwd, timestamp: iso(t), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tu${n}_${i}`, is_error: true, content: 'failed' }] } });
      count('claudeCode', 4, read, write, output);
      prompt += grow;
      t += 40000 + rnd(50000);
      if (opt.subagentAt === i) sub = t;
    }
    if (sub) {
      const subLines = [];
      let p = 9000;
      for (let i = 0; i < 12; i++) {
        const mid = `msg_sub_${n}_${i}`;
        const w = i ? 1200 : p;
        const r = i ? p : 0;
        subLines.push({ type: 'assistant', isSidechain: true, agentId: 'ag' + n, uuid: 's' + n + i, sessionId: uuid, requestId: 'req_' + mid, cwd, version: '2.1.340', timestamp: iso(sub + i * 9000),
          message: { id: mid, model: 'claude-haiku-5-5', role: 'assistant', stop_reason: 'end_turn', content: [], usage: { input_tokens: 5, cache_read_input_tokens: r, cache_creation_input_tokens: w, cache_creation: { ephemeral_5m_input_tokens: w, ephemeral_1h_input_tokens: 0 }, output_tokens: 300 } } });
        count('claudeCode', 5, r, w, 300);
        p += i ? 1200 : 0;
      }
      jsonl(path.join(path.dirname(claudeFile(cwd, uuid)), uuid, 'subagents', `agent-ag${n}.jsonl`), subLines);
      lines.push({ type: 'assistant', uuid: 'task' + n, sessionId: uuid, requestId: 'req_task' + n, cwd, timestamp: iso(sub), message: { id: 'msg_task' + n, model, role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'task' + n, name: 'Task', input: { subagent_type: 'code-reviewer' } }], usage: { input_tokens: 2, output_tokens: 80 } } });
      count('claudeCode', 2, 0, 0, 80);
    }
    const file = claudeFile(cwd, uuid);
    jsonl(file, lines);
    const at = new Date(Math.min(t, now));
    fs.utimesSync(file, at, at);
    return lines;
  }

  const base = now - 26 * DAY;
  const titles = {
    'acme-api': ['Rebuild the invoice API and move it to the new queue', 'Fix the flaky webhook retry test', 'Add idempotency keys to payouts', 'Trace the slow orders query', 'Upgrade Spring Boot and fix the build'],
    'acme-web': ['Checkout page: add UPI and saved cards', 'Make the cart work offline', 'Fix layout shift on the product page'],
    'northwind-shop': ['Import 40K products from the old store', 'Discount rules for wholesale buyers', 'Search returns stale stock counts'],
    'fieldwork-app': ['Offline sync for site photos', 'Push notifications for new jobs'],
    portfolio: ['Write the about page', 'Dark mode for the blog'],
  };
  const names = ['acme-api', 'acme-web', 'northwind-shop', 'acme-api', 'fieldwork-app', 'portfolio'];
  for (let d = 0; d < 26; d++) {
    const day = base + d * DAY;
    if ([0, 6].includes(new Date(day).getDay()) && rnd(3)) continue;
    const name = names[rnd(names.length)];
    const list = titles[name];
    claude(name, list[rnd(list.length)], day + rnd(6) * 36e5, 18 + rnd(45), { model: rnd(3) ? 'claude-opus-5-6' : 'claude-sonnet-5-6', subagentAt: rnd(3) ? undefined : 8 });
  }
  const long = claude('acme-api', titles['acme-api'][0], now - 5 * DAY, 120, { step: 1900, breakAt: 70, gap: 4 * 36e5, subagentAt: 30 });
  claude('acme-api', titles['acme-api'][0], now - 4 * DAY, 25, { copyOf: long, startAt: 60000 }); // resumed: starts with a copy
  claude('acme-web', titles['acme-web'][0], now - 2 * DAY, 80, { step: 1700, breakAt: 45, switchTo: 'claude-sonnet-5-6' });
  claude('portfolio', 'What does this regex do?', now - DAY, 1, { startAt: 21000 });
  claude('northwind-shop', titles['northwind-shop'][0], now - 9 * 36e5, 60, { step: 1600 });

  // --- Codex CLI
  const token = (t, total, last) => ({ timestamp: iso(t), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: total, last_token_usage: last, model_context_window: 400000 } } });
  const usage = (i, c, o) => ({ input_tokens: i, cached_input_tokens: c, output_tokens: o, reasoning_output_tokens: 0, total_tokens: i + o });
  function codex(name, title, start, turns, parent) {
    const uuid = id(++n);
    const cwd = project(name);
    const total = { i: 0, c: 0, o: 0 };
    const records = [{ timestamp: iso(start), type: 'session_meta', payload: { id: uuid, timestamp: iso(start), cwd, originator: 'codex_cli_rs', cli_version: '0.150.0', ...(parent ? { forked_from_id: parent.uuid } : {}) } }];
    if (parent) {
      for (const r of parent.records.slice(1)) records.push({ ...r, timestamp: iso(start) }); // copied history
      Object.assign(total, parent.total);
    } else records.push({ timestamp: iso(start), type: 'event_msg', payload: { type: 'user_message', message: title } });
    let t = start + 30000;
    records.push({ timestamp: iso(t), type: 'turn_context', payload: { cwd, model: 'gpt-6.2-sol' } });
    let prompt = 14000;
    for (let i = 0; i < turns; i++) {
      const input = prompt + 1100 + rnd(700);
      const cached = i ? prompt : 0;
      const output = 200 + rnd(700);
      total.i += input; total.c += cached; total.o += output;
      const rec = token(t, usage(total.i, total.c, total.o), usage(input, cached, output));
      records.push(rec);
      if (i % 3 === 0) records.push({ ...rec, timestamp: iso(t + 150) }); // Codex repeats some records
      count('codex', input - cached, cached, 0, output);
      prompt = input;
      t += 35000 + rnd(30000);
    }
    const d = new Date(start);
    const day = [String(d.getUTCFullYear()), String(d.getUTCMonth() + 1).padStart(2, '0'), String(d.getUTCDate()).padStart(2, '0')];
    jsonl(path.join(home, '.codex', 'sessions', ...day, `rollout-${iso(start).slice(0, 19).replace(/:/g, '-')}-${uuid}.jsonl`), records);
    return { uuid, records, total: { ...total } };
  }
  for (let d = 2; d < 25; d += 4) codex(d % 3 ? 'northwind-shop/api' : 'fieldwork-app', d % 3 ? 'Stock levels endpoint' : 'Job list filters', base + d * DAY + 5 * 36e5, 25 + rnd(30));
  codex('northwind-shop/api', '', now - 3 * DAY + 4 * 36e5, 15, codex('northwind-shop/api', 'Stock levels endpoint', now - 3 * DAY, 30));

  // --- Copilot in VS Code
  const storage = path.join(home, '.config', 'Code', 'User', 'workspaceStorage');
  const PRICE = { 'claude-sonnet-5.6': [2, 0.1, 10], 'gpt-6.2-sol': [2, 0.1, 10] };
  function copilot(name, title, start, turns) {
    const cwd = project(name);
    const dir = path.join(storage, 'h' + name.replace(/\W/g, ''));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify({ folder: 'file://' + cwd }));
    const session = path.join(dir, 'GitHub.copilot-chat', 'debug-logs', id(++n));
    const model = rnd(2) ? 'claude-sonnet-5.6' : 'gpt-6.2-sol';
    const request = (t, input, cached, output, span) => {
      const [pi, pc, po] = PRICE[model];
      count('copilot', input - cached, cached, 0, output);
      return { ts: t, dur: 5000, type: 'llm_request', name: 'chat:' + model, spanId: span, status: 'ok', attrs: { model, inputTokens: input, cachedTokens: cached, outputTokens: output, copilotUsageNanoAiu: Math.round(((input - cached) * pi + cached * pc + output * po) / 1e6 * 1e11) } };
    };
    const main = [{ ts: start, type: 'user_message', attrs: { text: title } }];
    let prompt = 12000;
    let t = start;
    for (let i = 0; i < turns; i++) {
      const input = prompt + 900 + rnd(900);
      main.push(request(t, input, i ? prompt : 0, 150 + rnd(600), `sp${n}_${i}`));
      main.push({ ts: t + 6000, dur: 40, type: 'tool_call', name: ['read_file', 'apply_patch', 'run_in_terminal'][rnd(3)], status: 'ok', attrs: {} });
      prompt = input;
      t += 45000;
    }
    jsonl(path.join(session, 'main.jsonl'), main);
    jsonl(path.join(session, `runSubagent-explore-${n}.jsonl`), [request(start + 60000, 15000, 0, 700, `sub${n}_0`), request(start + 70000, 17000, 15000, 400, `sub${n}_1`)]);
  }
  for (let d = 1; d < 26; d += 5) copilot(d % 2 ? 'acme-web' : 'fieldwork-app', d % 2 ? 'Write tests for the cart reducer' : 'Rename the job status enum', base + d * DAY + 7 * 36e5, 16 + rnd(20));

  // --- OpenCode: a trimmed copy of the tables OpenCode 1.19 creates
  const SQL = await require('sql.js')();
  const db = new SQL.Database();
  db.run(`CREATE TABLE session (id text PRIMARY KEY, project_id text NOT NULL, parent_id text, slug text NOT NULL, directory text NOT NULL, title text NOT NULL, version text NOT NULL,
      cost real DEFAULT 0 NOT NULL, tokens_input integer DEFAULT 0 NOT NULL, tokens_output integer DEFAULT 0 NOT NULL, tokens_reasoning integer DEFAULT 0 NOT NULL, tokens_cache_read integer DEFAULT 0 NOT NULL, tokens_cache_write integer DEFAULT 0 NOT NULL,
      model text, time_created integer NOT NULL, time_updated integer NOT NULL, time_archived integer);
    CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
    CREATE TABLE part (id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL)`);
  for (let k = 0; k < 4; k++) {
    const start = base + (3 + k * 6) * DAY + 3 * 36e5;
    const sid = 'ses_' + id(++n).replace(/-/g, '').slice(0, 20);
    db.run('INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated) VALUES (?,?,?,?,?,?,?,?)', [sid, 'p1', 's' + k, project('fieldwork-app'), 'Compress photos before upload', '1.19.6', start, start]);
    let prompt = 11000;
    for (let i = 0; i < 20; i++) {
      const t = start + i * 40000;
      const grow = 800 + rnd(800);
      const read = i ? prompt : 0;
      const write = (i ? 0 : prompt) + grow;
      const output = 200 + rnd(500);
      const cost = (3 * 2 + read * 0.1 + write * 2.5 + output * 10) / 1e6;
      db.run('INSERT INTO message VALUES (?,?,?,?,?)', [`msg_oc${n}_${i}`, sid, t, t, JSON.stringify({ role: 'assistant', time: { created: t, completed: t + 4000 }, modelID: 'claude-sonnet-5-6', providerID: 'anthropic', cost, tokens: { input: 3, output, reasoning: 0, cache: { read, write } } })]);
      count('opencode', 3, read, write, output);
      prompt += grow;
    }
  }
  const oc = path.join(home, '.local', 'share', 'opencode');
  fs.mkdirSync(oc, { recursive: true });
  fs.writeFileSync(path.join(oc, 'opencode.db'), Buffer.from(db.export()));
  db.close();

  // --- instruction files
  const rules = (count_, text) => Array.from({ length: count_ }, (_, i) => `- ${text} (rule ${i + 1})`).join('\n');
  fs.writeFileSync(path.join(work, 'acme-api', 'CLAUDE.md'), `# Project rules\n- Always run the full test suite before you commit.\n- Always run the full test suite before you commit.\n\n## API style guide\n${rules(260, 'Every endpoint returns a typed error body and logs the request id')}\n\n## Database notes\n${rules(90, 'Never write a migration that locks the invoices table for long')}\n`);
  fs.writeFileSync(path.join(work, 'northwind-shop', 'CLAUDE.md'), '# Rules\nKeep it small. Ask before adding a package.\n');
  return truth;
}

module.exports = { writeSampleData };

if (require.main === module) {
  const target = process.argv[2];
  if (!target) { console.error('Usage: node scripts/sample-data.js <folder>'); process.exit(1); }
  writeSampleData(path.resolve(target)).then((t) => console.log(JSON.stringify(t, null, 2)));
}
