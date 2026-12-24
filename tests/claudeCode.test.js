import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import claudeCode from '../src/sources/claudeCode/index.js';

const dir = path.dirname(fileURLToPath(import.meta.url));
const main = path.join(dir, 'fixtures', 'cc-session.jsonl');
const sub = path.join(dir, 'fixtures', 'cc-sub.jsonl');

describe('claudeCode.parse', () => {
  const parsed = claudeCode.parse(main, [sub]);

  it('dedupes assistant messages by id while keeping final streaming usage', () => {
    // msg_1 appears twice; should count once. So opus(1) + haiku(1) + subagent(1) = 3.
    expect(parsed.calls.length).toBe(3);
  });

  it('extracts token splits (fresh input excludes cache) and merges streaming chunks', () => {
    const opus = parsed.calls.find((c) => c.model === 'claude-opus-4-8');
    expect(opus.inputFresh).toBe(10);
    expect(opus.cacheRead).toBe(100);
    expect(opus.cacheWrite).toBe(50);
    expect(opus.output).toBe(45); // the count grows while a reply streams: the last line is final
  });

  it('flags sub-agent calls', () => {
    const subCall = parsed.calls.find((c) => c.cacheWrite === 11421);
    expect(subCall).toBeTruthy();
    expect(subCall.isSubagent).toBe(true);
  });

  it('keeps main and sub-agent calls in separate cache-analysis streams', () => {
    const subCall = parsed.calls.find((c) => c.cacheWrite === 11421);
    expect(subCall.stream).toBe('sub:cc-sub.jsonl');
    expect(parsed.calls.filter((c) => !c.isSubagent).every((c) => c.stream === 'main')).toBe(true);
  });

  it('records tool calls from every line of a split response, once each', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ledgerlm-cc-'));
    const file = path.join(tmp, 's.jsonl');
    const line = (content) => JSON.stringify({
      type: 'assistant', timestamp: '2026-06-10T10:00:05.000Z',
      message: { id: 'msg_x', model: 'claude-opus-4-8', usage: { input_tokens: 10, output_tokens: 5 }, content },
    });
    fs.writeFileSync(file, [
      line([{ type: 'text', text: 'Reading files' }]),
      line([{ type: 'tool_use', id: 'tu_a', name: 'Read', input: {} }]),
      line([{ type: 'tool_use', id: 'tu_a', name: 'Read', input: {} }, { type: 'tool_use', id: 'tu_b', name: 'Grep', input: {} }]),
      JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_b', is_error: true }] } }),
    ].join('\n'));
    try {
      const r = claudeCode.parse(file);
      expect(r.calls).toHaveLength(1);
      expect(r.toolEvents.map((e) => [e.name, e.isError])).toEqual([['Read', false], ['Grep', true]]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('leaves Claude Code’s own tags around pasted text out of the title', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'llm-title-')), 's.jsonl');
    const titleOf = (content) => {
      fs.writeFileSync(file, JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n');
      return claudeCode.parse(file).title;
    };
    expect(titleOf('<pasted_content id="1a2b">\nPlan the cart page\n</pasted_content id="1a2b">')).toBe('Plan the cart page');
    expect(titleOf('Fix this: <pasted_content id="1a2b">it fails</pasted_content> today')).toBe('Fix this: it fails today');
    expect(titleOf([{ type: 'text', text: '<pasted_content id="1a2b"></pasted_content>' }, { type: 'text', text: 'Explain <div>' }])).toBe('Explain <div>');
  });
  it('captures title, workspace, and models', () => {
    expect(parsed.title).toMatch(/refactor the auth module/);
    expect(parsed.workspace).toMatch(/demo/);
    expect(parsed.models.sort()).toEqual(['claude-haiku-4-5-20251001', 'claude-opus-4-8']);
  });

  it('tracks time bounds', () => {
    expect(parsed.firstTs).toBeLessThan(parsed.lastTs);
  });
});
