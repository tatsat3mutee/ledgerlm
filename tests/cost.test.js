import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { computeCallCost } from '../src/compute/cost.js';
import { getClaudePricing, getModelPricing } from '../src/compute/pricing.js';
import { priceCall } from '../src/db/sync.js';

describe('computeCallCost (Claude, derived cache rates)', () => {
  it('applies 0.1x read and 1.25x write multipliers (5m)', () => {
    const call = { inputFresh: 10, cacheRead: 100, cacheWrite: 50, output: 20 };
    const pricing = { input: 5, output: 25 };
    // 10*5 + 100*0.5 + 50*6.25 + 20*25 = 50 + 50 + 312.5 + 500 = 912.5 per Mtok
    const cost = computeCallCost(call, pricing, { cacheWriteTtl: '5m' });
    expect(cost).toBeCloseTo(912.5 / 1e6, 10);
  });

  it('uses 2x write multiplier for 1h ttl', () => {
    const call = { inputFresh: 0, cacheRead: 0, cacheWrite: 100, output: 0 };
    const cost = computeCallCost(call, { input: 5, output: 25 }, { cacheWriteTtl: '1h' });
    expect(cost).toBeCloseTo((100 * 10) / 1e6, 10); // 5 * 2 = 10 per tok
  });

  it('returns 0 for unknown pricing', () => {
    expect(computeCallCost({ inputFresh: 100 }, null)).toBe(0);
  });
});

describe('computeCallCost (Copilot, explicit cache rate)', () => {
  it('uses provided cacheRead rate instead of deriving it', () => {
    const call = { inputFresh: 200, cacheRead: 800, cacheWrite: 0, output: 50 };
    const pricing = { input: 3, output: 15, cacheRead: 0.3 };
    // 200*3 + 800*0.3 + 50*15 = 600 + 240 + 750 = 1590
    expect(computeCallCost(call, pricing)).toBeCloseTo(1590 / 1e6, 10);
  });
});

describe('computeCallCost (explicit tiered rates)', () => {
  it('uses the table cache-write rate for the configured TTL', () => {
    const pricing = { input: 1, output: 5, cacheRead: 0.1, cacheWrite5m: 1.25, cacheWrite1h: 2 };
    const call = { inputFresh: 0, cacheRead: 0, cacheWrite: 1e6, output: 0 };
    expect(computeCallCost(call, pricing, { cacheWriteTtl: '5m' })).toBeCloseTo(1.25, 10);
    expect(computeCallCost(call, pricing, { cacheWriteTtl: '1h' })).toBeCloseTo(2, 10);
  });

  it('switches to long-context rates when the whole prompt exceeds the threshold', () => {
    const haiku = getClaudePricing('claude-haiku-5-5');
    const small = { inputFresh: 10000, cacheRead: 80000, cacheWrite: 0, output: 1000 };
    const large = { inputFresh: 10000, cacheRead: 95000, cacheWrite: 0, output: 1000 };
    expect(computeCallCost(small, haiku)).toBeCloseTo((10000 * 0.1 + 80000 * 0.01 + 1000 * 0.5) / 1e6, 12);
    expect(computeCallCost(large, haiku)).toBeCloseTo((10000 * 0.5 + 95000 * 0.05 + 1000 * 2.5) / 1e6, 12);
  });
});

describe('getClaudePricing', () => {
  it('matches explicitly listed models across id spellings', () => {
    expect(getClaudePricing('claude-opus-4-8')).toMatchObject({ model: 'claude-opus-4-8', input: 5, output: 25 });
    expect(getClaudePricing('claude-haiku-4-5-20251001')).toMatchObject({ model: 'claude-haiku-4-5', input: 1, output: 5 });
    expect(getClaudePricing('claude-sonnet-4.6')).toMatchObject({ model: 'claude-sonnet-4-6', input: 3, output: 15 });
    expect(getClaudePricing('claude-fable-5')).toMatchObject({ input: 10, output: 50, cacheRead: 1 });
    expect(getClaudePricing('us.anthropic.claude-opus-4-1-20250805-v1:0')).toMatchObject({ model: 'claude-opus-4-1', input: 15 });
    expect(getClaudePricing('claude-sonnet-4-5@20250929').model).toBe('claude-sonnet-4-5');
    expect(getClaudePricing('claude-sonnet-4-6[1m]').model).toBe('claude-sonnet-4-6');
  });

  it('keeps versions within a family distinct', () => {
    expect(getClaudePricing('claude-opus-4-20250514')).toMatchObject({ model: 'claude-opus-4', input: 15 });
    expect(getClaudePricing('claude-opus-4-5-20251101')).toMatchObject({ model: 'claude-opus-4-5', input: 5 });
    expect(getClaudePricing('claude-sonnet-5')).toMatchObject({ input: 2, output: 10 });
  });

  it('returns null for unknown models instead of borrowing a family price', () => {
    expect(getClaudePricing('claude-sonnet-9')).toBeNull();
    expect(getClaudePricing('<synthetic>')).toBeNull();
    expect(getClaudePricing('gpt-4o')).toBeNull();
    expect(getClaudePricing('')).toBeNull();
  });
});

describe('pricing overrides', () => {
  it('merges local override rates, custom models, and updates pricingSignature', async () => {
    const fs = await import('fs');
    const os = await import('os');
    const path = await import('path');
    const { pricingSignature } = await import('../src/compute/pricing.js');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ledgerlm-price-'));
    const overrideFile = path.join(tmp, 'pricing-override.json');
    try {
      fs.writeFileSync(overrideFile, JSON.stringify({
        claude: { models: { 'claude-opus-4-8': { input: 2.5, output: 12.5 } } },
        models: { 'ibm/granite-3-8b': { input: 0, output: 0, cacheRead: 0 } },
      }));
      const overridden = getClaudePricing('claude-opus-4-8', { pricingOverridePath: overrideFile });
      expect(overridden).toMatchObject({ input: 2.5, output: 12.5, cacheRead: 0.5 });
      const custom = getClaudePricing('ibm/granite-3-8b', { pricingOverridePath: overrideFile });
      expect(custom).toMatchObject({ input: 0, output: 0 });
      expect(pricingSignature({ pricingOverridePath: overrideFile })).not.toBe(pricingSignature({}));

      // Bad JSON degrades safely to bundled prices without throwing.
      fs.writeFileSync(overrideFile, '{ invalid json');
      fs.utimesSync(overrideFile, new Date(Date.now() + 2000), new Date(Date.now() + 2000));
      expect(getClaudePricing('claude-opus-4-8', { pricingOverridePath: overrideFile }).input).toBe(5);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  /** Run `check` with a price file holding `prices`. */
  function withPrices(prices, check) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ledgerlm-price-'));
    const pricingOverridePath = path.join(tmp, 'prices.json');
    try {
      fs.writeFileSync(pricingOverridePath, JSON.stringify(prices));
      check({ pricingOverridePath });
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }
  it('keeps the listed cache price of a GPT model priced in the shared block', () => {
    withPrices({ models: { 'gpt-6.2-sol': { input: 4, output: 20 } }, aliases: { 'team-gpt': 'gpt-6.2-sol' } }, (opts) => {
      for (const id of ['gpt-6.2-sol', 'openai/gpt-6.2-sol', 'team-gpt']) {
        expect(getModelPricing(id, opts)).toMatchObject({ input: 4, output: 20, cacheRead: 0.1 });
      }
      const call = { model: 'gpt-6.2-sol', cost: 0, inputFresh: 0, cacheRead: 1000000, cacheWrite: 0, output: 0 };
      expect(priceCall('opencode', { ...call }, opts).cost).toBeCloseTo(0.1, 9);
      expect(priceCall('opencode', { ...call }, opts).cost).toBe(priceCall('codex', { ...call }, opts).cost);
    });
  });
  it('still finds Claude models, and models only the shared block knows', () => {
    withPrices({ models: { 'claude-opus-5-6': { input: 3, output: 9 }, 'house-model': { input: 1, output: 2 } } }, (opts) => {
      expect(getModelPricing('claude-opus-5.6', opts)).toMatchObject({ input: 3, cacheRead: getClaudePricing('claude-opus-5-6').cacheRead });
      expect(getModelPricing('house-model', opts)).toMatchObject({ input: 1, output: 2 });
      expect(getModelPricing('nobody-knows', opts)).toBeNull();
    });
  });
  it('treats an OpenCode model priced at 0 as free, not as unpriced', () => {
    withPrices({ models: { 'house-model': { input: 0, output: 0 } } }, (opts) => {
      const call = { cost: 0, inputFresh: 100, cacheRead: 0, cacheWrite: 0, output: 10 };
      expect(priceCall('opencode', { ...call, model: 'house-model' }, opts)).toMatchObject({ cost: 0, costStatus: 'estimate' });
      expect(priceCall('opencode', { ...call, model: 'nobody-knows' }, opts).costStatus).toBe('unpriced');
    });
  });
});
