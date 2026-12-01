import type { ProviderConfig, Settings } from '../shared/types/settings';

export const DNR_RULE_ID_BASE = 1000;
const DNR_RULE_ID_MAX = 1010;

export function extractHostFilter(baseUrl: string): string | null {
  try {
    const u = new URL(baseUrl.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return `${u.protocol}//${u.host}/*`;
  } catch {
    return null;
  }
}

export async function syncOriginStripRules(settings: Settings): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.declarativeNetRequest) {
    return;
  }

  const existing = await chrome.declarativeNetRequest.getDynamicRules();
  const removeRuleIds = existing
    .map((r) => r.id)
    .filter((id) => id >= DNR_RULE_ID_BASE && id < DNR_RULE_ID_MAX);

  const providers: ProviderConfig[] = [settings.primaryProvider];
  if (settings.fastTranslationProvider) {
    providers.push(settings.fastTranslationProvider);
  }

  const uniqueFilters = new Set<string>();
  for (const p of providers) {
    if (!p.stripOriginHeader) continue;
    const filter = extractHostFilter(p.baseUrl);
    if (filter) uniqueFilters.add(filter);
  }

  const addRules: chrome.declarativeNetRequest.Rule[] = Array.from(uniqueFilters).map(
    (urlFilter, idx) => ({
      id: DNR_RULE_ID_BASE + idx,
      priority: 1,
      action: {
        type: 'modifyHeaders' as chrome.declarativeNetRequest.RuleActionType,
        requestHeaders: [
          {
            header: 'Origin',
            operation: 'remove' as chrome.declarativeNetRequest.HeaderOperation,
          },
        ],
      },
      condition: {
        urlFilter,
        resourceTypes: [
          'xmlhttprequest' as chrome.declarativeNetRequest.ResourceType,
          'other' as chrome.declarativeNetRequest.ResourceType,
        ],
      },
    }),
  );

  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds,
    addRules,
  });
}
