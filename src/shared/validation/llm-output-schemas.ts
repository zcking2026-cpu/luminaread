import type { ParsedSentencePayload, ParsedWordPayload } from '../types/messages';
import type { ClauseNode, Distractor, SentenceExample, SentencePattern } from '../types/models';
import type { PuzzleOption, PuzzleType, SentencePuzzle } from '../types/puzzle';
import { normalizeLemma } from '../utils/text';

// Strips NUL bytes (\0) and non-printable C0/DEL/C1 control characters while preserving \t, \n, \r.
const NON_PRINTABLE_CONTROL_CHARS_REGEX = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

const MAX_SCAN_ARRAY_ITEMS = 512;

// Word analysis limits
const MAX_WORD_CONTEXT_MEANING_CHARS = 200;
const MAX_WORD_LEMMA_CHARS = 120;
const MAX_WORD_DISPLAY_CHARS = 120;
const MAX_WORD_PHONETIC_CHARS = 80;
const MAX_WORD_POS_CHARS = 40;
const MAX_WORD_NUANCE_NOTE_CHARS = 1_000;
const MAX_WORD_INFLECTIONS = 12;
const MAX_WORD_INFLECTION_CHARS = 120;
const MAX_WORD_OTHER_SENSES = 12;
const MAX_WORD_OTHER_SENSE_CHARS = 200;
const MAX_WORD_DISTRACTORS = 6;
const MAX_WORD_DISTRACTOR_MEANING_CHARS = 200;
const MAX_WORD_DISTRACTOR_NOTE_CHARS = 500;

// Sentence analysis limits
const MAX_SENTENCE_TRANSLATION_CHARS = 4_000;
const MAX_SENTENCE_CORE_TRUNK_CHARS = 1_000;
const MAX_SENTENCE_CLAUSES = 16;
const MAX_SENTENCE_CLAUSE_TEXT_CHARS = 1_000;
const MAX_SENTENCE_CLAUSE_ROLE_CHARS = 120;
const MAX_SENTENCE_CLAUSE_EXPLANATION_CHARS = 1_000;
const MAX_SENTENCE_GRAMMAR_POINTS = 16;
const MAX_SENTENCE_GRAMMAR_POINT_CHARS = 300;
const MAX_SENTENCE_PATTERNS = 8;
const MAX_SENTENCE_PATTERN_TEMPLATE_CHARS = 500;
const MAX_SENTENCE_PATTERN_EXPLANATION_CHARS = 800;
const MAX_SENTENCE_EXAMPLES = 6;
const MAX_SENTENCE_EXAMPLE_EN_CHARS = 800;
const MAX_SENTENCE_EXAMPLE_ZH_CHARS = 800;
const MAX_SENTENCE_NUANCE_NOTE_CHARS = 1_000;

// Sentence puzzle limits
const MAX_PUZZLE_PROMPT_CHARS = 1_000;
const MAX_PUZZLE_DISPLAY_SENTENCE_CHARS = 2_000;
const MIN_PUZZLE_OPTIONS = 2;
const MAX_PUZZLE_OPTIONS = 6;
const MAX_PUZZLE_OPTION_ID_CHARS = 32;
const MAX_PUZZLE_OPTION_LABEL_CHARS = 400;
const MAX_PUZZLE_OPTION_EXPLANATION_CHARS = 600;
const MAX_PUZZLE_HINT_CHARS = 600;
const MAX_PUZZLE_WALKTHROUGH_CHARS = 1_500;
const MAX_PUZZLE_SENTENCE_ID_CHARS = 256;

const DEFAULT_PUZZLE_HINTS: readonly [string, string, string] = [
  '先试着剥离修饰成分，找找全句的核心谓语动词。',
  '对照句子的逻辑连接词，判断各部分之间的因果、转折或修饰关系。',
  '再细读一次各选项对逻辑主干的表述差异。',
];

// Batch translation array limits
const MAX_BATCH_TRANSLATION_ITEM_CHARS = 12_000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function getOwnProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

function sanitizeString(value: string, maxChars: number): string {
  const cleaned = value.replace(NON_PRINTABLE_CONTROL_CHARS_REGEX, '').trim();
  if (cleaned.length <= maxChars) {
    return cleaned;
  }
  return cleaned.slice(0, maxChars).trimEnd();
}

function readBoundedString(raw: unknown, maxChars: number): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  return sanitizeString(raw, maxChars);
}

function readOptionalBoundedString(raw: unknown, maxChars: number): string | undefined {
  const value = readBoundedString(raw, maxChars);
  return value && value.length > 0 ? value : undefined;
}

function readBoundedStringList(
  raw: unknown,
  maxItems: number,
  maxItemChars: number,
  deduplicate: boolean,
): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const result: string[] = [];
  const seen = deduplicate ? new Set<string>() : null;
  const scanLimit = Math.min(raw.length, Math.max(maxItems * 8, MAX_SCAN_ARRAY_ITEMS));

  for (let i = 0; i < scanLimit && result.length < maxItems; i += 1) {
    const item = readBoundedString(raw[i], maxItemChars);
    if (!item) continue;
    if (seen) {
      if (seen.has(item)) continue;
      seen.add(item);
    }
    result.push(item);
  }
  return result;
}

export function validateWordAnalysisOutput(
  raw: unknown,
  fallbackWord: string,
): ParsedWordPayload | null {
  if (!isPlainObject(raw)) {
    return null;
  }

  const contextMeaning = readBoundedString(
    getOwnProp(raw, 'contextMeaning'),
    MAX_WORD_CONTEXT_MEANING_CHARS,
  );
  if (!contextMeaning) {
    return null;
  }

  const sanitizedFallback = sanitizeString(fallbackWord, MAX_WORD_DISPLAY_CHARS);
  const rawLemma = readBoundedString(getOwnProp(raw, 'lemma'), MAX_WORD_LEMMA_CHARS * 2);
  const normalizedFromRaw = rawLemma ? normalizeLemma(rawLemma) : '';
  const normalizedLemma = normalizedFromRaw || normalizeLemma(sanitizedFallback);
  const lemma = sanitizeString(normalizedLemma, MAX_WORD_LEMMA_CHARS);

  const rawDisplayWord = readBoundedString(getOwnProp(raw, 'displayWord'), MAX_WORD_DISPLAY_CHARS);
  const displayWord = rawDisplayWord || lemma || sanitizedFallback;

  const phonetic = readOptionalBoundedString(getOwnProp(raw, 'phonetic'), MAX_WORD_PHONETIC_CHARS);
  const partOfSpeech = readOptionalBoundedString(
    getOwnProp(raw, 'partOfSpeech'),
    MAX_WORD_POS_CHARS,
  );
  const nuanceNote =
    readBoundedString(getOwnProp(raw, 'nuanceNote'), MAX_WORD_NUANCE_NOTE_CHARS) ?? '';

  const inflections = readBoundedStringList(
    getOwnProp(raw, 'inflections'),
    MAX_WORD_INFLECTIONS,
    MAX_WORD_INFLECTION_CHARS,
    true,
  );

  const otherSenses = readBoundedStringList(
    getOwnProp(raw, 'otherSenses'),
    MAX_WORD_OTHER_SENSES,
    MAX_WORD_OTHER_SENSE_CHARS,
    true,
  );

  const distractors: Distractor[] = [];
  const rawDistractors = getOwnProp(raw, 'distractors');
  if (Array.isArray(rawDistractors)) {
    const scanLimit = Math.min(rawDistractors.length, MAX_SCAN_ARRAY_ITEMS);
    for (let i = 0; i < scanLimit && distractors.length < MAX_WORD_DISTRACTORS; i += 1) {
      const item = rawDistractors[i];
      if (!isPlainObject(item)) continue;
      const meaning = readBoundedString(
        getOwnProp(item, 'meaning'),
        MAX_WORD_DISTRACTOR_MEANING_CHARS,
      );
      if (!meaning) continue;
      const distinctionNote =
        readBoundedString(getOwnProp(item, 'distinctionNote'), MAX_WORD_DISTRACTOR_NOTE_CHARS) ??
        '';
      distractors.push({ meaning, distinctionNote });
    }
  }

  return {
    lemma,
    displayWord,
    inflections,
    phonetic,
    partOfSpeech,
    contextMeaning,
    nuanceNote,
    otherSenses,
    distractors,
  };
}

export function validateSentenceAnalysisOutput(raw: unknown): ParsedSentencePayload | null {
  if (!isPlainObject(raw)) {
    return null;
  }

  const translation =
    readBoundedString(getOwnProp(raw, 'translation'), MAX_SENTENCE_TRANSLATION_CHARS) ?? '';

  const rawDissectionProp = getOwnProp(raw, 'dissection');
  const rawDissection = isPlainObject(rawDissectionProp) ? rawDissectionProp : {};

  const rawExtensionsProp = getOwnProp(raw, 'extensions');
  const rawExtensions = isPlainObject(rawExtensionsProp) ? rawExtensionsProp : {};

  const coreTrunk =
    readBoundedString(getOwnProp(rawDissection, 'coreTrunk'), MAX_SENTENCE_CORE_TRUNK_CHARS) ?? '';

  if (!translation && !coreTrunk) {
    return null;
  }

  const clauses: ClauseNode[] = [];
  const rawClauses = getOwnProp(rawDissection, 'clauses');
  if (Array.isArray(rawClauses)) {
    const scanLimit = Math.min(rawClauses.length, MAX_SCAN_ARRAY_ITEMS);
    for (let i = 0; i < scanLimit && clauses.length < MAX_SENTENCE_CLAUSES; i += 1) {
      const item = rawClauses[i];
      if (!isPlainObject(item)) continue;
      const text = readBoundedString(getOwnProp(item, 'text'), MAX_SENTENCE_CLAUSE_TEXT_CHARS) ?? '';
      const role = readBoundedString(getOwnProp(item, 'role'), MAX_SENTENCE_CLAUSE_ROLE_CHARS) ?? '';
      const explanation =
        readBoundedString(
          getOwnProp(item, 'explanation'),
          MAX_SENTENCE_CLAUSE_EXPLANATION_CHARS,
        ) ?? '';
      if (!text && !explanation) continue;
      clauses.push({ text, role, explanation });
    }
  }

  const grammarPoints = readBoundedStringList(
    getOwnProp(rawDissection, 'grammarPoints'),
    MAX_SENTENCE_GRAMMAR_POINTS,
    MAX_SENTENCE_GRAMMAR_POINT_CHARS,
    false,
  );

  const patterns: SentencePattern[] = [];
  const rawPatterns = getOwnProp(rawExtensions, 'patterns');
  if (Array.isArray(rawPatterns)) {
    const scanLimit = Math.min(rawPatterns.length, MAX_SCAN_ARRAY_ITEMS);
    for (let i = 0; i < scanLimit && patterns.length < MAX_SENTENCE_PATTERNS; i += 1) {
      const item = rawPatterns[i];
      if (!isPlainObject(item)) continue;
      const template = readBoundedString(
        getOwnProp(item, 'template'),
        MAX_SENTENCE_PATTERN_TEMPLATE_CHARS,
      );
      if (!template) continue;
      const explanation =
        readBoundedString(
          getOwnProp(item, 'explanation'),
          MAX_SENTENCE_PATTERN_EXPLANATION_CHARS,
        ) ?? '';
      patterns.push({ template, explanation });
    }
  }

  const examples: SentenceExample[] = [];
  const rawExamples = getOwnProp(rawExtensions, 'examples');
  if (Array.isArray(rawExamples)) {
    const scanLimit = Math.min(rawExamples.length, MAX_SCAN_ARRAY_ITEMS);
    for (let i = 0; i < scanLimit && examples.length < MAX_SENTENCE_EXAMPLES; i += 1) {
      const item = rawExamples[i];
      if (!isPlainObject(item)) continue;
      const en = readBoundedString(getOwnProp(item, 'en'), MAX_SENTENCE_EXAMPLE_EN_CHARS);
      if (!en) continue;
      const zh = readBoundedString(getOwnProp(item, 'zh'), MAX_SENTENCE_EXAMPLE_ZH_CHARS) ?? '';
      examples.push({ en, zh });
    }
  }

  const nuanceNote = readOptionalBoundedString(
    getOwnProp(rawExtensions, 'nuanceNote'),
    MAX_SENTENCE_NUANCE_NOTE_CHARS,
  );

  return {
    translation,
    dissection: {
      coreTrunk,
      clauses,
      grammarPoints,
    },
    extensions: {
      patterns,
      examples,
      nuanceNote,
    },
  };
}

export function validateSentencePuzzleOutput(
  raw: unknown,
  sentenceId: string,
): SentencePuzzle | null {
  if (!isPlainObject(raw)) {
    return null;
  }

  const typeVal = getOwnProp(raw, 'type');
  const type: PuzzleType =
    typeVal === 'structure' || typeVal === 'nuance' || typeVal === 'pivot'
      ? typeVal
      : 'structure';

  const prompt = readBoundedString(getOwnProp(raw, 'prompt'), MAX_PUZZLE_PROMPT_CHARS);
  if (!prompt) {
    return null;
  }

  const displaySentence =
    readBoundedString(getOwnProp(raw, 'displaySentence'), MAX_PUZZLE_DISPLAY_SENTENCE_CHARS) ?? '';

  const rawOptions = getOwnProp(raw, 'options');
  if (!Array.isArray(rawOptions)) {
    return null;
  }

  const options: PuzzleOption[] = [];
  const seenOptionIds = new Set<string>();
  const scanLimit = Math.min(rawOptions.length, MAX_SCAN_ARRAY_ITEMS);

  for (let i = 0; i < scanLimit && options.length < MAX_PUZZLE_OPTIONS; i += 1) {
    const item = rawOptions[i];
    if (!isPlainObject(item)) continue;

    const id = readBoundedString(getOwnProp(item, 'id'), MAX_PUZZLE_OPTION_ID_CHARS);
    if (!id || seenOptionIds.has(id)) continue;

    const label = readBoundedString(getOwnProp(item, 'label'), MAX_PUZZLE_OPTION_LABEL_CHARS);
    if (!label) continue;

    const explanation =
      readBoundedString(getOwnProp(item, 'explanation'), MAX_PUZZLE_OPTION_EXPLANATION_CHARS) ?? '';

    seenOptionIds.add(id);
    options.push({ id, label, explanation });
  }

  if (options.length < MIN_PUZZLE_OPTIONS) {
    return null;
  }

  const correctOptionId = readBoundedString(
    getOwnProp(raw, 'correctOptionId'),
    MAX_PUZZLE_OPTION_ID_CHARS,
  );
  if (!correctOptionId || !options.some((o) => o.id === correctOptionId)) {
    return null;
  }

  const walkthrough =
    readBoundedString(getOwnProp(raw, 'walkthrough'), MAX_PUZZLE_WALKTHROUGH_CHARS) ?? '';

  const validHints = readBoundedStringList(
    getOwnProp(raw, 'hints'),
    3,
    MAX_PUZZLE_HINT_CHARS,
    false,
  );
  const fallbackThirdHint = walkthrough
    ? sanitizeString(walkthrough, MAX_PUZZLE_HINT_CHARS) || DEFAULT_PUZZLE_HINTS[2]
    : DEFAULT_PUZZLE_HINTS[2];

  const hints: [string, string, string] = [
    validHints[0] ?? DEFAULT_PUZZLE_HINTS[0],
    validHints[1] ?? DEFAULT_PUZZLE_HINTS[1],
    validHints[2] ?? fallbackThirdHint,
  ];

  return {
    puzzleId: `puz_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    sentenceId: sanitizeString(sentenceId, MAX_PUZZLE_SENTENCE_ID_CHARS),
    type,
    prompt,
    displaySentence,
    options,
    correctOptionId,
    hints,
    walkthrough: walkthrough || hints[2],
  };
}

export function validateBatchTranslationsArray(
  raw: unknown,
  expectedCount: number,
): string[] | null {
  if (!Array.isArray(raw)) {
    return null;
  }

  const limit = Number.isFinite(expectedCount) ? Math.max(0, Math.floor(expectedCount)) : 0;
  if (limit === 0) {
    return [];
  }

  const items: string[] = [];
  const scanLimit = Math.min(raw.length, Math.max(limit * 8, MAX_SCAN_ARRAY_ITEMS));

  for (let i = 0; i < scanLimit && items.length < limit; i += 1) {
    const el = raw[i];
    if (typeof el !== 'string') continue;
    items.push(sanitizeString(el, MAX_BATCH_TRANSLATION_ITEM_CHARS));
  }

  if (items.length === 0 || items.every((item) => item.length === 0)) {
    return null;
  }

  return items;
}
