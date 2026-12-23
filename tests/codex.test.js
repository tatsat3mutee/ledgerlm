import { describe, it, expect } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import codex from '../src/sources/codex/index.js';
import { getOpenAIPricing } from '../src/compute/pricing.js';

const dir = path.dirname(fileURLToPath(import.meta.url));
const rollout = path.join(dir, 'fixtures', 'cx-rollout.jsonl');

describe('codex.parse', () => {
  const parsed = codex.parse(rollout);

  it('only counts token_count events that carry usage info', () => {
    expect(parsed.calls).toHaveLength(2);
  });

  it('subtracts cached reads from input (OpenAI input includes cached)', () => {
    const first = parsed.calls[0];
    expect(first.model).toBe('gpt-5.1-codex');
    expect(first.inputFresh).toBe(400); // 1000 - 600
    expect(first.cacheRead).toBe(600);
    expect(first.cacheWrite).toBe(0); // implicit caching: never a write fee
    expect(first.output).toBe(200); // includes reasoning tokens
  });

  it('tracks model switches via turn_context', () => {
    const second = parsed.calls[1];
    expect(second.model).toBe('gpt-5-mini');
    expect(second.inputFresh).toBe(500);
    expect(second.cacheRead).toBe(0);
  });

  it('extracts title, workspace, and time bounds', () => {
    expect(parsed.title).toBe('Refactor the auth module and add tests');
    expect(parsed.workspace).toBe('C:\\work\\api-gateway');
    expect(parsed.firstTs).toBe(Math.floor(Date.parse('2026-01-10T09:00:00.000Z') / 1000));
    expect(parsed.lastTs).toBe(Math.floor(Date.parse('2026-01-10T09:03:00.000Z') / 1000));
    expect(parsed.models.sort()).toEqual(['gpt-5-mini', 'gpt-5.1-codex']);
  });

  it('deduplicates repeated token_count events with identical total_token_usage', async () => {
    const fs = await import('fs');
    const os = await import('os');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ledgerlm-cx-'));
    const file = path.join(tmp, 'rollout-dup.jsonl');
    const ev = (ts, total, last) => JSON.stringify({
      timestamp: ts,
      type: 'event_msg',
      payload: { type: 'token_count', info: { total_token_usage: total, last_token_usage: last } },
    });
    const t1 = { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 100, reasoning_output_tokens: 10, total_tokens: 1100 };
    const t2 = { input_tokens: 1500, cached_input_tokens: 400, output_tokens: 150, reasoning_output_tokens: 10, total_tokens: 1650 };
    fs.writeFileSync(file, [
      JSON.stringify({ timestamp: '2026-01-10T09:00:00.000Z', type: 'turn_context', payload: { model: 'gpt-5.1-codex' } }),
      ev('2026-01-10T09:00:05.000Z', t1, { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 100 }),
      ev('2026-01-10T09:00:06.000Z', t1, { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 100 }),
      ev('2026-01-10T09:00:10.000Z', t2, { input_tokens: 500, cached_input_tokens: 200, output_tokens: 50 }),
    ].join('\n'));
    try {
      const r = codex.parse(file);
      expect(r.calls).toHaveLength(2);
      expect(r.calls[0].inputFresh).toBe(800);
      expect(r.calls[1].inputFresh).toBe(300);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('getOpenAIPricing', () => {
  it('matches explicitly listed model ids only', () => {
    expect(getOpenAIPricing('gpt-5.1-codex')).toMatchObject({ model: 'gpt-5.1-codex', input: 1.25, output: 10 });
    expect(getOpenAIPricing('gpt-5-mini').model).toBe('gpt-5-mini');
    expect(getOpenAIPricing('codex-mini-latest').model).toBe('codex-mini-latest');
    expect(getOpenAIPricing('o4-mini').model).toBe('o4-mini');
    expect(getOpenAIPricing('openai/gpt-5.4').model).toBe('gpt-5.4');
  });

  it('does not price a variant as its parent model', () => {
    expect(getOpenAIPricing('gpt-4o-mini')).toMatchObject({ model: 'gpt-4o-mini', input: 0.15 });
    expect(getOpenAIPricing('gpt-4o-mini-search-preview')).toBeNull();
    expect(getOpenAIPricing('gpt-5-nano-2026-01')).toBeNull();
  });

  it('strips snapshot dates only when the dated id is not listed', () => {
    expect(getOpenAIPricing('gpt-4o-2024-08-06').model).toBe('gpt-4o');
    expect(getOpenAIPricing('gpt-4o-2024-05-13')).toMatchObject({ model: 'gpt-4o-2024-05-13', input: 5 });
  });

  it('returns null for unknown models', () => {
    expect(getOpenAIPricing('grok-4')).toBeNull();
    expect(getOpenAIPricing('')).toBeNull();
  });

  it('never charges cache writes for Codex-era models (implicit caching)', () => {
    expect(getOpenAIPricing('gpt-5').cacheWrite).toBe(0);
    expect(getOpenAIPricing('gpt-5').cacheRead).toBeCloseTo(0.125);
  });

  it('carries long-context rates for models priced by prompt length', () => {
    expect(getOpenAIPricing('gpt-5.4').longContext).toMatchObject({ threshold: 272000, input: 5, output: 22.5 });
  });
});
