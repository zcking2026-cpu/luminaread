import { describe, it, expect, vi, beforeEach } from 'vitest';
import { syncOriginStripRules, DNR_RULE_ID_BASE, extractHostFilter } from '../../src/background/dnr';
import { DEFAULT_SETTINGS, type Settings } from '../../src/shared/types/settings';

describe('DNR Origin-strip rules for local gateways', () => {
  let updateDynamicRules: ReturnType<typeof vi.fn>;
  let getDynamicRules: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    updateDynamicRules = vi.fn().mockResolvedValue(undefined);
    getDynamicRules = vi.fn().mockResolvedValue([
      { id: DNR_RULE_ID_BASE },
      { id: 42 }, // unrelated rule must NOT be removed
    ]);
    vi.stubGlobal('chrome', {
      declarativeNetRequest: {
        updateDynamicRules,
        getDynamicRules,
        RuleActionType: { MODIFY_HEADERS: 'modifyHeaders' },
        HeaderOperation: { REMOVE: 'remove' },
        ResourceType: { XMLHTTPREQUEST: 'xmlhttprequest', OTHER: 'other' },
      },
    });
  });

  it('extracts host urlFilter cleanly from local and custom URLs', () => {
    expect(extractHostFilter('http://127.0.0.1:8000/v1')).toBe('http://127.0.0.1:8000/*');
    expect(extractHostFilter('http://localhost:11434/v1/')).toBe('http://localhost:11434/*');
    expect(extractHostFilter('not-a-url')).toBeNull();
  });

  it('registers Origin-stripping dynamic rule for local Magpie host and removes only managed rule IDs', async () => {
    const settings: Settings = {
      ...DEFAULT_SETTINGS,
      primaryProvider: {
        ...DEFAULT_SETTINGS.primaryProvider,
        baseUrl: 'http://127.0.0.1:8000/v1',
        stripOriginHeader: true,
      },
      fastTranslationProvider: null,
    };

    await syncOriginStripRules(settings);

    expect(updateDynamicRules).toHaveBeenCalledTimes(1);
    const arg = updateDynamicRules.mock.calls[0][0];
    expect(arg.removeRuleIds).toEqual([DNR_RULE_ID_BASE]);
    expect(arg.addRules).toHaveLength(1);
    expect(arg.addRules[0]).toMatchObject({
      id: DNR_RULE_ID_BASE,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [{ header: 'Origin', operation: 'remove' }],
      },
      condition: {
        urlFilter: 'http://127.0.0.1:8000/*',
      },
    });
  });

  it('removes managed rules and adds none when stripOriginHeader is false', async () => {
    const settings: Settings = {
      ...DEFAULT_SETTINGS,
      primaryProvider: {
        ...DEFAULT_SETTINGS.primaryProvider,
        stripOriginHeader: false,
      },
    };
    await syncOriginStripRules(settings);
    const arg = updateDynamicRules.mock.calls[0][0];
    expect(arg.removeRuleIds).toEqual([DNR_RULE_ID_BASE]);
    expect(arg.addRules).toEqual([]);
  });
});
