import type { ProviderConfig, TranslationStyle } from '../types/settings';

const ALLOWED_DOC_QUERY_KEYS = new Set([
  'id',
  'v',
  'p',
  'page',
  'chapter',
  'lesson',
  'section',
  'article',
  'doc',
  'slug',
  'room',
  'tab',
  'issue',
  'pr',
]);

const MAX_QUERY_VALUE_LENGTH = 128;
const JWT_LIKE_REGEX = /^eyJ[A-Za-z0-9_-]+\./;

function filterAndSortSearchParams(params: URLSearchParams): string {
  const kept: Array<[string, string]> = [];
  for (const [key, value] of params.entries()) {
    const lowerKey = key.toLowerCase();
    if (!ALLOWED_DOC_QUERY_KEYS.has(lowerKey)) continue;
    if (value.length > MAX_QUERY_VALUE_LENGTH) continue;
    if (JWT_LIKE_REGEX.test(value)) continue;
    kept.push([key, value]);
  }

  if (kept.length === 0) return '';

  kept.sort((a, b) => {
    const ka = a[0].toLowerCase();
    const kb = b[0].toLowerCase();
    if (ka !== kb) return ka < kb ? -1 : 1;
    if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
    return 0;
  });

  const rebuilt = new URLSearchParams();
  for (const [key, value] of kept) {
    rebuilt.append(key, value);
  }
  const serialized = rebuilt.toString();
  return serialized ? `?${serialized}` : '';
}

export function normalizeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const url = new URL(trimmed);
    const origin =
      url.origin !== 'null'
        ? url.origin
        : `${url.protocol.toLowerCase()}//${url.host.toLowerCase()}`;
    const pathname = url.pathname.replace(/\/+$/, '');
    return `${origin}${pathname}`;
  } catch {
    return trimmed.replace(/\/+$/, '');
  }
}

export function normalizePageUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const url = new URL(trimmed);
    const origin =
      url.origin !== 'null'
        ? url.origin
        : `${url.protocol.toLowerCase()}//${url.host.toLowerCase()}`;
    const base = `${origin}${url.pathname}`;
    const query = filterAndSortSearchParams(url.searchParams);

    let hashRoute = '';
    if (url.hash.startsWith('#/') || url.hash.startsWith('#!')) {
      const qIdx = url.hash.indexOf('?');
      const hashPath = qIdx >= 0 ? url.hash.slice(0, qIdx) : url.hash;
      const hashQueryRaw = qIdx >= 0 ? url.hash.slice(qIdx + 1) : '';
      const filteredHashQuery = hashQueryRaw
        ? filterAndSortSearchParams(new URLSearchParams(hashQueryRaw))
        : '';
      hashRoute = `${hashPath}${filteredHashQuery}`;
    }

    return `${base}${query}${hashRoute}`;
  } catch {
    return trimmed;
  }
}

export function makeProviderFingerprint(
  provider: Pick<ProviderConfig, 'type' | 'baseUrl' | 'model'>,
): string {
  return `${provider.type}|${normalizeBaseUrl(provider.baseUrl)}|${provider.model.trim()}`;
}

/**
 * Collision-free translation cache profile identifier:
 * - 'standard' with empty glossarySig uses bare baseFp for lossless DB v3/v4 upgrade compatibility.
 * - Non-standard styles use the reserved `style:<style>|` prefix strictly outside all ProviderType
 *   prefixes ('openai-compatible|', 'gemini|', 'anthropic|') so no model ID can ever alias it.
 * - Non-empty glossarySig appends `|gloss:<sig>` for Phase 2 pre-lookup terminology isolation.
 */
export function makeResolvedCacheProfile(identity: {
  providerFingerprint: string;
  effectiveStyle: TranslationStyle;
  glossarySig?: string;
}): string {
  const baseFp = identity.providerFingerprint.trim();
  const stylePart =
    identity.effectiveStyle === 'standard'
      ? baseFp
      : `style:${identity.effectiveStyle}|${baseFp}`;
  const gloss = identity.glossarySig?.trim();
  return gloss ? `${stylePart}|gloss:${gloss}` : stylePart;
}

export function makeTranslationCacheProfile(
  provider: Pick<ProviderConfig, 'type' | 'baseUrl' | 'model'>,
  style: TranslationStyle = 'standard',
  glossarySig: string = '',
): string {
  return makeResolvedCacheProfile({
    providerFingerprint: makeProviderFingerprint(provider),
    effectiveStyle: style,
    glossarySig,
  });
}
