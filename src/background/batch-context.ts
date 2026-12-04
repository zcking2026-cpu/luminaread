import type { ArticleContextLayers } from '../shared/types/context';
import {
  extractTermPairs,
  formatTermsContextLine,
  selectRelevantTerms,
  type TermPair,
} from '../shared/utils/glossary';
import { MAX_BATCH_CONTEXT_CHARS } from '../shared/validation/limits';

const DEFAULT_MAX_CONTEXT_CHARS = 950;
const MAX_SNIPPET_CHARS = 220;

export interface BuildBatchContextOptions {
  layers?: ArticleContextLayers;
  resolvedTerms?: readonly TermPair[];
  maxTerms?: number;
}

function compactSnippet(raw: string, maxChars: number = MAX_SNIPPET_CHARS): string {
  const cleaned = raw
    .replace(/\[\[\/?hl\]\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxChars) return cleaned;
  const slice = cleaned.slice(0, maxChars - 1);
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace >= Math.floor(maxChars * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${cut.trimEnd()}…`;
}

function normalizeGlossaryMapKey(en: string): string {
  return en.trim().replace(/\s+/g, ' ').toLowerCase();
}

function addGlossaryTermIfAbsent(glossary: Map<string, TermPair>, en: string, zh: string): boolean {
  const cleanEn = en.trim().replace(/\s+/g, ' ');
  const cleanZh = zh.trim();
  if (!cleanEn || !cleanZh) return false;
  const key = normalizeGlossaryMapKey(cleanEn);
  if (glossary.has(key)) return false;
  glossary.set(key, { en: cleanEn, zh: cleanZh });
  return true;
}

function parseExistingTermsLine(line: string, glossary: Map<string, TermPair>): void {
  const body = line.slice('[Terms]'.length).trim();
  if (!body) return;
  for (const part of body.split(';')) {
    const idx = part.indexOf('=>');
    if (idx <= 0) continue;
    addGlossaryTermIfAbsent(glossary, part.slice(0, idx), part.slice(idx + 2));
  }
}

function buildPageLayerLine(layers?: ArticleContextLayers): string | undefined {
  if (!layers) return undefined;
  const parts: string[] = [];
  if (layers.articleDomain) {
    parts.push(`领域: ${compactSnippet(layers.articleDomain, 40)}`);
  }
  const topic = layers.pageTopic ? compactSnippet(layers.pageTopic, 100) : '';
  if (topic) {
    parts.push(`主题: ${topic}`);
  }
  if (parts.length === 0) return undefined;
  return `[Page] ${parts.join(' | ')}`;
}

function appendLinesWithinBudget(
  out: string[],
  lines: readonly string[],
  maxTotalChars: number,
  currentTotal: number,
): number {
  let total = currentTotal;
  for (const line of lines) {
    const sep = out.length > 0 ? 1 : 0;
    const remaining = maxTotalChars - total - sep;
    if (remaining <= 20) break;
    const fitted = line.length <= remaining ? line : compactSnippet(line, remaining);
    if (!fitted) continue;
    out.push(fitted);
    total += sep + fitted.length;
  }
  return total;
}

/**
 * Merges 5-layer article context (Page -> Section -> Paragraph -> Terminology -> User Preference)
 * with DOM-derived preceding context (`contextBefore`) and cached blocks in the current batch
 * (`allTexts`), seeding authoritative `options.resolvedTerms` first so lower-confidence inferred
 * terms can never overwrite confirmed or domain terminology.
 */
export function buildEffectiveBatchContext(
  contextBefore: string | undefined,
  allTexts: string[],
  missingIndices: number[],
  cachedTranslations?: Readonly<Record<number, string | undefined>>,
  maxChars?: number,
  options?: BuildBatchContextOptions,
): string | undefined {
  if (missingIndices.length === 0) return undefined;

  const effectiveMaxChars =
    maxChars ?? (options !== undefined ? MAX_BATCH_CONTEXT_CHARS : DEFAULT_MAX_CONTEXT_CHARS);

  const baseLines = (contextBefore ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const missingSet = new Set(missingIndices);
  const firstMissing = missingIndices[0];
  const missingTexts = missingIndices.map((idx) => allTexts[idx] ?? '');

  // Seed authoritative resolvedTerms FIRST so DOM/cached inferred terms can never overwrite them.
  const glossary = new Map<string, TermPair>();
  if (options?.resolvedTerms) {
    for (const pair of options.resolvedTerms) {
      addGlossaryTermIfAbsent(glossary, pair.en, pair.zh);
    }
  }
  for (const line of baseLines) {
    if (line.startsWith('[Terms]')) {
      parseExistingTermsLine(line, glossary);
    }
  }
  let addedCachedTerms = false;
  if (cachedTranslations) {
    for (let i = 0; i < allTexts.length; i++) {
      if (missingSet.has(i)) continue;
      const zh = cachedTranslations[i];
      if (!zh) continue;
      for (const pair of extractTermPairs(zh)) {
        if (addGlossaryTermIfAbsent(glossary, pair.en, pair.zh)) {
          addedCachedTerms = true;
        }
      }
    }
  }

  // Cached blocks immediately preceding the first missing item in this batch
  const leadingCachedLines: string[] = [];
  let leadingCachedZhLine: string | undefined;
  if (firstMissing > 0) {
    const start = Math.max(0, firstMissing - 2);
    for (let i = start; i < firstMissing; i++) {
      const snippet = compactSnippet(allTexts[i] ?? '');
      if (snippet) {
        leadingCachedLines.push(`[Prev] ${snippet}`);
      }
    }
    const immediateZh = cachedTranslations?.[firstMissing - 1];
    if (immediateZh) {
      const zhSnippet = compactSnippet(immediateZh, 180);
      if (zhSnippet) {
        leadingCachedZhLine = `[Prev ZH] ${zhSnippet}`;
      }
    }
  }

  // Up to 2 interior cached blocks sitting right before a later missing item (e.g. missing [0, 2] -> cached [1])
  const interiorCachedLines: string[] = [];
  for (
    let localIdx = 1;
    localIdx < missingIndices.length && interiorCachedLines.length < 2;
    localIdx++
  ) {
    const origIdx = missingIndices[localIdx];
    const prevOrigIdx = origIdx - 1;
    if (prevOrigIdx >= 0 && !missingSet.has(prevOrigIdx)) {
      const snippet = compactSnippet(allTexts[prevOrigIdx] ?? '', 180);
      if (snippet) {
        interiorCachedLines.push(`[Before P${localIdx + 1}] ${snippet}`);
      }
    }
  }

  const hasOptionsPayload = Boolean(
    options &&
      (options.layers !== undefined ||
        (options.resolvedTerms !== undefined && options.resolvedTerms.length > 0) ||
        options.maxTerms !== undefined),
  );

  if (
    !hasOptionsPayload &&
    leadingCachedLines.length === 0 &&
    interiorCachedLines.length === 0 &&
    !addedCachedTerms
  ) {
    if (baseLines.length === 0) return undefined;
    const out: string[] = [];
    appendLinesWithinBudget(out, baseLines, effectiveMaxChars, 0);
    return out.length > 0 ? out.join('\n') : undefined;
  }

  const layers = options?.layers;
  const pageLayerLine = buildPageLayerLine(layers);
  const basePageLines = baseLines.filter((l) => l.startsWith('[Page]'));
  const pageLines = pageLayerLine ? [pageLayerLine] : basePageLines;

  const headingLines = baseLines.filter((l) => l.startsWith('[Heading]'));
  const extraHeading = layers?.sectionHeading ? compactSnippet(layers.sectionHeading, 120) : '';
  if (
    extraHeading &&
    !headingLines.some((h) => h.slice('[Heading]'.length).trim() === extraHeading)
  ) {
    headingLines.push(`[Heading] ${extraHeading}`);
  }
  const sectionBaseLines = baseLines.filter((l) => l.startsWith('[Section]'));
  const sectionPathSnippet = layers?.sectionPath ? compactSnippet(layers.sectionPath, 160) : '';
  if (
    sectionPathSnippet &&
    !sectionBaseLines.some((s) => s.slice('[Section]'.length).trim() === sectionPathSnippet)
  ) {
    sectionBaseLines.push(`[Section] ${sectionPathSnippet}`);
  }
  const sectionLines = [...headingLines, ...sectionBaseLines];

  const prevEnBaseLines = baseLines.filter((l) => l.startsWith('[Prev]'));
  const prevZhBaseLines = baseLines.filter((l) => l.startsWith('[Prev ZH]'));
  const otherBaseLines = baseLines.filter(
    (l) =>
      !l.startsWith('[Page]') &&
      !l.startsWith('[Heading]') &&
      !l.startsWith('[Section]') &&
      !l.startsWith('[Prev]') &&
      !l.startsWith('[Prev ZH]') &&
      !l.startsWith('[Terms]') &&
      !l.startsWith('[Pref]'),
  );

  const combinedPrevEn = [...prevEnBaseLines, ...leadingCachedLines].slice(-2);
  const prevZhLines = leadingCachedZhLine
    ? [leadingCachedZhLine]
    : leadingCachedLines.length === 0
      ? prevZhBaseLines.slice(-1)
      : [];
  const paragraphLines = [
    ...combinedPrevEn,
    ...prevZhLines,
    ...otherBaseLines,
    ...interiorCachedLines,
  ];

  const maxTerms = options?.maxTerms ?? (options !== undefined ? 12 : 8);
  const termsLineBudget = options !== undefined ? 380 : 260;
  const termsLine =
    glossary.size > 0
      ? formatTermsContextLine(selectRelevantTerms(glossary, missingTexts, maxTerms), termsLineBudget)
      : '';

  const basePrefLines = baseLines.filter((l) => l.startsWith('[Pref]'));
  const prefNote = layers?.userPreferenceNote
    ? compactSnippet(layers.userPreferenceNote, 160)
    : '';
  const userPrefLines = prefNote ? [`[Pref] ${prefNote}`] : basePrefLines;

  const headLines = [...pageLines, ...sectionLines];
  const tailLines = [...(termsLine ? [termsLine] : []), ...userPrefLines];

  if (headLines.length === 0 && paragraphLines.length === 0 && tailLines.length === 0) {
    return undefined;
  }

  const out: string[] = [];
  let total = appendLinesWithinBudget(out, headLines, effectiveMaxChars, 0);

  // Reserve bounded budget for Terminology & User layers so verbose paragraph antecedents never starve them
  const tailNaturalLen = tailLines.reduce(
    (sum, line, idx) => sum + line.length + (idx > 0 || out.length > 0 ? 1 : 0),
    0,
  );
  const tailReserved =
    tailLines.length === 0
      ? 0
      : Math.min(tailNaturalLen, Math.floor(effectiveMaxChars * 0.45));
  const middleBudget = Math.max(total, effectiveMaxChars - tailReserved);

  total = appendLinesWithinBudget(out, paragraphLines, middleBudget, total);
  appendLinesWithinBudget(out, tailLines, effectiveMaxChars, total);

  return out.length > 0 ? out.join('\n') : undefined;
}
