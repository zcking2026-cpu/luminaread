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

export function parseBatchTranslations(raw: string, expectedCount: number): string[] {
  const parsed = extractJsonObject(raw);
  if (Array.isArray(parsed)) {
    const items = parsed.map((item) => (typeof item === 'string' ? item.trim() : String(item ?? '')));
    if (items.length > 0) {
      return items.slice(0, expectedCount);
    }
  }

  // Fallback for numbered lines like "[1] ..." or "1. ..."
  const numbered = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.replace(/^(?:\[\d+\]|\d+[.)、])\s*/, '').trim())
    .filter(Boolean);

  if (numbered.length >= expectedCount) {
    return numbered.slice(0, expectedCount);
  }
  return numbered;
}

function stripOuterCodeFences(raw: string): string {
  const trimmedStart = raw.trimStart();
  if (!trimmedStart.startsWith('```')) return raw;
  return trimmedStart
    .replace(/^```[a-zA-Z0-9_-]*\s*(?:\r?\n|$)/i, '')
    .replace(/\s*```\s*$/i, '');
}

export function parseSectionedTranslationStream(
  raw: string,
  expectedCount: number,
): { completed: Record<number, string>; partial?: { index: number; text: string } } {
  if (expectedCount <= 0) return { completed: {} };

  const cleaned = stripOuterCodeFences(raw);
  const matches = Array.from(cleaned.matchAll(new RegExp(SECTION_MARKER_REGEX.source, 'g')));
  if (matches.length === 0) {
    return { completed: {} };
  }

  const completed: Record<number, string> = {};

  for (let i = 0; i < matches.length; i++) {
    const match = matches[i];
    const idx = Number(match[1]) - 1;
    const start = (match.index ?? 0) + match[0].length;

    if (i < matches.length - 1) {
      const nextIndex = matches[i + 1].index ?? cleaned.length;
      if (idx >= 0 && idx < expectedCount) {
        const body = cleaned.slice(start, nextIndex).trim();
        if (body) {
          completed[idx] = body;
        }
      }
    } else if (idx >= 0 && idx < expectedCount) {
      let tail = cleaned.slice(start).trimStart();
      tail = tail.replace(/<{1,3}(?:P\d*>*)?$/, '').trimEnd();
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

  const cleaned = stripOuterCodeFences(raw).trim();
  const matches = Array.from(cleaned.matchAll(new RegExp(SECTION_MARKER_REGEX.source, 'g')));
  const result: Record<number, string> = {};
  let foundValidMarker = false;

  for (let i = 0; i < matches.length; i++) {
    const match = matches[i];
    const idx = Number(match[1]) - 1;
    if (idx < 0 || idx >= expectedCount) continue;
    foundValidMarker = true;
    const start = (match.index ?? 0) + match[0].length;
    const end =
      i + 1 < matches.length ? (matches[i + 1].index ?? cleaned.length) : cleaned.length;
    const body = cleaned.slice(start, end).trim();
    if (body) {
      result[idx] = body;
    }
  }

  if (foundValidMarker) {
    return result;
  }

  const fallback = parseBatchTranslations(raw, expectedCount);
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
