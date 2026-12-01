import { describe, it, expect } from 'vitest';
import {
  makeProviderFingerprint,
  normalizeBaseUrl,
  normalizePageUrl,
} from '../../src/shared/utils/url';
import {
  calculateUsageCostUsd,
  estimateMessagesTokens,
  estimateSavedParagraphTokens,
  estimateTextTokens,
  formatCostUsd,
  formatPricingCostLabel,
  formatTokenCount,
  isLocalOrLanBaseUrl,
  isValidModelPrice,
  resolveModelPrice,
} from '../../src/shared/utils/pricing';

describe('url utilities', () => {
  it('normalizes base URLs (lowercase host/scheme, drops default ports, strips trailing slashes)', () => {
    expect(normalizeBaseUrl('  HTTPS://API.OpenAI.COM:443/v1/// ')).toBe('https://api.openai.com/v1');
    expect(normalizeBaseUrl('HTTP://127.0.0.1:80/v1/')).toBe('http://127.0.0.1/v1');
    expect(normalizeBaseUrl('http://127.0.0.1:3425/v1/')).toBe('http://127.0.0.1:3425/v1');
    expect(normalizeBaseUrl('http://[::1]:3425/v1/')).toBe('http://[::1]:3425/v1');
    expect(normalizeBaseUrl('not a valid url///')).toBe('not a valid url');
  });

  it('normalizes page URLs with allowlisted query keys, JWT rejection, trailing-slash preservation, and hash routing', () => {
    expect(
      normalizePageUrl(
        'https://docs.example.com/guide?access_token_hint=secret&sig=1&q=private&utm_source=x&page=2&chapter=3#section-2',
      ),
    ).toBe('https://docs.example.com/guide?chapter=3&page=2');

    // Rejects JWT-like tokens even under allowlisted query keys
    expect(
      normalizePageUrl(
        'https://docs.example.com/doc?v=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig&id=42',
      ),
    ).toBe('https://docs.example.com/doc?id=42');

    // Rejects overly long query values (> 128 chars)
    const longVal = 'a'.repeat(129);
    expect(normalizePageUrl(`https://docs.example.com/doc?slug=${longVal}&page=1`)).toBe(
      'https://docs.example.com/doc?page=1',
    );

    // Preserves trailing slash distinction
    expect(normalizePageUrl('https://docs.example.com/guide')).not.toBe(
      normalizePageUrl('https://docs.example.com/guide/'),
    );
    expect(normalizePageUrl('https://docs.example.com/guide/')).toBe(
      'https://docs.example.com/guide/',
    );

    // Distinguishes hash routes (#/ and #!) and filters hash queries while stripping plain anchors
    expect(normalizePageUrl('https://spa.example.com/#/article-a?tab=notes&utm_medium=email')).toBe(
      'https://spa.example.com/#/article-a?tab=notes',
    );
    expect(normalizePageUrl('https://spa.example.com/#/article-b')).toBe(
      'https://spa.example.com/#/article-b',
    );
    expect(normalizePageUrl('https://spa.example.com/#!/lesson?id=7&token=bad')).toBe(
      'https://spa.example.com/#!/lesson?id=7',
    );
    expect(normalizePageUrl('https://docs.example.com/post#top')).toBe(
      'https://docs.example.com/post',
    );
  });

  it('builds deterministic provider fingerprints without apiKey', () => {
    const fp1 = makeProviderFingerprint({
      type: 'openai-compatible',
      baseUrl: 'HTTPS://API.OPENAI.COM:443/v1/',
      model: ' gpt-4o-mini ',
    });
    const fp2 = makeProviderFingerprint({
      type: 'openai-compatible',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
    });
    expect(fp1).toBe('openai-compatible|https://api.openai.com/v1|gpt-4o-mini');
    expect(fp1).toBe(fp2);
  });
});

describe('pricing and token utilities', () => {
  it('strictly distinguishes local/LAN IPv4/IPv6 URLs from lookalike public domains', () => {
    expect(isLocalOrLanBaseUrl('http://10.example.com/v1')).toBe(false);
    expect(isLocalOrLanBaseUrl('http://192.168.example.com/v1')).toBe(false);
    expect(isLocalOrLanBaseUrl('http://172.32.0.1:8000/v1')).toBe(false);
    expect(isLocalOrLanBaseUrl('http://172.15.0.1:8000/v1')).toBe(false);
    expect(isLocalOrLanBaseUrl('https://api.openai.com/v1')).toBe(false);
    expect(isLocalOrLanBaseUrl('not-a-url')).toBe(false);

    expect(isLocalOrLanBaseUrl('http://[::1]:3425/v1')).toBe(true);
    expect(isLocalOrLanBaseUrl('http://localhost:11434/v1')).toBe(true);
    expect(isLocalOrLanBaseUrl('http://127.0.0.1:3425/v1')).toBe(true);
    expect(isLocalOrLanBaseUrl('http://10.0.0.8:8000/v1')).toBe(true);
    expect(isLocalOrLanBaseUrl('http://192.168.1.50:8000/v1')).toBe(true);
    expect(isLocalOrLanBaseUrl('http://172.16.0.5:8000/v1')).toBe(true);
    expect(isLocalOrLanBaseUrl('http://172.31.255.1:8000/v1')).toBe(true);
  });

  it('isolates custom pricing by provider fingerprint, ignores invalid prices, and resolves built-in vs unpriced', () => {
    const localSameModel = {
      type: 'openai-compatible' as const,
      baseUrl: 'http://127.0.0.1:3425/v1',
      model: 'gpt-4o-mini',
    };
    const cloudSameModel = {
      type: 'openai-compatible' as const,
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
    };

    const customPricing = {
      [makeProviderFingerprint(cloudSameModel)]: {
        inputPerMillionUsd: 0.25,
        outputPerMillionUsd: 0.9,
      },
    };

    expect(resolveModelPrice(localSameModel, customPricing)).toEqual({
      inputPerMillionUsd: 0,
      outputPerMillionUsd: 0,
      pricingStatus: 'local-free',
    });
    expect(resolveModelPrice(cloudSameModel, customPricing)).toEqual({
      inputPerMillionUsd: 0.25,
      outputPerMillionUsd: 0.9,
      pricingStatus: 'priced',
    });

    // Invalid custom prices (negative or NaN) are ignored and fall back to built-in / local / unpriced
    expect(isValidModelPrice({ inputPerMillionUsd: -1, outputPerMillionUsd: 1 })).toBe(false);
    expect(isValidModelPrice({ inputPerMillionUsd: Number.NaN, outputPerMillionUsd: 1 })).toBe(false);
    expect(
      resolveModelPrice(cloudSameModel, {
        [makeProviderFingerprint(cloudSameModel)]: {
          inputPerMillionUsd: -5,
          outputPerMillionUsd: 1,
        },
      }),
    ).toEqual({
      inputPerMillionUsd: 0.15,
      outputPerMillionUsd: 0.6,
      pricingStatus: 'priced',
    });

    // Built-in prefix & slash matching
    expect(
      resolveModelPrice({
        type: 'anthropic',
        baseUrl: 'https://api.anthropic.com/v1',
        model: 'claude-3-5-sonnet-latest',
      }),
    ).toEqual({
      inputPerMillionUsd: 3.0,
      outputPerMillionUsd: 15.0,
      pricingStatus: 'priced',
    });
    expect(
      resolveModelPrice({
        type: 'openai-compatible',
        baseUrl: 'https://openrouter.ai/api/v1',
        model: 'openai/gpt-4o-mini',
      }),
    ).toEqual({
      inputPerMillionUsd: 0.15,
      outputPerMillionUsd: 0.6,
      pricingStatus: 'priced',
    });

    // Unknown cloud model -> unpriced
    expect(
      resolveModelPrice({
        type: 'openai-compatible',
        baseUrl: 'https://api.custom-cloud.example/v1',
        model: 'proprietary-x-99',
      }),
    ).toEqual({
      inputPerMillionUsd: 0,
      outputPerMillionUsd: 0,
      pricingStatus: 'unpriced',
    });
  });

  it('estimates tokens, computes USD costs, and formats labels cleanly', () => {
    expect(estimateTextTokens('')).toBe(0);
    expect(estimateTextTokens('Hello world!')).toBe(3); // 12 / 4 = 3
    expect(estimateTextTokens('你好世界')).toBe(5); // ceil(4 * 1.1) = 5

    expect(estimateMessagesTokens([])).toBe(0);
    expect(
      estimateMessagesTokens([
        { content: 'System' }, // ceil(6/4)=2 + 4 = 6
        { content: '你好' }, // ceil(2.2)=3 + 4 = 7
      ]),
    ).toBe(16); // 6 + 7 + 3

    expect(estimateSavedParagraphTokens('Hello world!', '你好世界')).toBe(3 + 5 + 12);

    const cost = calculateUsageCostUsd(1000, 500, {
      inputPerMillionUsd: 2,
      outputPerMillionUsd: 10,
    });
    expect(cost).toBeCloseTo(0.007, 10);

    expect(formatTokenCount(842)).toBe('842');
    expect(formatTokenCount(1800)).toBe('1.8k');
    expect(formatTokenCount(12400)).toBe('12.4k');
    expect(formatTokenCount(1200000)).toBe('1.2M');

    expect(formatCostUsd(0)).toBe('$0');
    expect(formatCostUsd(0.00004)).toBe('<$0.0001');
    expect(formatCostUsd(0.0024)).toBe('$0.0024');
    expect(formatCostUsd(0.12)).toBe('$0.12');

    expect(formatPricingCostLabel(0, 'local-free')).toBe('本地 $0');
    expect(formatPricingCostLabel(0, 'unpriced')).toBe('未配置单价');
    expect(formatPricingCostLabel(0.0024, 'priced')).toBe('$0.0024');
    expect(formatPricingCostLabel(0.12, 'mixed')).toBe('$0.12+（含未定价）');
    expect(formatPricingCostLabel(0, 'none')).toBe('$0');
  });
});
