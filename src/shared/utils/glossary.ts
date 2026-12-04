import type { ConfirmedTermExpectation } from '../types/quality';
import {
  getBuiltinDomainGlossaryEntries,
  type BuiltinGlossaryDomain,
  type BuiltinGlossaryEntry,
} from './domain-glossary';
import { normalizePageUrl } from './url';

export interface TermPair {
  en: string;
  zh: string;
}

export type GlossaryTierSource =
  | 'user_article'
  | 'user_site'
  | 'user_global'
  | 'builtin_domain'
  | 'article_inferred';

export interface GlossaryConflictItem {
  sourceTerm: string;
  winnerTranslation: string;
  winnerSource: GlossaryTierSource;
  conflictingTranslation: string;
  conflictingSource: GlossaryTierSource;
}

export interface EffectiveGlossaryResult {
  matchedTerms: TermPair[];
  confirmedExpectations: ConfirmedTermExpectation[];
  glossarySig: string;
  conflicts: GlossaryConflictItem[];
}

const LEADING_MULTI_GLUE_REGEX =
  /^(?:通过|配合|使用|采用|利用|基于|结合|关于|涉及|进行|实现|提供|称为|叫做|是指|例如|比如|譬如|就像|所谓|以及|或者|包括|用于|借助|改用|换成|引入|开启|关闭|设置|调整|提高|降低|减少|增加|运用)+/;

const LEADING_CJK_GLUE_REGEX =
  /^[用在对于将把为由经让使向从按及和与或的了是有并且而也都就才再已先更最该此每各其]+/;

const GENERIC_ZH_WORDS = new Set([
  '端口',
  '地址',
  '状态',
  '日志',
  '节点',
  '内容',
  '数据',
  '结果',
  '方式',
  '方法',
  '问题',
  '工具',
  '系统',
  '模型',
  '文本',
  '输出',
  '输入',
  '任务',
  '示例',
  '例子',
  '步骤',
]);

/**
 * Extracts established `中文（English）` concept pairs from a translated Chinese block so
 * subsequent batches on the same page reuse identical Chinese terminology.
 */
export function extractTermPairs(zhText: string): TermPair[] {
  if (!zhText) return [];
  const cleaned = zhText
    .replace(/\[\[\/?hl\]\]/g, '')
    .replace(/\*\*/g, '');

  const results: TermPair[] = [];
  const seen = new Set<string>();
  const regex = /([\u4e00-\u9fff][\u4e00-\u9fff0-9\s]{1,15})[（(]([A-Za-z][A-Za-z0-9\s\-/+]{1,36})[）)]/g;

  for (const match of cleaned.matchAll(regex)) {
    const rawZh = match[1].replace(/\s+/g, ' ').trim();
    const en = match[2].replace(/\s+/g, ' ').trim();
    if (!/[A-Za-z].*[A-Za-z]/.test(en)) continue;
    if (/^\d/.test(en) || /https?:\/\//i.test(en)) continue;

    let zh = rawZh;
    let prev = '';
    while (zh !== prev) {
      prev = zh;
      zh = zh
        .replace(LEADING_MULTI_GLUE_REGEX, '')
        .replace(LEADING_CJK_GLUE_REGEX, '')
        .trim();
    }
    const cjkCount = (zh.match(/[\u4e00-\u9fff]/g) ?? []).length;
    if (cjkCount < 2 || zh.length > 14) continue;
    if (GENERIC_ZH_WORDS.has(zh)) continue;

    // Skip short all-caps acronyms paired with short generic nouns (e.g. "端口（SSH）")
    // while keeping genuine expansions like "检索增强生成（RAG）".
    const isShortAllCaps = /^[A-Z0-9-]+$/.test(en) && en.length <= 4;
    if (isShortAllCaps && cjkCount < 4) continue;

    const key = en.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({ en, zh });
  }

  return results;
}

/**
 * Selects up to `maxTerms` glossary entries, prioritizing terms that appear in `batchTexts`,
 * followed by the most recently established terms on the page.
 */
export function selectRelevantTerms(
  glossary: ReadonlyMap<string, TermPair>,
  batchTexts: string[],
  maxTerms: number = 8,
): TermPair[] {
  if (glossary.size === 0) return [];
  const haystack = batchTexts.join('\n').toLowerCase();
  const matched: TermPair[] = [];
  const matchedKeys = new Set<string>();

  for (const [key, pair] of glossary.entries()) {
    if (haystack.includes(key)) {
      matched.push(pair);
      matchedKeys.add(key);
      if (matched.length >= maxTerms) return matched;
    } else {
      // Also match individual hyphenated/multi-word head tokens (e.g. "one-shot" inside "one-shot prompting")
      const head = key.split(/\s+/)[0];
      if (head && head.length >= 4 && haystack.includes(head)) {
        matched.push(pair);
        matchedKeys.add(key);
        if (matched.length >= maxTerms) return matched;
      }
    }
  }

  const recentLimit = Math.min(maxTerms, matched.length + 4);
  const allEntries = Array.from(glossary.entries()).reverse();
  for (const [key, pair] of allEntries) {
    if (matched.length >= recentLimit) break;
    if (matchedKeys.has(key)) continue;
    matched.push(pair);
    matchedKeys.add(key);
  }

  return matched;
}

export function formatTermsContextLine(pairs: TermPair[], maxChars: number = 260): string {
  if (pairs.length === 0) return '';
  const parts: string[] = [];
  let len = '[Terms] '.length;
  for (const { en, zh } of pairs) {
    const item = `${en} => ${zh}`;
    const sep = parts.length > 0 ? '; ' : '';
    if (len + sep.length + item.length > maxChars) break;
    parts.push(item);
    len += sep.length + item.length;
  }
  return parts.length > 0 ? `[Terms] ${parts.join('; ')}` : '';
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compareStringsLex(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function djb2_32(input: string): number {
  let hash = 5381;
  for (let i = 0; i < input.length; i += 1) {
    hash = (Math.imul(hash, 33) ^ input.charCodeAt(i)) >>> 0;
  }
  return hash >>> 0;
}

export function normalizeGlossaryTerm(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function matchGlossaryTermInText(term: string, text: string): boolean {
  const collapsed = term.trim().replace(/\s+/g, ' ');
  if (!collapsed || !text) return false;
  const pattern = escapeRegExp(collapsed).replace(/\s+/g, '\\s+');
  const regex = new RegExp(`(?<![A-Za-z0-9_-])${pattern}(?![A-Za-z0-9_-])`, 'i');
  return regex.test(text);
}

export function computeGlossarySignature(
  pairs: ReadonlyArray<{ sourceTerm: string; targetTranslation: string }>,
): string {
  if (pairs.length === 0) return '';
  const canonicalEntries: Array<{ normSource: string; target: string }> = [];
  for (const pair of pairs) {
    const normSource = normalizeGlossaryTerm(pair.sourceTerm);
    const target = pair.targetTranslation.trim();
    if (!normSource || !target) continue;
    canonicalEntries.push({ normSource, target });
  }
  if (canonicalEntries.length === 0) return '';

  canonicalEntries.sort((a, b) => {
    const bySource = compareStringsLex(a.normSource, b.normSource);
    if (bySource !== 0) return bySource;
    return compareStringsLex(a.target, b.target);
  });

  const canonical = canonicalEntries
    .map((entry) => `${entry.normSource}\u001f${entry.target}`)
    .join('\u001e');
  const h1 = fnv1a32(canonical).toString(16).padStart(8, '0');
  const h2 = djb2_32(canonical).toString(16).padStart(8, '0');
  return `${h1}${h2}`;
}

interface GlossaryCandidate {
  sourceTerm: string;
  normalizedSourceTerm: string;
  targetTranslation: string;
  alternatives: string[];
  tier: GlossaryTierSource;
  rank: number;
  confirmed: boolean;
  updatedAt: number;
  id: string;
}

function normalizeHttpPageScopeKey(raw?: string): string {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.origin === 'null') {
      return '';
    }
    return normalizePageUrl(trimmed);
  } catch {
    return normalizePageUrl(trimmed);
  }
}

function normalizeOriginScopeKey(raw?: string): string {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.origin === 'null') {
      return '';
    }
    return parsed.origin.toLowerCase();
  } catch {
    return '';
  }
}

function compareCandidates(a: GlossaryCandidate, b: GlossaryCandidate): number {
  if (a.rank !== b.rank) return b.rank - a.rank;
  if (a.confirmed !== b.confirmed) return a.confirmed ? -1 : 1;
  if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
  const byId = compareStringsLex(a.id, b.id);
  if (byId !== 0) return byId;
  return compareStringsLex(a.targetTranslation, b.targetTranslation);
}

export function resolveEffectiveGlossaryForText(params: {
  text: string;
  userEntries: readonly BuiltinGlossaryEntry[];
  inferredTerms?: readonly TermPair[];
  pageUrl?: string;
  siteOrigin?: string;
  domain?: BuiltinGlossaryDomain;
  includeBuiltinDomain?: boolean;
}): EffectiveGlossaryResult {
  const text = params.text ?? '';
  if (!text.trim()) {
    return {
      matchedTerms: [],
      confirmedExpectations: [],
      glossarySig: '',
      conflicts: [],
    };
  }

  const normalizedPageUrl = normalizeHttpPageScopeKey(params.pageUrl);
  const normalizedSiteOrigin =
    normalizeOriginScopeKey(params.siteOrigin) || normalizeOriginScopeKey(params.pageUrl);

  const grouped = new Map<string, GlossaryCandidate[]>();
  const addCandidate = (candidate: GlossaryCandidate): void => {
    if (!candidate.normalizedSourceTerm || !candidate.targetTranslation) return;
    if (!matchGlossaryTermInText(candidate.sourceTerm, text)) return;
    const list = grouped.get(candidate.normalizedSourceTerm);
    if (list) {
      list.push(candidate);
    } else {
      grouped.set(candidate.normalizedSourceTerm, [candidate]);
    }
  };

  for (const entry of params.userEntries) {
    const sourceTerm = entry.sourceTerm.trim().replace(/\s+/g, ' ');
    const normalizedSourceTerm = normalizeGlossaryTerm(
      entry.normalizedSourceTerm || sourceTerm,
    );
    const targetTranslation = entry.targetTranslation.trim();
    if (!sourceTerm || !normalizedSourceTerm || !targetTranslation) continue;

    let tier: GlossaryTierSource;
    let rank: number;
    if (entry.source === 'builtin_domain') {
      tier = 'builtin_domain';
      rank = 2;
    } else if (entry.scope === 'article') {
      if (!normalizedPageUrl || normalizeHttpPageScopeKey(entry.scopeKey) !== normalizedPageUrl) {
        continue;
      }
      tier = 'user_article';
      rank = 5;
    } else if (entry.scope === 'site') {
      if (!normalizedSiteOrigin || normalizeOriginScopeKey(entry.scopeKey) !== normalizedSiteOrigin) {
        continue;
      }
      tier = 'user_site';
      rank = 4;
    } else {
      tier = 'user_global';
      rank = 3;
    }

    addCandidate({
      sourceTerm,
      normalizedSourceTerm,
      targetTranslation,
      alternatives: Array.isArray(entry.alternatives)
        ? entry.alternatives.map((a) => a.trim()).filter(Boolean)
        : [],
      tier,
      rank,
      confirmed: entry.confirmed !== false,
      updatedAt: Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0,
      id: entry.id,
    });
  }

  if (params.includeBuiltinDomain === true && params.domain && params.domain !== 'general') {
    for (const entry of getBuiltinDomainGlossaryEntries(params.domain)) {
      addCandidate({
        sourceTerm: entry.sourceTerm,
        normalizedSourceTerm: entry.normalizedSourceTerm,
        targetTranslation: entry.targetTranslation,
        alternatives: [...entry.alternatives],
        tier: 'builtin_domain',
        rank: 2,
        confirmed: true,
        updatedAt: entry.updatedAt,
        id: entry.id,
      });
    }
  }

  const inferredTerms = params.inferredTerms ?? [];
  for (let i = 0; i < inferredTerms.length; i += 1) {
    const pair = inferredTerms[i];
    if (!pair) continue;
    const sourceTerm = pair.en.trim().replace(/\s+/g, ' ');
    const normalizedSourceTerm = normalizeGlossaryTerm(sourceTerm);
    const targetTranslation = pair.zh.trim();
    if (!sourceTerm || !normalizedSourceTerm || !targetTranslation) continue;

    addCandidate({
      sourceTerm,
      normalizedSourceTerm,
      targetTranslation,
      alternatives: [],
      tier: 'article_inferred',
      rank: 1,
      confirmed: false,
      updatedAt: 0,
      id: `inferred:${i}:${normalizedSourceTerm}`,
    });
  }

  const sortedNormalizedKeys = Array.from(grouped.keys()).sort(compareStringsLex);
  const matchedTerms: TermPair[] = [];
  const confirmedExpectations: ConfirmedTermExpectation[] = [];
  const conflicts: GlossaryConflictItem[] = [];
  const signaturePairs: Array<{ sourceTerm: string; targetTranslation: string }> = [];

  for (const normKey of sortedNormalizedKeys) {
    const candidates = grouped.get(normKey);
    if (!candidates || candidates.length === 0) continue;
    candidates.sort(compareCandidates);
    const winner = candidates[0];

    matchedTerms.push({
      en: winner.sourceTerm,
      zh: winner.targetTranslation,
    });
    signaturePairs.push({
      sourceTerm: winner.sourceTerm,
      targetTranslation: winner.targetTranslation,
    });

    const isConfirmedWinner =
      winner.tier === 'article_inferred'
        ? false
        : winner.tier === 'builtin_domain'
          ? params.includeBuiltinDomain === true && winner.confirmed
          : winner.confirmed;

    if (isConfirmedWinner) {
      confirmedExpectations.push({
        sourceTerm: winner.sourceTerm,
        targetTranslation: winner.targetTranslation,
        ...(winner.alternatives.length > 0 ? { alternatives: winner.alternatives } : {}),
      });
    }

    for (let i = 1; i < candidates.length; i += 1) {
      const other = candidates[i];
      if (other.targetTranslation !== winner.targetTranslation) {
        conflicts.push({
          sourceTerm: winner.sourceTerm,
          winnerTranslation: winner.targetTranslation,
          winnerSource: winner.tier,
          conflictingTranslation: other.targetTranslation,
          conflictingSource: other.tier,
        });
      }
    }
  }

  return {
    matchedTerms,
    confirmedExpectations,
    glossarySig: computeGlossarySignature(signaturePairs),
    conflicts,
  };
}
