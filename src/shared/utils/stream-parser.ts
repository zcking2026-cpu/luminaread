import type { ParsedSentencePayload, ParsedWordPayload } from '../types/messages';
import type { ClauseNode, Distractor, SentenceExample, SentencePattern } from '../types/models';
import type { PuzzleOption, PuzzleType, SentencePuzzle } from '../types/puzzle';
import { normalizeLemma } from './text';

export const META_DELIMITER = '<<<LUMINAREAD_JSON>>>';
export const SECTION_MARKER_PREFIX = '<<<P';
export const SECTION_MARKER_REGEX = /<<<P(\d+)>>>/g;

export function splitStreamOutput(raw: string): { prose: string; jsonText: string | null } {
  const exactIdx = raw.indexOf(META_DELIMITER);
  if (exactIdx >= 0) {
    return {
      prose: raw.slice(0, exactIdx).trimEnd(),
      jsonText: raw.slice(exactIdx + META_DELIMITER.length).trim(),
    };
  }

  // Hide any partial prefix of META_DELIMITER accumulating at the tail while streaming
  const maxCheck = Math.min(raw.length, META_DELIMITER.length - 1);
  for (let len = maxCheck; len >= 3; len--) {
    if (raw.endsWith(META_DELIMITER.slice(0, len))) {
      return {
        prose: raw.slice(0, raw.length - len).trimEnd(),
        jsonText: null,
      };
    }
  }

  return { prose: raw, jsonText: null };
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
  if (!jsonText) {
    return { prose, structured: null };
  }

  const parsed = extractJsonObject(jsonText);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { prose, structured: null };
  }

  const obj = parsed as Record<string, unknown>;
  const contextMeaning = typeof obj.contextMeaning === 'string' ? obj.contextMeaning.trim() : '';
  if (!contextMeaning) {
    return { prose, structured: null };
  }

  const lemma = normalizeLemma(
    typeof obj.lemma === 'string' && obj.lemma.trim() ? obj.lemma : fallbackWord,
  );
  const displayWord =
    typeof obj.displayWord === 'string' && obj.displayWord.trim()
      ? obj.displayWord.trim()
      : lemma || fallbackWord.trim();

  const inflections = Array.isArray(obj.inflections)
    ? obj.inflections.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : [];

  const otherSenses = Array.isArray(obj.otherSenses)
    ? obj.otherSenses.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : [];

  const distractors: Distractor[] = Array.isArray(obj.distractors)
    ? obj.distractors
        .filter((d): d is Record<string, unknown> => typeof d === 'object' && d !== null)
        .map((d) => ({
          meaning: typeof d.meaning === 'string' ? d.meaning.trim() : '',
          distinctionNote: typeof d.distinctionNote === 'string' ? d.distinctionNote.trim() : '',
        }))
        .filter((d) => d.meaning.length > 0)
    : [];

  return {
    prose,
    structured: {
      lemma,
      displayWord,
      inflections,
      phonetic: typeof obj.phonetic === 'string' ? obj.phonetic.trim() : undefined,
      partOfSpeech: typeof obj.partOfSpeech === 'string' ? obj.partOfSpeech.trim() : undefined,
      contextMeaning,
      nuanceNote: typeof obj.nuanceNote === 'string' ? obj.nuanceNote.trim() : '',
      otherSenses,
      distractors,
    },
  };
}

export function parseSentenceAnalysis(
  raw: string,
): { prose: string; structured: ParsedSentencePayload | null } {
  const { prose, jsonText } = splitStreamOutput(raw);
  if (!jsonText) {
    return { prose, structured: null };
  }

  const parsed = extractJsonObject(jsonText);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { prose, structured: null };
  }

  const obj = parsed as Record<string, unknown>;
  const translation = typeof obj.translation === 'string' ? obj.translation.trim() : '';
  const rawDissection =
    typeof obj.dissection === 'object' && obj.dissection !== null
      ? (obj.dissection as Record<string, unknown>)
      : {};
  const rawExtensions =
    typeof obj.extensions === 'object' && obj.extensions !== null
      ? (obj.extensions as Record<string, unknown>)
      : {};

  const coreTrunk =
    typeof rawDissection.coreTrunk === 'string' ? rawDissection.coreTrunk.trim() : '';
  if (!translation && !coreTrunk) {
    return { prose, structured: null };
  }

  const clauses: ClauseNode[] = Array.isArray(rawDissection.clauses)
    ? rawDissection.clauses
        .filter((c): c is Record<string, unknown> => typeof c === 'object' && c !== null)
        .map((c) => ({
          text: typeof c.text === 'string' ? c.text.trim() : '',
          role: typeof c.role === 'string' ? c.role.trim() : '',
          explanation: typeof c.explanation === 'string' ? c.explanation.trim() : '',
        }))
        .filter((c) => c.text || c.explanation)
    : [];

  const grammarPoints = Array.isArray(rawDissection.grammarPoints)
    ? rawDissection.grammarPoints.filter((g): g is string => typeof g === 'string' && g.trim().length > 0)
    : [];

  const patterns: SentencePattern[] = Array.isArray(rawExtensions.patterns)
    ? rawExtensions.patterns
        .filter((p): p is Record<string, unknown> => typeof p === 'object' && p !== null)
        .map((p) => ({
          template: typeof p.template === 'string' ? p.template.trim() : '',
          explanation: typeof p.explanation === 'string' ? p.explanation.trim() : '',
        }))
        .filter((p) => p.template.length > 0)
    : [];

  const examples: SentenceExample[] = Array.isArray(rawExtensions.examples)
    ? rawExtensions.examples
        .filter((e): e is Record<string, unknown> => typeof e === 'object' && e !== null)
        .map((e) => ({
          en: typeof e.en === 'string' ? e.en.trim() : '',
          zh: typeof e.zh === 'string' ? e.zh.trim() : '',
        }))
        .filter((e) => e.en.length > 0)
    : [];

  return {
    prose,
    structured: {
      translation,
      dissection: {
        coreTrunk,
        clauses,
        grammarPoints,
      },
      extensions: {
        patterns,
        examples,
        nuanceNote:
          typeof rawExtensions.nuanceNote === 'string'
            ? rawExtensions.nuanceNote.trim()
            : undefined,
      },
    },
  };
}

function parseTopLevelJsonArray(text: string): unknown[] | null {
  const cleaned = stripOuterCodeFences(text).trim();
  if (!cleaned.startsWith('[') || !cleaned.endsWith(']')) {
    return null;
  }
  try {
    const parsed = JSON.parse(cleaned);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function parseBatchTranslations(raw: string, expectedCount: number): string[] {
  if (expectedCount <= 0) return [];
  const unwrapped = stripOuterWrappers(raw).trim();
  if (!unwrapped) return [];

  // Only treat as JSON array when the response itself is a top-level JSON array,
  // never plucking an incidental "[1, 2]" array embedded inside translated prose (F-014).
  const parsedArray = parseTopLevelJsonArray(unwrapped);
  if (parsedArray) {
    const items = parsedArray.map((item) =>
      typeof item === 'string' ? item.trim() : String(item ?? ''),
    );
    if (items.length > 0) {
      return items.slice(0, expectedCount);
    }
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
  const tryGroupByPattern = (
    regex: RegExp,
    requireUniqueNumbers: boolean,
  ): string[] | null => {
    if (requireUniqueNumbers) {
      const counts = new Map<number, number>();
      for (const line of lines) {
        const m = line.match(regex);
        if (!m) continue;
        const num = Number(m[1]);
        if (num >= 1 && num <= expectedCount) {
          counts.set(num, (counts.get(num) ?? 0) + 1);
        }
      }
      if ((counts.get(1) ?? 0) !== 1) return null;
      for (const c of counts.values()) {
        if (c > 1) return null;
      }
    }

    const grouped: string[] = [];
    let nextExpected = 1;
    let started = false;

    for (const line of lines) {
      const m = line.match(regex);
      if (m && nextExpected <= expectedCount && Number(m[1]) === nextExpected) {
        started = true;
        grouped.push(m[2].trimEnd());
        nextExpected += 1;
      } else if (started && grouped.length > 0) {
        grouped[grouped.length - 1] = `${grouped[grouped.length - 1]}\n${line}`.trimEnd();
      }
    }

    if (!started || grouped.length === 0) return null;
    return grouped.map((item) => item.trim()).filter(Boolean).slice(0, expectedCount);
  };

  const bracketed = tryGroupByPattern(/^\[(\d+)\]\s+(.*)$/, false);
  if (bracketed && bracketed.length > 0) {
    return bracketed;
  }

  const plainNumbered = tryGroupByPattern(/^(\d+)[.)、]\s+(.*)$/, true);
  if (plainNumbered && plainNumbered.length > 0) {
    return plainNumbered;
  }

  // F-003 + F-009: Reject ambiguous responses where ANY unindented in-range plain section number
  // (1..expectedCount) repeats BEFORE running either the blank-line or single-line heuristic fallback.
  const plainCounts = new Map<number, number>();
  for (const line of lines) {
    const m = line.match(/^(\d+)[.)、]\s+/);
    if (!m) continue;
    const num = Number(m[1]);
    if (num >= 1 && num <= expectedCount) {
      plainCounts.set(num, (plainCounts.get(num) ?? 0) + 1);
      if ((plainCounts.get(num) ?? 0) > 1) {
        return [];
      }
    }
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
  return trimmedStart
    .replace(/^```[a-zA-Z0-9_-]*\s*(?:\r?\n|$)/i, '')
    .replace(/\s*```\s*$/i, '');
}

const OPENING_WRAPPER_TAGS = ['<untrusted_source>', '<untrusted_title>', '<untrusted_context>'];
const CLOSING_WRAPPER_TAGS = ['</untrusted_source>', '</untrusted_title>', '</untrusted_context>'];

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

function stripSectionWrappers(body: string): string {
  return body
    .replace(/^\s*<untrusted_source>\s*(?:\r?\n)?/i, '')
    .replace(/(?:\r?\n)?\s*<\/untrusted_source>\s*$/i, '')
    .trim();
}

export function stripOuterWrappers(raw: string): string {
  let out = stripOuterCodeFences(raw);
  let prev = '';
  while (out !== prev) {
    prev = out;
    out = out
      .replace(/^\s*<untrusted_title>[\s\S]*?<\/untrusted_title>\s*/i, '')
      .replace(/^\s*<untrusted_context>[\s\S]*?<\/untrusted_context>\s*/i, '')
      .replace(/^\s*<untrusted_source>\s*(?:\r?\n)?/i, '')
      .replace(/(?:\r?\n)?\s*<\/untrusted_source>\s*$/i, '');
  }
  return out;
}

const ALL_WRAPPER_TAGS = [...OPENING_WRAPPER_TAGS, ...CLOSING_WRAPPER_TAGS];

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

  if (isLeadingPartialTagPrefix(out, OPENING_WRAPPER_TAGS)) {
    return '';
  }

  out = stripTrailingPartialTag(out, ALL_WRAPPER_TAGS);
  // Strip any stray outer <untrusted_source> that was revealed after removing leading metadata
  out = out
    .replace(/^\s*<untrusted_source>\s*(?:\r?\n)?/i, '')
    .replace(/(?:\r?\n)?\s*<\/untrusted_source>\s*$/i, '');

  return streaming ? out.replace(/^\s+/, '') : out.trim();
}

export function stripStreamingOuterWrappers(raw: string): string {
  return stripQuickTranslateWrappers(raw, { streaming: true });
}

export function parseSectionedTranslationStream(
  raw: string,
  expectedCount: number,
): { completed: Record<number, string>; partial?: { index: number; text: string } } {
  if (expectedCount <= 0) return { completed: {} };

  const cleaned = stripOuterWrappers(raw);
  const matches = Array.from(cleaned.matchAll(new RegExp(SECTION_MARKER_REGEX.source, 'g')));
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
        .replace(/^\s*<untrusted_source>\s*(?:\r?\n)?/i, '')
        .trimStart();
      if (isLeadingPartialTagPrefix(tail, OPENING_WRAPPER_TAGS)) {
        return { completed };
      }
      tail = stripTrailingPartialTag(
        tail.replace(/<{1,3}(?:P\d*>*)?$/, ''),
        CLOSING_WRAPPER_TAGS,
      ).trimEnd();
      if (tail) {
        return { completed, partial: { index: idx, text: tail } };
      }
    }
  }

  return { completed };
}

export function finalizeSectionedTranslationStream(
  raw: string,
  expectedCount: number,
): Record<number, string> {
  if (expectedCount <= 0) return {};

  const cleaned = stripOuterWrappers(raw).trim();
  const matches = Array.from(cleaned.matchAll(new RegExp(SECTION_MARKER_REGEX.source, 'g')));
  const result: Record<number, string> = {};
  const seenIndices = new Set<number>();
  let foundValidMarker = false;

  for (let i = 0; i < matches.length; i++) {
    const match = matches[i];
    const idx = Number(match[1]) - 1;
    if (idx < 0 || idx >= expectedCount) continue;
    foundValidMarker = true;
    if (seenIndices.has(idx)) continue;
    seenIndices.add(idx);
    const start = (match.index ?? 0) + match[0].length;
    const end =
      i + 1 < matches.length ? (matches[i + 1].index ?? cleaned.length) : cleaned.length;
    const body = stripSectionWrappers(cleaned.slice(start, end));
    if (body) {
      result[idx] = body;
    }
  }

  if (foundValidMarker) {
    return result;
  }

  const fallback = parseBatchTranslations(cleaned, expectedCount);
  for (let i = 0; i < fallback.length && i < expectedCount; i++) {
    const text = fallback[i]?.trim();
    if (text) {
      result[i] = text;
    }
  }
  return result;
}

export function parseSentencePuzzle(raw: string, sentenceId: string): SentencePuzzle | null {
  const parsed = extractJsonObject(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  const typeVal = obj.type;
  const type: PuzzleType =
    typeVal === 'structure' || typeVal === 'nuance' || typeVal === 'pivot'
      ? typeVal
      : 'structure';

  const prompt = typeof obj.prompt === 'string' ? obj.prompt.trim() : '';
  const displaySentence =
    typeof obj.displaySentence === 'string' ? obj.displaySentence.trim() : '';
  const correctOptionId =
    typeof obj.correctOptionId === 'string' ? obj.correctOptionId.trim() : '';
  const walkthrough = typeof obj.walkthrough === 'string' ? obj.walkthrough.trim() : '';

  const options: PuzzleOption[] = Array.isArray(obj.options)
    ? obj.options
        .filter((o): o is Record<string, unknown> => typeof o === 'object' && o !== null)
        .map((o, idx) => ({
          id: typeof o.id === 'string' && o.id.trim() ? o.id.trim() : String.fromCharCode(97 + idx),
          label: typeof o.label === 'string' ? o.label.trim() : '',
          explanation: typeof o.explanation === 'string' ? o.explanation.trim() : '',
        }))
        .filter((o) => o.label.length > 0)
    : [];

  if (!prompt || options.length < 2 || !options.some((o) => o.id === correctOptionId)) {
    return null;
  }

  const rawHints = Array.isArray(obj.hints)
    ? obj.hints.filter((h): h is string => typeof h === 'string' && h.trim().length > 0)
    : [];
  const hints: [string, string, string] = [
    rawHints[0] ?? '先试着剥离修饰成分，找找全句的核心谓语动词。',
    rawHints[1] ?? '对照句子的逻辑连接词，判断各部分之间的因果、转折或修饰关系。',
    rawHints[2] ?? (walkthrough || '再细读一次各选项对逻辑主干的表述差异。'),
  ];

  return {
    puzzleId: `puz_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    sentenceId,
    type,
    prompt,
    displaySentence,
    options,
    correctOptionId,
    hints,
    walkthrough: walkthrough || hints[2],
  };
}
