import {
  extractTermPairs,
  formatTermsContextLine,
  selectRelevantTerms,
  type TermPair,
} from '../shared/utils/glossary';

const DEFAULT_MAX_CONTEXT_CHARS = 950;
const MAX_SNIPPET_CHARS = 220;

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

function parseExistingTermsLine(line: string, glossary: Map<string, TermPair>): void {
  const body = line.slice('[Terms]'.length).trim();
  if (!body) return;
  for (const part of body.split(';')) {
    const idx = part.indexOf('=>');
    if (idx <= 0) continue;
    const en = part.slice(0, idx).trim();
    const zh = part.slice(idx + 2).trim();
    if (!en || !zh) continue;
    const key = en.toLowerCase();
    if (!glossary.has(key)) {
      glossary.set(key, { en, zh });
    }
  }
}

/**
 * Merges DOM-derived preceding page context (`contextBefore`) with any cached blocks (both source
 * English and cached Chinese translations) in the current batch (`allTexts`) that were omitted
 * from `missingTexts`, preserving headings, immediate antecedents, previous Chinese continuity,
 * and established article-wide terminology.
 */
export function buildEffectiveBatchContext(
  contextBefore: string | undefined,
  allTexts: string[],
  missingIndices: number[],
  cachedTranslations?: Readonly<Record<number, string | undefined>>,
  maxChars: number = DEFAULT_MAX_CONTEXT_CHARS,
): string | undefined {
  if (missingIndices.length === 0) return undefined;

  const baseLines = (contextBefore ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const missingSet = new Set(missingIndices);
  const firstMissing = missingIndices[0];
  const missingTexts = missingIndices.map((idx) => allTexts[idx] ?? '');

  // Harvest established terminology from DOM [Terms] line + any cached Chinese translations in this batch
  const glossary = new Map<string, TermPair>();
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
        const key = pair.en.toLowerCase();
        if (!glossary.has(key)) {
          glossary.set(key, pair);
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

  let merged: string[];
  if (leadingCachedLines.length === 0 && interiorCachedLines.length === 0 && !addedCachedTerms) {
    merged = baseLines;
  } else {
    const headingLines = baseLines.filter((l) => l.startsWith('[Heading]'));
    const prevEnBaseLines = baseLines.filter((l) => l.startsWith('[Prev]'));
    const prevZhBaseLines = baseLines.filter((l) => l.startsWith('[Prev ZH]'));
    const otherBaseLines = baseLines.filter(
      (l) =>
        !l.startsWith('[Heading]') &&
        !l.startsWith('[Prev]') &&
        !l.startsWith('[Prev ZH]') &&
        !l.startsWith('[Terms]'),
    );

    const combinedPrevEn = [...prevEnBaseLines, ...leadingCachedLines].slice(-2);
    const prevZhLines = leadingCachedZhLine
      ? [leadingCachedZhLine]
      : leadingCachedLines.length === 0
        ? prevZhBaseLines.slice(-1)
        : [];

    const termsLine =
      glossary.size > 0
        ? formatTermsContextLine(selectRelevantTerms(glossary, missingTexts, 8), 260)
        : '';

    merged = [
      ...headingLines,
      ...combinedPrevEn,
      ...prevZhLines,
      ...otherBaseLines,
      ...interiorCachedLines,
      ...(termsLine ? [termsLine] : []),
    ];
  }

  if (merged.length === 0) return undefined;

  const out: string[] = [];
  let total = 0;
  for (const line of merged) {
    const sep = out.length > 0 ? 1 : 0;
    const remaining = maxChars - total - sep;
    if (remaining <= 20) break;
    const fitted = line.length <= remaining ? line : compactSnippet(line, remaining);
    if (!fitted) continue;
    out.push(fitted);
    total += sep + fitted.length;
  }

  return out.length > 0 ? out.join('\n') : undefined;
}
