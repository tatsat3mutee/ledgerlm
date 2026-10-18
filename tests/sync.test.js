import { describe, it, expect } from 'vitest';
import { analyzeCacheBreaks, priceCall } from '../src/db/sync.js';

describe('analyzeCacheBreaks', () => {
  it('counts fresh input tokens re-sent on cache-break calls by cause', () => {
    const result = analyzeCacheBreaks([
      { model: 'sonnet', inputFresh: 200, cacheRead: 4000 },
      { model: 'sonnet', inputFresh: 6000, cacheRead: 0, systemPromptFile: 's1', toolsFile: 't1' },
      { model: 'sonnet', inputFresh: 100, cacheRead: 5000, systemPromptFile: 's1', toolsFile: 't1' },
      { model: 'opus', inputFresh: 7000, cacheRead: 0, systemPromptFile: 's1', toolsFile: 't1' },
      { model: 'opus', inputFresh: 100, cacheRead: 5000, systemPromptFile: 's1', toolsFile: 't1' },
      { model: 'opus', inputFresh: 8000, cacheRead: 0, systemPromptFile: 's2', toolsFile: 't1' },
      { model: 'opus', inputFresh: 100, cacheRead: 5000, systemPromptFile: 's2', toolsFile: 't1' },
      { model: 'opus', inputFresh: 9000, cacheRead: 0, systemPromptFile: 's2', toolsFile: 't2' },
    ]);

    expect(result.total).toBe(4);
    expect(result.tokens).toBe(30000);
    expect(result.causes).toEqual({ model_switch: 1, system_prompt_change: 1, tools_changed: 1, eviction: 1 });
    expect(result.tokenCauses).toEqual({ model_switch: 7000, system_prompt_change: 8000, tools_changed: 9000, eviction: 6000 });
  });

  it('does not count repeated cold calls after a cache break', () => {
    const result = analyzeCacheBreaks([
      { model: 'sonnet', inputFresh: 200, cacheRead: 4000 },
      { model: 'sonnet', inputFresh: 6000, cacheRead: 0 },
      { model: 'sonnet', inputFresh: 7000, cacheRead: 0 },
    ]);

    expect(result.total).toBe(1);
    expect(result.tokens).toBe(6000);
  });

  it('compares calls only within the same conversation stream', () => {
    const calls = [
      { stream: 'main', model: 'opus', inputFresh: 200, cacheRead: 9000 },
      { stream: 'sub:agent-1.jsonl', model: 'haiku', inputFresh: 5000, cacheRead: 0 },
      { stream: 'sub:agent-1.jsonl', model: 'haiku', inputFresh: 100, cacheRead: 5000 },
      { stream: 'main', model: 'opus', inputFresh: 300, cacheRead: 9500 },
      { stream: 'main', model: 'opus', inputFresh: 8000, cacheRead: 0 },
    ];
    const result = analyzeCacheBreaks(calls);
    expect(result.total).toBe(1);
    expect(result.causes.eviction).toBe(1);
    expect(calls.map((c) => c.cacheBreak)).toEqual([false, false, false, false, true]);
    expect(calls[4].cacheBreakCause).toBe('eviction');
  });
});

describe('priceCall', () => {
  it('classifies each call by how its cost is known', () => {
    expect(priceCall('copilot', { aiu: 5e9 })).toMatchObject({ costStatus: 'billed', credits: 5 });
    expect(priceCall('copilot', { aiu: 0, model: 'x', inputFresh: 100 })).toMatchObject({ costStatus: 'billed', cost: 0 });
    expect(priceCall('copilot', { aiu: null, model: 'x', inputFresh: 100 })).toMatchObject({ costStatus: 'unpriced', cost: 0 });
    // Aborted/failed requests use no tokens: certainly $0, never "unpriced".
    expect(priceCall('copilot', { aiu: null, model: 'x' })).toMatchObject({ costStatus: 'billed', cost: 0 });
    expect(priceCall('claudeCode', { model: 'claude-unlisted-9' }).costStatus).toBe('estimate');
    expect(priceCall('opencode', { cost: 0.02 })).toMatchObject({ costStatus: 'estimate', cost: 0.02 });
    expect(priceCall('opencode', { cost: 0, inputFresh: 10 })).toMatchObject({ costStatus: 'unpriced', cost: 0 });
    expect(priceCall('claudeCode', { model: 'claude-opus-4-8', inputFresh: 1e6 }).costStatus).toBe('estimate');
    expect(priceCall('codex', { model: 'gpt-9-unknown', inputFresh: 1e6 })).toMatchObject({ costStatus: 'unpriced', cost: 0 });
  });
});