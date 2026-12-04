import type {
  FollowUpMeta,
  ImitationFeedbackMeta,
  ParsedSentencePayload,
  ParsedWordPayload,
} from '../types/messages';
import type { SentencePuzzle } from '../types/puzzle';
import type { SectionAlignmentSource } from '../types/quality';
import {
  validateFollowUpMeta,
  validateImitationFeedbackMeta,
  validatePositionalBatchTranslations,
  validateSentenceAnalysisOutput,
  validateSentencePuzzleOutput,
  validateWordAnalysisOutput,
} from '../validation/llm-output-schemas';

export const META_DELIMITER = '<<<LUMINAREAD_JSON>>>';
export const SECTION_MARKER_PREFIX = '<<<P';
export const SECTION_MARKER_REGEX = /^[ \t]*<<<P(\d+)>>>[ \t]*/gm;
export const MAX_META_JSON_CHARS = 8_192;
export const MAX_ANALYSIS_META_JSON_CHARS = 24_576;

export function splitStreamProseAndMeta(
  raw: string,
  options?: { streaming?: boolean },
): { prose: string; metaJson: string | null; hasDelimiter: boolean } {
  const exactIdx = raw.indexOf(META_DELIMITER);
  if (exactIdx >= 0) {
    return {
      prose: raw.slice(0, exactIdx).trimEnd(),
      metaJson: raw.slice(exactIdx + META_DELIMITER.length).trim(),
      hasDelimiter: true,
    };
  }

  // Hide any partial prefix of META_DELIMITER accumulating at the tail while streaming
  // (down to single "<" when streaming=true so split "<" + "<<" + "<LUMINAREAD_JSON>>>" never flashes)
  const minPrefixLen = options?.streaming ? 1 : 3;
  const maxCheck = Math.min(raw.length, META_DELIMITER.length - 1);
  for (let len = maxCheck; len >= minPrefixLen; len--) {
    if (raw.endsWith(META_DELIMITER.slice(0, len))) {
      return {
        prose: raw.slice(0, raw.length - len).trimEnd(),
        metaJson: null,
        hasDelimiter: false,
      };
    }
  }

  return { prose: raw, metaJson: null, hasDelimiter: false };
}

export function getStreamingProsePrefix(raw: string): string {
  return splitStreamProseAndMeta(raw, { streaming: true }).prose;
}

export function splitStreamOutput(raw: string): { prose: string; jsonText: string | null } {
  const { prose, metaJson } = splitStreamProseAndMeta(raw, { streaming: false });
  return { prose, jsonText: metaJson };
}

function extractJsonObject(text: string): unknown | null {
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch {
    // Try finding outermost braces or brackets in case the model added trailing prose
    const firstObj = cleaned.indexOf('{');
    const lastObj = cleaned.lastIndexOf('}');
    if (firstObj >= 0 && lastObj > firstObj) {
      try {
        return JSON.parse(cleaned.slice(firstObj, lastObj + 1));
      } catch {
        // fall through
      }
    }
    const firstArr = cleaned.indexOf('[');
    const lastArr = cleaned.lastIndexOf(']');
    if (firstArr >= 0 && lastArr > firstArr) {
      try {
        return JSON.parse(cleaned.slice(firstArr, lastArr + 1));
      } catch {
        // fall through
      }
    }
    return null;
  }
}

export function parseWordAnalysis(
  raw: string,
  fallbackWord: string,
): { prose: string; structured: ParsedWordPayload | null } {
  const { prose, jsonText } = splitStreamOutput(raw);
  const trimmedJson = jsonText?.trim();
  if (!trimmedJson || trimmedJson.length > MAX_ANALYSIS_META_JSON_CHARS) {
    return { prose, structured: null };
  }

  const parsed = extractJsonObject(trimmedJson);
  return {
    prose,
    structured: validateWordAnalysisOutput(parsed, fallbackWord),
  };
}

export function parseSentenceAnalysis(
  raw: string,
): { prose: string; structured: ParsedSentencePayload | null } {
  const { prose, jsonText } = splitStreamOutput(raw);
  const trimmedJson = jsonText?.trim();
  if (!trimmedJson || trimmedJson.length > MAX_ANALYSIS_META_JSON_CHARS) {
    return { prose, structured: null };
  }

  const parsed = extractJsonObject(trimmedJson);
  return {
    prose,
    structured: validateSentenceAnalysisOutput(parsed),
  };
}

export function parseFollowUpMeta(metaJson: string): FollowUpMeta | null {
  const trimmed = metaJson.trim();
  if (!trimmed || trimmed.length > MAX_META_JSON_CHARS) {
    return null;
  }
  const parsed = extractJsonObject(trimmed);
  return validateFollowUpMeta(parsed);
}

export function parseImitationFeedbackMeta(metaJson: string): ImitationFeedbackMeta | null {
  const trimmed = metaJson.trim();
  if (!trimmed || trimmed.length > MAX_META_JSON_CHARS) {
    return null;
  }
  const parsed = extractJsonObject(trimmed);
  return validateImitationFeedbackMeta(parsed);
}

function parseTopLevelJsonArray(text: string): unknown[] | null {
  const cleaned = stripOuterCodeFences(text).trim();
  if (!cleaned.startsWith('[') || !cleaned.endsWith(']')) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(cleaned);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const BRACKETED_SECTION_LINE_REGEX = /^\[(\d+)\]\s+(.*)$/;
const PLAIN_NUMBERED_LINE_REGEX = /^(\d+)[.)、]\s+(.*)$/;

export interface ParsedSectionEntry {
  text: string;
  alignmentSource: SectionAlignmentSource;
  lateDuplicateConflict?: boolean;
}

export type DetailedBatchParseResult = Record<number, ParsedSectionEntry>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sanitizeBatchItemText(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const validated = validatePositionalBatchTranslations([value], 1);
  return validated?.[0] ?? null;
}

function parseKeyedSectionIndex(rawId: unknown, expectedCount: number): number | null {
  let sectionNumber: number;
  if (typeof rawId === 'number') {
    if (!Number.isInteger(rawId)) {
      return null;
    }
    sectionNumber = rawId;
  } else if (typeof rawId === 'string') {
    const match = rawId.trim().match(/^(?:P)?(\d+)$/i);
    if (!match) {
      return null;
    }
    sectionNumber = Number(match[1]);
    if (!Number.isSafeInteger(sectionNumber)) {
      return null;
    }
  } else {
    return null;
  }
  if (sectionNumber < 1 || sectionNumber > expectedCount) {
    return null;
  }
  return sectionNumber - 1;
}

function parseKeyedJsonBatchTranslations(
  parsedArray: readonly unknown[],
  expectedCount: number,
): DetailedBatchParseResult | null {
  if (parsedArray.length === 0 || expectedCount <= 0) {
    return null;
  }
  if (expectedCount === 1 && parsedArray.length !== 1) {
    return null;
  }

  const seenIndices = new Set<number>();
  const result: DetailedBatchParseResult = {};

  for (let i = 0; i < parsedArray.length; i += 1) {
    const entry = parsedArray[i];
    if (!isPlainObject(entry)) {
      return null;
    }
    const rawId = Object.prototype.hasOwnProperty.call(entry, 'id') ? entry.id : undefined;
    const idx = parseKeyedSectionIndex(rawId, expectedCount);
    if (idx === null || seenIndices.has(idx)) {
      return null;
    }

    const rawText =
      Object.prototype.hasOwnProperty.call(entry, 'text') && entry.text !== undefined
        ? entry.text
        : Object.prototype.hasOwnProperty.call(entry, 'translation')
          ? entry.translation
          : undefined;
    const text = sanitizeBatchItemText(rawText);
    if (!text) {
      return null;
    }

    seenIndices.add(idx);
    result[idx] = { text, alignmentSource: 'keyed_json' };
  }

  return seenIndices.size > 0 ? result : null;
}

function countInRangeHeaders(
  lines: readonly string[],
  regex: RegExp,
  expectedCount: number,
): Map<number, number> {
  const counts = new Map<number, number>();
  for (const line of lines) {
    const match = line.match(regex);
    if (!match) continue;
    const num = Number(match[1]);
    if (num >= 1 && num <= expectedCount) {
      counts.set(num, (counts.get(num) ?? 0) + 1);
    }
  }
  return counts;
}

function hasDuplicateCounts(counts: ReadonlyMap<number, number>): boolean {
  for (const count of counts.values()) {
    if (count > 1) {
      return true;
    }
  }
  return false;
}

function tryGroupNumberedSections(
  lines: readonly string[],
  regex: RegExp,
  expectedCount: number,
  options: { requireUniqueNumbers: boolean; strictSequence: boolean },
): string[] | null {
  if (options.requireUniqueNumbers) {
    const counts = countInRangeHeaders(lines, regex, expectedCount);
    if ((counts.get(1) ?? 0) !== 1 || hasDuplicateCounts(counts)) {
      return null;
    }
  }

  const groupLines: string[][] = [];
  let nextExpected = 1;

  for (const line of lines) {
    const match = line.match(regex);
    if (match) {
      const num = Number(match[1]);
      if (nextExpected <= expectedCount && num === nextExpected) {
        groupLines.push([match[2].trimEnd()]);
        nextExpected += 1;
        continue;
      }
      if (options.strictSequence) {
        return null;
      }
    }

    if (groupLines.length > 0) {
      const trimmedLine = line.trimEnd();
      if (trimmedLine.length > 0) {
        groupLines[groupLines.length - 1].push(trimmedLine);
      }
    }
  }

  if (groupLines.length === 0) {
    return null;
  }
  const trimmed = groupLines
    .slice(0, expectedCount)
    .map((group) => group.join('\n').trim());
  if (trimmed.every((item) => item.length === 0)) {
    return null;
  }
  return trimmed;
}

function toDetailedEntryMap(
  items: readonly string[],
  limit: number,
  alignmentSource: SectionAlignmentSource,
): DetailedBatchParseResult {
  const result: DetailedBatchParseResult = {};
  for (let i = 0; i < items.length && i < limit; i += 1) {
    const text = items[i]?.trim();
    if (text) {
      result[i] = { text, alignmentSource };
    }
  }
  return result;
}

export function parseBatchTranslationsDetailed(
  raw: string,
  expectedCount: number,
): DetailedBatchParseResult {
  const limit = Number.isFinite(expectedCount) && expectedCount > 0 ? Math.floor(expectedCount) : 0;
  if (limit <= 0) return {};
  const unwrapped = stripOuterWrappers(raw).trim();
  if (!unwrapped) return {};

  const parsedArray = parseTopLevelJsonArray(unwrapped);

  if (limit === 1) {
    if (parsedArray !== null) {
      const keyed = parseKeyedJsonBatchTranslations(parsedArray, 1);
      if (keyed !== null) {
        return keyed;
      }
      if (parsedArray.length === 1) {
        const singleFromJson = sanitizeBatchItemText(parsedArray[0]);
        if (singleFromJson) {
          return { 0: { text: singleFromJson, alignmentSource: 'single_item' } };
        }
      }
      return {};
    }

    const single = unwrapped.replace(/^\[1\]\s+/, '').trim();
    return single ? { 0: { text: single, alignmentSource: 'single_item' } } : {};
  }

  if (parsedArray !== null) {
    const keyed = parseKeyedJsonBatchTranslations(parsedArray, limit);
    if (keyed !== null) {
      return keyed;
    }
    if (parsedArray.some((entry) => isPlainObject(entry))) {
      return {};
    }
    const slots = validatePositionalBatchTranslations(parsedArray, limit);
    if (!slots) {
      return {};
    }
    const positionalResult: DetailedBatchParseResult = {};
    for (let i = 0; i < slots.length; i += 1) {
      const text = slots[i];
      if (text) {
        positionalResult[i] = { text, alignmentSource: 'positional_json' };
      }
    }
    return positionalResult;
  }

  const lines = unwrapped.split(/\r?\n/);

  const bracketed = tryGroupNumberedSections(lines, BRACKETED_SECTION_LINE_REGEX, limit, {
    requireUniqueNumbers: true,
    strictSequence: true,
  });
  if (bracketed && bracketed.length > 0) {
    return toDetailedEntryMap(bracketed, limit, 'numbered_list');
  }

  const plainNumbered = tryGroupNumberedSections(lines, PLAIN_NUMBERED_LINE_REGEX, limit, {
    requireUniqueNumbers: true,
    strictSequence: true,
  });
  if (plainNumbered && plainNumbered.length > 0) {
    return toDetailedEntryMap(plainNumbered, limit, 'numbered_list');
  }

  if (
    hasDuplicateCounts(countInRangeHeaders(lines, BRACKETED_SECTION_LINE_REGEX, limit)) ||
    hasDuplicateCounts(countInRangeHeaders(lines, PLAIN_NUMBERED_LINE_REGEX, limit))
  ) {
    return {};
  }

  const paragraphs = unwrapped
    .split(/\r?\n\s*\r?\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (paragraphs.length >= limit) {
    return toDetailedEntryMap(paragraphs.slice(0, limit), limit, 'line_split');
  }

  const nonEmptyLines = lines.map((line) => line.trim()).filter(Boolean);
  return toDetailedEntryMap(nonEmptyLines.slice(0, limit), limit, 'line_split');
}

export function parseBatchTranslations(raw: string, expectedCount: number): string[] {
  if (expectedCount <= 0) return [];
  const unwrapped = stripOuterWrappers(raw).trim();
  if (!unwrapped) return [];

  // Only treat as JSON array when the response itself is a top-level JSON array,
  // never plucking an incidental "[1, 2]" array embedded inside translated prose (F-014).
  // Preserve positional slot alignment so an invalid early element never shifts later indices (F-008).
  const parsedArray = parseTopLevelJsonArray(unwrapped);
  if (parsedArray !== null) {
    const keyed = parseKeyedJsonBatchTranslations(parsedArray, expectedCount);
    if (keyed !== null) {
      let maxIdx = -1;
      for (const key of Object.keys(keyed)) {
        const idx = Number(key);
        if (idx > maxIdx) maxIdx = idx;
      }
      if (maxIdx < 0) return [];
      const mapped = new Array<string>(maxIdx + 1).fill('');
      for (const [key, entry] of Object.entries(keyed)) {
        mapped[Number(key)] = entry.text;
      }
      return mapped;
    }
    const slots = validatePositionalBatchTranslations(parsedArray, expectedCount);
    return slots ? slots.map((slot) => slot ?? '') : [];
  }

  // Single-section response without <<<P1>>>: NEVER split on newlines and truncate bullets 2..N.
  // F-014: Strip ONLY an explicit leading "[1] " bracket wrapper, never stripping a real "1. " list item.
  if (expectedCount === 1) {
    const single = unwrapped.replace(/^\[1\]\s+/, '').trim();
    return single ? [single] : [];
  }

  // Group multi-line numbered blocks only on unindented sequential headers (1..expectedCount).
  // Prefer unambiguous bracketed [k] headers first; for plain "k." headers, reject ambiguous
  // unindented sublists where ANY in-range section number repeats (F-003 / F-009).
  const lines = unwrapped.split(/\r?\n/);

  const bracketed = tryGroupNumberedSections(lines, BRACKETED_SECTION_LINE_REGEX, expectedCount, {
    requireUniqueNumbers: false,
    strictSequence: false,
  });
  if (bracketed && bracketed.length > 0) {
    return bracketed;
  }

  const plainNumbered = tryGroupNumberedSections(lines, PLAIN_NUMBERED_LINE_REGEX, expectedCount, {
    requireUniqueNumbers: true,
    strictSequence: false,
  });
  if (plainNumbered && plainNumbered.length > 0) {
    return plainNumbered;
  }

  // F-003 + F-009: Reject ambiguous responses where ANY unindented in-range plain section number
  // (1..expectedCount) repeats BEFORE running either the blank-line or single-line heuristic fallback.
  if (hasDuplicateCounts(countInRangeHeaders(lines, PLAIN_NUMBERED_LINE_REGEX, expectedCount))) {
    return [];
  }

  // Fallback for blank-line-separated paragraphs before falling back to single lines
  const paragraphs = unwrapped
    .split(/\r?\n\s*\r?\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (paragraphs.length >= expectedCount) {
    return paragraphs.slice(0, expectedCount);
  }

  const nonEmptyLines = lines.map((line) => line.trim()).filter(Boolean);
  return nonEmptyLines.slice(0, expectedCount);
}

function stripOuterCodeFences(raw: string): string {
  const trimmedStart = raw.trimStart();
  if (!trimmedStart.startsWith('```')) return raw;
  const strippedStart = trimmedStart.replace(/^```[a-zA-Z0-9_-]*\s*(?:\r?\n|$)/i, '');
  const wsEnd = trimTrailingWhitespaceEnd(strippedStart, strippedStart.length);
  if (
    wsEnd >= 3 &&
    strippedStart.charCodeAt(wsEnd - 1) === 96 &&
    strippedStart.charCodeAt(wsEnd - 2) === 96 &&
    strippedStart.charCodeAt(wsEnd - 3) === 96
  ) {
    return strippedStart.slice(0, trimTrailingWhitespaceEnd(strippedStart, wsEnd - 3));
  }
  return strippedStart;
}

const OPENING_WRAPPER_TAGS = ['<untrusted_source>', '<untrusted_title>', '<untrusted_context>'];
const CLOSING_WRAPPER_TAGS = ['</untrusted_source>', '</untrusted_title>', '</untrusted_context>'];
const ALL_WRAPPER_TAGS = [...OPENING_WRAPPER_TAGS, ...CLOSING_WRAPPER_TAGS];
const MAX_CLOSING_WRAPPER_TAG_LEN = Math.max(...CLOSING_WRAPPER_TAGS.map((t) => t.length));
const MAX_OPENING_WRAPPER_TAG_LEN = Math.max(...OPENING_WRAPPER_TAGS.map((t) => t.length));
const MAX_FENCE_HEADER_LEN = 64;

const CLOSE_TITLE_REGEX = /<\/untrusted_title>/i;
const CLOSE_CONTEXT_REGEX = /<\/untrusted_context>/i;
const CLOSE_TITLE_LEN = '</untrusted_title>'.length;
const CLOSE_CONTEXT_LEN = '</untrusted_context>'.length;

function matchesTagPrefixAt(
  text: string,
  start: number,
  len: number,
  lowerTag: string,
): boolean {
  if (len <= 0 || len > lowerTag.length || start < 0 || start + len > text.length) {
    return false;
  }
  for (let i = 0; i < len; i += 1) {
    let code = text.charCodeAt(start + i);
    if (code >= 65 && code <= 90) {
      code += 32;
    }
    if (code !== lowerTag.charCodeAt(i)) {
      return false;
    }
  }
  return true;
}

function findTrailingClosingTagMatch(
  text: string,
  end: number,
  allowPartial: boolean,
): { len: number; isComplete: boolean } | null {
  if (end <= 0) return null;
  if (!allowPartial && text.charCodeAt(end - 1) !== 62) {
    return null;
  }
  const minStart = Math.max(0, end - MAX_CLOSING_WRAPPER_TAG_LEN);
  let ltPos = -1;
  for (let i = end - 1; i >= minStart; i -= 1) {
    if (text.charCodeAt(i) === 60) {
      ltPos = i;
      break;
    }
  }
  if (ltPos === -1) {
    return null;
  }
  const candidateLen = end - ltPos;
  for (let t = 0; t < CLOSING_WRAPPER_TAGS.length; t += 1) {
    const tag = CLOSING_WRAPPER_TAGS[t];
    if (candidateLen > tag.length) continue;
    const isComplete = candidateLen === tag.length;
    if (!allowPartial && !isComplete) continue;
    if (matchesTagPrefixAt(text, ltPos, candidateLen, tag)) {
      return { len: candidateLen, isComplete };
    }
  }
  return null;
}

function matchClosingTagWithChar(
  prefix: string,
  ch: string,
): 'complete' | 'partial' | 'none' {
  const nextIdx = prefix.length;
  let chCode = ch.charCodeAt(0);
  if (chCode >= 65 && chCode <= 90) {
    chCode += 32;
  }
  for (let t = 0; t < CLOSING_WRAPPER_TAGS.length; t += 1) {
    const tag = CLOSING_WRAPPER_TAGS[t];
    if (nextIdx >= tag.length) continue;
    if (tag.charCodeAt(nextIdx) !== chCode) continue;
    if (matchesTagPrefixAt(prefix, 0, nextIdx, tag)) {
      return nextIdx + 1 === tag.length ? 'complete' : 'partial';
    }
  }
  return 'none';
}

function resolveStrippedEnd(
  text: string,
  end: number,
  hasLeadingFence: boolean,
): number {
  let cur = end;

  while (cur > 0) {
    const wsEnd = trimTrailingWhitespaceEnd(text, cur);
    if (wsEnd < cur) {
      cur = wsEnd;
      continue;
    }

    if (
      hasLeadingFence &&
      cur >= 3 &&
      text.charCodeAt(cur - 1) === 96 &&
      text.charCodeAt(cur - 2) === 96 &&
      text.charCodeAt(cur - 3) === 96
    ) {
      cur -= 3;
      continue;
    }

    const tagMatch = findTrailingClosingTagMatch(text, cur, false);
    if (tagMatch) {
      cur -= tagMatch.len;
      continue;
    }

    break;
  }

  return cur;
}

function stripTrailingPartialTag(text: string, tags: string[]): string {
  const lower = text.toLowerCase();
  for (const tag of tags) {
    const maxCheck = Math.min(lower.length, tag.length);
    for (let len = maxCheck; len >= 2; len--) {
      if (lower.endsWith(tag.slice(0, len))) {
        return text.slice(0, text.length - len);
      }
    }
  }
  return text;
}

function isLeadingPartialTagPrefix(text: string, tags: string[]): boolean {
  const trimmed = text.trimStart().toLowerCase();
  if (!trimmed.startsWith('<')) return false;
  return tags.some((tag) => tag.startsWith(trimmed) && trimmed.length < tag.length);
}

function stripSectionWrappers(body: string, hasLeadingFence = false): string {
  let start = 0;
  const len = body.length;
  const openTag = '<untrusted_source>';
  while (start < len) {
    while (start < len && isWhitespaceCode(body.charCodeAt(start))) {
      start += 1;
    }
    if (matchesTagPrefixAt(body, start, openTag.length, openTag)) {
      start += openTag.length;
      continue;
    }
    break;
  }
  if (start >= len) {
    return '';
  }
  const end = resolveStrippedEnd(body, len, hasLeadingFence);
  if (end <= start) {
    return '';
  }
  return start === 0 && end === len ? body : body.slice(start, end);
}

export function stripOuterWrappers(raw: string): string {
  const out = stripOuterCodeFences(raw);
  const len = out.length;
  let start = 0;
  let lowerOut: string | null = null;
  const openTitle = '<untrusted_title>';
  const closeTitle = '</untrusted_title>';
  const openContext = '<untrusted_context>';
  const closeContext = '</untrusted_context>';
  const openSource = '<untrusted_source>';
  const closeSource = '</untrusted_source>';

  while (start < len) {
    let ws = start;
    while (ws < len && isWhitespaceCode(out.charCodeAt(ws))) {
      ws += 1;
    }
    if (matchesTagPrefixAt(out, ws, openTitle.length, openTitle)) {
      lowerOut ??= out.toLowerCase();
      const closeIdx = lowerOut.indexOf(closeTitle, ws + openTitle.length);
      if (closeIdx !== -1) {
        start = closeIdx + closeTitle.length;
        while (start < len && isWhitespaceCode(out.charCodeAt(start))) {
          start += 1;
        }
        continue;
      }
    }
    if (matchesTagPrefixAt(out, ws, openContext.length, openContext)) {
      lowerOut ??= out.toLowerCase();
      const closeIdx = lowerOut.indexOf(closeContext, ws + openContext.length);
      if (closeIdx !== -1) {
        start = closeIdx + closeContext.length;
        while (start < len && isWhitespaceCode(out.charCodeAt(start))) {
          start += 1;
        }
        continue;
      }
    }
    if (matchesTagPrefixAt(out, ws, openSource.length, openSource)) {
      start = ws + openSource.length;
      while (start < len && isWhitespaceCode(out.charCodeAt(start))) {
        start += 1;
      }
      continue;
    }
    break;
  }

  let end = len;
  while (end > start) {
    const wsEnd = trimTrailingWhitespaceEnd(out, end);
    if (matchesTagPrefixAt(out, wsEnd - closeSource.length, closeSource.length, closeSource)) {
      end = trimTrailingWhitespaceEnd(out, wsEnd - closeSource.length);
      continue;
    }
    break;
  }

  return start === 0 && end === len ? out : end <= start ? '' : out.slice(start, end);
}

export function stripQuickTranslateWrappers(
  raw: string,
  options?: { streaming?: boolean },
): string {
  const streaming = options?.streaming ?? false;
  let out = stripOuterCodeFences(raw);

  // 1. Remove closed <untrusted_title>...</untrusted_title> and <untrusted_context>...</untrusted_context>
  // anywhere in the output while preserving clean prose before AND after closed echoes (F-010).
  let prev = '';
  while (out !== prev) {
    prev = out;
    out = out
      .replace(/<untrusted_title>[\s\S]*?<\/untrusted_title>/gi, '')
      .replace(/<untrusted_context>[\s\S]*?<\/untrusted_context>/gi, '')
      .replace(/^\s*<untrusted_source>\s*(?:\r?\n)?/i, '')
      .replace(/(?:\r?\n)?\s*<\/untrusted_source>\s*$/i, '');
  }

  // 2. Suppress any remaining unclosed <untrusted_title> or <untrusted_context> opening tag
  // (leading OR trailing after clean prose), preserving everything before it (F-004 / F-010).
  const unclosedMetaMatch = out.match(/<untrusted_(?:title|context)>/i);
  if (unclosedMetaMatch && unclosedMetaMatch.index !== undefined) {
    out = out.slice(0, unclosedMetaMatch.index);
  }

  // 3. Only suppress incomplete partial tag prefixes while streaming so final prose/code
  // legitimately ending in "<u" or "</" is never truncated.
  if (streaming) {
    if (isLeadingPartialTagPrefix(out, OPENING_WRAPPER_TAGS)) {
      return '';
    }
    out = stripTrailingPartialTag(out, ALL_WRAPPER_TAGS);
  }

  // Strip any stray outer <untrusted_source> that was revealed after removing leading metadata
  out = out
    .replace(/^\s*<untrusted_source>\s*(?:\r?\n)?/i, '')
    .replace(/(?:\r?\n)?\s*<\/untrusted_source>\s*$/i, '');

  return streaming ? out.replace(/^\s+/, '') : out.trim();
}

export function stripStreamingOuterWrappers(raw: string): string {
  return stripQuickTranslateWrappers(raw, { streaming: true });
}

function isWhitespaceCode(code: number): boolean {
  if (code === 32 || (code >= 9 && code <= 13)) return true;
  if (code < 160 || (code > 0x3000 && code !== 0xfeff)) return false;
  return (
    code === 160 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

function trimTrailingWhitespaceEnd(text: string, end: number): number {
  let cursor = end;
  while (cursor > 0 && isWhitespaceCode(text.charCodeAt(cursor - 1))) {
    cursor -= 1;
  }
  return cursor;
}

function isDigitChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function isFenceLangChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 || // '_'
    code === 45 // '-'
  );
}

function createSectionMarkerRegex(): RegExp {
  return new RegExp(SECTION_MARKER_REGEX.source, SECTION_MARKER_REGEX.flags);
}

export interface SectionedTranslationPushResult {
  completed: Readonly<Record<number, string>>;
  newlyCompleted: Array<{ index: number; text: string }>;
  newlyConflicted: number[];
  partial?: { index: number; text: string };
}

export interface SectionedTranslationIncrementalPushResult {
  completed: Readonly<Record<number, string>>;
  newlyCompleted: Array<{ index: number; text: string }>;
  newlyConflicted: number[];
  partialIndex: number | null;
  partialLength: number;
  readPartialText: () => string;
}

export interface SectionedTranslationFinalizeOptions {
  truncated?: boolean;
}

const LINE_STATE = {
  WS: 0,
  LT1: 1,
  LT2: 2,
  LT3: 3,
  P: 4,
  DIGITS: 5,
  GT1: 6,
  GT2: 7,
  AFTER_MARKER_WS: 8,
  BODY: 9,
} as const;

type LineState = (typeof LINE_STATE)[keyof typeof LINE_STATE];

const SAFE_MARKER_ACCUM_LIMIT = Math.floor((Number.MAX_SAFE_INTEGER - 9) / 10);

type PreambleStage =
  | 'leading_ws_or_fence'
  | 'leading_wrappers'
  | 'skip_until_close_title'
  | 'skip_until_close_context'
  | 'scanning';

/**
 * Incremental O(N) streaming parser for line-anchored `<<<Pk>>>` sectioned batch translations.
 * Processes each pushed chunk in O(chunk.length) amortized time without re-scanning or flattening
 * accumulated prose during streaming.
 */
export class SectionedTranslationStreamParser {
  private readonly expectedCount: number;
  private readonly seenIndices = new Set<number>();
  private readonly conflictedIndices = new Set<number>();
  private readonly completed: Record<number, string> = {};
  private readonly unconfirmedClosed: Record<number, string> = {};
  private activeIndex: number | null = null;
  private foundValidMarker = false;
  private fallbackRawChunks: string[] = [];

  // Preamble state (leading code fence and outer <untrusted_*> wrappers)
  private preambleStage: PreambleStage = 'leading_ws_or_fence';
  private hasLeadingFence = false;
  private fenceBuf = '';
  private fenceSawTrailingSpace = false;
  private fenceSawCr = false;
  private preambleTagBuf = '';
  private closeTagTail = '';

  // Line-anchored marker finite automaton (O(1) scanner state + chunked literal deferral)
  private lineState: LineState = LINE_STATE.WS;
  private pendingLineChunks: string[] = [];
  private markerNum = 0;

  // Active section incremental bounded-tail chunk state
  private activeLeadingState: 'checking' | 'resolved' = 'checking';
  private activeLeadingBuf = '';
  private committedChunks: string[] = [];
  private committedLen = 0;
  private pendingSuffixChunks: string[] = [];
  private pendingHasFence = false;
  private tailBuf = '';
  private cachedMaterializedLen = -1;
  private cachedMaterializedText = '';

  constructor(expectedCount: number) {
    this.expectedCount =
      Number.isFinite(expectedCount) && expectedCount > 0 ? Math.floor(expectedCount) : 0;
  }

  getConflictedIndices(): ReadonlySet<number> {
    return this.conflictedIndices;
  }

  pushIncremental(chunk: string): SectionedTranslationIncrementalPushResult {
    if (this.expectedCount <= 0) {
      return {
        completed: this.completed,
        newlyCompleted: [],
        newlyConflicted: [],
        partialIndex: null,
        partialLength: 0,
        readPartialText: () => '',
      };
    }

    const newlyCompleted: Array<{ index: number; text: string }> = [];
    const newlyConflicted: number[] = [];
    if (chunk.length > 0) {
      if (!this.foundValidMarker) {
        this.fallbackRawChunks.push(chunk);
      }
      this.consumeChunk(chunk, newlyCompleted, newlyConflicted);
    }

    const partialIndex =
      this.activeIndex !== null &&
      this.activeLeadingState === 'resolved' &&
      this.committedLen > 0
        ? this.activeIndex
        : null;
    const partialLength = partialIndex !== null ? this.committedLen : 0;

    return {
      completed: this.completed,
      newlyCompleted,
      newlyConflicted,
      partialIndex,
      partialLength,
      readPartialText: () =>
        partialIndex !== null && this.activeIndex === partialIndex
          ? this.materializeVisiblePartialText()
          : '',
    };
  }

  push(chunk: string): SectionedTranslationPushResult {
    const step = this.pushIncremental(chunk);
    if (step.partialIndex !== null && step.partialLength > 0) {
      const partialText = step.readPartialText();
      if (partialText) {
        return {
          completed: step.completed,
          newlyCompleted: step.newlyCompleted,
          newlyConflicted: step.newlyConflicted,
          partial: { index: step.partialIndex, text: partialText },
        };
      }
    }

    return {
      completed: step.completed,
      newlyCompleted: step.newlyCompleted,
      newlyConflicted: step.newlyConflicted,
    };
  }

  finalize(options?: SectionedTranslationFinalizeOptions): Record<number, string> {
    if (this.expectedCount <= 0) {
      return {};
    }

    if (options?.truncated === true) {
      // Truncated/aborted streams only emit sections explicitly confirmed closed by an
      // in-range, first-seen subsequent marker (excluding unconfirmedClosed & activeIndex).
      return { ...this.completed };
    }

    if (!this.foundValidMarker) {
      return finalizeSectionedTranslationStream(this.fallbackRawChunks.join(''), this.expectedCount);
    }

    const result: Record<number, string> = { ...this.unconfirmedClosed, ...this.completed };
    if (this.activeIndex !== null) {
      const body = this.closeActiveSection(true);
      if (body) {
        result[this.activeIndex] = body;
      }
    }

    return result;
  }

  finalizeDetailed(options?: SectionedTranslationFinalizeOptions): DetailedBatchParseResult {
    if (this.expectedCount <= 0) {
      return {};
    }

    if (options?.truncated === true) {
      return buildSectionMarkerDetailedResult(this.completed, this.conflictedIndices);
    }

    if (!this.foundValidMarker) {
      return finalizeSectionedTranslationDetailed(
        this.fallbackRawChunks.join(''),
        this.expectedCount,
      );
    }

    const combined: Record<number, string> = { ...this.unconfirmedClosed, ...this.completed };
    if (this.activeIndex !== null) {
      const body = this.closeActiveSection(true);
      if (body) {
        combined[this.activeIndex] = body;
      }
    }

    return buildSectionMarkerDetailedResult(combined, this.conflictedIndices);
  }

  private consumeChunk(
    chunk: string,
    newlyCompleted: Array<{ index: number; text: string }>,
    newlyConflicted: number[],
  ): void {
    let pos = 0;

    while (pos < chunk.length) {
      if (this.preambleStage === 'scanning') {
        this.feedSectionText(chunk, pos, newlyCompleted, newlyConflicted);
        return;
      }

      if (this.preambleStage === 'leading_ws_or_fence') {
        pos = this.consumeLeadingWsOrFence(chunk, pos, newlyCompleted, newlyConflicted);
        continue;
      }

      if (this.preambleStage === 'leading_wrappers') {
        pos = this.consumeLeadingWrappers(chunk, pos, newlyCompleted, newlyConflicted);
        continue;
      }

      if (this.preambleStage === 'skip_until_close_title') {
        pos = this.consumeUntilCloseTag(chunk, pos, CLOSE_TITLE_REGEX, CLOSE_TITLE_LEN);
        continue;
      }

      if (this.preambleStage === 'skip_until_close_context') {
        pos = this.consumeUntilCloseTag(chunk, pos, CLOSE_CONTEXT_REGEX, CLOSE_CONTEXT_LEN);
      }
    }
  }

  private consumeLeadingWsOrFence(
    chunk: string,
    startPos: number,
    newlyCompleted: Array<{ index: number; text: string }>,
    newlyConflicted: number[],
  ): number {
    let pos = startPos;

    while (pos < chunk.length) {
      const ch = chunk[pos];
      if (this.fenceBuf.length === 0) {
        if (isWhitespaceCode(ch.charCodeAt(0))) {
          pos += 1;
          continue;
        }
        if (ch === '`') {
          this.fenceBuf = '`';
          pos += 1;
          continue;
        }
        this.hasLeadingFence = false;
        this.preambleStage = 'leading_wrappers';
        return pos;
      }

      if (this.fenceBuf.length < 3) {
        if (ch === '`') {
          this.fenceBuf += '`';
          pos += 1;
          continue;
        }
        const replay = this.fenceBuf;
        this.fenceBuf = '';
        this.hasLeadingFence = false;
        this.preambleStage = 'scanning';
        this.feedSectionText(replay, 0, newlyCompleted, newlyConflicted);
        return pos;
      }

      // Already saw "```"; waiting for optional lang tag, horizontal ws, optional \r, and \n
      if (ch === '\n') {
        this.hasLeadingFence = true;
        this.fenceBuf = '';
        this.fenceSawTrailingSpace = false;
        this.fenceSawCr = false;
        this.preambleStage = 'leading_wrappers';
        return pos + 1;
      }

      if (!this.fenceSawCr && !this.fenceSawTrailingSpace && isFenceLangChar(ch)) {
        if (this.fenceBuf.length < MAX_FENCE_HEADER_LEN) {
          this.fenceBuf += ch;
          pos += 1;
          continue;
        }
      } else if (!this.fenceSawCr && (ch === ' ' || ch === '\t')) {
        if (this.fenceBuf.length < MAX_FENCE_HEADER_LEN) {
          this.fenceSawTrailingSpace = true;
          this.fenceBuf += ch;
          pos += 1;
          continue;
        }
      } else if (!this.fenceSawCr && ch === '\r') {
        if (this.fenceBuf.length < MAX_FENCE_HEADER_LEN) {
          this.fenceSawCr = true;
          this.fenceBuf += ch;
          pos += 1;
          continue;
        }
      }

      // Not a valid fence header line; replay buffered characters into section scanner.
      const replay = this.fenceBuf;
      this.fenceBuf = '';
      this.fenceSawTrailingSpace = false;
      this.fenceSawCr = false;
      this.hasLeadingFence = false;
      this.preambleStage = 'scanning';
      this.feedSectionText(replay, 0, newlyCompleted, newlyConflicted);
      return pos;
    }

    return pos;
  }

  private consumeLeadingWrappers(
    chunk: string,
    startPos: number,
    newlyCompleted: Array<{ index: number; text: string }>,
    newlyConflicted: number[],
  ): number {
    let pos = startPos;

    while (pos < chunk.length) {
      const ch = chunk[pos];

      if (this.preambleTagBuf.length === 0) {
        if (isWhitespaceCode(ch.charCodeAt(0))) {
          pos += 1;
          continue;
        }
        if (ch === '<') {
          this.preambleTagBuf = '<';
          pos += 1;
          continue;
        }
        this.preambleStage = 'scanning';
        return pos;
      }

      this.preambleTagBuf += ch;
      pos += 1;

      const lower = this.preambleTagBuf.toLowerCase();
      if (lower === '<untrusted_source>') {
        this.preambleTagBuf = '';
        continue;
      }
      if (lower === '<untrusted_title>') {
        this.preambleTagBuf = '';
        this.closeTagTail = '';
        this.preambleStage = 'skip_until_close_title';
        return pos;
      }
      if (lower === '<untrusted_context>') {
        this.preambleTagBuf = '';
        this.closeTagTail = '';
        this.preambleStage = 'skip_until_close_context';
        return pos;
      }

      if (
        lower.length < MAX_OPENING_WRAPPER_TAG_LEN &&
        OPENING_WRAPPER_TAGS.some((tag) => tag.startsWith(lower))
      ) {
        continue;
      }

      // Not a leading wrapper tag; replay accumulated prefix into section scanner at line start.
      const replay = this.preambleTagBuf;
      this.preambleTagBuf = '';
      this.preambleStage = 'scanning';
      this.feedSectionText(replay, 0, newlyCompleted, newlyConflicted);
      return pos;
    }

    return pos;
  }

  private consumeUntilCloseTag(
    chunk: string,
    startPos: number,
    closeTagRegex: RegExp,
    closeTagLen: number,
  ): number {
    const slice = startPos === 0 ? chunk : chunk.slice(startPos);
    const combined = this.closeTagTail + slice;
    const match = closeTagRegex.exec(combined);
    if (match) {
      const consumedInSlice = match.index + match[0].length - this.closeTagTail.length;
      this.closeTagTail = '';
      this.preambleStage = 'leading_wrappers';
      return startPos + consumedInSlice;
    }
    const keepLen = closeTagLen - 1;
    this.closeTagTail = combined.length > keepLen ? combined.slice(combined.length - keepLen) : combined;
    return chunk.length;
  }

  private feedSectionText(
    text: string,
    startPos: number,
    newlyCompleted: Array<{ index: number; text: string }>,
    newlyConflicted: number[],
  ): void {
    let pos = startPos;
    const len = text.length;

    while (pos < len) {
      if (this.lineState === LINE_STATE.BODY) {
        const nlIdx = text.indexOf('\n', pos);
        if (nlIdx === -1) {
          this.appendActiveText(pos === 0 ? text : text.slice(pos));
          return;
        }
        this.appendActiveText(
          pos === 0 && nlIdx + 1 === len ? text : text.slice(pos, nlIdx + 1),
        );
        pos = nlIdx + 1;
        this.lineState = LINE_STATE.WS;
        continue;
      }

      const ch = text[pos];

      if (this.lineState === LINE_STATE.AFTER_MARKER_WS) {
        if (ch === ' ' || ch === '\t') {
          let wsEnd = pos + 1;
          while (wsEnd < len && (text[wsEnd] === ' ' || text[wsEnd] === '\t')) {
            wsEnd += 1;
          }
          pos = wsEnd;
          continue;
        }
        if (ch === '\n') {
          this.appendActiveText('\n');
          this.lineState = LINE_STATE.WS;
          pos += 1;
          continue;
        }
        this.lineState = LINE_STATE.BODY;
        continue;
      }

      if (this.lineState === LINE_STATE.WS) {
        if (ch === ' ' || ch === '\t') {
          let wsEnd = pos + 1;
          while (wsEnd < len && (text[wsEnd] === ' ' || text[wsEnd] === '\t')) {
            wsEnd += 1;
          }
          this.pushPendingLineSlice(text, pos, wsEnd);
          pos = wsEnd;
          continue;
        }
        if (ch === '<') {
          this.pushPendingLineLiteral('<');
          this.lineState = LINE_STATE.LT1;
          pos += 1;
          continue;
        }
        if (ch === '\n') {
          this.flushPendingLineAsBody(true);
          pos += 1;
          continue;
        }
        if (this.pendingLineChunks.length > 0) {
          this.flushPendingLineAsBody(false);
        } else {
          this.lineState = LINE_STATE.BODY;
        }
        continue;
      }

      if (this.lineState === LINE_STATE.LT1) {
        if (ch === '<') {
          this.pushPendingLineLiteral('<');
          this.lineState = LINE_STATE.LT2;
          pos += 1;
          continue;
        }
        this.flushPendingLineAsBody(ch === '\n');
        if (ch === '\n') pos += 1;
        continue;
      }

      if (this.lineState === LINE_STATE.LT2) {
        if (ch === '<') {
          this.pushPendingLineLiteral('<');
          this.lineState = LINE_STATE.LT3;
          pos += 1;
          continue;
        }
        this.flushPendingLineAsBody(ch === '\n');
        if (ch === '\n') pos += 1;
        continue;
      }

      if (this.lineState === LINE_STATE.LT3) {
        if (ch === 'P') {
          this.pushPendingLineLiteral('P');
          this.lineState = LINE_STATE.P;
          pos += 1;
          continue;
        }
        this.flushPendingLineAsBody(ch === '\n');
        if (ch === '\n') pos += 1;
        continue;
      }

      if (this.lineState === LINE_STATE.P) {
        if (isDigitChar(ch)) {
          this.pushPendingLineLiteral(ch);
          this.markerNum = ch.charCodeAt(0) - 48;
          this.lineState = LINE_STATE.DIGITS;
          pos += 1;
          continue;
        }
        this.flushPendingLineAsBody(ch === '\n');
        if (ch === '\n') pos += 1;
        continue;
      }

      if (this.lineState === LINE_STATE.DIGITS) {
        if (isDigitChar(ch)) {
          let digitEnd = pos;
          while (digitEnd < len && isDigitChar(text[digitEnd])) {
            const digit = text.charCodeAt(digitEnd) - 48;
            if (this.markerNum <= this.expectedCount) {
              if (this.markerNum <= SAFE_MARKER_ACCUM_LIMIT) {
                this.markerNum = this.markerNum * 10 + digit;
              } else {
                this.markerNum = this.expectedCount + 1;
              }
            }
            digitEnd += 1;
          }
          this.pushPendingLineSlice(text, pos, digitEnd);
          pos = digitEnd;
          continue;
        }
        if (ch === '>') {
          this.pushPendingLineLiteral('>');
          this.lineState = LINE_STATE.GT1;
          pos += 1;
          continue;
        }
        this.flushPendingLineAsBody(ch === '\n');
        if (ch === '\n') pos += 1;
        continue;
      }

      if (this.lineState === LINE_STATE.GT1) {
        if (ch === '>') {
          this.pushPendingLineLiteral('>');
          this.lineState = LINE_STATE.GT2;
          pos += 1;
          continue;
        }
        this.flushPendingLineAsBody(ch === '\n');
        if (ch === '\n') pos += 1;
        continue;
      }

      // LINE_STATE.GT2
      if (ch === '>') {
        const idx = this.markerNum - 1;
        this.clearPendingLine();
        this.handleMarker(idx, newlyCompleted, newlyConflicted);
        this.lineState = LINE_STATE.AFTER_MARKER_WS;
        pos += 1;
        continue;
      }
      this.flushPendingLineAsBody(ch === '\n');
      if (ch === '\n') pos += 1;
    }
  }

  private clearPendingLine(): void {
    this.pendingLineChunks.length = 0;
    this.markerNum = 0;
  }

  private pushPendingLineSlice(text: string, start: number, end: number): void {
    if (this.activeIndex !== null && end > start) {
      this.pendingLineChunks.push(
        start === 0 && end === text.length ? text : text.slice(start, end),
      );
    }
  }

  private pushPendingLineLiteral(ch: string): void {
    if (this.activeIndex !== null) {
      this.pendingLineChunks.push(ch);
    }
  }

  private joinPendingLine(): string {
    if (this.pendingLineChunks.length === 0) {
      return '';
    }
    return this.pendingLineChunks.length === 1
      ? this.pendingLineChunks[0]
      : this.pendingLineChunks.join('');
  }

  private flushPendingLineAsBody(isNewline: boolean): void {
    if (this.activeIndex !== null) {
      for (let i = 0; i < this.pendingLineChunks.length; i += 1) {
        this.appendActiveText(this.pendingLineChunks[i]);
      }
      if (isNewline) {
        this.appendActiveText('\n');
      }
    }
    this.clearPendingLine();
    this.lineState = isNewline ? LINE_STATE.WS : LINE_STATE.BODY;
  }

  private resetActiveSectionBuffers(): void {
    this.activeLeadingState = 'checking';
    this.activeLeadingBuf = '';
    this.committedChunks = [];
    this.committedLen = 0;
    this.pendingSuffixChunks = [];
    this.pendingHasFence = false;
    this.tailBuf = '';
    this.cachedMaterializedLen = -1;
    this.cachedMaterializedText = '';
  }

  private closeActiveSection(forFinalize: boolean): string {
    if (this.activeLeadingState === 'checking') {
      const pending = this.joinPendingLine();
      const rawLeading = pending ? this.activeLeadingBuf + pending : this.activeLeadingBuf;
      return stripSectionWrappers(rawLeading, forFinalize && this.hasLeadingFence);
    }

    const hasPendingNonWsLine =
      this.pendingLineChunks.length > 0 && this.lineState !== LINE_STATE.WS;
    if (this.tailBuf.length > 0 || hasPendingNonWsLine || (!forFinalize && this.pendingHasFence)) {
      const committed =
        this.committedChunks.length === 0
          ? ''
          : this.committedChunks.length === 1
            ? this.committedChunks[0]
            : this.committedChunks.join('');
      const pendingSuffix =
        this.pendingSuffixChunks.length === 0
          ? ''
          : this.pendingSuffixChunks.length === 1
            ? this.pendingSuffixChunks[0]
            : this.pendingSuffixChunks.join('');
      const rawBody =
        committed +
        pendingSuffix +
        this.tailBuf +
        (forFinalize ? this.joinPendingLine() : '');
      return stripSectionWrappers(rawBody, forFinalize && this.hasLeadingFence);
    }

    if (this.committedLen === 0) {
      return '';
    }
    if (this.cachedMaterializedLen === this.committedLen) {
      return this.cachedMaterializedText;
    }
    return this.committedChunks.length === 1
      ? this.committedChunks[0]
      : this.committedChunks.join('');
  }

  private handleMarker(
    idx: number,
    newlyCompleted: Array<{ index: number; text: string }>,
    newlyConflicted: number[],
  ): void {
    const isInRange = idx >= 0 && idx < this.expectedCount;
    const isDuplicateInRange = isInRange && this.seenIndices.has(idx);
    const isValidNextMarker = isInRange && !isDuplicateInRange;

    if (isDuplicateInRange && !this.conflictedIndices.has(idx)) {
      this.conflictedIndices.add(idx);
      newlyConflicted.push(idx);
    }

    // Close any currently open active section first.
    if (this.activeIndex !== null) {
      const body = this.closeActiveSection(false);
      if (body) {
        if (isValidNextMarker) {
          this.completed[this.activeIndex] = body;
          newlyCompleted.push({ index: this.activeIndex, text: body });
        } else {
          // Freeze sections terminated by out-of-range or duplicate markers to drop
          // trailing garbage while keeping them ineligible for truncated cache writes.
          this.unconfirmedClosed[this.activeIndex] = body;
        }
      }
      this.activeIndex = null;
      this.resetActiveSectionBuffers();
    }

    if (!isValidNextMarker) {
      return;
    }

    if (!this.foundValidMarker) {
      this.foundValidMarker = true;
      this.fallbackRawChunks = [];
    }

    this.seenIndices.add(idx);
    this.activeIndex = idx;
    this.resetActiveSectionBuffers();
  }

  private appendActiveText(text: string): void {
    if (this.activeIndex === null || text.length === 0) {
      return;
    }
    if (this.activeLeadingState === 'resolved') {
      this.feedResolvedText(text);
      return;
    }
    this.activeLeadingBuf = this.activeLeadingBuf ? this.activeLeadingBuf + text : text;
    this.resolveActiveLeadingBuf();
  }

  private resolveActiveLeadingBuf(): void {
    while (this.activeLeadingState === 'checking') {
      const trimmed = this.activeLeadingBuf.trimStart();
      if (!trimmed) {
        this.activeLeadingBuf = '';
        return;
      }
      const openMatch = trimmed.match(/^<untrusted_source>/i);
      if (openMatch) {
        this.activeLeadingBuf = trimmed.slice(openMatch[0].length);
        continue;
      }
      if (isLeadingPartialTagPrefix(trimmed, OPENING_WRAPPER_TAGS)) {
        this.activeLeadingBuf = trimmed;
        return;
      }
      this.activeLeadingBuf = '';
      this.activeLeadingState = 'resolved';
      this.committedChunks = [];
      this.committedLen = 0;
      this.pendingSuffixChunks = [];
      this.pendingHasFence = false;
      this.tailBuf = '';
      this.cachedMaterializedLen = -1;
      this.cachedMaterializedText = '';
      this.feedResolvedText(trimmed);
      return;
    }
  }

  private commitPendingAndText(str: string): void {
    if (this.pendingSuffixChunks.length > 0) {
      for (let i = 0; i < this.pendingSuffixChunks.length; i += 1) {
        const chunk = this.pendingSuffixChunks[i];
        this.committedChunks.push(chunk);
        this.committedLen += chunk.length;
      }
      this.pendingSuffixChunks.length = 0;
      this.pendingHasFence = false;
    }
    if (str.length > 0) {
      this.committedChunks.push(str);
      this.committedLen += str.length;
    }
  }

  private feedResolvedText(chunk: string): void {
    const len = chunk.length;
    let pos = 0;

    while (pos < len) {
      if (this.tailBuf.length > 0) {
        const ch = chunk[pos];
        if (this.tailBuf.charCodeAt(0) === 96) {
          // Only reachable when this.hasLeadingFence is true; tailBuf is '`' or '``'
          if (ch === '`') {
            if (this.tailBuf.length === 2) {
              this.pendingSuffixChunks.push('```');
              this.pendingHasFence = true;
              this.tailBuf = '';
            } else {
              this.tailBuf += '`';
            }
            pos += 1;
            continue;
          }
          this.commitPendingAndText(this.tailBuf);
          this.tailBuf = '';
          continue;
        }

        // tailBuf starts with '<' and is a strict prefix of a closing wrapper tag
        const status = matchClosingTagWithChar(this.tailBuf, ch);
        if (status === 'partial') {
          this.tailBuf += ch;
          pos += 1;
          continue;
        }
        if (status === 'complete') {
          this.pendingSuffixChunks.push(this.tailBuf + ch);
          this.tailBuf = '';
          pos += 1;
          continue;
        }

        // Failed to extend closing tag prefix; commit tailBuf as prose and re-evaluate chunk[pos]
        this.commitPendingAndText(this.tailBuf);
        this.tailBuf = '';
        continue;
      }

      // tailBuf is empty: scan contiguous whitespace, closing-token start, or visible prose
      const firstCode = chunk.charCodeAt(pos);
      if (isWhitespaceCode(firstCode)) {
        let wsEnd = pos + 1;
        while (wsEnd < len && isWhitespaceCode(chunk.charCodeAt(wsEnd))) {
          wsEnd += 1;
        }
        this.pendingSuffixChunks.push(pos === 0 && wsEnd === len ? chunk : chunk.slice(pos, wsEnd));
        pos = wsEnd;
        continue;
      }

      if (firstCode === 60) {
        this.tailBuf = '<';
        pos += 1;
        continue;
      }

      if (this.hasLeadingFence && firstCode === 96) {
        this.tailBuf = '`';
        pos += 1;
        continue;
      }

      let spanEnd = pos + 1;
      if (this.hasLeadingFence) {
        while (spanEnd < len) {
          const code = chunk.charCodeAt(spanEnd);
          if (code === 60 || code === 96 || isWhitespaceCode(code)) {
            break;
          }
          spanEnd += 1;
        }
      } else {
        while (spanEnd < len) {
          const code = chunk.charCodeAt(spanEnd);
          if (code === 60 || isWhitespaceCode(code)) {
            break;
          }
          spanEnd += 1;
        }
      }

      this.commitPendingAndText(pos === 0 && spanEnd === len ? chunk : chunk.slice(pos, spanEnd));
      pos = spanEnd;
    }
  }

  private materializeVisiblePartialText(): string {
    if (
      this.activeIndex === null ||
      this.activeLeadingState !== 'resolved' ||
      this.committedLen === 0
    ) {
      return '';
    }
    if (this.cachedMaterializedLen === this.committedLen) {
      return this.cachedMaterializedText;
    }

    const text =
      this.committedChunks.length === 1
        ? this.committedChunks[0]
        : this.committedChunks.join('');
    if (this.committedChunks.length > 1) {
      this.committedChunks = [text];
    }
    this.cachedMaterializedLen = this.committedLen;
    this.cachedMaterializedText = text;
    return text;
  }
}

export function shouldEmitPartialProgress(
  nextLength: number,
  lastEmittedLength: number | undefined,
): boolean {
  if (nextLength <= 0) {
    return false;
  }
  if (lastEmittedLength === undefined) {
    return true;
  }
  return nextLength >= Math.max(lastEmittedLength + 32, Math.ceil(lastEmittedLength * 1.5));
}

export function createSectionedTranslationParser(
  expectedCount: number,
): SectionedTranslationStreamParser {
  return new SectionedTranslationStreamParser(expectedCount);
}

export function parseSectionedTranslationStream(
  raw: string,
  expectedCount: number,
): { completed: Record<number, string>; partial?: { index: number; text: string } } {
  if (expectedCount <= 0) return { completed: {} };

  const cleaned = stripOuterWrappers(raw);
  const matches = Array.from(cleaned.matchAll(createSectionMarkerRegex()));
  if (matches.length === 0) {
    return { completed: {} };
  }

  const completed: Record<number, string> = {};
  const seenIndices = new Set<number>();

  for (let i = 0; i < matches.length; i++) {
    const match = matches[i];
    const idx = Number(match[1]) - 1;
    const start = (match.index ?? 0) + match[0].length;

    if (i < matches.length - 1) {
      const nextIndex = matches[i + 1].index ?? cleaned.length;
      if (idx >= 0 && idx < expectedCount) {
        if (!seenIndices.has(idx)) {
          seenIndices.add(idx);
          const body = stripSectionWrappers(cleaned.slice(start, nextIndex));
          if (body) {
            completed[idx] = body;
          }
        }
      }
    } else if (idx >= 0 && idx < expectedCount) {
      if (seenIndices.has(idx)) {
        return { completed };
      }
      seenIndices.add(idx);
      let tail = cleaned
        .slice(start)
        .replace(/^(?:\s*<untrusted_source>\s*(?:\r?\n)?)+/i, '')
        .trimStart();
      if (isLeadingPartialTagPrefix(tail, OPENING_WRAPPER_TAGS)) {
        return { completed };
      }
      tail = tail.replace(/(?:^|\r?\n)[ \t]*<{1,3}(?:P\d*>*)?$/, '').trimEnd();
      const partialMatch = findTrailingClosingTagMatch(tail, tail.length, true);
      if (partialMatch && !partialMatch.isComplete) {
        tail = tail.slice(0, tail.length - partialMatch.len);
      }
      const strippedEnd = resolveStrippedEnd(tail, tail.length, false);
      if (strippedEnd < tail.length) {
        tail = tail.slice(0, strippedEnd);
      }
      if (tail) {
        return { completed, partial: { index: idx, text: tail } };
      }
    }
  }

  return { completed };
}

function scanSectionMarkers(
  cleaned: string,
  limit: number,
): {
  foundValidMarker: boolean;
  sections: Record<number, string>;
  conflictedIndices: Set<number>;
} {
  const matches = Array.from(cleaned.matchAll(createSectionMarkerRegex()));
  const sections: Record<number, string> = {};
  const seenIndices = new Set<number>();
  const conflictedIndices = new Set<number>();
  let foundValidMarker = false;

  for (let i = 0; i < matches.length; i += 1) {
    const match = matches[i];
    const idx = Number(match[1]) - 1;
    if (!Number.isInteger(idx) || idx < 0 || idx >= limit) continue;
    foundValidMarker = true;
    if (seenIndices.has(idx)) {
      conflictedIndices.add(idx);
      continue;
    }
    seenIndices.add(idx);
    const start = (match.index ?? 0) + match[0].length;
    const end =
      i + 1 < matches.length ? (matches[i + 1].index ?? cleaned.length) : cleaned.length;
    const body = stripSectionWrappers(cleaned.slice(start, end));
    if (body) {
      sections[idx] = body;
    }
  }

  return { foundValidMarker, sections, conflictedIndices };
}

function buildSectionMarkerDetailedResult(
  sections: Readonly<Record<number, string>>,
  conflictedIndices: ReadonlySet<number>,
): DetailedBatchParseResult {
  const result: DetailedBatchParseResult = {};
  for (const [key, text] of Object.entries(sections)) {
    const idx = Number(key);
    result[idx] = conflictedIndices.has(idx)
      ? { text, alignmentSource: 'section_marker', lateDuplicateConflict: true }
      : { text, alignmentSource: 'section_marker' };
  }
  return result;
}

export function finalizeSectionedTranslationStream(
  raw: string,
  expectedCount: number,
): Record<number, string> {
  const limit = Number.isFinite(expectedCount) && expectedCount > 0 ? Math.floor(expectedCount) : 0;
  if (limit <= 0) return {};

  const cleaned = stripOuterWrappers(raw).trim();
  const { foundValidMarker, sections } = scanSectionMarkers(cleaned, limit);
  if (foundValidMarker) {
    return sections;
  }

  const result: Record<number, string> = {};
  const fallback = parseBatchTranslations(cleaned, limit);
  for (let i = 0; i < fallback.length && i < limit; i += 1) {
    const text = fallback[i]?.trim();
    if (text) {
      result[i] = text;
    }
  }
  return result;
}

export function finalizeSectionedTranslationDetailed(
  raw: string,
  expectedCount: number,
): DetailedBatchParseResult {
  const limit = Number.isFinite(expectedCount) && expectedCount > 0 ? Math.floor(expectedCount) : 0;
  if (limit <= 0) return {};

  const cleaned = stripOuterWrappers(raw).trim();
  const { foundValidMarker, sections, conflictedIndices } = scanSectionMarkers(cleaned, limit);
  if (foundValidMarker) {
    return buildSectionMarkerDetailedResult(sections, conflictedIndices);
  }

  return parseBatchTranslationsDetailed(cleaned, limit);
}

export function parseSentencePuzzle(raw: string, sentenceId: string): SentencePuzzle | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_ANALYSIS_META_JSON_CHARS) {
    return null;
  }
  const parsed = extractJsonObject(trimmed);
  return validateSentencePuzzleOutput(parsed, sentenceId);
}
