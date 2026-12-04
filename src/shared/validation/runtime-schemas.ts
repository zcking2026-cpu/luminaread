import type {
  BlockOccurrenceDescriptor,
  GlossaryDomain,
  GlossaryScope,
  InferredTermSnapshot,
  RebindTranslationRevisionInput,
  TranslationErrorCategory,
  TranslationErrorReportInput,
  TranslationRevisionInput,
  TranslationRevisionRecord,
  UserGlossaryEntry,
  UserGlossaryEntryInput,
} from '../types/context';
import {
  makeSentenceItemId,
  makeWordSenseItemId,
  type AnyExportBundle,
  type CachedSentencePuzzles,
  type ConceptLearningPayload,
  type FsrsCardState,
  type FsrsRating,
  type FsrsState,
  type ImitationRecord,
  type LearningEvent,
  type LearningItem,
  type LearningItemKind,
  type LearningSource,
  type LegacyLearningItemKind,
  type LegacyLearningItemPayload,
  type PersistedPuzzle,
  type SentenceLearningPayload,
  type UpsertConceptCardInput,
  type WordSenseLearningPayload,
} from '../types/learning';
import type {
  ArticleExcerptManifestItem,
  ImportNotebookResult,
  PageTranslationMode,
  RuntimeRequest,
  SelectionKind,
  StreamRequest,
  StudyTabHash,
  UpsertSentenceInput,
  UpsertWordSenseInput,
} from '../types/messages';
import type {
  ClauseNode,
  Distractor,
  FollowUpMessage,
  SentenceDissection,
  SentenceEntry,
  SentenceExample,
  SentenceExtensions,
  SentencePattern,
  WordEntry,
  WordSense,
} from '../types/models';
import type { PuzzleOption, PuzzleType, SentencePuzzle } from '../types/puzzle';
import {
  ENABLED_TRANSLATION_STYLES,
  MAX_BUDGET_WARN_RATIO,
  MIN_BUDGET_WARN_RATIO,
  type ApiKeyAction,
  type BilingualStyle,
  type CostBudgetConfig,
  type PreferenceScope,
  type PreferredPageTranslationMode,
  type ProviderConfig,
  type ProviderType,
  type PublicProviderPatch,
  type PublicSettingsPatch,
  type ScopedTranslationPreference,
  type SiteAutoAttachSettings,
  type ThemePreference,
  type TranslationStyle,
  type UnpricedBudgetPolicy,
} from '../types/settings';
import { normalizeGlossaryTerm } from '../utils/glossary';
import { MASTERY_MAX } from '../utils/mastery';
import type { ModelPrice } from '../types/pricing';
import { normalizeLemma } from '../utils/text';
import {
  MAX_ARTICLE_SUMMARY_CHARS,
  MAX_ARTICLE_SUMMARY_EXCERPTS,
  MAX_ARTICLE_SUMMARY_HEADING_CHARS,
  MAX_ARTICLE_SUMMARY_OUTLINE_HEADINGS,
  MAX_BATCH_ITEM_CHARS,
  MAX_BATCH_TEXTS,
  MAX_BATCH_TOTAL_CHARS,
  MAX_BUDGET_LIMIT_TOKENS,
  MAX_BUDGET_LIMIT_USD,
  MAX_CACHE_LOOKUP_ITEM_CHARS,
  MAX_CONTEXT_BEFORE_CHARS,
  MAX_CUSTOM_MODEL_PRICING,
  MAX_EXCERPT_BLOCK_ID_CHARS,
  MAX_EXCERPT_ID_CHARS,
  MAX_EXCERPT_ITEM_CHARS,
  MAX_EXCERPT_MANIFEST_ITEMS,
  MAX_EXCERPT_MANIFEST_TOTAL_CHARS,
  MAX_EXPORT_BUNDLE_BYTES,
  MAX_FOLLOWUP_HISTORY_TURNS,
  MAX_FOLLOWUP_OUTLINE_HEADING_CHARS,
  MAX_FOLLOWUP_OUTLINE_HEADINGS,
  MAX_FOLLOWUP_TURN_CHARS,
  MAX_GLOSSARY_ALTERNATIVES,
  MAX_GLOSSARY_NOTES_CHARS,
  MAX_GLOSSARY_TERM_CHARS,
  MAX_GLOSSARY_TRANSLATION_CHARS,
  MAX_HIDDEN_DOCK_DOMAINS,
  MAX_IMPORT_SENTENCES,
  MAX_IMPORT_WORDS,
  MAX_INFERRED_TERMS_SNAPSHOT,
  MAX_MANUAL_SAVE_FOLLOWUP_TURN_CHARS,
  MAX_MANUAL_SAVE_FOLLOWUP_TURNS,
  MAX_MUTED_DOMAINS,
  MAX_PAGE_TITLE_CHARS,
  MAX_PARAGRAPH_CHARS,
  MAX_PERSISTED_FOLLOWUP_TURNS,
  MAX_QUESTION_CHARS,
  MAX_QUICK_TEXT_CHARS,
  MAX_SENTENCE_CHARS,
  MAX_SITE_AUTO_ATTACH_ORIGINS,
  MAX_USER_IMITATION_CHARS,
  MAX_USER_NOTE_CHARS,
  MAX_WORD_CHARS,
} from './limits';
import { sanitizeHttpUrl } from './url-security';

export type ValidationErrorCode = 'INVALID_PAYLOAD' | 'PAYLOAD_TOO_LARGE';

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: ValidationErrorCode; error: string };

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const MAX_OBJECT_DEPTH = 24;
const MAX_ID_CHARS = 128;
const MAX_PERSISTED_RECORD_ID_CHARS = 2048;
const MAX_DERIVED_WORD_SENSE_ITEM_ID_CHARS =
  'word_sense:'.length +
  MAX_PERSISTED_RECORD_ID_CHARS * 3 +
  1 +
  MAX_PERSISTED_RECORD_ID_CHARS * 3;
const MAX_DERIVED_SENTENCE_ITEM_ID_CHARS =
  'sentence:'.length + MAX_PERSISTED_RECORD_ID_CHARS;
const MAX_DERIVED_CONCEPT_ITEM_ID_CHARS =
  'concept:'.length + MAX_PERSISTED_RECORD_ID_CHARS * 3;
const MAX_DERIVED_EVENT_ID_CHARS =
  'event:'.length + MAX_PERSISTED_RECORD_ID_CHARS;
const MAX_DERIVED_ITEM_ID_CHARS = MAX_DERIVED_WORD_SENSE_ITEM_ID_CHARS;
const MAX_SCOPED_PREF_KEY_CHARS = 512;
const MAX_SCOPED_PREFERENCE_ENTRIES = 200;
const MAX_CONCEPT_NAME_CHARS = 160;
const MAX_CONCEPT_FIELD_CHARS = 800;
const MAX_CONCEPT_EXAMPLES = 8;
const MAX_CONCEPT_EXAMPLE_CHARS = 400;
const MAX_CONCEPT_MISCONCEPTIONS = 8;
const MAX_CONCEPT_MISCONCEPTION_CHARS = 400;
const MAX_CONCEPT_RELATED = 12;
const MAX_CONCEPT_RELATED_CHARS = 120;
const MAX_CONCEPT_PARAGRAPH_CHARS = 1200;
const MAX_CONCEPT_NOTE_CHARS = 800;
const MAX_IMPORT_CONCEPTS = 5_000;
const MAX_IMPORT_GLOSSARY = 5_000;
const MAX_IMPORT_REVISIONS = 5_000;
const MAX_TOKEN_CHARS = 256;
const MAX_URL_CHARS = 2048;
// Raw URLs up to MAX_URL_CHARS expand up to 9x under UTF-8 percent-encoding in normalizePageUrl()/new URL()
// (3-byte UTF-8 BMP chars like CJK expand 9 ASCII chars per UTF-16 code unit; 4-byte pairs expand 6x/unit).
const MAX_DERIVED_SOURCE_ID_CHARS = MAX_URL_CHARS * 12;
const MAX_DOMAIN_CHARS = 253;
const MAX_API_KEY_CHARS = 4096;
const MAX_MODEL_NAME_CHARS = 256;
const MAX_PROVIDER_NAME_CHARS = 200;
const MAX_FINGERPRINT_CHARS = 512;
const MAX_PUZZLE_TYPE_LABEL_CHARS = 64;
const MIN_PUZZLE_OPTIONS = 2;
const MAX_PUZZLE_OPTIONS = 6;
const MAX_PUZZLE_OPTION_ID_CHARS = 128;
const MAX_PUZZLE_OPTION_LABEL_CHARS = 2000;
const MAX_PUZZLE_OPTION_EXPLANATION_CHARS = 2000;
const MAX_PUZZLE_PROMPT_CHARS = 4000;
const MAX_PUZZLE_DISPLAY_SENTENCE_CHARS = 8000;
const MAX_PUZZLE_HINT_CHARS = 2000;
const MAX_PUZZLE_WALKTHROUGH_CHARS = 8000;
const MAX_PERSISTED_IMITATIONS_PER_SENTENCE = 50;
const MAX_IMITATION_DRAFT_CHARS = 4_000;
const MAX_IMITATION_FEEDBACK_CHARS = 16_000;
const MAX_REVIEW_HINTS_USED = 100;
const MAX_PHONETIC_CHARS = 120;
const MAX_POS_CHARS = 64;
const MAX_MEANING_CHARS = 500;
const MAX_EXPLANATION_CHARS = 1000;
const MAX_INFLECTIONS = 50;
const MAX_OTHER_SENSES = 30;
const MAX_DISTRACTORS = 20;
const MAX_WORD_SENSES = 100;
const MAX_CLAUSES = 30;
const MAX_GRAMMAR_POINTS = 30;
const MAX_PATTERNS = 20;
const MAX_EXAMPLES = 20;
const MAX_USAGE_SUMMARY_LIMIT = 1000;
const MAX_REVISION_TEXT_CHARS = 16_000;
const MAX_REVISION_HASH_CHARS = 64;
const MAX_REVISION_TAG_CHARS = 32;
const MAX_REVISION_DUPLICATE_GROUP_SIZE = 10_000;
const MAX_UINT32 = 0xffffffff;
const MAX_QUALITY_STATUS_CHARS = 64;

// Generous safe caps for study stream actions (GENERATE_PUZZLE / IMITATION_FEEDBACK),
// which only consume core sentence/dissection/pattern prompt fields.
const MAX_STUDY_SENTENCE_CHARS = 8_000;
const MAX_STUDY_TRANSLATION_CHARS = 16_000;
const MAX_STUDY_PARAGRAPH_CHARS = 12_000;
const MAX_STUDY_GRAMMAR_POINTS = 100;
const MAX_STUDY_GRAMMAR_POINT_CHARS = 2_000;
const MAX_STUDY_PATTERNS = 100;
const MAX_STUDY_PATTERN_TEMPLATE_CHARS = 2_000;

const PROVIDER_TYPES: readonly ProviderType[] = ['openai-compatible', 'gemini', 'anthropic'];
const THEME_VALUES: readonly ThemePreference[] = ['system', 'light', 'dark'];
const BILINGUAL_STYLES: readonly BilingualStyle[] = ['subtle', 'bordered'];
const PREFERRED_MODES: readonly PreferredPageTranslationMode[] = [
  'bilingual',
  'chinese',
  'annotated',
];
const PAGE_TRANSLATION_MODES: readonly PageTranslationMode[] = [
  'off',
  'bilingual',
  'chinese',
  'annotated',
];
const TRANSLATION_STYLES: readonly TranslationStyle[] = ENABLED_TRANSLATION_STYLES;
const STUDY_HASHES: readonly StudyTabHash[] = [
  'puzzle',
  'notebook',
  'settings',
  'glossary',
  'reports',
];
const SELECTION_KINDS: readonly SelectionKind[] = [
  'word',
  'phrase',
  'sentence',
  'paragraph',
  'concept',
];
const TRANSLATION_ERROR_CATEGORIES: readonly TranslationErrorCategory[] = [
  'semantic_mistranslation',
  'fact_or_number_loss',
  'negation_or_condition_flip',
  'terminology_inconsistency',
  'omission_or_truncation',
  'alignment_or_layout_defect',
];
const PROVIDER_SLOTS: readonly ('primary' | 'fast')[] = ['primary', 'fast'];
const FOLLOWUP_MODES: readonly ('word' | 'sentence' | 'free')[] = ['word', 'sentence', 'free'];
const PUZZLE_TYPES: readonly PuzzleType[] = ['structure', 'nuance', 'pivot'];
const UNPRICED_BUDGET_POLICIES: readonly UnpricedBudgetPolicy[] = [
  'allow_with_token_limit',
  'block_when_usd_cap_set',
];
const RESET_BUDGET_SCOPES: readonly ('all' | 'day' | 'page')[] = ['all', 'day', 'page'];
const PREFERENCE_SCOPES: readonly PreferenceScope[] = ['global', 'site', 'article'];
const GLOSSARY_SCOPES: readonly GlossaryScope[] = ['global', 'site', 'article'];
const GLOSSARY_ENTRY_SOURCES: readonly ('user' | 'builtin_domain')[] = ['user', 'builtin_domain'];
const ALL_LEARNING_ITEM_KINDS: readonly LearningItemKind[] = ['word_sense', 'sentence', 'concept'];
const LEGACY_LEARNING_ITEM_KINDS: readonly LegacyLearningItemKind[] = ['word_sense', 'sentence'];
const GLOSSARY_DOMAINS: readonly GlossaryDomain[] = [
  'general',
  'cybersecurity',
  'ai_ml',
  'systems_engineering',
  'academic',
  'legal_policy',
];
const SUMMARY_COVERAGE_MODES: readonly ('full' | 'sampled_partial')[] = ['full', 'sampled_partial'];

function ok<T>(value: T): ValidationResult<T> {
  return { ok: true, value };
}

function failInvalid(error: string): ValidationResult<never> {
  return { ok: false, code: 'INVALID_PAYLOAD', error };
}

function failTooLarge(error: string): ValidationResult<never> {
  return { ok: false, code: 'PAYLOAD_TOO_LARGE', error };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function checkTreeSafety(value: unknown, depth = 0): ValidationResult<true> {
  if (depth > MAX_OBJECT_DEPTH) {
    return failInvalid('请求数据结构嵌套过深。');
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const check = checkTreeSafety(value[i], depth + 1);
      if (!check.ok) return check;
    }
    return ok(true);
  }
  if (typeof value === 'object' && value !== null) {
    if (!isPlainObject(value)) {
      return failInvalid('请求包含非法对象原型。');
    }
    const keys = Object.getOwnPropertyNames(value);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (FORBIDDEN_KEYS.has(key)) {
        return failInvalid(`请求包含禁止的键名：${key}`);
      }
      const check = checkTreeSafety(value[key], depth + 1);
      if (!check.ok) return check;
    }
  }
  return ok(true);
}

function validateString(
  val: unknown,
  field: string,
  opts: { maxLen?: number; nonEmpty?: boolean },
): ValidationResult<string> {
  if (typeof val !== 'string') {
    return failInvalid(`字段 ${field} 必须是字符串。`);
  }
  if (opts.maxLen !== undefined && val.length > opts.maxLen) {
    return failTooLarge(`字段 ${field} 长度超过上限（${opts.maxLen} 字符）。`);
  }
  if (opts.nonEmpty && val.trim().length === 0) {
    return failInvalid(`字段 ${field} 不能为空。`);
  }
  return ok(val);
}

function validateOptionalString(
  val: unknown,
  field: string,
  opts: { maxLen?: number; nonEmpty?: boolean },
): ValidationResult<string | undefined> {
  if (val === undefined) return ok(undefined);
  return validateString(val, field, opts);
}

function validateBoolean(val: unknown, field: string): ValidationResult<boolean> {
  if (typeof val !== 'boolean') {
    return failInvalid(`字段 ${field} 必须是布尔值。`);
  }
  return ok(val);
}

function validateOptionalBoolean(
  val: unknown,
  field: string,
): ValidationResult<boolean | undefined> {
  if (val === undefined) return ok(undefined);
  return validateBoolean(val, field);
}

function validateFiniteNumber(
  val: unknown,
  field: string,
  opts?: { integer?: boolean; min?: number; max?: number },
): ValidationResult<number> {
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    return failInvalid(`字段 ${field} 必须是有效数字。`);
  }
  if (opts?.integer && !Number.isInteger(val)) {
    return failInvalid(`字段 ${field} 必须是整数。`);
  }
  if (opts?.min !== undefined && val < opts.min) {
    return failInvalid(`字段 ${field} 不能小于 ${opts.min}。`);
  }
  if (opts?.max !== undefined && val > opts.max) {
    return failInvalid(`字段 ${field} 不能大于 ${opts.max}。`);
  }
  return ok(val);
}

function validateOptionalFiniteNumber(
  val: unknown,
  field: string,
  opts?: { integer?: boolean; min?: number; max?: number },
): ValidationResult<number | undefined> {
  if (val === undefined) return ok(undefined);
  return validateFiniteNumber(val, field, opts);
}

function validateNullableFiniteNumber(
  val: unknown,
  field: string,
): ValidationResult<number | null | undefined> {
  if (val === undefined) return ok(undefined);
  if (val === null) return ok(null);
  return validateFiniteNumber(val, field);
}

function validateEnum<T extends string>(
  val: unknown,
  field: string,
  allowed: readonly T[],
): ValidationResult<T> {
  if (typeof val !== 'string' || !allowed.includes(val as T)) {
    return failInvalid(`字段 ${field} 的枚举值无效。`);
  }
  return ok(val as T);
}

function validateOptionalEnum<T extends string>(
  val: unknown,
  field: string,
  allowed: readonly T[],
): ValidationResult<T | undefined> {
  if (val === undefined) return ok(undefined);
  return validateEnum(val, field, allowed);
}

function validateStringArray(
  val: unknown,
  field: string,
  opts: { maxItems?: number; maxItemLen?: number; nonEmptyItems?: boolean },
): ValidationResult<string[]> {
  if (!Array.isArray(val)) {
    return failInvalid(`字段 ${field} 必须是字符串数组。`);
  }
  if (opts.maxItems !== undefined && val.length > opts.maxItems) {
    return failTooLarge(`字段 ${field} 项数超过上限（${opts.maxItems}）。`);
  }
  const out: string[] = [];
  for (let i = 0; i < val.length; i += 1) {
    const itemRes = validateString(val[i], `${field}[${i}]`, {
      maxLen: opts.maxItemLen,
      nonEmpty: opts.nonEmptyItems,
    });
    if (!itemRes.ok) return itemRes;
    out.push(itemRes.value);
  }
  return ok(out);
}

function validateFollowUpMessages(
  val: unknown,
  field: string,
  opts?: { maxTurns?: number; maxTurnChars?: number },
): ValidationResult<FollowUpMessage[]> {
  if (!Array.isArray(val)) {
    return failInvalid(`字段 ${field} 必须是追问记录数组。`);
  }
  if (opts?.maxTurns !== undefined && val.length > opts.maxTurns) {
    return failTooLarge(`字段 ${field} 轮次超过上限（${opts.maxTurns}）。`);
  }
  const out: FollowUpMessage[] = [];
  for (let i = 0; i < val.length; i += 1) {
    const rawTurn = val[i];
    if (!isPlainObject(rawTurn)) {
      return failInvalid(`字段 ${field}[${i}] 必须是对象。`);
    }
    const role = rawTurn.role;
    if (role !== 'user' && role !== 'assistant') {
      return failInvalid(`字段 ${field}[${i}].role 仅允许 'user' 或 'assistant'。`);
    }
    let contentValue: string;
    if (opts?.maxTurnChars !== undefined) {
      const content = validateString(rawTurn.content, `${field}[${i}].content`, {
        maxLen: opts.maxTurnChars,
      });
      if (!content.ok) return content;
      contentValue = content.value;
    } else {
      if (typeof rawTurn.content !== 'string') {
        return failInvalid(`字段 ${field}[${i}].content 必须是字符串。`);
      }
      contentValue = rawTurn.content;
    }
    const createdAt = validateFiniteNumber(rawTurn.createdAt, `${field}[${i}].createdAt`);
    if (!createdAt.ok) return createdAt;
    out.push({
      role,
      content: contentValue,
      createdAt: createdAt.value,
    });
  }
  return ok(out);
}

function validateDistractors(
  val: unknown,
  field: string,
  forBackup = false,
): ValidationResult<Distractor[]> {
  if (!Array.isArray(val)) {
    return failInvalid(`字段 ${field} 必须是干扰项数组。`);
  }
  if (!forBackup && val.length > MAX_DISTRACTORS) {
    return failTooLarge(`字段 ${field} 项数超过上限（${MAX_DISTRACTORS}）。`);
  }
  const out: Distractor[] = [];
  for (let i = 0; i < val.length; i += 1) {
    const raw = val[i];
    if (!isPlainObject(raw)) {
      return failInvalid(`字段 ${field}[${i}] 必须是对象。`);
    }
    const meaning = validateString(raw.meaning, `${field}[${i}].meaning`, {
      maxLen: forBackup ? undefined : MAX_MEANING_CHARS,
    });
    if (!meaning.ok) return meaning;
    const distinctionNote = validateString(raw.distinctionNote, `${field}[${i}].distinctionNote`, {
      maxLen: forBackup ? undefined : MAX_EXPLANATION_CHARS,
    });
    if (!distinctionNote.ok) return distinctionNote;
    out.push({
      meaning: meaning.value,
      distinctionNote: distinctionNote.value,
    });
  }
  return ok(out);
}

function validateSentenceDissection(
  val: unknown,
  field: string,
  forBackup = false,
): ValidationResult<SentenceDissection> {
  if (!isPlainObject(val)) {
    return failInvalid(`字段 ${field} 必须是对象。`);
  }
  const coreTrunk = validateString(val.coreTrunk, `${field}.coreTrunk`, {
    maxLen: forBackup ? undefined : MAX_SENTENCE_CHARS,
  });
  if (!coreTrunk.ok) return coreTrunk;

  if (!Array.isArray(val.clauses)) {
    return failInvalid(`字段 ${field}.clauses 必须是数组。`);
  }
  if (!forBackup && val.clauses.length > MAX_CLAUSES) {
    return failTooLarge(`字段 ${field}.clauses 项数超过上限（${MAX_CLAUSES}）。`);
  }
  const clauses: ClauseNode[] = [];
  for (let i = 0; i < val.clauses.length; i += 1) {
    const rawClause = val.clauses[i];
    if (!isPlainObject(rawClause)) {
      return failInvalid(`字段 ${field}.clauses[${i}] 必须是对象。`);
    }
    const text = validateString(rawClause.text, `${field}.clauses[${i}].text`, {
      maxLen: forBackup ? undefined : MAX_SENTENCE_CHARS,
    });
    if (!text.ok) return text;
    const role = validateString(rawClause.role, `${field}.clauses[${i}].role`, {
      maxLen: forBackup ? undefined : MAX_PHONETIC_CHARS,
    });
    if (!role.ok) return role;
    const explanation = validateString(
      rawClause.explanation,
      `${field}.clauses[${i}].explanation`,
      { maxLen: forBackup ? undefined : MAX_EXPLANATION_CHARS },
    );
    if (!explanation.ok) return explanation;
    clauses.push({
      text: text.value,
      role: role.value,
      explanation: explanation.value,
    });
  }

  const grammarPoints = validateStringArray(val.grammarPoints, `${field}.grammarPoints`, {
    maxItems: forBackup ? undefined : MAX_GRAMMAR_POINTS,
    maxItemLen: forBackup ? undefined : MAX_MEANING_CHARS,
  });
  if (!grammarPoints.ok) return grammarPoints;

  return ok({
    coreTrunk: coreTrunk.value,
    clauses,
    grammarPoints: grammarPoints.value,
  });
}

function validateSentenceExtensions(
  val: unknown,
  field: string,
  forBackup = false,
): ValidationResult<SentenceExtensions> {
  if (!isPlainObject(val)) {
    return failInvalid(`字段 ${field} 必须是对象。`);
  }
  if (!Array.isArray(val.patterns)) {
    return failInvalid(`字段 ${field}.patterns 必须是数组。`);
  }
  if (!forBackup && val.patterns.length > MAX_PATTERNS) {
    return failTooLarge(`字段 ${field}.patterns 项数超过上限（${MAX_PATTERNS}）。`);
  }
  const patterns: SentencePattern[] = [];
  for (let i = 0; i < val.patterns.length; i += 1) {
    const raw = val.patterns[i];
    if (!isPlainObject(raw)) {
      return failInvalid(`字段 ${field}.patterns[${i}] 必须是对象。`);
    }
    const template = validateString(raw.template, `${field}.patterns[${i}].template`, {
      maxLen: forBackup ? undefined : MAX_MEANING_CHARS,
    });
    if (!template.ok) return template;
    const explanation = validateString(raw.explanation, `${field}.patterns[${i}].explanation`, {
      maxLen: forBackup ? undefined : MAX_EXPLANATION_CHARS,
    });
    if (!explanation.ok) return explanation;
    patterns.push({
      template: template.value,
      explanation: explanation.value,
    });
  }

  if (!Array.isArray(val.examples)) {
    return failInvalid(`字段 ${field}.examples 必须是数组。`);
  }
  if (!forBackup && val.examples.length > MAX_EXAMPLES) {
    return failTooLarge(`字段 ${field}.examples 项数超过上限（${MAX_EXAMPLES}）。`);
  }
  const examples: SentenceExample[] = [];
  for (let i = 0; i < val.examples.length; i += 1) {
    const raw = val.examples[i];
    if (!isPlainObject(raw)) {
      return failInvalid(`字段 ${field}.examples[${i}] 必须是对象。`);
    }
    const en = validateString(raw.en, `${field}.examples[${i}].en`, {
      maxLen: forBackup ? undefined : MAX_SENTENCE_CHARS,
    });
    if (!en.ok) return en;
    const zh = validateString(raw.zh, `${field}.examples[${i}].zh`, {
      maxLen: forBackup ? undefined : MAX_SENTENCE_CHARS,
    });
    if (!zh.ok) return zh;
    examples.push({ en: en.value, zh: zh.value });
  }

  const nuanceNote = validateOptionalString(val.nuanceNote, `${field}.nuanceNote`, {
    maxLen: forBackup ? undefined : MAX_PARAGRAPH_CHARS,
  });
  if (!nuanceNote.ok) return nuanceNote;

  return ok({
    patterns,
    examples,
    ...(nuanceNote.value !== undefined ? { nuanceNote: nuanceNote.value } : {}),
  });
}

function sanitizeSourceUrlWithCounter(rawUrl: string): { url: string; sanitized: boolean } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { url: '', sanitized: false };
  }
  const safe = sanitizeHttpUrl(trimmed);
  if (safe !== null) {
    return { url: safe, sanitized: false };
  }
  return { url: '', sanitized: true };
}

function validateWordSense(
  raw: unknown,
  field: string,
  forBackup = false,
): ValidationResult<{ sense: WordSense; sanitizedUrlsCount: number }> {
  if (!isPlainObject(raw)) {
    return failInvalid(`字段 ${field} 必须是对象。`);
  }

  const senseId = validateString(raw.senseId, `${field}.senseId`, {
    maxLen: forBackup ? MAX_PERSISTED_RECORD_ID_CHARS : MAX_ID_CHARS,
    nonEmpty: true,
  });
  if (!senseId.ok) return senseId;

  const wordForm = validateString(raw.wordForm, `${field}.wordForm`, {
    maxLen: forBackup ? undefined : MAX_WORD_CHARS,
  });
  if (!wordForm.ok) return wordForm;

  const phonetic = validateOptionalString(raw.phonetic, `${field}.phonetic`, {
    maxLen: forBackup ? undefined : MAX_PHONETIC_CHARS,
  });
  if (!phonetic.ok) return phonetic;

  const partOfSpeech = validateOptionalString(raw.partOfSpeech, `${field}.partOfSpeech`, {
    maxLen: forBackup ? undefined : MAX_POS_CHARS,
  });
  if (!partOfSpeech.ok) return partOfSpeech;

  const contextMeaning = validateString(raw.contextMeaning, `${field}.contextMeaning`, {
    maxLen: forBackup ? undefined : MAX_MEANING_CHARS,
    nonEmpty: true,
  });
  if (!contextMeaning.ok) return contextMeaning;

  const nuanceNote = validateString(raw.nuanceNote, `${field}.nuanceNote`, {
    maxLen: forBackup ? undefined : MAX_PARAGRAPH_CHARS,
  });
  if (!nuanceNote.ok) return nuanceNote;

  const otherSenses = validateStringArray(raw.otherSenses, `${field}.otherSenses`, {
    maxItems: forBackup ? undefined : MAX_OTHER_SENSES,
    maxItemLen: forBackup ? undefined : MAX_MEANING_CHARS,
  });
  if (!otherSenses.ok) return otherSenses;

  const distractors = validateDistractors(raw.distractors, `${field}.distractors`, forBackup);
  if (!distractors.ok) return distractors;

  const originalSentence = validateString(raw.originalSentence, `${field}.originalSentence`, {
    maxLen: forBackup ? undefined : MAX_SENTENCE_CHARS,
  });
  if (!originalSentence.ok) return originalSentence;

  const surroundingParagraph = validateString(
    raw.surroundingParagraph,
    `${field}.surroundingParagraph`,
    { maxLen: forBackup ? undefined : MAX_PARAGRAPH_CHARS },
  );
  if (!surroundingParagraph.ok) return surroundingParagraph;

  const sourceUrlRaw = validateString(raw.sourceUrl, `${field}.sourceUrl`, {
    maxLen: forBackup ? undefined : MAX_URL_CHARS,
  });
  if (!sourceUrlRaw.ok) return sourceUrlRaw;
  const { url: sourceUrl, sanitized } = sanitizeSourceUrlWithCounter(sourceUrlRaw.value);

  const sourceTitle = validateString(raw.sourceTitle, `${field}.sourceTitle`, {
    maxLen: forBackup ? undefined : MAX_PAGE_TITLE_CHARS,
  });
  if (!sourceTitle.ok) return sourceTitle;

  // Preserve all valid local followUpHistory entries in backups under aggregate 10 MB cap
  const followUpHistory = validateFollowUpMessages(
    raw.followUpHistory,
    `${field}.followUpHistory`,
  );
  if (!followUpHistory.ok) return followUpHistory;

  const userNote = validateOptionalString(raw.userNote, `${field}.userNote`, {
    maxLen: forBackup ? undefined : MAX_USER_NOTE_CHARS,
  });
  if (!userNote.ok) return userNote;

  const masteryLevel = validateFiniteNumber(raw.masteryLevel, `${field}.masteryLevel`, {
    integer: true,
    min: 0,
    max: MASTERY_MAX,
  });
  if (!masteryLevel.ok) return masteryLevel;

  const encounterCount = validateFiniteNumber(raw.encounterCount, `${field}.encounterCount`, {
    integer: true,
    min: 0,
  });
  if (!encounterCount.ok) return encounterCount;

  const lastEncounteredAt = validateOptionalFiniteNumber(
    raw.lastEncounteredAt,
    `${field}.lastEncounteredAt`,
  );
  if (!lastEncounteredAt.ok) return lastEncounteredAt;

  const nextEligibleAt = validateNullableFiniteNumber(
    raw.nextEligibleAt,
    `${field}.nextEligibleAt`,
  );
  if (!nextEligibleAt.ok) return nextEligibleAt;

  let fsrs: FsrsCardState | undefined;
  if (forBackup && raw.fsrs !== undefined) {
    const fsrsRes = validateFsrsCardState(raw.fsrs, `${field}.fsrs`);
    if (!fsrsRes.ok) return fsrsRes;
    fsrs = fsrsRes.value;
  }

  const muted = validateBoolean(raw.muted, `${field}.muted`);
  if (!muted.ok) return muted;

  const createdAt = validateFiniteNumber(raw.createdAt, `${field}.createdAt`);
  if (!createdAt.ok) return createdAt;

  const updatedAt = validateFiniteNumber(raw.updatedAt, `${field}.updatedAt`);
  if (!updatedAt.ok) return updatedAt;

  const sense: WordSense = {
    senseId: senseId.value,
    wordForm: wordForm.value,
    ...(phonetic.value !== undefined ? { phonetic: phonetic.value } : {}),
    ...(partOfSpeech.value !== undefined ? { partOfSpeech: partOfSpeech.value } : {}),
    contextMeaning: contextMeaning.value,
    nuanceNote: nuanceNote.value,
    otherSenses: otherSenses.value,
    distractors: distractors.value,
    originalSentence: originalSentence.value,
    surroundingParagraph: surroundingParagraph.value,
    sourceUrl,
    sourceTitle: sourceTitle.value,
    followUpHistory: followUpHistory.value,
    ...(userNote.value !== undefined ? { userNote: userNote.value } : {}),
    masteryLevel: masteryLevel.value,
    encounterCount: encounterCount.value,
    ...(lastEncounteredAt.value !== undefined
      ? { lastEncounteredAt: lastEncounteredAt.value }
      : {}),
    ...(nextEligibleAt.value !== undefined ? { nextEligibleAt: nextEligibleAt.value } : {}),
    ...(fsrs !== undefined ? { fsrs } : {}),
    muted: muted.value,
    createdAt: createdAt.value,
    updatedAt: updatedAt.value,
  };

  return ok({ sense, sanitizedUrlsCount: sanitized ? 1 : 0 });
}

function validateWordEntry(
  raw: unknown,
  field: string,
  forBackup = false,
): ValidationResult<{ word: WordEntry; sanitizedUrlsCount: number }> {
  if (!isPlainObject(raw)) {
    return failInvalid(`字段 ${field} 必须是对象。`);
  }

  const id = validateString(raw.id, `${field}.id`, {
    maxLen: forBackup ? MAX_PERSISTED_RECORD_ID_CHARS : MAX_ID_CHARS,
    nonEmpty: true,
  });
  if (!id.ok) return id;

  const lemma = validateString(raw.lemma, `${field}.lemma`, {
    maxLen: forBackup ? undefined : MAX_WORD_CHARS,
    nonEmpty: true,
  });
  if (!lemma.ok) return lemma;
  const normalizedLemma = normalizeLemma(lemma.value);
  if (!normalizedLemma) {
    return failInvalid(`字段 ${field}.lemma 规范化后不能为空。`);
  }

  const displayWord = validateString(raw.displayWord, `${field}.displayWord`, {
    maxLen: forBackup ? undefined : MAX_WORD_CHARS,
    nonEmpty: true,
  });
  if (!displayWord.ok) return displayWord;

  const inflections = validateStringArray(raw.inflections, `${field}.inflections`, {
    maxItems: forBackup ? undefined : MAX_INFLECTIONS,
    maxItemLen: forBackup ? undefined : MAX_WORD_CHARS,
  });
  if (!inflections.ok) return inflections;

  if (!Array.isArray(raw.senses)) {
    return failInvalid(`字段 ${field}.senses 必须是数组。`);
  }
  if (!forBackup && raw.senses.length > MAX_WORD_SENSES) {
    return failTooLarge(`字段 ${field}.senses 项数超过上限（${MAX_WORD_SENSES}）。`);
  }
  const senses: WordSense[] = [];
  const seenSenseIds = new Set<string>();
  let sanitizedUrlsCount = 0;
  for (let i = 0; i < raw.senses.length; i += 1) {
    const senseRes = validateWordSense(raw.senses[i], `${field}.senses[${i}]`, forBackup);
    if (!senseRes.ok) return senseRes;
    const senseId = senseRes.value.sense.senseId;
    if (seenSenseIds.has(senseId)) {
      return failInvalid(`字段 ${field}.senses 包含重复的 senseId：${senseId}`);
    }
    seenSenseIds.add(senseId);
    senses.push(senseRes.value.sense);
    sanitizedUrlsCount += senseRes.value.sanitizedUrlsCount;
  }

  const muted = validateBoolean(raw.muted, `${field}.muted`);
  if (!muted.ok) return muted;

  const createdAt = validateFiniteNumber(raw.createdAt, `${field}.createdAt`);
  if (!createdAt.ok) return createdAt;

  const updatedAt = validateFiniteNumber(raw.updatedAt, `${field}.updatedAt`);
  if (!updatedAt.ok) return updatedAt;

  return ok({
    word: {
      id: id.value,
      lemma: normalizedLemma,
      displayWord: displayWord.value,
      inflections: inflections.value,
      senses,
      muted: muted.value,
      createdAt: createdAt.value,
      updatedAt: updatedAt.value,
    },
    sanitizedUrlsCount,
  });
}

function validateSentenceEntry(
  raw: unknown,
  field: string,
  forBackup = false,
): ValidationResult<{ sentence: SentenceEntry; sanitizedUrlsCount: number }> {
  if (!isPlainObject(raw)) {
    return failInvalid(`字段 ${field} 必须是对象。`);
  }

  const id = validateString(raw.id, `${field}.id`, {
    maxLen: forBackup ? MAX_PERSISTED_RECORD_ID_CHARS : MAX_ID_CHARS,
    nonEmpty: true,
  });
  if (!id.ok) return id;

  const sentence = validateString(raw.sentence, `${field}.sentence`, {
    maxLen: forBackup ? undefined : MAX_SENTENCE_CHARS,
    nonEmpty: true,
  });
  if (!sentence.ok) return sentence;

  const translation = validateString(raw.translation, `${field}.translation`, {
    maxLen: forBackup ? undefined : MAX_SENTENCE_CHARS * 2,
  });
  if (!translation.ok) return translation;

  const surroundingParagraph = validateString(
    raw.surroundingParagraph,
    `${field}.surroundingParagraph`,
    { maxLen: forBackup ? undefined : MAX_PARAGRAPH_CHARS },
  );
  if (!surroundingParagraph.ok) return surroundingParagraph;

  const sourceUrlRaw = validateString(raw.sourceUrl, `${field}.sourceUrl`, {
    maxLen: forBackup ? undefined : MAX_URL_CHARS,
  });
  if (!sourceUrlRaw.ok) return sourceUrlRaw;
  const { url: sourceUrl, sanitized } = sanitizeSourceUrlWithCounter(sourceUrlRaw.value);

  const sourceTitle = validateString(raw.sourceTitle, `${field}.sourceTitle`, {
    maxLen: forBackup ? undefined : MAX_PAGE_TITLE_CHARS,
  });
  if (!sourceTitle.ok) return sourceTitle;

  const dissection = validateSentenceDissection(raw.dissection, `${field}.dissection`, forBackup);
  if (!dissection.ok) return dissection;

  const extensions = validateSentenceExtensions(raw.extensions, `${field}.extensions`, forBackup);
  if (!extensions.ok) return extensions;

  // Preserve all valid local followUpHistory entries in backups under aggregate 10 MB cap
  const followUpHistory = validateFollowUpMessages(
    raw.followUpHistory,
    `${field}.followUpHistory`,
  );
  if (!followUpHistory.ok) return followUpHistory;

  const userNote = validateOptionalString(raw.userNote, `${field}.userNote`, {
    maxLen: forBackup ? undefined : MAX_USER_NOTE_CHARS,
  });
  if (!userNote.ok) return userNote;

  const masteryLevel = validateFiniteNumber(raw.masteryLevel, `${field}.masteryLevel`, {
    integer: true,
    min: 0,
    max: MASTERY_MAX,
  });
  if (!masteryLevel.ok) return masteryLevel;

  const reviewCount = validateFiniteNumber(raw.reviewCount, `${field}.reviewCount`, {
    integer: true,
    min: 0,
  });
  if (!reviewCount.ok) return reviewCount;

  const lastReviewedAt = validateOptionalFiniteNumber(
    raw.lastReviewedAt,
    `${field}.lastReviewedAt`,
  );
  if (!lastReviewedAt.ok) return lastReviewedAt;

  const nextEligibleAt = validateNullableFiniteNumber(
    raw.nextEligibleAt,
    `${field}.nextEligibleAt`,
  );
  if (!nextEligibleAt.ok) return nextEligibleAt;

  let fsrs: FsrsCardState | undefined;
  let cachedPuzzles: CachedSentencePuzzles | undefined;
  let imitations: ImitationRecord[] | undefined;
  if (forBackup) {
    if (raw.fsrs !== undefined) {
      const fsrsRes = validateFsrsCardState(raw.fsrs, `${field}.fsrs`);
      if (!fsrsRes.ok) return fsrsRes;
      fsrs = fsrsRes.value;
    }
    if (raw.cachedPuzzles !== undefined) {
      const puzzlesRes = validateCachedSentencePuzzles(
        raw.cachedPuzzles,
        `${field}.cachedPuzzles`,
        id.value,
      );
      if (!puzzlesRes.ok) return puzzlesRes;
      cachedPuzzles = puzzlesRes.value;
    }
    if (raw.imitations !== undefined) {
      const imitRes = validateImitationRecords(raw.imitations, `${field}.imitations`);
      if (!imitRes.ok) return imitRes;
      imitations = imitRes.value;
    }
  }

  const muted = validateBoolean(raw.muted, `${field}.muted`);
  if (!muted.ok) return muted;

  const createdAt = validateFiniteNumber(raw.createdAt, `${field}.createdAt`);
  if (!createdAt.ok) return createdAt;

  const updatedAt = validateFiniteNumber(raw.updatedAt, `${field}.updatedAt`);
  if (!updatedAt.ok) return updatedAt;

  return ok({
    sentence: {
      id: id.value,
      sentence: sentence.value,
      translation: translation.value,
      surroundingParagraph: surroundingParagraph.value,
      sourceUrl,
      sourceTitle: sourceTitle.value,
      dissection: dissection.value,
      extensions: extensions.value,
      followUpHistory: followUpHistory.value,
      ...(userNote.value !== undefined ? { userNote: userNote.value } : {}),
      masteryLevel: masteryLevel.value,
      reviewCount: reviewCount.value,
      ...(lastReviewedAt.value !== undefined ? { lastReviewedAt: lastReviewedAt.value } : {}),
      ...(nextEligibleAt.value !== undefined ? { nextEligibleAt: nextEligibleAt.value } : {}),
      ...(fsrs !== undefined ? { fsrs } : {}),
      ...(cachedPuzzles !== undefined ? { cachedPuzzles } : {}),
      ...(imitations !== undefined ? { imitations } : {}),
      muted: muted.value,
      createdAt: createdAt.value,
      updatedAt: updatedAt.value,
    },
    sanitizedUrlsCount: sanitized ? 1 : 0,
  });
}

function validateStudySentenceForStream(
  raw: unknown,
  field: string,
): ValidationResult<SentenceEntry> {
  if (!isPlainObject(raw)) {
    return failInvalid(`字段 ${field} 必须是对象。`);
  }

  const id = validateString(raw.id, `${field}.id`, {
    maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
    nonEmpty: true,
  });
  if (!id.ok) return id;

  const sentence = validateString(raw.sentence, `${field}.sentence`, {
    maxLen: MAX_STUDY_SENTENCE_CHARS,
    nonEmpty: true,
  });
  if (!sentence.ok) return sentence;

  const translation = validateString(raw.translation, `${field}.translation`, {
    maxLen: MAX_STUDY_TRANSLATION_CHARS,
  });
  if (!translation.ok) return translation;

  const surroundingParagraph = validateString(
    raw.surroundingParagraph,
    `${field}.surroundingParagraph`,
    { maxLen: MAX_STUDY_PARAGRAPH_CHARS },
  );
  if (!surroundingParagraph.ok) return surroundingParagraph;

  if (!isPlainObject(raw.dissection)) {
    return failInvalid(`字段 ${field}.dissection 必须是对象。`);
  }
  const coreTrunk = validateString(raw.dissection.coreTrunk, `${field}.dissection.coreTrunk`, {
    maxLen: MAX_STUDY_SENTENCE_CHARS,
  });
  if (!coreTrunk.ok) return coreTrunk;

  const grammarPoints = validateStringArray(
    raw.dissection.grammarPoints,
    `${field}.dissection.grammarPoints`,
    {
      maxItems: MAX_STUDY_GRAMMAR_POINTS,
      maxItemLen: MAX_STUDY_GRAMMAR_POINT_CHARS,
    },
  );
  if (!grammarPoints.ok) return grammarPoints;

  if (!isPlainObject(raw.extensions)) {
    return failInvalid(`字段 ${field}.extensions 必须是对象。`);
  }
  if (!Array.isArray(raw.extensions.patterns)) {
    return failInvalid(`字段 ${field}.extensions.patterns 必须是数组。`);
  }
  if (raw.extensions.patterns.length > MAX_STUDY_PATTERNS) {
    return failTooLarge(
      `字段 ${field}.extensions.patterns 项数超过上限（${MAX_STUDY_PATTERNS}）。`,
    );
  }
  const patterns: SentencePattern[] = [];
  for (let i = 0; i < raw.extensions.patterns.length; i += 1) {
    const rawPattern = raw.extensions.patterns[i];
    if (!isPlainObject(rawPattern)) {
      return failInvalid(`字段 ${field}.extensions.patterns[${i}] 必须是对象。`);
    }
    const template = validateString(
      rawPattern.template,
      `${field}.extensions.patterns[${i}].template`,
      { maxLen: MAX_STUDY_PATTERN_TEMPLATE_CHARS },
    );
    if (!template.ok) return template;
    patterns.push({
      template: template.value,
      explanation: '',
    });
  }

  return ok({
    id: id.value,
    sentence: sentence.value,
    translation: translation.value,
    surroundingParagraph: surroundingParagraph.value,
    sourceUrl: '',
    sourceTitle: '',
    dissection: {
      coreTrunk: coreTrunk.value,
      clauses: [],
      grammarPoints: grammarPoints.value,
    },
    extensions: {
      patterns,
      examples: [],
    },
    followUpHistory: [],
    masteryLevel: 0,
    reviewCount: 0,
    muted: false,
    createdAt: 0,
    updatedAt: 0,
  });
}

function validateApiKeyAction(val: unknown, field: string): ValidationResult<ApiKeyAction> {
  if (!isPlainObject(val)) {
    return failInvalid(`字段 ${field} 必须是对象。`);
  }
  if (val.mode === 'keep') {
    return ok({ mode: 'keep' });
  }
  if (val.mode === 'clear') {
    return ok({ mode: 'clear' });
  }
  if (val.mode === 'replace') {
    const apiKey = validateString(val.apiKey, `${field}.apiKey`, {
      maxLen: MAX_API_KEY_CHARS,
    });
    if (!apiKey.ok) return apiKey;
    return ok({ mode: 'replace', apiKey: apiKey.value });
  }
  return failInvalid(`字段 ${field}.mode 无效。`);
}

function validateProviderPatch(
  raw: unknown,
  field: string,
): ValidationResult<ProviderConfig | PublicProviderPatch> {
  if (!isPlainObject(raw)) {
    return failInvalid(`字段 ${field} 必须是对象。`);
  }
  const out: PublicProviderPatch = {};

  const id = validateOptionalString(raw.id, `${field}.id`, { maxLen: MAX_ID_CHARS });
  if (!id.ok) return id;
  if (id.value !== undefined) out.id = id.value;

  const name = validateOptionalString(raw.name, `${field}.name`, {
    maxLen: MAX_PROVIDER_NAME_CHARS,
  });
  if (!name.ok) return name;
  if (name.value !== undefined) out.name = name.value;

  const type = validateOptionalEnum(raw.type, `${field}.type`, PROVIDER_TYPES);
  if (!type.ok) return type;
  if (type.value !== undefined) out.type = type.value;

  const baseUrl = validateOptionalString(raw.baseUrl, `${field}.baseUrl`, {
    maxLen: MAX_URL_CHARS,
  });
  if (!baseUrl.ok) return baseUrl;
  if (baseUrl.value !== undefined) out.baseUrl = baseUrl.value;

  const apiKey = validateOptionalString(raw.apiKey, `${field}.apiKey`, {
    maxLen: MAX_API_KEY_CHARS,
  });
  if (!apiKey.ok) return apiKey;
  if (apiKey.value !== undefined) out.apiKey = apiKey.value;

  const model = validateOptionalString(raw.model, `${field}.model`, {
    maxLen: MAX_MODEL_NAME_CHARS,
  });
  if (!model.ok) return model;
  if (model.value !== undefined) out.model = model.value;

  const stripOriginHeader = validateOptionalBoolean(
    raw.stripOriginHeader,
    `${field}.stripOriginHeader`,
  );
  if (!stripOriginHeader.ok) return stripOriginHeader;
  if (stripOriginHeader.value !== undefined) out.stripOriginHeader = stripOriginHeader.value;

  // Validate read-only metadata types if caller passed a PublicProviderConfig snapshot, without copying them into patch
  const hasApiKey = validateOptionalBoolean(raw.hasApiKey, `${field}.hasApiKey`);
  if (!hasApiKey.ok) return hasApiKey;
  const apiKeyHint = validateOptionalString(raw.apiKeyHint, `${field}.apiKeyHint`, {
    maxLen: 64,
  });
  if (!apiKeyHint.ok) return apiKeyHint;
  const credentialRevision = validateOptionalFiniteNumber(
    raw.credentialRevision,
    `${field}.credentialRevision`,
    { integer: true, min: 0 },
  );
  if (!credentialRevision.ok) return credentialRevision;

  return ok(out);
}

function validateCustomModelPricing(
  raw: unknown,
  field: string,
): ValidationResult<Record<string, ModelPrice>> {
  if (!isPlainObject(raw)) {
    return failInvalid(`字段 ${field} 必须是对象。`);
  }
  const entries = Object.entries(raw);
  if (entries.length > MAX_CUSTOM_MODEL_PRICING) {
    return failTooLarge(`字段 ${field} 条目数超过上限（${MAX_CUSTOM_MODEL_PRICING}）。`);
  }
  const out: Record<string, ModelPrice> = {};
  for (const [key, val] of entries) {
    if (FORBIDDEN_KEYS.has(key)) {
      return failInvalid(`字段 ${field} 包含禁止的键名：${key}`);
    }
    if (key.trim().length === 0 || key.length > MAX_FINGERPRINT_CHARS) {
      return failInvalid(`字段 ${field} 包含无效的模型键名。`);
    }
    if (!isPlainObject(val)) {
      return failInvalid(`字段 ${field}[${key}] 必须是单价对象。`);
    }
    const input = validateFiniteNumber(
      val.inputPerMillionUsd,
      `${field}[${key}].inputPerMillionUsd`,
      { min: 0 },
    );
    if (!input.ok) return input;
    const output = validateFiniteNumber(
      val.outputPerMillionUsd,
      `${field}[${key}].outputPerMillionUsd`,
      { min: 0 },
    );
    if (!output.ok) return output;
    const cachedInput = validateOptionalFiniteNumber(
      val.cachedInputPerMillionUsd,
      `${field}[${key}].cachedInputPerMillionUsd`,
      { min: 0 },
    );
    if (!cachedInput.ok) return cachedInput;
    const cacheCreation = validateOptionalFiniteNumber(
      val.cacheCreationPerMillionUsd,
      `${field}[${key}].cacheCreationPerMillionUsd`,
      { min: 0 },
    );
    if (!cacheCreation.ok) return cacheCreation;
    const reasoning = validateOptionalFiniteNumber(
      val.reasoningPerMillionUsd,
      `${field}[${key}].reasoningPerMillionUsd`,
      { min: 0 },
    );
    if (!reasoning.ok) return reasoning;
    out[key] = {
      inputPerMillionUsd: input.value,
      outputPerMillionUsd: output.value,
      ...(cachedInput.value !== undefined
        ? { cachedInputPerMillionUsd: cachedInput.value }
        : {}),
      ...(cacheCreation.value !== undefined
        ? { cacheCreationPerMillionUsd: cacheCreation.value }
        : {}),
      ...(reasoning.value !== undefined ? { reasoningPerMillionUsd: reasoning.value } : {}),
    };
  }
  return ok(out);
}

function validateBudgetConfigPatch(
  raw: unknown,
  field: string,
): ValidationResult<Partial<CostBudgetConfig>> {
  if (!isPlainObject(raw)) {
    return failInvalid(`字段 ${field} 必须是对象。`);
  }
  const out: Partial<CostBudgetConfig> = {};

  const enabled = validateOptionalBoolean(raw.enabled, `${field}.enabled`);
  if (!enabled.ok) return enabled;
  if (enabled.value !== undefined) out.enabled = enabled.value;

  const validateNullableCap = (
    val: unknown,
    subField: string,
    opts: { integer?: boolean; max: number },
  ): ValidationResult<number | null | undefined> => {
    if (val === undefined) return ok(undefined);
    if (val === null) return ok(null);
    return validateFiniteNumber(val, subField, {
      integer: opts.integer,
      min: 0,
      max: opts.max,
    });
  };

  const dailyLimitUsd = validateNullableCap(raw.dailyLimitUsd, `${field}.dailyLimitUsd`, {
    max: MAX_BUDGET_LIMIT_USD,
  });
  if (!dailyLimitUsd.ok) return dailyLimitUsd;
  if (dailyLimitUsd.value !== undefined) out.dailyLimitUsd = dailyLimitUsd.value;

  const perPageLimitUsd = validateNullableCap(raw.perPageLimitUsd, `${field}.perPageLimitUsd`, {
    max: MAX_BUDGET_LIMIT_USD,
  });
  if (!perPageLimitUsd.ok) return perPageLimitUsd;
  if (perPageLimitUsd.value !== undefined) out.perPageLimitUsd = perPageLimitUsd.value;

  const dailyLimitTokens = validateNullableCap(raw.dailyLimitTokens, `${field}.dailyLimitTokens`, {
    integer: true,
    max: MAX_BUDGET_LIMIT_TOKENS,
  });
  if (!dailyLimitTokens.ok) return dailyLimitTokens;
  if (dailyLimitTokens.value !== undefined) out.dailyLimitTokens = dailyLimitTokens.value;

  const perPageLimitTokens = validateNullableCap(
    raw.perPageLimitTokens,
    `${field}.perPageLimitTokens`,
    {
      integer: true,
      max: MAX_BUDGET_LIMIT_TOKENS,
    },
  );
  if (!perPageLimitTokens.ok) return perPageLimitTokens;
  if (perPageLimitTokens.value !== undefined) out.perPageLimitTokens = perPageLimitTokens.value;

  const warnRatio = validateOptionalFiniteNumber(raw.warnRatio, `${field}.warnRatio`, {
    min: MIN_BUDGET_WARN_RATIO,
    max: MAX_BUDGET_WARN_RATIO,
  });
  if (!warnRatio.ok) return warnRatio;
  if (warnRatio.value !== undefined) out.warnRatio = warnRatio.value;

  const hardBlockOnExceed = validateOptionalBoolean(
    raw.hardBlockOnExceed,
    `${field}.hardBlockOnExceed`,
  );
  if (!hardBlockOnExceed.ok) return hardBlockOnExceed;
  if (hardBlockOnExceed.value !== undefined) out.hardBlockOnExceed = hardBlockOnExceed.value;

  const unpricedPolicy = validateOptionalEnum(
    raw.unpricedPolicy,
    `${field}.unpricedPolicy`,
    UNPRICED_BUDGET_POLICIES,
  );
  if (!unpricedPolicy.ok) return unpricedPolicy;
  if (unpricedPolicy.value !== undefined) out.unpricedPolicy = unpricedPolicy.value;

  return ok(out);
}

function validateExcerptManifest(
  raw: unknown,
  field: string,
  limits?: { maxItems?: number; maxTotalChars?: number; maxItemChars?: number },
): ValidationResult<ArticleExcerptManifestItem[]> {
  if (!Array.isArray(raw)) {
    return failInvalid(`字段 ${field} 必须是数组。`);
  }
  const maxItems = limits?.maxItems ?? MAX_EXCERPT_MANIFEST_ITEMS;
  const maxTotalChars = limits?.maxTotalChars ?? MAX_EXCERPT_MANIFEST_TOTAL_CHARS;
  const maxItemChars = limits?.maxItemChars ?? MAX_EXCERPT_ITEM_CHARS;
  if (raw.length > maxItems) {
    return failTooLarge(`字段 ${field} 项数超过上限（${maxItems}）。`);
  }
  const out: ArticleExcerptManifestItem[] = [];
  const seenIds = new Set<string>();
  let totalChars = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    const itemField = `${field}[${i}]`;
    if (!isPlainObject(item)) {
      return failInvalid(`字段 ${itemField} 必须是对象。`);
    }
    const excerptId = validateString(item.excerptId, `${itemField}.excerptId`, {
      maxLen: MAX_EXCERPT_ID_CHARS,
      nonEmpty: true,
    });
    if (!excerptId.ok) return excerptId;
    if (seenIds.has(excerptId.value)) {
      return failInvalid(`字段 ${field} 包含重复的 excerptId：${excerptId.value}`);
    }
    seenIds.add(excerptId.value);

    const blockId = validateString(item.blockId, `${itemField}.blockId`, {
      maxLen: MAX_EXCERPT_BLOCK_ID_CHARS,
      nonEmpty: true,
    });
    if (!blockId.ok) return blockId;

    const text = validateString(item.text, `${itemField}.text`, {
      maxLen: maxItemChars,
      nonEmpty: true,
    });
    if (!text.ok) return text;
    totalChars += text.value.length;
    if (totalChars > maxTotalChars) {
      return failTooLarge(`字段 ${field} 总字符数超过上限（${maxTotalChars} 字符）。`);
    }

    const sourceRevision = validateFiniteNumber(item.sourceRevision, `${itemField}.sourceRevision`, {
      integer: true,
      min: 0,
    });
    if (!sourceRevision.ok) return sourceRevision;

    out.push({
      excerptId: excerptId.value,
      blockId: blockId.value,
      text: text.value,
      sourceRevision: sourceRevision.value,
    });
  }
  return ok(out);
}

function validateUserGlossaryEntryInput(
  raw: unknown,
  field: string,
): ValidationResult<UserGlossaryEntryInput> {
  if (!isPlainObject(raw)) {
    return failInvalid(`字段 ${field} 必须是对象。`);
  }
  const id = validateOptionalString(raw.id, `${field}.id`, {
    maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
    nonEmpty: true,
  });
  if (!id.ok) return id;
  const sourceTerm = validateString(raw.sourceTerm, `${field}.sourceTerm`, {
    maxLen: MAX_GLOSSARY_TERM_CHARS,
    nonEmpty: true,
  });
  if (!sourceTerm.ok) return sourceTerm;
  const targetTranslation = validateString(raw.targetTranslation, `${field}.targetTranslation`, {
    maxLen: MAX_GLOSSARY_TRANSLATION_CHARS,
    nonEmpty: true,
  });
  if (!targetTranslation.ok) return targetTranslation;
  let alternatives: string[] | undefined;
  if (raw.alternatives !== undefined) {
    const altRes = validateStringArray(raw.alternatives, `${field}.alternatives`, {
      maxItems: MAX_GLOSSARY_ALTERNATIVES,
      maxItemLen: MAX_GLOSSARY_TRANSLATION_CHARS,
    });
    if (!altRes.ok) return altRes;
    alternatives = altRes.value;
  }
  const domain = validateOptionalEnum(raw.domain, `${field}.domain`, GLOSSARY_DOMAINS);
  if (!domain.ok) return domain;
  const scope = validateOptionalEnum(raw.scope, `${field}.scope`, GLOSSARY_SCOPES);
  if (!scope.ok) return scope;
  const scopeKey = validateOptionalString(raw.scopeKey, `${field}.scopeKey`, {
    maxLen: MAX_URL_CHARS,
  });
  if (!scopeKey.ok) return scopeKey;
  const confirmed = validateOptionalBoolean(raw.confirmed, `${field}.confirmed`);
  if (!confirmed.ok) return confirmed;
  const notes = validateOptionalString(raw.notes, `${field}.notes`, {
    maxLen: MAX_GLOSSARY_NOTES_CHARS,
  });
  if (!notes.ok) return notes;

  return ok({
    ...(id.value !== undefined ? { id: id.value } : {}),
    sourceTerm: sourceTerm.value,
    targetTranslation: targetTranslation.value,
    ...(alternatives !== undefined ? { alternatives } : {}),
    ...(domain.value !== undefined ? { domain: domain.value } : {}),
    ...(scope.value !== undefined ? { scope: scope.value } : {}),
    ...(scopeKey.value !== undefined ? { scopeKey: scopeKey.value } : {}),
    ...(confirmed.value !== undefined ? { confirmed: confirmed.value } : {}),
    ...(notes.value !== undefined ? { notes: notes.value } : {}),
  });
}

function validateTranslationRevisionInput(
  raw: unknown,
  field: string,
): ValidationResult<TranslationRevisionInput> {
  if (!isPlainObject(raw)) {
    return failInvalid(`字段 ${field} 必须是对象。`);
  }
  const pageUrl = validateString(raw.pageUrl, `${field}.pageUrl`, {
    maxLen: MAX_URL_CHARS,
    nonEmpty: true,
  });
  if (!pageUrl.ok) return pageUrl;
  const style = validateEnum(raw.style, `${field}.style`, TRANSLATION_STYLES);
  if (!style.ok) return style;
  const occurrenceKey = validateString(raw.occurrenceKey, `${field}.occurrenceKey`, {
    maxLen: MAX_ID_CHARS,
    nonEmpty: true,
  });
  if (!occurrenceKey.ok) return occurrenceKey;
  const sectionPathHash = validateString(raw.sectionPathHash, `${field}.sectionPathHash`, {
    maxLen: MAX_REVISION_HASH_CHARS,
    nonEmpty: true,
  });
  if (!sectionPathHash.ok) return sectionPathHash;
  const tagName = validateString(raw.tagName, `${field}.tagName`, {
    maxLen: MAX_REVISION_TAG_CHARS,
    nonEmpty: true,
  });
  if (!tagName.ok) return tagName;
  const sourceHash = validateString(raw.sourceHash, `${field}.sourceHash`, {
    maxLen: MAX_REVISION_HASH_CHARS,
    nonEmpty: true,
  });
  if (!sourceHash.ok) return sourceHash;
  const duplicateOccurrenceIndex = validateFiniteNumber(
    raw.duplicateOccurrenceIndex,
    `${field}.duplicateOccurrenceIndex`,
    { integer: true, min: 0, max: MAX_REVISION_DUPLICATE_GROUP_SIZE },
  );
  if (!duplicateOccurrenceIndex.ok) return duplicateOccurrenceIndex;
  const duplicateGroupSize = validateFiniteNumber(
    raw.duplicateGroupSize,
    `${field}.duplicateGroupSize`,
    { integer: true, min: 1, max: MAX_REVISION_DUPLICATE_GROUP_SIZE },
  );
  if (!duplicateGroupSize.ok) return duplicateGroupSize;
  if (duplicateOccurrenceIndex.value >= duplicateGroupSize.value) {
    return failInvalid(`字段 ${field}.duplicateOccurrenceIndex 必须小于 duplicateGroupSize。`);
  }
  const sourceRevision = validateFiniteNumber(raw.sourceRevision, `${field}.sourceRevision`, {
    integer: true,
    min: 0,
    max: MAX_UINT32,
  });
  if (!sourceRevision.ok) return sourceRevision;
  const anchorContextHash = validateString(raw.anchorContextHash, `${field}.anchorContextHash`, {
    maxLen: MAX_REVISION_HASH_CHARS,
    nonEmpty: true,
  });
  if (!anchorContextHash.ok) return anchorContextHash;
  const sourceText = validateString(raw.sourceText, `${field}.sourceText`, {
    maxLen: MAX_REVISION_TEXT_CHARS,
    nonEmpty: true,
  });
  if (!sourceText.ok) return sourceText;
  const originalTranslation = validateString(
    raw.originalTranslation,
    `${field}.originalTranslation`,
    { maxLen: MAX_REVISION_TEXT_CHARS },
  );
  if (!originalTranslation.ok) return originalTranslation;
  const revisedTranslation = validateString(
    raw.revisedTranslation,
    `${field}.revisedTranslation`,
    { maxLen: MAX_REVISION_TEXT_CHARS, nonEmpty: true },
  );
  if (!revisedTranslation.ok) return revisedTranslation;
  const note = validateOptionalString(raw.note, `${field}.note`, {
    maxLen: MAX_USER_NOTE_CHARS,
  });
  if (!note.ok) return note;

  return ok({
    pageUrl: pageUrl.value,
    style: style.value,
    occurrenceKey: occurrenceKey.value,
    sectionPathHash: sectionPathHash.value,
    tagName: tagName.value,
    sourceHash: sourceHash.value,
    duplicateOccurrenceIndex: duplicateOccurrenceIndex.value,
    duplicateGroupSize: duplicateGroupSize.value,
    sourceRevision: sourceRevision.value,
    anchorContextHash: anchorContextHash.value,
    sourceText: sourceText.value,
    originalTranslation: originalTranslation.value,
    revisedTranslation: revisedTranslation.value,
    ...(note.value !== undefined ? { note: note.value } : {}),
  });
}

function validateBlockOccurrenceDescriptor(
  raw: unknown,
  field: string,
): ValidationResult<BlockOccurrenceDescriptor> {
  if (!isPlainObject(raw)) {
    return failInvalid(`字段 ${field} 必须是对象。`);
  }
  const occurrenceKey = validateString(raw.occurrenceKey, `${field}.occurrenceKey`, {
    maxLen: MAX_ID_CHARS,
    nonEmpty: true,
  });
  if (!occurrenceKey.ok) return occurrenceKey;
  const sectionPathHash = validateString(raw.sectionPathHash, `${field}.sectionPathHash`, {
    maxLen: MAX_REVISION_HASH_CHARS,
    nonEmpty: true,
  });
  if (!sectionPathHash.ok) return sectionPathHash;
  const tagName = validateString(raw.tagName, `${field}.tagName`, {
    maxLen: MAX_REVISION_TAG_CHARS,
    nonEmpty: true,
  });
  if (!tagName.ok) return tagName;
  const sourceHash = validateString(raw.sourceHash, `${field}.sourceHash`, {
    maxLen: MAX_REVISION_HASH_CHARS,
    nonEmpty: true,
  });
  if (!sourceHash.ok) return sourceHash;
  const duplicateOccurrenceIndex = validateFiniteNumber(
    raw.duplicateOccurrenceIndex,
    `${field}.duplicateOccurrenceIndex`,
    { integer: true, min: 0, max: MAX_REVISION_DUPLICATE_GROUP_SIZE },
  );
  if (!duplicateOccurrenceIndex.ok) return duplicateOccurrenceIndex;
  const duplicateGroupSize = validateFiniteNumber(
    raw.duplicateGroupSize,
    `${field}.duplicateGroupSize`,
    { integer: true, min: 1, max: MAX_REVISION_DUPLICATE_GROUP_SIZE },
  );
  if (!duplicateGroupSize.ok) return duplicateGroupSize;
  if (duplicateOccurrenceIndex.value >= duplicateGroupSize.value) {
    return failInvalid(`字段 ${field}.duplicateOccurrenceIndex 必须小于 duplicateGroupSize。`);
  }
  const sourceRevision = validateFiniteNumber(raw.sourceRevision, `${field}.sourceRevision`, {
    integer: true,
    min: 0,
    max: MAX_UINT32,
  });
  if (!sourceRevision.ok) return sourceRevision;
  const anchorContextHash = validateString(raw.anchorContextHash, `${field}.anchorContextHash`, {
    maxLen: MAX_REVISION_HASH_CHARS,
    nonEmpty: true,
  });
  if (!anchorContextHash.ok) return anchorContextHash;
  const sourceText = validateString(raw.sourceText, `${field}.sourceText`, {
    maxLen: MAX_REVISION_TEXT_CHARS,
    nonEmpty: true,
  });
  if (!sourceText.ok) return sourceText;

  return ok({
    occurrenceKey: occurrenceKey.value,
    sectionPathHash: sectionPathHash.value,
    tagName: tagName.value,
    sourceHash: sourceHash.value,
    duplicateOccurrenceIndex: duplicateOccurrenceIndex.value,
    duplicateGroupSize: duplicateGroupSize.value,
    sourceRevision: sourceRevision.value,
    anchorContextHash: anchorContextHash.value,
    sourceText: sourceText.value,
  });
}

function validateRebindTranslationRevisionInput(
  raw: unknown,
  field: string,
): ValidationResult<RebindTranslationRevisionInput> {
  if (!isPlainObject(raw)) {
    return failInvalid(`字段 ${field} 必须是对象。`);
  }
  const sourceRevisionId = validateString(raw.sourceRevisionId, `${field}.sourceRevisionId`, {
    maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
    nonEmpty: true,
  });
  if (!sourceRevisionId.ok) return sourceRevisionId;
  const pageUrl = validateString(raw.pageUrl, `${field}.pageUrl`, {
    maxLen: MAX_URL_CHARS,
    nonEmpty: true,
  });
  if (!pageUrl.ok) return pageUrl;
  const style = validateEnum(raw.style, `${field}.style`, TRANSLATION_STYLES);
  if (!style.ok) return style;
  const targetDescriptor = validateBlockOccurrenceDescriptor(
    raw.targetDescriptor,
    `${field}.targetDescriptor`,
  );
  if (!targetDescriptor.ok) return targetDescriptor;

  return ok({
    sourceRevisionId: sourceRevisionId.value,
    pageUrl: pageUrl.value,
    style: style.value,
    targetDescriptor: targetDescriptor.value,
  });
}

function validateTranslationErrorReportInput(
  raw: unknown,
  field: string,
): ValidationResult<TranslationErrorReportInput> {
  if (!isPlainObject(raw)) {
    return failInvalid(`字段 ${field} 必须是对象。`);
  }
  const pageUrl = validateString(raw.pageUrl, `${field}.pageUrl`, {
    maxLen: MAX_URL_CHARS,
    nonEmpty: true,
  });
  if (!pageUrl.ok) return pageUrl;
  const pageTitle = validateString(raw.pageTitle, `${field}.pageTitle`, {
    maxLen: MAX_PAGE_TITLE_CHARS,
  });
  if (!pageTitle.ok) return pageTitle;
  const style = validateEnum(raw.style, `${field}.style`, TRANSLATION_STYLES);
  if (!style.ok) return style;
  const category = validateEnum(raw.category, `${field}.category`, TRANSLATION_ERROR_CATEGORIES);
  if (!category.ok) return category;
  const sourceText = validateString(raw.sourceText, `${field}.sourceText`, {
    maxLen: MAX_REVISION_TEXT_CHARS,
    nonEmpty: true,
  });
  if (!sourceText.ok) return sourceText;
  const translatedText = validateString(raw.translatedText, `${field}.translatedText`, {
    maxLen: MAX_REVISION_TEXT_CHARS,
  });
  if (!translatedText.ok) return translatedText;
  const expectedCorrection = validateOptionalString(
    raw.expectedCorrection,
    `${field}.expectedCorrection`,
    { maxLen: MAX_REVISION_TEXT_CHARS },
  );
  if (!expectedCorrection.ok) return expectedCorrection;
  const model = validateOptionalString(raw.model, `${field}.model`, {
    maxLen: MAX_MODEL_NAME_CHARS,
  });
  if (!model.ok) return model;
  const providerFingerprint = validateOptionalString(
    raw.providerFingerprint,
    `${field}.providerFingerprint`,
    { maxLen: MAX_FINGERPRINT_CHARS },
  );
  if (!providerFingerprint.ok) return providerFingerprint;
  const qualityStatus = validateOptionalString(raw.qualityStatus, `${field}.qualityStatus`, {
    maxLen: MAX_QUALITY_STATUS_CHARS,
  });
  if (!qualityStatus.ok) return qualityStatus;

  return ok({
    pageUrl: pageUrl.value,
    pageTitle: pageTitle.value,
    style: style.value,
    category: category.value,
    sourceText: sourceText.value,
    translatedText: translatedText.value,
    ...(expectedCorrection.value !== undefined
      ? { expectedCorrection: expectedCorrection.value }
      : {}),
    ...(model.value !== undefined ? { model: model.value } : {}),
    ...(providerFingerprint.value !== undefined
      ? { providerFingerprint: providerFingerprint.value }
      : {}),
    ...(qualityStatus.value !== undefined ? { qualityStatus: qualityStatus.value } : {}),
  });
}

function validateInferredTermSnapshot(
  raw: unknown,
  field: string,
): ValidationResult<InferredTermSnapshot> {
  if (!isPlainObject(raw)) {
    return failInvalid(`字段 ${field} 必须是对象。`);
  }
  const navigationGeneration = validateFiniteNumber(
    raw.navigationGeneration,
    `${field}.navigationGeneration`,
    { integer: true, min: 0 },
  );
  if (!navigationGeneration.ok) return navigationGeneration;
  const inferredRevision = validateFiniteNumber(
    raw.inferredRevision,
    `${field}.inferredRevision`,
    { integer: true, min: 0 },
  );
  if (!inferredRevision.ok) return inferredRevision;
  if (!Array.isArray(raw.terms)) {
    return failInvalid(`字段 ${field}.terms 必须是数组。`);
  }
  if (raw.terms.length > MAX_INFERRED_TERMS_SNAPSHOT) {
    return failTooLarge(`字段 ${field}.terms 项数超过上限（${MAX_INFERRED_TERMS_SNAPSHOT}）。`);
  }
  const terms: Array<{ en: string; zh: string }> = [];
  for (let i = 0; i < raw.terms.length; i += 1) {
    const rawTerm = raw.terms[i];
    const tField = `${field}.terms[${i}]`;
    if (!isPlainObject(rawTerm)) {
      return failInvalid(`字段 ${tField} 必须是对象。`);
    }
    const en = validateString(rawTerm.en, `${tField}.en`, {
      maxLen: MAX_GLOSSARY_TERM_CHARS,
      nonEmpty: true,
    });
    if (!en.ok) return en;
    const zh = validateString(rawTerm.zh, `${tField}.zh`, {
      maxLen: MAX_GLOSSARY_TRANSLATION_CHARS,
      nonEmpty: true,
    });
    if (!zh.ok) return zh;
    terms.push({ en: en.value, zh: zh.value });
  }
  return ok({
    navigationGeneration: navigationGeneration.value,
    inferredRevision: inferredRevision.value,
    terms,
  });
}

function validateScopedPreferenceMap(
  raw: unknown,
  field: string,
): ValidationResult<Record<string, ScopedTranslationPreference>> {
  if (!isPlainObject(raw)) {
    return failInvalid(`字段 ${field} 必须是对象。`);
  }
  const entries = Object.entries(raw);
  if (entries.length > MAX_SCOPED_PREFERENCE_ENTRIES) {
    return failTooLarge(`字段 ${field} 条目数超过上限（${MAX_SCOPED_PREFERENCE_ENTRIES}）。`);
  }
  const out: Record<string, ScopedTranslationPreference> = {};
  for (const [key, val] of entries) {
    if (FORBIDDEN_KEYS.has(key)) {
      return failInvalid(`字段 ${field} 包含禁止的键名：${key}`);
    }
    if (key.trim().length === 0) {
      return failInvalid(`字段 ${field} 包含空键名。`);
    }
    if (key.length > MAX_SCOPED_PREF_KEY_CHARS) {
      return failTooLarge(`字段 ${field} 键名长度超过上限（${MAX_SCOPED_PREF_KEY_CHARS} 字符）。`);
    }
    if (!isPlainObject(val)) {
      return failInvalid(`字段 ${field}[${key}] 必须是对象。`);
    }
    const translationStyle = validateOptionalEnum(
      val.translationStyle,
      `${field}[${key}].translationStyle`,
      TRANSLATION_STYLES,
    );
    if (!translationStyle.ok) return translationStyle;
    const preferredTranslationMode = validateOptionalEnum(
      val.preferredTranslationMode,
      `${field}[${key}].preferredTranslationMode`,
      PREFERRED_MODES,
    );
    if (!preferredTranslationMode.ok) return preferredTranslationMode;
    const updatedAt = validateFiniteNumber(val.updatedAt, `${field}[${key}].updatedAt`, {
      min: 0,
    });
    if (!updatedAt.ok) return updatedAt;
    out[key] = {
      ...(translationStyle.value !== undefined ? { translationStyle: translationStyle.value } : {}),
      ...(preferredTranslationMode.value !== undefined
        ? { preferredTranslationMode: preferredTranslationMode.value }
        : {}),
      updatedAt: updatedAt.value,
    };
  }
  return ok(out);
}

function validateSiteAutoAttachPatch(
  raw: unknown,
  field: string,
): ValidationResult<Partial<SiteAutoAttachSettings>> {
  if (!isPlainObject(raw)) {
    return failInvalid(`字段 ${field} 必须是对象。`);
  }
  const out: Partial<SiteAutoAttachSettings> = {};
  const allSites = validateOptionalBoolean(raw.allSites, `${field}.allSites`);
  if (!allSites.ok) return allSites;
  if (allSites.value !== undefined) out.allSites = allSites.value;

  if (raw.origins !== undefined) {
    const origins = validateStringArray(raw.origins, `${field}.origins`, {
      maxItems: MAX_SITE_AUTO_ATTACH_ORIGINS,
      maxItemLen: MAX_URL_CHARS,
    });
    if (!origins.ok) return origins;
    out.origins = origins.value;
  }
  return ok(out);
}

function validateSettingsPatch(raw: unknown): ValidationResult<PublicSettingsPatch> {
  if (!isPlainObject(raw)) {
    return failInvalid('字段 patch 必须是对象。');
  }
  const out: PublicSettingsPatch = {};

  if (raw.primaryProvider !== undefined) {
    const p = validateProviderPatch(raw.primaryProvider, 'patch.primaryProvider');
    if (!p.ok) return p;
    out.primaryProvider = p.value;
  }
  if (raw.fastTranslationProvider !== undefined) {
    if (raw.fastTranslationProvider === null) {
      out.fastTranslationProvider = null;
    } else {
      const f = validateProviderPatch(
        raw.fastTranslationProvider,
        'patch.fastTranslationProvider',
      );
      if (!f.ok) return f;
      out.fastTranslationProvider = f.value;
    }
  }
  if (raw.primaryApiKeyAction !== undefined) {
    const a = validateApiKeyAction(raw.primaryApiKeyAction, 'patch.primaryApiKeyAction');
    if (!a.ok) return a;
    out.primaryApiKeyAction = a.value;
  }
  if (raw.fastApiKeyAction !== undefined) {
    const a = validateApiKeyAction(raw.fastApiKeyAction, 'patch.fastApiKeyAction');
    if (!a.ok) return a;
    out.fastApiKeyAction = a.value;
  }

  const autoSaveLookups = validateOptionalBoolean(raw.autoSaveLookups, 'patch.autoSaveLookups');
  if (!autoSaveLookups.ok) return autoSaveLookups;
  if (autoSaveLookups.value !== undefined) out.autoSaveLookups = autoSaveLookups.value;

  const showSelectionTrigger = validateOptionalBoolean(
    raw.showSelectionTrigger,
    'patch.showSelectionTrigger',
  );
  if (!showSelectionTrigger.ok) return showSelectionTrigger;
  if (showSelectionTrigger.value !== undefined) {
    out.showSelectionTrigger = showSelectionTrigger.value;
  }

  const globalDoNotDisturb = validateOptionalBoolean(
    raw.globalDoNotDisturb,
    'patch.globalDoNotDisturb',
  );
  if (!globalDoNotDisturb.ok) return globalDoNotDisturb;
  if (globalDoNotDisturb.value !== undefined) out.globalDoNotDisturb = globalDoNotDisturb.value;

  if (raw.mutedDomains !== undefined) {
    const mutedDomains = validateStringArray(raw.mutedDomains, 'patch.mutedDomains', {
      maxItems: MAX_MUTED_DOMAINS,
      maxItemLen: MAX_DOMAIN_CHARS,
    });
    if (!mutedDomains.ok) return mutedDomains;
    out.mutedDomains = mutedDomains.value;
  }

  const theme = validateOptionalEnum(raw.theme, 'patch.theme', THEME_VALUES);
  if (!theme.ok) return theme;
  if (theme.value !== undefined) out.theme = theme.value;

  const bilingualStyle = validateOptionalEnum(
    raw.bilingualStyle,
    'patch.bilingualStyle',
    BILINGUAL_STYLES,
  );
  if (!bilingualStyle.ok) return bilingualStyle;
  if (bilingualStyle.value !== undefined) out.bilingualStyle = bilingualStyle.value;

  const preferredTranslationMode = validateOptionalEnum(
    raw.preferredTranslationMode,
    'patch.preferredTranslationMode',
    PREFERRED_MODES,
  );
  if (!preferredTranslationMode.ok) return preferredTranslationMode;
  if (preferredTranslationMode.value !== undefined) {
    out.preferredTranslationMode = preferredTranslationMode.value;
  }

  const translationStyle = validateOptionalEnum(
    raw.translationStyle,
    'patch.translationStyle',
    TRANSLATION_STYLES,
  );
  if (!translationStyle.ok) return translationStyle;
  if (translationStyle.value !== undefined) out.translationStyle = translationStyle.value;

  const highlightKeyPoints = validateOptionalBoolean(
    raw.highlightKeyPoints,
    'patch.highlightKeyPoints',
  );
  if (!highlightKeyPoints.ok) return highlightKeyPoints;
  if (highlightKeyPoints.value !== undefined) out.highlightKeyPoints = highlightKeyPoints.value;

  const profileGeneration = validateOptionalFiniteNumber(
    raw.profileGeneration,
    'patch.profileGeneration',
    { integer: true, min: 0 },
  );
  if (!profileGeneration.ok) return profileGeneration;
  if (profileGeneration.value !== undefined) out.profileGeneration = profileGeneration.value;

  const providerConfigGeneration = validateOptionalFiniteNumber(
    raw.providerConfigGeneration,
    'patch.providerConfigGeneration',
    { integer: true, min: 0 },
  );
  if (!providerConfigGeneration.ok) return providerConfigGeneration;
  if (providerConfigGeneration.value !== undefined) {
    out.providerConfigGeneration = providerConfigGeneration.value;
  }

  const preferenceGeneration = validateOptionalFiniteNumber(
    raw.preferenceGeneration,
    'patch.preferenceGeneration',
    { integer: true, min: 0 },
  );
  if (!preferenceGeneration.ok) return preferenceGeneration;
  if (preferenceGeneration.value !== undefined) {
    out.preferenceGeneration = preferenceGeneration.value;
  }

  const globalPreferenceGeneration = validateOptionalFiniteNumber(
    raw.globalPreferenceGeneration,
    'patch.globalPreferenceGeneration',
    { integer: true, min: 0 },
  );
  if (!globalPreferenceGeneration.ok) return globalPreferenceGeneration;

  const scopedPreferenceClearEpoch = validateOptionalFiniteNumber(
    raw.scopedPreferenceClearEpoch,
    'patch.scopedPreferenceClearEpoch',
    { integer: true, min: 0 },
  );
  if (!scopedPreferenceClearEpoch.ok) return scopedPreferenceClearEpoch;

  const showFloatingDock = validateOptionalBoolean(
    raw.showFloatingDock,
    'patch.showFloatingDock',
  );
  if (!showFloatingDock.ok) return showFloatingDock;
  if (showFloatingDock.value !== undefined) out.showFloatingDock = showFloatingDock.value;

  if (raw.hiddenDockDomains !== undefined) {
    const hiddenDockDomains = validateStringArray(
      raw.hiddenDockDomains,
      'patch.hiddenDockDomains',
      {
        maxItems: MAX_HIDDEN_DOCK_DOMAINS,
        maxItemLen: MAX_DOMAIN_CHARS,
      },
    );
    if (!hiddenDockDomains.ok) return hiddenDockDomains;
    out.hiddenDockDomains = hiddenDockDomains.value;
  }

  const floatingDockTopRatio = validateOptionalFiniteNumber(
    raw.floatingDockTopRatio,
    'patch.floatingDockTopRatio',
  );
  if (!floatingDockTopRatio.ok) return floatingDockTopRatio;
  if (floatingDockTopRatio.value !== undefined) {
    out.floatingDockTopRatio = floatingDockTopRatio.value;
  }

  const autoRestorePageTranslation = validateOptionalBoolean(
    raw.autoRestorePageTranslation,
    'patch.autoRestorePageTranslation',
  );
  if (!autoRestorePageTranslation.ok) return autoRestorePageTranslation;
  if (autoRestorePageTranslation.value !== undefined) {
    out.autoRestorePageTranslation = autoRestorePageTranslation.value;
  }

  if (raw.customModelPricing !== undefined) {
    const pricing = validateCustomModelPricing(
      raw.customModelPricing,
      'patch.customModelPricing',
    );
    if (!pricing.ok) return pricing;
    out.customModelPricing = pricing.value;
  }

  const settingsSyncVersion = validateOptionalFiniteNumber(
    raw.settingsSyncVersion,
    'patch.settingsSyncVersion',
    { integer: true, min: 0 },
  );
  if (!settingsSyncVersion.ok) return settingsSyncVersion;
  if (settingsSyncVersion.value !== undefined) {
    out.settingsSyncVersion = settingsSyncVersion.value;
  }

  if (raw.siteAutoAttach !== undefined) {
    const attach = validateSiteAutoAttachPatch(raw.siteAutoAttach, 'patch.siteAutoAttach');
    if (!attach.ok) return attach;
    out.siteAutoAttach = attach.value;
  }

  if (raw.budgetConfig !== undefined) {
    const budget = validateBudgetConfigPatch(raw.budgetConfig, 'patch.budgetConfig');
    if (!budget.ok) return budget;
    out.budgetConfig = budget.value;
  }

  const persistScopedPreferences = validateOptionalBoolean(
    raw.persistScopedPreferences,
    'patch.persistScopedPreferences',
  );
  if (!persistScopedPreferences.ok) return persistScopedPreferences;
  if (persistScopedPreferences.value !== undefined) {
    out.persistScopedPreferences = persistScopedPreferences.value;
  }

  const proactiveAssistEnabled = validateOptionalBoolean(
    raw.proactiveAssistEnabled,
    'patch.proactiveAssistEnabled',
  );
  if (!proactiveAssistEnabled.ok) return proactiveAssistEnabled;
  if (proactiveAssistEnabled.value !== undefined) {
    out.proactiveAssistEnabled = proactiveAssistEnabled.value;
  }

  if (raw.sitePreferences !== undefined) {
    const sitePrefs = validateScopedPreferenceMap(raw.sitePreferences, 'patch.sitePreferences');
    if (!sitePrefs.ok) return sitePrefs;
    out.sitePreferences = sitePrefs.value;
  }

  if (raw.articlePreferences !== undefined) {
    const articlePrefs = validateScopedPreferenceMap(
      raw.articlePreferences,
      'patch.articlePreferences',
    );
    if (!articlePrefs.ok) return articlePrefs;
    out.articlePreferences = articlePrefs.value;
  }

  return ok(out);
}

function validateUpsertWordSenseInput(raw: unknown): ValidationResult<UpsertWordSenseInput> {
  if (!isPlainObject(raw)) {
    return failInvalid('字段 input 必须是对象。');
  }
  const lemma = validateString(raw.lemma, 'input.lemma', {
    maxLen: MAX_WORD_CHARS,
    nonEmpty: true,
  });
  if (!lemma.ok) return lemma;

  const displayWord = validateString(raw.displayWord, 'input.displayWord', {
    maxLen: MAX_WORD_CHARS,
    nonEmpty: true,
  });
  if (!displayWord.ok) return displayWord;

  const wordForm = validateString(raw.wordForm, 'input.wordForm', {
    maxLen: MAX_WORD_CHARS,
  });
  if (!wordForm.ok) return wordForm;

  const inflections = validateStringArray(raw.inflections, 'input.inflections', {
    maxItems: MAX_INFLECTIONS,
    maxItemLen: MAX_WORD_CHARS,
  });
  if (!inflections.ok) return inflections;

  const phonetic = validateOptionalString(raw.phonetic, 'input.phonetic', {
    maxLen: MAX_PHONETIC_CHARS,
  });
  if (!phonetic.ok) return phonetic;

  const partOfSpeech = validateOptionalString(raw.partOfSpeech, 'input.partOfSpeech', {
    maxLen: MAX_POS_CHARS,
  });
  if (!partOfSpeech.ok) return partOfSpeech;

  const contextMeaning = validateString(raw.contextMeaning, 'input.contextMeaning', {
    maxLen: MAX_MEANING_CHARS,
    nonEmpty: true,
  });
  if (!contextMeaning.ok) return contextMeaning;

  const nuanceNote = validateString(raw.nuanceNote, 'input.nuanceNote', {
    maxLen: MAX_PARAGRAPH_CHARS,
  });
  if (!nuanceNote.ok) return nuanceNote;

  const otherSenses = validateStringArray(raw.otherSenses, 'input.otherSenses', {
    maxItems: MAX_OTHER_SENSES,
    maxItemLen: MAX_MEANING_CHARS,
  });
  if (!otherSenses.ok) return otherSenses;

  const distractors = validateDistractors(raw.distractors, 'input.distractors');
  if (!distractors.ok) return distractors;

  const originalSentence = validateString(raw.originalSentence, 'input.originalSentence', {
    maxLen: MAX_SENTENCE_CHARS,
  });
  if (!originalSentence.ok) return originalSentence;

  const surroundingParagraph = validateString(
    raw.surroundingParagraph,
    'input.surroundingParagraph',
    { maxLen: MAX_PARAGRAPH_CHARS },
  );
  if (!surroundingParagraph.ok) return surroundingParagraph;

  const sourceUrl = validateString(raw.sourceUrl, 'input.sourceUrl', {
    maxLen: MAX_URL_CHARS,
  });
  if (!sourceUrl.ok) return sourceUrl;

  const sourceTitle = validateString(raw.sourceTitle, 'input.sourceTitle', {
    maxLen: MAX_PAGE_TITLE_CHARS,
  });
  if (!sourceTitle.ok) return sourceTitle;

  let followUpHistory: FollowUpMessage[] | undefined;
  if (raw.followUpHistory !== undefined) {
    const historyRes = validateFollowUpMessages(raw.followUpHistory, 'input.followUpHistory', {
      maxTurns: MAX_MANUAL_SAVE_FOLLOWUP_TURNS,
      maxTurnChars: MAX_MANUAL_SAVE_FOLLOWUP_TURN_CHARS,
    });
    if (!historyRes.ok) return historyRes;
    followUpHistory = historyRes.value;
  }

  return ok({
    lemma: lemma.value,
    displayWord: displayWord.value,
    wordForm: wordForm.value,
    inflections: inflections.value,
    ...(phonetic.value !== undefined ? { phonetic: phonetic.value } : {}),
    ...(partOfSpeech.value !== undefined ? { partOfSpeech: partOfSpeech.value } : {}),
    contextMeaning: contextMeaning.value,
    nuanceNote: nuanceNote.value,
    otherSenses: otherSenses.value,
    distractors: distractors.value,
    originalSentence: originalSentence.value,
    surroundingParagraph: surroundingParagraph.value,
    sourceUrl: sourceUrl.value,
    sourceTitle: sourceTitle.value,
    ...(followUpHistory !== undefined ? { followUpHistory } : {}),
  });
}

function validateUpsertSentenceInput(raw: unknown): ValidationResult<UpsertSentenceInput> {
  if (!isPlainObject(raw)) {
    return failInvalid('字段 input 必须是对象。');
  }
  const sentence = validateString(raw.sentence, 'input.sentence', {
    maxLen: MAX_SENTENCE_CHARS,
    nonEmpty: true,
  });
  if (!sentence.ok) return sentence;

  const translation = validateString(raw.translation, 'input.translation', {
    maxLen: MAX_SENTENCE_CHARS * 2,
  });
  if (!translation.ok) return translation;

  const surroundingParagraph = validateString(
    raw.surroundingParagraph,
    'input.surroundingParagraph',
    { maxLen: MAX_PARAGRAPH_CHARS },
  );
  if (!surroundingParagraph.ok) return surroundingParagraph;

  const sourceUrl = validateString(raw.sourceUrl, 'input.sourceUrl', {
    maxLen: MAX_URL_CHARS,
  });
  if (!sourceUrl.ok) return sourceUrl;

  const sourceTitle = validateString(raw.sourceTitle, 'input.sourceTitle', {
    maxLen: MAX_PAGE_TITLE_CHARS,
  });
  if (!sourceTitle.ok) return sourceTitle;

  const dissection = validateSentenceDissection(raw.dissection, 'input.dissection');
  if (!dissection.ok) return dissection;

  const extensions = validateSentenceExtensions(raw.extensions, 'input.extensions');
  if (!extensions.ok) return extensions;

  let followUpHistory: FollowUpMessage[] | undefined;
  if (raw.followUpHistory !== undefined) {
    const historyRes = validateFollowUpMessages(raw.followUpHistory, 'input.followUpHistory', {
      maxTurns: MAX_MANUAL_SAVE_FOLLOWUP_TURNS,
      maxTurnChars: MAX_MANUAL_SAVE_FOLLOWUP_TURN_CHARS,
    });
    if (!historyRes.ok) return historyRes;
    followUpHistory = historyRes.value;
  }

  return ok({
    sentence: sentence.value,
    translation: translation.value,
    surroundingParagraph: surroundingParagraph.value,
    sourceUrl: sourceUrl.value,
    sourceTitle: sourceTitle.value,
    dissection: dissection.value,
    extensions: extensions.value,
    ...(followUpHistory !== undefined ? { followUpHistory } : {}),
  });
}

function validateUpsertConceptCardInput(raw: unknown): ValidationResult<UpsertConceptCardInput> {
  if (!isPlainObject(raw)) {
    return failInvalid('字段 input 必须是对象。');
  }

  const id = validateOptionalString(raw.id, 'input.id', {
    maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
    nonEmpty: true,
  });
  if (!id.ok) return id;

  const conceptName = validateString(raw.conceptName, 'input.conceptName', {
    maxLen: MAX_CONCEPT_NAME_CHARS,
    nonEmpty: true,
  });
  if (!conceptName.ok) return conceptName;

  const domain = validateOptionalEnum(raw.domain, 'input.domain', GLOSSARY_DOMAINS);
  if (!domain.ok) return domain;

  const definition = validateString(raw.definition, 'input.definition', {
    maxLen: MAX_CONCEPT_FIELD_CHARS,
    nonEmpty: true,
  });
  if (!definition.ok) return definition;

  const plainExplanation = validateString(raw.plainExplanation, 'input.plainExplanation', {
    maxLen: MAX_CONCEPT_FIELD_CHARS,
    nonEmpty: true,
  });
  if (!plainExplanation.ok) return plainExplanation;

  const practicalRole = validateString(raw.practicalRole, 'input.practicalRole', {
    maxLen: MAX_CONCEPT_FIELD_CHARS,
    nonEmpty: true,
  });
  if (!practicalRole.ok) return practicalRole;

  let examples: string[] | undefined;
  if (raw.examples !== undefined) {
    const res = validateStringArray(raw.examples, 'input.examples', {
      maxItems: MAX_CONCEPT_EXAMPLES,
      maxItemLen: MAX_CONCEPT_EXAMPLE_CHARS,
    });
    if (!res.ok) return res;
    examples = res.value;
  }

  let misconceptions: string[] | undefined;
  if (raw.misconceptions !== undefined) {
    const res = validateStringArray(raw.misconceptions, 'input.misconceptions', {
      maxItems: MAX_CONCEPT_MISCONCEPTIONS,
      maxItemLen: MAX_CONCEPT_MISCONCEPTION_CHARS,
    });
    if (!res.ok) return res;
    misconceptions = res.value;
  }

  let relatedConcepts: string[] | undefined;
  if (raw.relatedConcepts !== undefined) {
    const res = validateStringArray(raw.relatedConcepts, 'input.relatedConcepts', {
      maxItems: MAX_CONCEPT_RELATED,
      maxItemLen: MAX_CONCEPT_RELATED_CHARS,
    });
    if (!res.ok) return res;
    relatedConcepts = res.value;
  }

  const surroundingParagraph = validateOptionalString(
    raw.surroundingParagraph,
    'input.surroundingParagraph',
    { maxLen: MAX_CONCEPT_PARAGRAPH_CHARS },
  );
  if (!surroundingParagraph.ok) return surroundingParagraph;

  const sourceUrl = validateString(raw.sourceUrl, 'input.sourceUrl', {
    maxLen: MAX_URL_CHARS,
  });
  if (!sourceUrl.ok) return sourceUrl;

  const sourceTitle = validateString(raw.sourceTitle, 'input.sourceTitle', {
    maxLen: MAX_PAGE_TITLE_CHARS,
  });
  if (!sourceTitle.ok) return sourceTitle;

  const userNote = validateOptionalString(raw.userNote, 'input.userNote', {
    maxLen: MAX_CONCEPT_NOTE_CHARS,
  });
  if (!userNote.ok) return userNote;

  return ok({
    ...(id.value !== undefined ? { id: id.value } : {}),
    conceptName: conceptName.value,
    ...(domain.value !== undefined ? { domain: domain.value } : {}),
    definition: definition.value,
    plainExplanation: plainExplanation.value,
    practicalRole: practicalRole.value,
    ...(examples !== undefined ? { examples } : {}),
    ...(misconceptions !== undefined ? { misconceptions } : {}),
    ...(relatedConcepts !== undefined ? { relatedConcepts } : {}),
    ...(surroundingParagraph.value !== undefined
      ? { surroundingParagraph: surroundingParagraph.value }
      : {}),
    sourceUrl: sourceUrl.value,
    sourceTitle: sourceTitle.value,
    ...(userNote.value !== undefined ? { userNote: userNote.value } : {}),
  });
}

function validateBatchTexts(
  rawTexts: unknown,
  cacheOnly: boolean,
): ValidationResult<string[]> {
  if (!Array.isArray(rawTexts)) {
    return failInvalid('字段 texts 必须是字符串数组。');
  }
  if (rawTexts.length > MAX_BATCH_TEXTS) {
    return failTooLarge(`批量翻译段落数超过上限（${MAX_BATCH_TEXTS}）。`);
  }
  const maxItemChars = cacheOnly ? MAX_CACHE_LOOKUP_ITEM_CHARS : MAX_BATCH_ITEM_CHARS;
  const maxTotalChars = cacheOnly
    ? MAX_BATCH_TEXTS * MAX_CACHE_LOOKUP_ITEM_CHARS
    : MAX_BATCH_TOTAL_CHARS;

  let totalChars = 0;
  const out: string[] = [];
  for (let i = 0; i < rawTexts.length; i += 1) {
    const item = rawTexts[i];
    if (typeof item !== 'string') {
      return failInvalid(`字段 texts[${i}] 必须是字符串。`);
    }
    if (item.length > maxItemChars) {
      return failTooLarge(`字段 texts[${i}] 长度超过上限（${maxItemChars} 字符）。`);
    }
    totalChars += item.length;
    if (totalChars > maxTotalChars) {
      return failTooLarge(`批量翻译总字符数超过上限（${maxTotalChars} 字符）。`);
    }
    out.push(item);
  }
  return ok(out);
}

export function validateRuntimeRequest(raw: unknown): ValidationResult<RuntimeRequest> {
  if (!isPlainObject(raw)) {
    return failInvalid('运行时请求必须是普通对象。');
  }
  const treeCheck = checkTreeSafety(raw);
  if (!treeCheck.ok) return treeCheck;

  const type = raw.type;
  if (typeof type !== 'string' || !type) {
    return failInvalid('运行时请求缺少有效的 type 字段。');
  }

  switch (type) {
    case 'GET_SETTINGS':
      return ok({ type: 'GET_SETTINGS' });
    case 'GET_PUBLIC_SETTINGS':
      return ok({ type: 'GET_PUBLIC_SETTINGS' });
    case 'GET_ADMIN_SETTINGS':
      return ok({ type: 'GET_ADMIN_SETTINGS' });
    case 'GET_DUE_WORDS':
      return ok({ type: 'GET_DUE_WORDS' });
    case 'GET_SCAN_VOCABULARY':
      return ok({ type: 'GET_SCAN_VOCABULARY' });
    case 'LIST_WORDS':
      return ok({ type: 'LIST_WORDS' });
    case 'LIST_SENTENCES':
      return ok({ type: 'LIST_SENTENCES' });
    case 'GET_DUE_SENTENCES':
      return ok({ type: 'GET_DUE_SENTENCES' });
    case 'GET_STATS':
      return ok({ type: 'GET_STATS' });
    case 'CLEAR_ALL_TRANSLATION_CACHE':
      return ok({ type: 'CLEAR_ALL_TRANSLATION_CACHE' });
    case 'GET_TRANSLATION_CACHE_STATS':
      return ok({ type: 'GET_TRANSLATION_CACHE_STATS' });
    case 'CLEAR_USAGE_LOGS':
      return ok({ type: 'CLEAR_USAGE_LOGS' });

    case 'SAVE_SETTINGS': {
      const patch = validateSettingsPatch(raw.patch);
      if (!patch.ok) return patch;
      return ok({ type: 'SAVE_SETTINGS', patch: patch.value });
    }

    case 'GET_WORD_BY_LEMMA': {
      const lemma = validateString(raw.lemma, 'lemma', {
        maxLen: MAX_WORD_CHARS,
        nonEmpty: true,
      });
      if (!lemma.ok) return lemma;
      return ok({ type: 'GET_WORD_BY_LEMMA', lemma: lemma.value });
    }

    case 'GET_WORD_FOR_TAB': {
      const lemma = validateString(raw.lemma, 'lemma', {
        maxLen: MAX_WORD_CHARS,
        nonEmpty: true,
      });
      if (!lemma.ok) return lemma;
      return ok({ type: 'GET_WORD_FOR_TAB', lemma: lemma.value });
    }

    case 'UPSERT_WORD_SENSE': {
      const input = validateUpsertWordSenseInput(raw.input);
      if (!input.ok) return input;
      return ok({ type: 'UPSERT_WORD_SENSE', input: input.value });
    }

    case 'REMOVE_WORD_SENSE': {
      const wordId = validateString(raw.wordId, 'wordId', {
        maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
        nonEmpty: true,
      });
      if (!wordId.ok) return wordId;
      const senseId = validateString(raw.senseId, 'senseId', {
        maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
        nonEmpty: true,
      });
      if (!senseId.ok) return senseId;
      return ok({ type: 'REMOVE_WORD_SENSE', wordId: wordId.value, senseId: senseId.value });
    }

    case 'DELETE_WORD': {
      const wordId = validateString(raw.wordId, 'wordId', {
        maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
        nonEmpty: true,
      });
      if (!wordId.ok) return wordId;
      return ok({ type: 'DELETE_WORD', wordId: wordId.value });
    }

    case 'SET_WORD_MUTED': {
      const wordId = validateString(raw.wordId, 'wordId', {
        maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
        nonEmpty: true,
      });
      if (!wordId.ok) return wordId;
      const muted = validateBoolean(raw.muted, 'muted');
      if (!muted.ok) return muted;
      return ok({ type: 'SET_WORD_MUTED', wordId: wordId.value, muted: muted.value });
    }

    case 'SET_SENSE_STATE': {
      const wordId = validateString(raw.wordId, 'wordId', {
        maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
        nonEmpty: true,
      });
      if (!wordId.ok) return wordId;
      const senseId = validateString(raw.senseId, 'senseId', {
        maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
        nonEmpty: true,
      });
      if (!senseId.ok) return senseId;
      if (!isPlainObject(raw.patch)) {
        return failInvalid('patch 必须是对象。');
      }
      const patch: { muted?: boolean; masteryLevel?: number; userNote?: string } = {};
      if (raw.patch.muted !== undefined) {
        const muted = validateBoolean(raw.patch.muted, 'patch.muted');
        if (!muted.ok) return muted;
        patch.muted = muted.value;
      }
      if (raw.patch.masteryLevel !== undefined) {
        const masteryLevel = validateFiniteNumber(raw.patch.masteryLevel, 'patch.masteryLevel', {
          integer: true,
          min: 0,
          max: MASTERY_MAX,
        });
        if (!masteryLevel.ok) return masteryLevel;
        patch.masteryLevel = masteryLevel.value;
      }
      if (raw.patch.userNote !== undefined) {
        const userNote = validateString(raw.patch.userNote, 'patch.userNote', {
          maxLen: MAX_USER_NOTE_CHARS,
        });
        if (!userNote.ok) return userNote;
        patch.userNote = userNote.value;
      }
      return ok({
        type: 'SET_SENSE_STATE',
        wordId: wordId.value,
        senseId: senseId.value,
        patch,
      });
    }

    case 'UPSERT_SENTENCE': {
      const input = validateUpsertSentenceInput(raw.input);
      if (!input.ok) return input;
      return ok({ type: 'UPSERT_SENTENCE', input: input.value });
    }

    case 'DELETE_SENTENCE': {
      const id = validateString(raw.id, 'id', {
        maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
        nonEmpty: true,
      });
      if (!id.ok) return id;
      return ok({ type: 'DELETE_SENTENCE', id: id.value });
    }

    case 'SET_SENTENCE_STATE': {
      const id = validateString(raw.id, 'id', {
        maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
        nonEmpty: true,
      });
      if (!id.ok) return id;
      if (!isPlainObject(raw.patch)) {
        return failInvalid('patch 必须是对象。');
      }
      const patch: { muted?: boolean; masteryLevel?: number; userNote?: string } = {};
      if (raw.patch.muted !== undefined) {
        const muted = validateBoolean(raw.patch.muted, 'patch.muted');
        if (!muted.ok) return muted;
        patch.muted = muted.value;
      }
      if (raw.patch.masteryLevel !== undefined) {
        const masteryLevel = validateFiniteNumber(raw.patch.masteryLevel, 'patch.masteryLevel', {
          integer: true,
          min: 0,
          max: MASTERY_MAX,
        });
        if (!masteryLevel.ok) return masteryLevel;
        patch.masteryLevel = masteryLevel.value;
      }
      if (raw.patch.userNote !== undefined) {
        const userNote = validateString(raw.patch.userNote, 'patch.userNote', {
          maxLen: MAX_USER_NOTE_CHARS,
        });
        if (!userNote.ok) return userNote;
        patch.userNote = userNote.value;
      }
      return ok({
        type: 'SET_SENTENCE_STATE',
        id: id.value,
        patch,
      });
    }

    case 'UNDO_TAB_SAVE': {
      const undoToken = validateString(raw.undoToken, 'undoToken', {
        maxLen: MAX_TOKEN_CHARS,
        nonEmpty: true,
      });
      if (!undoToken.ok) return undoToken;
      return ok({ type: 'UNDO_TAB_SAVE', undoToken: undoToken.value });
    }

    case 'IMPORT_NOTEBOOK_BUNDLE': {
      const rawJson = validateString(raw.rawJson, 'rawJson', {
        maxLen: MAX_EXPORT_BUNDLE_BYTES,
        nonEmpty: true,
      });
      if (!rawJson.ok) return rawJson;
      if (new TextEncoder().encode(rawJson.value).byteLength > MAX_EXPORT_BUNDLE_BYTES) {
        return failTooLarge('导入备份文件体积超过 10 MB 上限。');
      }
      return ok({ type: 'IMPORT_NOTEBOOK_BUNDLE', rawJson: rawJson.value });
    }

    case 'EXPORT_NOTEBOOK_BUNDLE': {
      let formatVersion: 2 | 3 | undefined;
      if (raw.formatVersion !== undefined) {
        if (raw.formatVersion !== 2 && raw.formatVersion !== 3) {
          return failInvalid('字段 formatVersion 仅支持 2 或 3。');
        }
        formatVersion = raw.formatVersion;
      }
      return ok({
        type: 'EXPORT_NOTEBOOK_BUNDLE',
        ...(formatVersion !== undefined ? { formatVersion } : {}),
      });
    }

    case 'UPSERT_CONCEPT_CARD': {
      const input = validateUpsertConceptCardInput(raw.input);
      if (!input.ok) return input;
      return ok({ type: 'UPSERT_CONCEPT_CARD', input: input.value });
    }

    case 'DELETE_CONCEPT_CARD': {
      const id = validateString(raw.id, 'id', {
        maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
        nonEmpty: true,
      });
      if (!id.ok) return id;
      return ok({ type: 'DELETE_CONCEPT_CARD', id: id.value });
    }

    case 'LIST_LEARNING_ITEMS': {
      const kind = validateOptionalEnum<LearningItemKind>(raw.kind, 'kind', ALL_LEARNING_ITEM_KINDS);
      if (!kind.ok) return kind;
      return ok({
        type: 'LIST_LEARNING_ITEMS',
        ...(kind.value !== undefined ? { kind: kind.value } : {}),
      });
    }

    case 'GET_DUE_LEARNING_ITEMS': {
      const kind = validateOptionalEnum<LearningItemKind>(raw.kind, 'kind', ALL_LEARNING_ITEM_KINDS);
      if (!kind.ok) return kind;
      return ok({
        type: 'GET_DUE_LEARNING_ITEMS',
        ...(kind.value !== undefined ? { kind: kind.value } : {}),
      });
    }

    case 'RECORD_WORD_ENCOUNTER': {
      const wordId = validateString(raw.wordId, 'wordId', {
        maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
        nonEmpty: true,
      });
      if (!wordId.ok) return wordId;
      const senseId = validateString(raw.senseId, 'senseId', {
        maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
        nonEmpty: true,
      });
      if (!senseId.ok) return senseId;
      const solved = validateBoolean(raw.solved, 'solved');
      if (!solved.ok) return solved;
      const puzzleType = validateOptionalString(raw.puzzleType, 'puzzleType', {
        maxLen: MAX_PUZZLE_TYPE_LABEL_CHARS,
      });
      if (!puzzleType.ok) return puzzleType;
      const hintsUsed = validateOptionalFiniteNumber(raw.hintsUsed, 'hintsUsed', {
        integer: true,
        min: 0,
        max: 10,
      });
      if (!hintsUsed.ok) return hintsUsed;
      const encounterToken = validateOptionalString(raw.encounterToken, 'encounterToken', {
        maxLen: MAX_TOKEN_CHARS,
        nonEmpty: true,
      });
      if (!encounterToken.ok) return encounterToken;
      const clientOpId = validateOptionalString(raw.clientOpId, 'clientOpId', {
        maxLen: MAX_ID_CHARS,
        nonEmpty: true,
      });
      if (!clientOpId.ok) return clientOpId;
      return ok({
        type: 'RECORD_WORD_ENCOUNTER',
        wordId: wordId.value,
        senseId: senseId.value,
        solved: solved.value,
        ...(puzzleType.value !== undefined ? { puzzleType: puzzleType.value } : {}),
        ...(hintsUsed.value !== undefined ? { hintsUsed: hintsUsed.value } : {}),
        ...(encounterToken.value !== undefined ? { encounterToken: encounterToken.value } : {}),
        ...(clientOpId.value !== undefined ? { clientOpId: clientOpId.value } : {}),
      });
    }

    case 'APPEND_WORD_FOLLOWUP': {
      const wordId = validateString(raw.wordId, 'wordId', {
        maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
        nonEmpty: true,
      });
      if (!wordId.ok) return wordId;
      const senseId = validateString(raw.senseId, 'senseId', {
        maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
        nonEmpty: true,
      });
      if (!senseId.ok) return senseId;
      const messages = validateFollowUpMessages(raw.messages, 'messages', {
        maxTurns: MAX_PERSISTED_FOLLOWUP_TURNS,
        maxTurnChars: MAX_FOLLOWUP_TURN_CHARS,
      });
      if (!messages.ok) return messages;
      return ok({
        type: 'APPEND_WORD_FOLLOWUP',
        wordId: wordId.value,
        senseId: senseId.value,
        messages: messages.value,
      });
    }

    case 'APPEND_SENTENCE_FOLLOWUP': {
      const sentenceId = validateString(raw.sentenceId, 'sentenceId', {
        maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
        nonEmpty: true,
      });
      if (!sentenceId.ok) return sentenceId;
      const messages = validateFollowUpMessages(raw.messages, 'messages', {
        maxTurns: MAX_PERSISTED_FOLLOWUP_TURNS,
        maxTurnChars: MAX_FOLLOWUP_TURN_CHARS,
      });
      if (!messages.ok) return messages;
      return ok({
        type: 'APPEND_SENTENCE_FOLLOWUP',
        sentenceId: sentenceId.value,
        messages: messages.value,
      });
    }

    case 'RECORD_SENTENCE_REVIEW': {
      const sentenceId = validateString(raw.sentenceId, 'sentenceId', {
        maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
        nonEmpty: true,
      });
      if (!sentenceId.ok) return sentenceId;
      const solved = validateBoolean(raw.solved, 'solved');
      if (!solved.ok) return solved;
      const puzzleType = validateString(raw.puzzleType, 'puzzleType', {
        maxLen: MAX_PUZZLE_TYPE_LABEL_CHARS,
        nonEmpty: true,
      });
      if (!puzzleType.ok) return puzzleType;
      const hintsUsed = validateFiniteNumber(raw.hintsUsed, 'hintsUsed', {
        integer: true,
        min: 0,
        max: MAX_REVIEW_HINTS_USED,
      });
      if (!hintsUsed.ok) return hintsUsed;
      const reflection = validateOptionalString(raw.reflection, 'reflection', {
        maxLen: MAX_USER_NOTE_CHARS,
      });
      if (!reflection.ok) return reflection;
      const clientOpId = validateOptionalString(raw.clientOpId, 'clientOpId', {
        maxLen: MAX_ID_CHARS,
        nonEmpty: true,
      });
      if (!clientOpId.ok) return clientOpId;
      return ok({
        type: 'RECORD_SENTENCE_REVIEW',
        sentenceId: sentenceId.value,
        solved: solved.value,
        puzzleType: puzzleType.value,
        hintsUsed: hintsUsed.value,
        ...(reflection.value !== undefined ? { reflection: reflection.value } : {}),
        ...(clientOpId.value !== undefined ? { clientOpId: clientOpId.value } : {}),
      });
    }

    case 'SAVE_SENTENCE_IMITATION': {
      const sentenceId = validateString(raw.sentenceId, 'sentenceId', {
        maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
        nonEmpty: true,
      });
      if (!sentenceId.ok) return sentenceId;
      const draft = validateString(raw.draft, 'draft', {
        maxLen: MAX_IMITATION_DRAFT_CHARS,
        nonEmpty: true,
      });
      if (!draft.ok) return draft;
      const feedback = validateString(raw.feedback, 'feedback', {
        maxLen: MAX_IMITATION_FEEDBACK_CHARS,
        nonEmpty: true,
      });
      if (!feedback.ok) return feedback;
      return ok({
        type: 'SAVE_SENTENCE_IMITATION',
        sentenceId: sentenceId.value,
        draft: draft.value,
        feedback: feedback.value,
      });
    }

    case 'TEST_CONNECTION':
    case 'LIST_MODELS': {
      const provider = validateProviderPatch(raw.provider, 'provider');
      if (!provider.ok) return provider;
      const slot = validateOptionalEnum(raw.slot, 'slot', PROVIDER_SLOTS);
      if (!slot.ok) return slot;
      let apiKeyAction: ApiKeyAction | undefined;
      if (raw.apiKeyAction !== undefined) {
        const actionRes = validateApiKeyAction(raw.apiKeyAction, 'apiKeyAction');
        if (!actionRes.ok) return actionRes;
        apiKeyAction = actionRes.value;
      }
      return ok({
        type,
        provider: provider.value,
        ...(slot.value !== undefined ? { slot: slot.value } : {}),
        ...(apiKeyAction !== undefined ? { apiKeyAction } : {}),
      });
    }

    case 'TRANSLATE_BATCH': {
      const contextBefore = validateOptionalString(raw.contextBefore, 'contextBefore', {
        maxLen: MAX_CONTEXT_BEFORE_CHARS,
      });
      if (!contextBefore.ok) return contextBefore;
      const texts = validateBatchTexts(raw.texts, false);
      if (!texts.ok) return texts;
      const pageTitle = validateString(raw.pageTitle, 'pageTitle', {
        maxLen: MAX_PAGE_TITLE_CHARS,
      });
      if (!pageTitle.ok) return pageTitle;
      const pageUrl = validateOptionalString(raw.pageUrl, 'pageUrl', { maxLen: MAX_URL_CHARS });
      if (!pageUrl.ok) return pageUrl;
      const expectedPageUrl = validateOptionalString(raw.expectedPageUrl, 'expectedPageUrl', {
        maxLen: MAX_URL_CHARS,
      });
      if (!expectedPageUrl.ok) return expectedPageUrl;
      const bypassCache = validateOptionalBoolean(raw.bypassCache, 'bypassCache');
      if (!bypassCache.ok) return bypassCache;
      const translationStyle = validateOptionalEnum(
        raw.translationStyle,
        'translationStyle',
        TRANSLATION_STYLES,
      );
      if (!translationStyle.ok) return translationStyle;
      return ok({
        type: 'TRANSLATE_BATCH',
        texts: texts.value,
        pageTitle: pageTitle.value,
        ...(pageUrl.value !== undefined ? { pageUrl: pageUrl.value } : {}),
        ...(expectedPageUrl.value !== undefined ? { expectedPageUrl: expectedPageUrl.value } : {}),
        ...(contextBefore.value !== undefined ? { contextBefore: contextBefore.value } : {}),
        ...(bypassCache.value !== undefined ? { bypassCache: bypassCache.value } : {}),
        ...(translationStyle.value !== undefined
          ? { translationStyle: translationStyle.value }
          : {}),
      });
    }

    case 'OPEN_STUDY_TAB': {
      const hash = validateOptionalEnum(raw.hash, 'hash', STUDY_HASHES);
      if (!hash.ok) return hash;
      return ok({
        type: 'OPEN_STUDY_TAB',
        ...(hash.value !== undefined ? { hash: hash.value } : {}),
      });
    }

    case 'GET_PAGE_TRANSLATION_STATE': {
      const pageUrl = validateString(raw.pageUrl, 'pageUrl', { maxLen: MAX_URL_CHARS });
      if (!pageUrl.ok) return pageUrl;
      const translationStyle = validateOptionalEnum(
        raw.translationStyle,
        'translationStyle',
        TRANSLATION_STYLES,
      );
      if (!translationStyle.ok) return translationStyle;
      const targetTabId = validateOptionalFiniteNumber(raw.targetTabId, 'targetTabId', {
        integer: true,
        min: 0,
      });
      if (!targetTabId.ok) return targetTabId;
      return ok({
        type: 'GET_PAGE_TRANSLATION_STATE',
        pageUrl: pageUrl.value,
        ...(translationStyle.value !== undefined
          ? { translationStyle: translationStyle.value }
          : {}),
        ...(targetTabId.value !== undefined ? { targetTabId: targetTabId.value } : {}),
      });
    }

    case 'SAVE_PAGE_TRANSLATION_STATE': {
      const pageUrl = validateString(raw.pageUrl, 'pageUrl', { maxLen: MAX_URL_CHARS });
      if (!pageUrl.ok) return pageUrl;
      const expectedPageUrl = validateOptionalString(raw.expectedPageUrl, 'expectedPageUrl', {
        maxLen: MAX_URL_CHARS,
      });
      if (!expectedPageUrl.ok) return expectedPageUrl;
      const pageTitle = validateString(raw.pageTitle, 'pageTitle', {
        maxLen: MAX_PAGE_TITLE_CHARS,
      });
      if (!pageTitle.ok) return pageTitle;
      const mode = validateEnum(raw.mode, 'mode', PAGE_TRANSLATION_MODES);
      if (!mode.ok) return mode;
      const translationStyle = validateOptionalEnum(
        raw.translationStyle,
        'translationStyle',
        TRANSLATION_STYLES,
      );
      if (!translationStyle.ok) return translationStyle;
      const expectedProviderFingerprint = validateOptionalString(
        raw.expectedProviderFingerprint,
        'expectedProviderFingerprint',
        { maxLen: MAX_FINGERPRINT_CHARS },
      );
      if (!expectedProviderFingerprint.ok) return expectedProviderFingerprint;
      const expectedProfileGeneration = validateOptionalFiniteNumber(
        raw.expectedProfileGeneration,
        'expectedProfileGeneration',
        { integer: true, min: 0 },
      );
      if (!expectedProfileGeneration.ok) return expectedProfileGeneration;
      const targetTabId = validateOptionalFiniteNumber(raw.targetTabId, 'targetTabId', {
        integer: true,
        min: 0,
      });
      if (!targetTabId.ok) return targetTabId;
      return ok({
        type: 'SAVE_PAGE_TRANSLATION_STATE',
        pageUrl: pageUrl.value,
        ...(expectedPageUrl.value !== undefined ? { expectedPageUrl: expectedPageUrl.value } : {}),
        pageTitle: pageTitle.value,
        mode: mode.value,
        ...(translationStyle.value !== undefined
          ? { translationStyle: translationStyle.value }
          : {}),
        ...(expectedProviderFingerprint.value !== undefined
          ? { expectedProviderFingerprint: expectedProviderFingerprint.value }
          : {}),
        ...(expectedProfileGeneration.value !== undefined
          ? { expectedProfileGeneration: expectedProfileGeneration.value }
          : {}),
        ...(targetTabId.value !== undefined ? { targetTabId: targetTabId.value } : {}),
      });
    }

    case 'CLEAR_PAGE_TRANSLATION_CACHE': {
      const pageUrl = validateString(raw.pageUrl, 'pageUrl', { maxLen: MAX_URL_CHARS });
      if (!pageUrl.ok) return pageUrl;
      const expectedPageUrl = validateOptionalString(raw.expectedPageUrl, 'expectedPageUrl', {
        maxLen: MAX_URL_CHARS,
      });
      if (!expectedPageUrl.ok) return expectedPageUrl;
      const translationStyle = validateOptionalEnum(
        raw.translationStyle,
        'translationStyle',
        TRANSLATION_STYLES,
      );
      if (!translationStyle.ok) return translationStyle;
      const expectedProviderFingerprint = validateOptionalString(
        raw.expectedProviderFingerprint,
        'expectedProviderFingerprint',
        { maxLen: MAX_FINGERPRINT_CHARS },
      );
      if (!expectedProviderFingerprint.ok) return expectedProviderFingerprint;
      const expectedProfileGeneration = validateOptionalFiniteNumber(
        raw.expectedProfileGeneration,
        'expectedProfileGeneration',
        { integer: true, min: 0 },
      );
      if (!expectedProfileGeneration.ok) return expectedProfileGeneration;
      const targetTabId = validateOptionalFiniteNumber(raw.targetTabId, 'targetTabId', {
        integer: true,
        min: 0,
      });
      if (!targetTabId.ok) return targetTabId;
      return ok({
        type: 'CLEAR_PAGE_TRANSLATION_CACHE',
        pageUrl: pageUrl.value,
        ...(expectedPageUrl.value !== undefined ? { expectedPageUrl: expectedPageUrl.value } : {}),
        ...(translationStyle.value !== undefined
          ? { translationStyle: translationStyle.value }
          : {}),
        ...(expectedProviderFingerprint.value !== undefined
          ? { expectedProviderFingerprint: expectedProviderFingerprint.value }
          : {}),
        ...(expectedProfileGeneration.value !== undefined
          ? { expectedProfileGeneration: expectedProfileGeneration.value }
          : {}),
        ...(targetTabId.value !== undefined ? { targetTabId: targetTabId.value } : {}),
      });
    }

    case 'GET_PAGE_USAGE': {
      const pageUrl = validateString(raw.pageUrl, 'pageUrl', { maxLen: MAX_URL_CHARS });
      if (!pageUrl.ok) return pageUrl;
      const targetTabId = validateOptionalFiniteNumber(raw.targetTabId, 'targetTabId', {
        integer: true,
        min: 0,
      });
      if (!targetTabId.ok) return targetTabId;
      return ok({
        type: 'GET_PAGE_USAGE',
        pageUrl: pageUrl.value,
        ...(targetTabId.value !== undefined ? { targetTabId: targetTabId.value } : {}),
      });
    }

    case 'GET_USAGE_SUMMARY': {
      const limit = validateOptionalFiniteNumber(raw.limit, 'limit', {
        integer: true,
        min: 1,
        max: MAX_USAGE_SUMMARY_LIMIT,
      });
      if (!limit.ok) return limit;
      return ok({
        type: 'GET_USAGE_SUMMARY',
        ...(limit.value !== undefined ? { limit: limit.value } : {}),
      });
    }

    case 'GET_BUDGET_STATUS': {
      const pageUrl = validateOptionalString(raw.pageUrl, 'pageUrl', { maxLen: MAX_URL_CHARS });
      if (!pageUrl.ok) return pageUrl;
      const targetTabId = validateOptionalFiniteNumber(raw.targetTabId, 'targetTabId', {
        integer: true,
        min: 0,
      });
      if (!targetTabId.ok) return targetTabId;
      return ok({
        type: 'GET_BUDGET_STATUS',
        ...(pageUrl.value !== undefined ? { pageUrl: pageUrl.value } : {}),
        ...(targetTabId.value !== undefined ? { targetTabId: targetTabId.value } : {}),
      });
    }

    case 'RESET_BUDGET_COUNTER': {
      const scope = validateOptionalEnum(raw.scope, 'scope', RESET_BUDGET_SCOPES);
      if (!scope.ok) return scope;
      const pageUrl = validateOptionalString(raw.pageUrl, 'pageUrl', { maxLen: MAX_URL_CHARS });
      if (!pageUrl.ok) return pageUrl;
      return ok({
        type: 'RESET_BUDGET_COUNTER',
        ...(scope.value !== undefined ? { scope: scope.value } : {}),
        ...(pageUrl.value !== undefined ? { pageUrl: pageUrl.value } : {}),
      });
    }

    case 'SET_DOCK_DOMAIN_HIDDEN': {
      const domain = validateString(raw.domain, 'domain', { maxLen: MAX_DOMAIN_CHARS });
      if (!domain.ok) return domain;
      const hidden = validateBoolean(raw.hidden, 'hidden');
      if (!hidden.ok) return hidden;
      const targetTabId = validateOptionalFiniteNumber(raw.targetTabId, 'targetTabId', {
        integer: true,
        min: 0,
      });
      if (!targetTabId.ok) return targetTabId;
      return ok({
        type: 'SET_DOCK_DOMAIN_HIDDEN',
        domain: domain.value,
        hidden: hidden.value,
        ...(targetTabId.value !== undefined ? { targetTabId: targetTabId.value } : {}),
      });
    }

    case 'SET_FLOATING_DOCK_TOP_RATIO': {
      const ratio = validateFiniteNumber(raw.ratio, 'ratio');
      if (!ratio.ok) return ratio;
      return ok({ type: 'SET_FLOATING_DOCK_TOP_RATIO', ratio: ratio.value });
    }

    case 'SET_SHOW_FLOATING_DOCK': {
      const show = validateBoolean(raw.show, 'show');
      if (!show.ok) return show;
      return ok({ type: 'SET_SHOW_FLOATING_DOCK', show: show.value });
    }

    case 'SET_TRANSLATION_STYLE': {
      const style = validateEnum(raw.style, 'style', TRANSLATION_STYLES);
      if (!style.ok) return style;
      return ok({ type: 'SET_TRANSLATION_STYLE', style: style.value });
    }

    case 'SET_HIGHLIGHT_KEY_POINTS': {
      const enabled = validateBoolean(raw.enabled, 'enabled');
      if (!enabled.ok) return enabled;
      return ok({ type: 'SET_HIGHLIGHT_KEY_POINTS', enabled: enabled.value });
    }

    case 'SET_PREFERRED_TRANSLATION_MODE': {
      const mode = validateEnum(raw.mode, 'mode', PREFERRED_MODES);
      if (!mode.ok) return mode;
      return ok({ type: 'SET_PREFERRED_TRANSLATION_MODE', mode: mode.value });
    }

    case 'SET_SCOPED_PREFERENCE': {
      const scope = validateEnum(raw.scope, 'scope', PREFERENCE_SCOPES);
      if (!scope.ok) return scope;
      const scopeKey = validateOptionalString(raw.scopeKey, 'scopeKey', {
        maxLen: MAX_SCOPED_PREF_KEY_CHARS,
      });
      if (!scopeKey.ok) return scopeKey;
      const translationStyle = validateOptionalEnum(
        raw.translationStyle,
        'translationStyle',
        TRANSLATION_STYLES,
      );
      if (!translationStyle.ok) return translationStyle;
      const preferredTranslationMode = validateOptionalEnum(
        raw.preferredTranslationMode,
        'preferredTranslationMode',
        PREFERRED_MODES,
      );
      if (!preferredTranslationMode.ok) return preferredTranslationMode;
      const clear = validateOptionalBoolean(raw.clear, 'clear');
      if (!clear.ok) return clear;
      return ok({
        type: 'SET_SCOPED_PREFERENCE',
        scope: scope.value,
        ...(scopeKey.value !== undefined ? { scopeKey: scopeKey.value } : {}),
        ...(translationStyle.value !== undefined
          ? { translationStyle: translationStyle.value }
          : {}),
        ...(preferredTranslationMode.value !== undefined
          ? { preferredTranslationMode: preferredTranslationMode.value }
          : {}),
        ...(clear.value !== undefined ? { clear: clear.value } : {}),
      });
    }

    case 'SET_SITE_AUTO_ATTACH': {
      const allSites = validateOptionalBoolean(raw.allSites, 'allSites');
      if (!allSites.ok) return allSites;
      const origin = validateOptionalString(raw.origin, 'origin', {
        maxLen: MAX_URL_CHARS,
        nonEmpty: true,
      });
      if (!origin.ok) return origin;
      const enabled = validateOptionalBoolean(raw.enabled, 'enabled');
      if (!enabled.ok) return enabled;
      if (
        allSites.value === undefined &&
        (origin.value === undefined || enabled.value === undefined)
      ) {
        return failInvalid('SET_SITE_AUTO_ATTACH 必须指定 allSites 或同时指定 origin 与 enabled。');
      }
      return ok({
        type: 'SET_SITE_AUTO_ATTACH',
        ...(allSites.value !== undefined ? { allSites: allSites.value } : {}),
        ...(origin.value !== undefined ? { origin: origin.value } : {}),
        ...(enabled.value !== undefined ? { enabled: enabled.value } : {}),
      });
    }

    case 'GET_PERMISSION_STATE': {
      const targetTabId = validateOptionalFiniteNumber(raw.targetTabId, 'targetTabId', {
        integer: true,
        min: 0,
      });
      if (!targetTabId.ok) return targetTabId;
      return ok({
        type: 'GET_PERMISSION_STATE',
        ...(targetTabId.value !== undefined ? { targetTabId: targetTabId.value } : {}),
      });
    }

    case 'LIST_GLOSSARY_ENTRIES': {
      const scope = validateOptionalEnum(raw.scope, 'scope', GLOSSARY_SCOPES);
      if (!scope.ok) return scope;
      const domain = validateOptionalEnum(raw.domain, 'domain', GLOSSARY_DOMAINS);
      if (!domain.ok) return domain;
      const pageUrl = validateOptionalString(raw.pageUrl, 'pageUrl', { maxLen: MAX_URL_CHARS });
      if (!pageUrl.ok) return pageUrl;
      return ok({
        type: 'LIST_GLOSSARY_ENTRIES',
        ...(scope.value !== undefined ? { scope: scope.value } : {}),
        ...(domain.value !== undefined ? { domain: domain.value } : {}),
        ...(pageUrl.value !== undefined ? { pageUrl: pageUrl.value } : {}),
      });
    }

    case 'UPSERT_GLOSSARY_ENTRY': {
      const input = validateUserGlossaryEntryInput(raw.input, 'input');
      if (!input.ok) return input;
      return ok({ type: 'UPSERT_GLOSSARY_ENTRY', input: input.value });
    }

    case 'DELETE_GLOSSARY_ENTRY': {
      const id = validateString(raw.id, 'id', {
        maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
        nonEmpty: true,
      });
      if (!id.ok) return id;
      return ok({ type: 'DELETE_GLOSSARY_ENTRY', id: id.value });
    }

    case 'GET_GLOSSARY_SNAPSHOT': {
      const pageUrl = validateOptionalString(raw.pageUrl, 'pageUrl', { maxLen: MAX_URL_CHARS });
      if (!pageUrl.ok) return pageUrl;
      return ok({
        type: 'GET_GLOSSARY_SNAPSHOT',
        ...(pageUrl.value !== undefined ? { pageUrl: pageUrl.value } : {}),
      });
    }

    case 'SYNC_INFERRED_REVISION': {
      const pageUrl = validateString(raw.pageUrl, 'pageUrl', {
        maxLen: MAX_URL_CHARS,
        nonEmpty: true,
      });
      if (!pageUrl.ok) return pageUrl;
      const navigationGeneration = validateFiniteNumber(
        raw.navigationGeneration,
        'navigationGeneration',
        { integer: true, min: 0 },
      );
      if (!navigationGeneration.ok) return navigationGeneration;
      const inferredRevision = validateFiniteNumber(raw.inferredRevision, 'inferredRevision', {
        integer: true,
        min: 0,
      });
      if (!inferredRevision.ok) return inferredRevision;
      return ok({
        type: 'SYNC_INFERRED_REVISION',
        pageUrl: pageUrl.value,
        navigationGeneration: navigationGeneration.value,
        inferredRevision: inferredRevision.value,
      });
    }

    case 'LIST_PAGE_REVISIONS': {
      const pageUrl = validateString(raw.pageUrl, 'pageUrl', { maxLen: MAX_URL_CHARS });
      if (!pageUrl.ok) return pageUrl;
      const style = validateOptionalEnum(raw.style, 'style', TRANSLATION_STYLES);
      if (!style.ok) return style;
      const targetTabId = validateOptionalFiniteNumber(raw.targetTabId, 'targetTabId', {
        integer: true,
        min: 0,
      });
      if (!targetTabId.ok) return targetTabId;
      return ok({
        type: 'LIST_PAGE_REVISIONS',
        pageUrl: pageUrl.value,
        ...(style.value !== undefined ? { style: style.value } : {}),
        ...(targetTabId.value !== undefined ? { targetTabId: targetTabId.value } : {}),
      });
    }

    case 'UPSERT_TRANSLATION_REVISION': {
      const input = validateTranslationRevisionInput(raw.input, 'input');
      if (!input.ok) return input;
      return ok({ type: 'UPSERT_TRANSLATION_REVISION', input: input.value });
    }

    case 'REBIND_TRANSLATION_REVISION': {
      const input = validateRebindTranslationRevisionInput(raw.input, 'input');
      if (!input.ok) return input;
      return ok({ type: 'REBIND_TRANSLATION_REVISION', input: input.value });
    }

    case 'DELETE_TRANSLATION_REVISION': {
      const id = validateString(raw.id, 'id', {
        maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
        nonEmpty: true,
      });
      if (!id.ok) return id;
      return ok({ type: 'DELETE_TRANSLATION_REVISION', id: id.value });
    }

    case 'CREATE_ERROR_REPORT': {
      const input = validateTranslationErrorReportInput(raw.input, 'input');
      if (!input.ok) return input;
      return ok({ type: 'CREATE_ERROR_REPORT', input: input.value });
    }

    case 'LIST_ERROR_REPORTS': {
      const pageUrl = validateOptionalString(raw.pageUrl, 'pageUrl', { maxLen: MAX_URL_CHARS });
      if (!pageUrl.ok) return pageUrl;
      const category = validateOptionalEnum(
        raw.category,
        'category',
        TRANSLATION_ERROR_CATEGORIES,
      );
      if (!category.ok) return category;
      const limit = validateOptionalFiniteNumber(raw.limit, 'limit', {
        integer: true,
        min: 1,
        max: MAX_USAGE_SUMMARY_LIMIT,
      });
      if (!limit.ok) return limit;
      return ok({
        type: 'LIST_ERROR_REPORTS',
        ...(pageUrl.value !== undefined ? { pageUrl: pageUrl.value } : {}),
        ...(category.value !== undefined ? { category: category.value } : {}),
        ...(limit.value !== undefined ? { limit: limit.value } : {}),
      });
    }

    case 'DELETE_ERROR_REPORT': {
      const id = validateString(raw.id, 'id', {
        maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
        nonEmpty: true,
      });
      if (!id.ok) return id;
      return ok({ type: 'DELETE_ERROR_REPORT', id: id.value });
    }

    case 'EXPORT_ERROR_REPORTS': {
      const sanitized = validateOptionalBoolean(raw.sanitized, 'sanitized');
      if (!sanitized.ok) return sanitized;
      return ok({
        type: 'EXPORT_ERROR_REPORTS',
        ...(sanitized.value !== undefined ? { sanitized: sanitized.value } : {}),
      });
    }

    default:
      return failInvalid(`未知的运行时请求类型：${type}`);
  }
}

export function validateStreamRequest(raw: unknown): ValidationResult<StreamRequest> {
  if (!isPlainObject(raw)) {
    return failInvalid('流式请求必须是普通对象。');
  }
  const treeCheck = checkTreeSafety(raw);
  if (!treeCheck.ok) return treeCheck;

  const kind = raw.kind;
  if (typeof kind !== 'string' || !kind) {
    return failInvalid('流式请求缺少有效的 kind 字段。');
  }

  switch (kind) {
    case 'WORD_LOOKUP': {
      const word = validateString(raw.word, 'word', {
        maxLen: MAX_WORD_CHARS,
        nonEmpty: true,
      });
      if (!word.ok) return word;
      const sentence = validateString(raw.sentence, 'sentence', {
        maxLen: MAX_SENTENCE_CHARS,
      });
      if (!sentence.ok) return sentence;
      const paragraph = validateString(raw.paragraph, 'paragraph', {
        maxLen: MAX_PARAGRAPH_CHARS,
      });
      if (!paragraph.ok) return paragraph;
      const sourceUrl = validateString(raw.sourceUrl, 'sourceUrl', { maxLen: MAX_URL_CHARS });
      if (!sourceUrl.ok) return sourceUrl;
      const sourceTitle = validateString(raw.sourceTitle, 'sourceTitle', {
        maxLen: MAX_PAGE_TITLE_CHARS,
      });
      if (!sourceTitle.ok) return sourceTitle;
      const autoSave = validateOptionalBoolean(raw.autoSave, 'autoSave');
      if (!autoSave.ok) return autoSave;
      const selectionKind = validateOptionalEnum(
        raw.selectionKind,
        'selectionKind',
        SELECTION_KINDS,
      );
      if (!selectionKind.ok) return selectionKind;
      const forceDeepExplain = validateOptionalBoolean(raw.forceDeepExplain, 'forceDeepExplain');
      if (!forceDeepExplain.ok) return forceDeepExplain;
      return ok({
        kind: 'WORD_LOOKUP',
        word: word.value,
        sentence: sentence.value,
        paragraph: paragraph.value,
        sourceUrl: sourceUrl.value,
        sourceTitle: sourceTitle.value,
        ...(autoSave.value !== undefined ? { autoSave: autoSave.value } : {}),
        ...(selectionKind.value !== undefined ? { selectionKind: selectionKind.value } : {}),
        ...(forceDeepExplain.value !== undefined
          ? { forceDeepExplain: forceDeepExplain.value }
          : {}),
      });
    }

    case 'SENTENCE_DISSECT': {
      const sentence = validateString(raw.sentence, 'sentence', {
        maxLen: MAX_SENTENCE_CHARS,
        nonEmpty: true,
      });
      if (!sentence.ok) return sentence;
      const paragraph = validateString(raw.paragraph, 'paragraph', {
        maxLen: MAX_PARAGRAPH_CHARS,
      });
      if (!paragraph.ok) return paragraph;
      const sourceUrl = validateString(raw.sourceUrl, 'sourceUrl', { maxLen: MAX_URL_CHARS });
      if (!sourceUrl.ok) return sourceUrl;
      const sourceTitle = validateString(raw.sourceTitle, 'sourceTitle', {
        maxLen: MAX_PAGE_TITLE_CHARS,
      });
      if (!sourceTitle.ok) return sourceTitle;
      const autoSave = validateOptionalBoolean(raw.autoSave, 'autoSave');
      if (!autoSave.ok) return autoSave;
      const selectionKind = validateOptionalEnum(
        raw.selectionKind,
        'selectionKind',
        SELECTION_KINDS,
      );
      if (!selectionKind.ok) return selectionKind;
      const forceDeepExplain = validateOptionalBoolean(raw.forceDeepExplain, 'forceDeepExplain');
      if (!forceDeepExplain.ok) return forceDeepExplain;
      return ok({
        kind: 'SENTENCE_DISSECT',
        sentence: sentence.value,
        paragraph: paragraph.value,
        sourceUrl: sourceUrl.value,
        sourceTitle: sourceTitle.value,
        ...(autoSave.value !== undefined ? { autoSave: autoSave.value } : {}),
        ...(selectionKind.value !== undefined ? { selectionKind: selectionKind.value } : {}),
        ...(forceDeepExplain.value !== undefined
          ? { forceDeepExplain: forceDeepExplain.value }
          : {}),
      });
    }

    case 'FOLLOW_UP': {
      const mode = validateEnum(raw.mode, 'mode', FOLLOWUP_MODES);
      if (!mode.ok) return mode;
      const targetText = validateString(raw.targetText, 'targetText', {
        maxLen: MAX_SENTENCE_CHARS,
      });
      if (!targetText.ok) return targetText;
      const paragraph = validateString(raw.paragraph, 'paragraph', {
        maxLen: MAX_PARAGRAPH_CHARS,
      });
      if (!paragraph.ok) return paragraph;
      const sourceTitle = validateString(raw.sourceTitle, 'sourceTitle', {
        maxLen: MAX_PAGE_TITLE_CHARS,
      });
      if (!sourceTitle.ok) return sourceTitle;
      const sourceUrl = validateOptionalString(raw.sourceUrl, 'sourceUrl', {
        maxLen: MAX_URL_CHARS,
      });
      if (!sourceUrl.ok) return sourceUrl;
      const expectedPageUrl = validateOptionalString(raw.expectedPageUrl, 'expectedPageUrl', {
        maxLen: MAX_URL_CHARS,
      });
      if (!expectedPageUrl.ok) return expectedPageUrl;
      const articleNavigationGeneration = validateOptionalFiniteNumber(
        raw.articleNavigationGeneration,
        'articleNavigationGeneration',
        { integer: true, min: 0 },
      );
      if (!articleNavigationGeneration.ok) return articleNavigationGeneration;
      let excerptManifest: ArticleExcerptManifestItem[] | undefined;
      if (raw.excerptManifest !== undefined) {
        const manifestRes = validateExcerptManifest(raw.excerptManifest, 'excerptManifest');
        if (!manifestRes.ok) return manifestRes;
        excerptManifest = manifestRes.value;
      }
      let outlineHeadings: string[] | undefined;
      if (raw.outlineHeadings !== undefined) {
        const outlineRes = validateStringArray(raw.outlineHeadings, 'outlineHeadings', {
          maxItems: MAX_FOLLOWUP_OUTLINE_HEADINGS,
          maxItemLen: MAX_FOLLOWUP_OUTLINE_HEADING_CHARS,
        });
        if (!outlineRes.ok) return outlineRes;
        outlineHeadings = outlineRes.value;
      }
      const selectionKind = validateOptionalEnum(
        raw.selectionKind,
        'selectionKind',
        SELECTION_KINDS,
      );
      if (!selectionKind.ok) return selectionKind;
      const history = validateFollowUpMessages(raw.history, 'history', {
        maxTurns: MAX_FOLLOWUP_HISTORY_TURNS,
        maxTurnChars: MAX_FOLLOWUP_TURN_CHARS,
      });
      if (!history.ok) return history;
      const question = validateString(raw.question, 'question', {
        maxLen: MAX_QUESTION_CHARS,
        nonEmpty: true,
      });
      if (!question.ok) return question;
      const savedWordId = validateOptionalString(raw.savedWordId, 'savedWordId', {
        maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
      });
      if (!savedWordId.ok) return savedWordId;
      const savedSenseId = validateOptionalString(raw.savedSenseId, 'savedSenseId', {
        maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
      });
      if (!savedSenseId.ok) return savedSenseId;
      const savedSentenceId = validateOptionalString(raw.savedSentenceId, 'savedSentenceId', {
        maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
      });
      if (!savedSentenceId.ok) return savedSentenceId;
      const followUpWriteToken = validateOptionalString(
        raw.followUpWriteToken,
        'followUpWriteToken',
        { maxLen: MAX_TOKEN_CHARS },
      );
      if (!followUpWriteToken.ok) return followUpWriteToken;

      return ok({
        kind: 'FOLLOW_UP',
        mode: mode.value,
        targetText: targetText.value,
        paragraph: paragraph.value,
        sourceTitle: sourceTitle.value,
        ...(sourceUrl.value !== undefined ? { sourceUrl: sourceUrl.value } : {}),
        ...(expectedPageUrl.value !== undefined ? { expectedPageUrl: expectedPageUrl.value } : {}),
        ...(articleNavigationGeneration.value !== undefined
          ? { articleNavigationGeneration: articleNavigationGeneration.value }
          : {}),
        ...(excerptManifest !== undefined ? { excerptManifest } : {}),
        ...(outlineHeadings !== undefined ? { outlineHeadings } : {}),
        ...(selectionKind.value !== undefined ? { selectionKind: selectionKind.value } : {}),
        history: history.value,
        question: question.value,
        ...(savedWordId.value !== undefined ? { savedWordId: savedWordId.value } : {}),
        ...(savedSenseId.value !== undefined ? { savedSenseId: savedSenseId.value } : {}),
        ...(savedSentenceId.value !== undefined ? { savedSentenceId: savedSentenceId.value } : {}),
        ...(followUpWriteToken.value !== undefined
          ? { followUpWriteToken: followUpWriteToken.value }
          : {}),
      });
    }

    case 'GENERATE_PUZZLE': {
      const sentenceRes = validateStudySentenceForStream(raw.sentence, 'sentence');
      if (!sentenceRes.ok) return sentenceRes;
      const puzzleType = validateEnum(raw.puzzleType, 'puzzleType', PUZZLE_TYPES);
      if (!puzzleType.ok) return puzzleType;
      return ok({
        kind: 'GENERATE_PUZZLE',
        sentence: sentenceRes.value,
        puzzleType: puzzleType.value,
      });
    }

    case 'IMITATION_FEEDBACK': {
      const sentenceRes = validateStudySentenceForStream(raw.sentence, 'sentence');
      if (!sentenceRes.ok) return sentenceRes;
      const userImitation = validateString(raw.userImitation, 'userImitation', {
        maxLen: MAX_USER_IMITATION_CHARS,
        nonEmpty: true,
      });
      if (!userImitation.ok) return userImitation;
      return ok({
        kind: 'IMITATION_FEEDBACK',
        sentence: sentenceRes.value,
        userImitation: userImitation.value,
      });
    }

    case 'TRANSLATE_BATCH': {
      // Check contextBefore raw length before any downstream parsing
      const contextBefore = validateOptionalString(raw.contextBefore, 'contextBefore', {
        maxLen: MAX_CONTEXT_BEFORE_CHARS,
      });
      if (!contextBefore.ok) return contextBefore;

      const cacheOnly = validateOptionalBoolean(raw.cacheOnly, 'cacheOnly');
      if (!cacheOnly.ok) return cacheOnly;
      const bypassCache = validateOptionalBoolean(raw.bypassCache, 'bypassCache');
      if (!bypassCache.ok) return bypassCache;

      const texts = validateBatchTexts(raw.texts, cacheOnly.value === true);
      if (!texts.ok) return texts;

      let legacyTexts: Array<string | undefined> | undefined;
      if (raw.legacyTexts !== undefined) {
        if (!Array.isArray(raw.legacyTexts)) {
          return failInvalid('字段 legacyTexts 必须是数组。');
        }
        if (raw.legacyTexts.length > MAX_BATCH_TEXTS) {
          return failTooLarge(`字段 legacyTexts 项数超过上限（${MAX_BATCH_TEXTS}）。`);
        }
        legacyTexts = [];
        for (let i = 0; i < raw.legacyTexts.length; i += 1) {
          const item = raw.legacyTexts[i];
          if (item === undefined) {
            legacyTexts.push(undefined);
            continue;
          }
          const strRes = validateString(item, `legacyTexts[${i}]`, {
            maxLen: MAX_CACHE_LOOKUP_ITEM_CHARS,
          });
          if (!strRes.ok) return strRes;
          legacyTexts.push(strRes.value);
        }
      }

      const pageTitle = validateString(raw.pageTitle, 'pageTitle', {
        maxLen: MAX_PAGE_TITLE_CHARS,
      });
      if (!pageTitle.ok) return pageTitle;

      const pageUrl = validateOptionalString(raw.pageUrl, 'pageUrl', { maxLen: MAX_URL_CHARS });
      if (!pageUrl.ok) return pageUrl;

      const expectedPageUrl = validateOptionalString(raw.expectedPageUrl, 'expectedPageUrl', {
        maxLen: MAX_URL_CHARS,
      });
      if (!expectedPageUrl.ok) return expectedPageUrl;

      const translationStyle = validateOptionalEnum(
        raw.translationStyle,
        'translationStyle',
        TRANSLATION_STYLES,
      );
      if (!translationStyle.ok) return translationStyle;

      const expectedProviderFingerprint = validateOptionalString(
        raw.expectedProviderFingerprint,
        'expectedProviderFingerprint',
        { maxLen: MAX_FINGERPRINT_CHARS },
      );
      if (!expectedProviderFingerprint.ok) return expectedProviderFingerprint;

      const expectedProfileGeneration = validateOptionalFiniteNumber(
        raw.expectedProfileGeneration,
        'expectedProfileGeneration',
        { integer: true, min: 0 },
      );
      if (!expectedProfileGeneration.ok) return expectedProfileGeneration;

      const glossaryRevision = validateOptionalFiniteNumber(
        raw.glossaryRevision,
        'glossaryRevision',
        { integer: true, min: 0 },
      );
      if (!glossaryRevision.ok) return glossaryRevision;

      let inferredTermSnapshot: InferredTermSnapshot | undefined;
      if (raw.inferredTermSnapshot !== undefined) {
        const snapRes = validateInferredTermSnapshot(
          raw.inferredTermSnapshot,
          'inferredTermSnapshot',
        );
        if (!snapRes.ok) return snapRes;
        inferredTermSnapshot = snapRes.value;
      }

      const articleDomain = validateOptionalEnum(
        raw.articleDomain,
        'articleDomain',
        GLOSSARY_DOMAINS,
      );
      if (!articleDomain.ok) return articleDomain;

      const navigationGeneration = validateOptionalFiniteNumber(
        raw.navigationGeneration,
        'navigationGeneration',
        { integer: true, min: 0 },
      );
      if (!navigationGeneration.ok) return navigationGeneration;

      return ok({
        kind: 'TRANSLATE_BATCH',
        texts: texts.value,
        ...(legacyTexts !== undefined ? { legacyTexts } : {}),
        pageTitle: pageTitle.value,
        ...(pageUrl.value !== undefined ? { pageUrl: pageUrl.value } : {}),
        ...(contextBefore.value !== undefined ? { contextBefore: contextBefore.value } : {}),
        ...(expectedPageUrl.value !== undefined ? { expectedPageUrl: expectedPageUrl.value } : {}),
        ...(cacheOnly.value !== undefined ? { cacheOnly: cacheOnly.value } : {}),
        ...(bypassCache.value !== undefined ? { bypassCache: bypassCache.value } : {}),
        ...(translationStyle.value !== undefined
          ? { translationStyle: translationStyle.value }
          : {}),
        ...(expectedProviderFingerprint.value !== undefined
          ? { expectedProviderFingerprint: expectedProviderFingerprint.value }
          : {}),
        ...(expectedProfileGeneration.value !== undefined
          ? { expectedProfileGeneration: expectedProfileGeneration.value }
          : {}),
        ...(glossaryRevision.value !== undefined ? { glossaryRevision: glossaryRevision.value } : {}),
        ...(inferredTermSnapshot !== undefined ? { inferredTermSnapshot } : {}),
        ...(articleDomain.value !== undefined ? { articleDomain: articleDomain.value } : {}),
        ...(navigationGeneration.value !== undefined
          ? { navigationGeneration: navigationGeneration.value }
          : {}),
      });
    }

    case 'SUMMARIZE_ARTICLE': {
      const pageTitle = validateString(raw.pageTitle, 'pageTitle', {
        maxLen: MAX_PAGE_TITLE_CHARS,
      });
      if (!pageTitle.ok) return pageTitle;
      const sourceUrl = validateOptionalString(raw.sourceUrl, 'sourceUrl', {
        maxLen: MAX_URL_CHARS,
      });
      if (!sourceUrl.ok) return sourceUrl;
      const expectedPageUrl = validateOptionalString(raw.expectedPageUrl, 'expectedPageUrl', {
        maxLen: MAX_URL_CHARS,
      });
      if (!expectedPageUrl.ok) return expectedPageUrl;
      const articleNavigationGeneration = validateOptionalFiniteNumber(
        raw.articleNavigationGeneration,
        'articleNavigationGeneration',
        { integer: true, min: 0 },
      );
      if (!articleNavigationGeneration.ok) return articleNavigationGeneration;
      const domain = validateOptionalEnum(raw.domain, 'domain', GLOSSARY_DOMAINS);
      if (!domain.ok) return domain;
      const outlineHeadings = validateStringArray(raw.outlineHeadings, 'outlineHeadings', {
        maxItems: MAX_ARTICLE_SUMMARY_OUTLINE_HEADINGS,
        maxItemLen: MAX_ARTICLE_SUMMARY_HEADING_CHARS,
      });
      if (!outlineHeadings.ok) return outlineHeadings;
      const excerpts = validateExcerptManifest(raw.excerpts, 'excerpts', {
        maxItems: MAX_ARTICLE_SUMMARY_EXCERPTS,
        maxTotalChars: MAX_ARTICLE_SUMMARY_CHARS,
        maxItemChars: 1200,
      });
      if (!excerpts.ok) return excerpts;
      const coveredBlockCount = validateFiniteNumber(raw.coveredBlockCount, 'coveredBlockCount', {
        integer: true,
        min: 0,
      });
      if (!coveredBlockCount.ok) return coveredBlockCount;
      const totalEligibleBlockCount = validateFiniteNumber(
        raw.totalEligibleBlockCount,
        'totalEligibleBlockCount',
        { integer: true, min: 0 },
      );
      if (!totalEligibleBlockCount.ok) return totalEligibleBlockCount;
      const coverageMode = validateEnum(raw.coverageMode, 'coverageMode', SUMMARY_COVERAGE_MODES);
      if (!coverageMode.ok) return coverageMode;

      return ok({
        kind: 'SUMMARIZE_ARTICLE',
        pageTitle: pageTitle.value,
        ...(sourceUrl.value !== undefined ? { sourceUrl: sourceUrl.value } : {}),
        ...(expectedPageUrl.value !== undefined ? { expectedPageUrl: expectedPageUrl.value } : {}),
        ...(articleNavigationGeneration.value !== undefined
          ? { articleNavigationGeneration: articleNavigationGeneration.value }
          : {}),
        ...(domain.value !== undefined ? { domain: domain.value } : {}),
        outlineHeadings: outlineHeadings.value,
        excerpts: excerpts.value,
        coveredBlockCount: coveredBlockCount.value,
        totalEligibleBlockCount: totalEligibleBlockCount.value,
        coverageMode: coverageMode.value,
      });
    }

    case 'QUICK_TRANSLATE': {
      const text = validateString(raw.text, 'text', {
        maxLen: MAX_QUICK_TEXT_CHARS,
        nonEmpty: true,
      });
      if (!text.ok) return text;
      const paragraph = validateString(raw.paragraph, 'paragraph', {
        maxLen: MAX_PARAGRAPH_CHARS,
      });
      if (!paragraph.ok) return paragraph;
      const sourceTitle = validateString(raw.sourceTitle, 'sourceTitle', {
        maxLen: MAX_PAGE_TITLE_CHARS,
      });
      if (!sourceTitle.ok) return sourceTitle;
      const sourceUrl = validateOptionalString(raw.sourceUrl, 'sourceUrl', {
        maxLen: MAX_URL_CHARS,
      });
      if (!sourceUrl.ok) return sourceUrl;
      const translationStyle = validateOptionalEnum(
        raw.translationStyle,
        'translationStyle',
        TRANSLATION_STYLES,
      );
      if (!translationStyle.ok) return translationStyle;
      return ok({
        kind: 'QUICK_TRANSLATE',
        text: text.value,
        paragraph: paragraph.value,
        sourceTitle: sourceTitle.value,
        ...(sourceUrl.value !== undefined ? { sourceUrl: sourceUrl.value } : {}),
        ...(translationStyle.value !== undefined
          ? { translationStyle: translationStyle.value }
          : {}),
      });
    }

    default:
      return failInvalid(`未知的流式请求类型：${kind}`);
  }
}

const FSRS_STATES: readonly FsrsState[] = ['new', 'learning', 'review', 'relearning'];

function validateFsrsCardState(
  raw: unknown,
  field: string,
): ValidationResult<FsrsCardState> {
  if (!isPlainObject(raw)) {
    return failInvalid(`字段 ${field} 必须是对象。`);
  }
  const stability = validateFiniteNumber(raw.stability, `${field}.stability`, { min: 0 });
  if (!stability.ok) return stability;
  const difficulty = validateFiniteNumber(raw.difficulty, `${field}.difficulty`, { min: 0, max: 10 });
  if (!difficulty.ok) return difficulty;
  const elapsedDays = validateFiniteNumber(raw.elapsedDays, `${field}.elapsedDays`, { min: 0 });
  if (!elapsedDays.ok) return elapsedDays;
  const scheduledDays = validateFiniteNumber(raw.scheduledDays, `${field}.scheduledDays`, { min: 0 });
  if (!scheduledDays.ok) return scheduledDays;
  const reps = validateFiniteNumber(raw.reps, `${field}.reps`, { integer: true, min: 0 });
  if (!reps.ok) return reps;
  const lapses = validateFiniteNumber(raw.lapses, `${field}.lapses`, { integer: true, min: 0 });
  if (!lapses.ok) return lapses;
  const state = validateEnum(raw.state, `${field}.state`, FSRS_STATES);
  if (!state.ok) return state;
  const lastReviewAt = validateNullableFiniteNumber(raw.lastReviewAt, `${field}.lastReviewAt`);
  if (!lastReviewAt.ok) return lastReviewAt;
  const dueAt = validateNullableFiniteNumber(raw.dueAt, `${field}.dueAt`);
  if (!dueAt.ok) return dueAt;

  return ok({
    stability: stability.value,
    difficulty: difficulty.value,
    elapsedDays: elapsedDays.value,
    scheduledDays: scheduledDays.value,
    reps: reps.value,
    lapses: lapses.value,
    state: state.value,
    lastReviewAt: lastReviewAt.value ?? null,
    dueAt: dueAt.value ?? null,
  });
}

function validateLearningSourceEntry(
  raw: unknown,
  field: string,
): ValidationResult<{ source: LearningSource; sanitizedUrlsCount: number }> {
  if (!isPlainObject(raw)) return failInvalid(`字段 ${field} 必须是对象。`);
  const id = validateString(raw.id, `${field}.id`, {
    maxLen: MAX_DERIVED_SOURCE_ID_CHARS,
    nonEmpty: true,
  });
  if (!id.ok) return id;
  const normalizedUrlRaw = validateString(raw.normalizedUrl, `${field}.normalizedUrl`, {
    maxLen: MAX_DERIVED_SOURCE_ID_CHARS,
  });
  if (!normalizedUrlRaw.ok) return normalizedUrlRaw;
  const { url: normalizedUrl, sanitized } = sanitizeSourceUrlWithCounter(normalizedUrlRaw.value);
  const title = validateString(raw.title, `${field}.title`, {});
  if (!title.ok) return title;
  const itemCount = validateFiniteNumber(raw.itemCount, `${field}.itemCount`, {
    integer: true,
    min: 0,
  });
  if (!itemCount.ok) return itemCount;
  const createdAt = validateFiniteNumber(raw.createdAt, `${field}.createdAt`);
  if (!createdAt.ok) return createdAt;
  const updatedAt = validateFiniteNumber(raw.updatedAt, `${field}.updatedAt`);
  if (!updatedAt.ok) return updatedAt;

  return ok({
    source: {
      id: id.value,
      normalizedUrl,
      title: title.value,
      itemCount: itemCount.value,
      createdAt: createdAt.value,
      updatedAt: updatedAt.value,
    },
    sanitizedUrlsCount: sanitized ? 1 : 0,
  });
}

function validateSentencePuzzle(
  raw: unknown,
  field: string,
  expectedType: PuzzleType,
  expectedSentenceId: string,
): ValidationResult<SentencePuzzle> {
  if (!isPlainObject(raw)) {
    return failInvalid(`字段 ${field} 必须是对象。`);
  }

  const puzzleId = validateString(raw.puzzleId, `${field}.puzzleId`, {
    maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
    nonEmpty: true,
  });
  if (!puzzleId.ok) return puzzleId;

  const sentenceId = validateString(raw.sentenceId, `${field}.sentenceId`, {
    maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
    nonEmpty: true,
  });
  if (!sentenceId.ok) return sentenceId;
  if (sentenceId.value !== expectedSentenceId) {
    return failInvalid(`字段 ${field}.sentenceId 与所属句子 id 不一致。`);
  }

  const type = validateEnum(raw.type, `${field}.type`, PUZZLE_TYPES);
  if (!type.ok) return type;
  if (type.value !== expectedType) {
    return failInvalid(`字段 ${field}.type 与缓存键 ${expectedType} 不一致。`);
  }

  const prompt = validateString(raw.prompt, `${field}.prompt`, {
    maxLen: MAX_PUZZLE_PROMPT_CHARS,
    nonEmpty: true,
  });
  if (!prompt.ok) return prompt;

  const displaySentence = validateString(raw.displaySentence, `${field}.displaySentence`, {
    maxLen: MAX_PUZZLE_DISPLAY_SENTENCE_CHARS,
  });
  if (!displaySentence.ok) return displaySentence;

  if (!Array.isArray(raw.options)) {
    return failInvalid(`字段 ${field}.options 必须是数组。`);
  }
  if (raw.options.length < MIN_PUZZLE_OPTIONS) {
    return failInvalid(`字段 ${field}.options 至少需要 ${MIN_PUZZLE_OPTIONS} 个选项。`);
  }
  if (raw.options.length > MAX_PUZZLE_OPTIONS) {
    return failTooLarge(`字段 ${field}.options 项数超过上限（${MAX_PUZZLE_OPTIONS}）。`);
  }

  const options: PuzzleOption[] = [];
  const seenOptionIds = new Set<string>();
  for (let i = 0; i < raw.options.length; i += 1) {
    const rawOption = raw.options[i];
    const optField = `${field}.options[${i}]`;
    if (!isPlainObject(rawOption)) {
      return failInvalid(`字段 ${optField} 必须是对象。`);
    }
    const optId = validateString(rawOption.id, `${optField}.id`, {
      maxLen: MAX_PUZZLE_OPTION_ID_CHARS,
      nonEmpty: true,
    });
    if (!optId.ok) return optId;
    if (seenOptionIds.has(optId.value)) {
      return failInvalid(`字段 ${field}.options 包含重复的选项 id：${optId.value}`);
    }
    seenOptionIds.add(optId.value);

    const label = validateString(rawOption.label, `${optField}.label`, {
      maxLen: MAX_PUZZLE_OPTION_LABEL_CHARS,
      nonEmpty: true,
    });
    if (!label.ok) return label;

    const explanation = validateString(rawOption.explanation, `${optField}.explanation`, {
      maxLen: MAX_PUZZLE_OPTION_EXPLANATION_CHARS,
    });
    if (!explanation.ok) return explanation;

    options.push({
      id: optId.value,
      label: label.value,
      explanation: explanation.value,
    });
  }

  const correctOptionId = validateString(raw.correctOptionId, `${field}.correctOptionId`, {
    maxLen: MAX_PUZZLE_OPTION_ID_CHARS,
    nonEmpty: true,
  });
  if (!correctOptionId.ok) return correctOptionId;
  if (!seenOptionIds.has(correctOptionId.value)) {
    return failInvalid(`字段 ${field}.correctOptionId 必须匹配 options 中的某个选项 id。`);
  }

  if (!Array.isArray(raw.hints) || raw.hints.length !== 3) {
    return failInvalid(`字段 ${field}.hints 必须是包含 3 条线索的数组。`);
  }
  const h0 = validateString(raw.hints[0], `${field}.hints[0]`, {
    maxLen: MAX_PUZZLE_HINT_CHARS,
    nonEmpty: true,
  });
  if (!h0.ok) return h0;
  const h1 = validateString(raw.hints[1], `${field}.hints[1]`, {
    maxLen: MAX_PUZZLE_HINT_CHARS,
    nonEmpty: true,
  });
  if (!h1.ok) return h1;
  const h2 = validateString(raw.hints[2], `${field}.hints[2]`, {
    maxLen: MAX_PUZZLE_HINT_CHARS,
    nonEmpty: true,
  });
  if (!h2.ok) return h2;

  const walkthrough = validateString(raw.walkthrough, `${field}.walkthrough`, {
    maxLen: MAX_PUZZLE_WALKTHROUGH_CHARS,
    nonEmpty: true,
  });
  if (!walkthrough.ok) return walkthrough;

  return ok({
    puzzleId: puzzleId.value,
    sentenceId: sentenceId.value,
    type: type.value,
    prompt: prompt.value,
    displaySentence: displaySentence.value,
    options,
    correctOptionId: correctOptionId.value,
    hints: [h0.value, h1.value, h2.value],
    walkthrough: walkthrough.value,
  });
}

function validatePersistedPuzzle(
  raw: unknown,
  field: string,
  expectedType: PuzzleType,
  expectedSentenceId: string,
): ValidationResult<PersistedPuzzle> {
  if (!isPlainObject(raw)) {
    return failInvalid(`字段 ${field} 必须是对象。`);
  }
  const puzzle = validateSentencePuzzle(
    raw.puzzle,
    `${field}.puzzle`,
    expectedType,
    expectedSentenceId,
  );
  if (!puzzle.ok) return puzzle;

  const generatedAt = validateFiniteNumber(raw.generatedAt, `${field}.generatedAt`, { min: 0 });
  if (!generatedAt.ok) return generatedAt;

  const lastAttemptedAt = validateOptionalFiniteNumber(
    raw.lastAttemptedAt,
    `${field}.lastAttemptedAt`,
    { min: 0 },
  );
  if (!lastAttemptedAt.ok) return lastAttemptedAt;

  return ok({
    puzzle: puzzle.value,
    generatedAt: generatedAt.value,
    ...(lastAttemptedAt.value !== undefined ? { lastAttemptedAt: lastAttemptedAt.value } : {}),
  });
}

function validateCachedSentencePuzzles(
  raw: unknown,
  field: string,
  expectedSentenceId: string,
): ValidationResult<CachedSentencePuzzles> {
  if (!isPlainObject(raw)) {
    return failInvalid(`字段 ${field} 必须是对象。`);
  }
  const out: CachedSentencePuzzles = {};
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_KEYS.has(key) || !PUZZLE_TYPES.includes(key as PuzzleType)) {
      return failInvalid(`字段 ${field} 包含无效的谜题类型键名：${key}`);
    }
    const puzzleType = key as PuzzleType;
    const rawEntry = raw[key];
    if (rawEntry === undefined) continue;
    const entryRes = validatePersistedPuzzle(
      rawEntry,
      `${field}.${puzzleType}`,
      puzzleType,
      expectedSentenceId,
    );
    if (!entryRes.ok) return entryRes;
    out[puzzleType] = entryRes.value;
  }
  return ok(out);
}

function validateImitationRecords(
  raw: unknown,
  field: string,
): ValidationResult<ImitationRecord[]> {
  if (!Array.isArray(raw)) {
    return failInvalid(`字段 ${field} 必须是数组。`);
  }
  if (raw.length > MAX_PERSISTED_IMITATIONS_PER_SENTENCE) {
    return failTooLarge(
      `字段 ${field} 项数超过上限（${MAX_PERSISTED_IMITATIONS_PER_SENTENCE}）。`,
    );
  }
  const out: ImitationRecord[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const rawRec = raw[i];
    const recField = `${field}[${i}]`;
    if (!isPlainObject(rawRec)) {
      return failInvalid(`字段 ${recField} 必须是对象。`);
    }
    const id = validateString(rawRec.id, `${recField}.id`, {
      maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
      nonEmpty: true,
    });
    if (!id.ok) return id;
    let resolvedDraft: string;
    if (rawRec.draft !== undefined && rawRec.userDraft !== undefined) {
      const draftRes = validateString(rawRec.draft, `${recField}.draft`, {
        maxLen: MAX_MANUAL_SAVE_FOLLOWUP_TURN_CHARS,
        nonEmpty: true,
      });
      if (!draftRes.ok) return draftRes;
      const userDraftRes = validateString(rawRec.userDraft, `${recField}.userDraft`, {
        maxLen: MAX_MANUAL_SAVE_FOLLOWUP_TURN_CHARS,
        nonEmpty: true,
      });
      if (!userDraftRes.ok) return userDraftRes;
      if (draftRes.value !== userDraftRes.value) {
        return failInvalid(`字段 ${recField}.draft 与 ${recField}.userDraft 不一致。`);
      }
      resolvedDraft = draftRes.value;
    } else if (rawRec.draft === undefined && rawRec.userDraft !== undefined) {
      const userDraftRes = validateString(rawRec.userDraft, `${recField}.userDraft`, {
        maxLen: MAX_MANUAL_SAVE_FOLLOWUP_TURN_CHARS,
        nonEmpty: true,
      });
      if (!userDraftRes.ok) return userDraftRes;
      resolvedDraft = userDraftRes.value;
    } else {
      const draftRes = validateString(rawRec.draft, `${recField}.draft`, {
        maxLen: MAX_MANUAL_SAVE_FOLLOWUP_TURN_CHARS,
        nonEmpty: true,
      });
      if (!draftRes.ok) return draftRes;
      resolvedDraft = draftRes.value;
    }
    const feedback = validateString(rawRec.feedback, `${recField}.feedback`, {
      maxLen: MAX_MANUAL_SAVE_FOLLOWUP_TURN_CHARS,
      nonEmpty: true,
    });
    if (!feedback.ok) return feedback;
    const createdAt = validateFiniteNumber(rawRec.createdAt, `${recField}.createdAt`, { min: 0 });
    if (!createdAt.ok) return createdAt;

    out.push({
      id: id.value,
      draft: resolvedDraft,
      feedback: feedback.value,
      createdAt: createdAt.value,
    });
  }
  return ok(out);
}

function validateWordSenseLearningPayload(
  raw: unknown,
  field: string,
): ValidationResult<WordSenseLearningPayload> {
  if (!isPlainObject(raw) || raw.kind !== 'word_sense') {
    return failInvalid(`字段 ${field} 必须是 word_sense payload 对象。`);
  }
  const wordForm = validateString(raw.wordForm, `${field}.wordForm`, {});
  if (!wordForm.ok) return wordForm;
  const phonetic = validateOptionalString(raw.phonetic, `${field}.phonetic`, {});
  if (!phonetic.ok) return phonetic;
  const partOfSpeech = validateOptionalString(raw.partOfSpeech, `${field}.partOfSpeech`, {});
  if (!partOfSpeech.ok) return partOfSpeech;
  const contextMeaning = validateString(raw.contextMeaning, `${field}.contextMeaning`, {
    nonEmpty: true,
  });
  if (!contextMeaning.ok) return contextMeaning;
  const nuanceNote = validateString(raw.nuanceNote, `${field}.nuanceNote`, {});
  if (!nuanceNote.ok) return nuanceNote;
  const otherSenses = validateStringArray(raw.otherSenses, `${field}.otherSenses`, {});
  if (!otherSenses.ok) return otherSenses;
  const distractors = validateDistractors(raw.distractors, `${field}.distractors`, true);
  if (!distractors.ok) return distractors;
  const originalSentence = validateString(raw.originalSentence, `${field}.originalSentence`, {});
  if (!originalSentence.ok) return originalSentence;
  const surroundingParagraph = validateString(
    raw.surroundingParagraph,
    `${field}.surroundingParagraph`,
    {},
  );
  if (!surroundingParagraph.ok) return surroundingParagraph;
  const followUpHistory = validateFollowUpMessages(
    raw.followUpHistory,
    `${field}.followUpHistory`,
  );
  if (!followUpHistory.ok) return followUpHistory;
  const userNote = validateOptionalString(raw.userNote, `${field}.userNote`, {});
  if (!userNote.ok) return userNote;

  return ok({
    kind: 'word_sense',
    wordForm: wordForm.value,
    ...(phonetic.value !== undefined ? { phonetic: phonetic.value } : {}),
    ...(partOfSpeech.value !== undefined ? { partOfSpeech: partOfSpeech.value } : {}),
    contextMeaning: contextMeaning.value,
    nuanceNote: nuanceNote.value,
    otherSenses: otherSenses.value,
    distractors: distractors.value,
    originalSentence: originalSentence.value,
    surroundingParagraph: surroundingParagraph.value,
    followUpHistory: followUpHistory.value,
    ...(userNote.value !== undefined ? { userNote: userNote.value } : {}),
  });
}

function validateSentenceLearningPayload(
  raw: unknown,
  field: string,
): ValidationResult<SentenceLearningPayload> {
  if (!isPlainObject(raw) || raw.kind !== 'sentence') {
    return failInvalid(`字段 ${field} 必须是 sentence payload 对象。`);
  }
  const sentence = validateString(raw.sentence, `${field}.sentence`, { nonEmpty: true });
  if (!sentence.ok) return sentence;
  const translation = validateString(raw.translation, `${field}.translation`, {});
  if (!translation.ok) return translation;
  const surroundingParagraph = validateString(
    raw.surroundingParagraph,
    `${field}.surroundingParagraph`,
    {},
  );
  if (!surroundingParagraph.ok) return surroundingParagraph;
  const dissection = validateSentenceDissection(raw.dissection, `${field}.dissection`, true);
  if (!dissection.ok) return dissection;
  const extensions = validateSentenceExtensions(raw.extensions, `${field}.extensions`, true);
  if (!extensions.ok) return extensions;
  const followUpHistory = validateFollowUpMessages(
    raw.followUpHistory,
    `${field}.followUpHistory`,
  );
  if (!followUpHistory.ok) return followUpHistory;
  const userNote = validateOptionalString(raw.userNote, `${field}.userNote`, {});
  if (!userNote.ok) return userNote;

  return ok({
    kind: 'sentence',
    sentence: sentence.value,
    translation: translation.value,
    surroundingParagraph: surroundingParagraph.value,
    dissection: dissection.value,
    extensions: extensions.value,
    followUpHistory: followUpHistory.value,
    ...(userNote.value !== undefined ? { userNote: userNote.value } : {}),
  });
}

function validateConceptLearningPayload(
  raw: unknown,
  field: string,
): ValidationResult<ConceptLearningPayload> {
  if (!isPlainObject(raw) || raw.kind !== 'concept') {
    return failInvalid(`字段 ${field} 必须是 concept payload 对象。`);
  }
  const conceptName = validateString(raw.conceptName, `${field}.conceptName`, {
    maxLen: MAX_CONCEPT_NAME_CHARS * 2,
    nonEmpty: true,
  });
  if (!conceptName.ok) return conceptName;
  const normalizedNameRaw = validateString(raw.normalizedName, `${field}.normalizedName`, {
    maxLen: MAX_CONCEPT_NAME_CHARS * 2,
    nonEmpty: true,
  });
  if (!normalizedNameRaw.ok) return normalizedNameRaw;
  const normalizedName = normalizedNameRaw.value.trim().replace(/\s+/g, ' ').toLowerCase();
  if (!normalizedName) {
    return failInvalid(`字段 ${field}.normalizedName 不能为空。`);
  }
  const domain = validateEnum(raw.domain, `${field}.domain`, GLOSSARY_DOMAINS);
  if (!domain.ok) return domain;
  const definition = validateString(raw.definition, `${field}.definition`, {
    maxLen: MAX_CONCEPT_FIELD_CHARS * 3,
    nonEmpty: true,
  });
  if (!definition.ok) return definition;
  const plainExplanation = validateString(raw.plainExplanation, `${field}.plainExplanation`, {
    maxLen: MAX_CONCEPT_FIELD_CHARS * 3,
    nonEmpty: true,
  });
  if (!plainExplanation.ok) return plainExplanation;
  const practicalRole = validateString(raw.practicalRole, `${field}.practicalRole`, {
    maxLen: MAX_CONCEPT_FIELD_CHARS * 3,
    nonEmpty: true,
  });
  if (!practicalRole.ok) return practicalRole;
  const examples = validateStringArray(raw.examples, `${field}.examples`, {
    maxItems: MAX_EXAMPLES,
    maxItemLen: MAX_CONCEPT_EXAMPLE_CHARS * 3,
  });
  if (!examples.ok) return examples;
  const misconceptions = validateStringArray(raw.misconceptions, `${field}.misconceptions`, {
    maxItems: MAX_EXAMPLES,
    maxItemLen: MAX_CONCEPT_MISCONCEPTION_CHARS * 3,
  });
  if (!misconceptions.ok) return misconceptions;
  const relatedConcepts = validateStringArray(raw.relatedConcepts, `${field}.relatedConcepts`, {
    maxItems: MAX_OTHER_SENSES,
    maxItemLen: MAX_CONCEPT_RELATED_CHARS * 2,
  });
  if (!relatedConcepts.ok) return relatedConcepts;
  const surroundingParagraph = validateString(
    raw.surroundingParagraph,
    `${field}.surroundingParagraph`,
    { maxLen: MAX_PARAGRAPH_CHARS * 2 },
  );
  if (!surroundingParagraph.ok) return surroundingParagraph;
  const followUpHistory = validateFollowUpMessages(
    raw.followUpHistory,
    `${field}.followUpHistory`,
  );
  if (!followUpHistory.ok) return followUpHistory;
  const userNote = validateOptionalString(raw.userNote, `${field}.userNote`, {
    maxLen: MAX_USER_NOTE_CHARS,
  });
  if (!userNote.ok) return userNote;

  return ok({
    kind: 'concept',
    conceptName: conceptName.value,
    normalizedName,
    domain: domain.value,
    definition: definition.value,
    plainExplanation: plainExplanation.value,
    practicalRole: practicalRole.value,
    examples: examples.value,
    misconceptions: misconceptions.value,
    relatedConcepts: relatedConcepts.value,
    surroundingParagraph: surroundingParagraph.value,
    followUpHistory: followUpHistory.value,
    ...(userNote.value !== undefined ? { userNote: userNote.value } : {}),
  });
}

function validateUserGlossaryEntryForBackup(
  raw: unknown,
  field: string,
): ValidationResult<{ entry: UserGlossaryEntry; sanitizedUrlsCount: number }> {
  if (!isPlainObject(raw)) {
    return failInvalid(`字段 ${field} 必须是对象。`);
  }
  const id = validateString(raw.id, `${field}.id`, {
    maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
    nonEmpty: true,
  });
  if (!id.ok) return id;
  const sourceTerm = validateString(raw.sourceTerm, `${field}.sourceTerm`, {
    maxLen: MAX_GLOSSARY_TERM_CHARS,
    nonEmpty: true,
  });
  if (!sourceTerm.ok) return sourceTerm;
  const normalizedSourceTermRaw = validateString(
    raw.normalizedSourceTerm,
    `${field}.normalizedSourceTerm`,
    {
      maxLen: MAX_GLOSSARY_TERM_CHARS,
      nonEmpty: true,
    },
  );
  if (!normalizedSourceTermRaw.ok) return normalizedSourceTermRaw;
  const normalizedSourceTerm = normalizeGlossaryTerm(normalizedSourceTermRaw.value);
  if (!normalizedSourceTerm) {
    return failInvalid(`字段 ${field}.normalizedSourceTerm 规范化后不能为空。`);
  }
  const targetTranslation = validateString(raw.targetTranslation, `${field}.targetTranslation`, {
    maxLen: MAX_GLOSSARY_TRANSLATION_CHARS,
    nonEmpty: true,
  });
  if (!targetTranslation.ok) return targetTranslation;
  const alternatives = validateStringArray(raw.alternatives, `${field}.alternatives`, {
    maxItems: MAX_GLOSSARY_ALTERNATIVES,
    maxItemLen: MAX_GLOSSARY_TRANSLATION_CHARS,
  });
  if (!alternatives.ok) return alternatives;
  const domain = validateEnum(raw.domain, `${field}.domain`, GLOSSARY_DOMAINS);
  if (!domain.ok) return domain;
  const scope = validateEnum(raw.scope, `${field}.scope`, GLOSSARY_SCOPES);
  if (!scope.ok) return scope;
  const scopeKeyRaw = validateString(raw.scopeKey, `${field}.scopeKey`, {
    maxLen: scope.value === 'article' ? MAX_DERIVED_SOURCE_ID_CHARS : MAX_URL_CHARS,
  });
  if (!scopeKeyRaw.ok) return scopeKeyRaw;

  let scopeKey = '';
  let sanitizedUrlsCount = 0;
  if (scope.value === 'global') {
    if (scopeKeyRaw.value.trim() !== '') {
      return failInvalid(`字段 ${field}.scopeKey 在 global 作用域下必须为空字符串。`);
    }
  } else {
    const sanitizedScope = sanitizeSourceUrlWithCounter(scopeKeyRaw.value);
    scopeKey = sanitizedScope.url;
    if (sanitizedScope.sanitized) sanitizedUrlsCount = 1;
  }

  const source = validateEnum(raw.source, `${field}.source`, GLOSSARY_ENTRY_SOURCES);
  if (!source.ok) return source;
  const confirmed = validateBoolean(raw.confirmed, `${field}.confirmed`);
  if (!confirmed.ok) return confirmed;
  const notes = validateOptionalString(raw.notes, `${field}.notes`, {
    maxLen: MAX_GLOSSARY_NOTES_CHARS,
  });
  if (!notes.ok) return notes;
  const createdAt = validateFiniteNumber(raw.createdAt, `${field}.createdAt`);
  if (!createdAt.ok) return createdAt;
  const updatedAt = validateFiniteNumber(raw.updatedAt, `${field}.updatedAt`);
  if (!updatedAt.ok) return updatedAt;

  return ok({
    entry: {
      id: id.value,
      sourceTerm: sourceTerm.value,
      normalizedSourceTerm,
      targetTranslation: targetTranslation.value,
      alternatives: alternatives.value,
      domain: domain.value,
      scope: scope.value,
      scopeKey,
      source: source.value,
      confirmed: confirmed.value,
      ...(notes.value !== undefined ? { notes: notes.value } : {}),
      createdAt: createdAt.value,
      updatedAt: updatedAt.value,
    },
    sanitizedUrlsCount,
  });
}

function validateTranslationRevisionForBackup(
  raw: unknown,
  field: string,
): ValidationResult<{ revision: TranslationRevisionRecord; sanitizedUrlsCount: number }> {
  if (!isPlainObject(raw)) {
    return failInvalid(`字段 ${field} 必须是对象。`);
  }
  const id = validateString(raw.id, `${field}.id`, {
    maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
    nonEmpty: true,
  });
  if (!id.ok) return id;
  const pageUrlRaw = validateString(raw.pageUrl, `${field}.pageUrl`, {
    maxLen: MAX_DERIVED_SOURCE_ID_CHARS,
  });
  if (!pageUrlRaw.ok) return pageUrlRaw;
  const { url: pageUrl, sanitized } = sanitizeSourceUrlWithCounter(pageUrlRaw.value);
  const style = validateEnum(raw.style, `${field}.style`, TRANSLATION_STYLES);
  if (!style.ok) return style;
  const occurrenceKey = validateString(raw.occurrenceKey, `${field}.occurrenceKey`, {
    maxLen: MAX_ID_CHARS,
    nonEmpty: true,
  });
  if (!occurrenceKey.ok) return occurrenceKey;
  const sectionPathHash = validateString(raw.sectionPathHash, `${field}.sectionPathHash`, {
    maxLen: MAX_REVISION_HASH_CHARS,
    nonEmpty: true,
  });
  if (!sectionPathHash.ok) return sectionPathHash;
  const tagName = validateString(raw.tagName, `${field}.tagName`, {
    maxLen: MAX_REVISION_TAG_CHARS,
    nonEmpty: true,
  });
  if (!tagName.ok) return tagName;
  const sourceHash = validateString(raw.sourceHash, `${field}.sourceHash`, {
    maxLen: MAX_REVISION_HASH_CHARS,
    nonEmpty: true,
  });
  if (!sourceHash.ok) return sourceHash;
  const duplicateOccurrenceIndex = validateFiniteNumber(
    raw.duplicateOccurrenceIndex,
    `${field}.duplicateOccurrenceIndex`,
    { integer: true, min: 0, max: MAX_REVISION_DUPLICATE_GROUP_SIZE },
  );
  if (!duplicateOccurrenceIndex.ok) return duplicateOccurrenceIndex;
  const duplicateGroupSize = validateFiniteNumber(
    raw.duplicateGroupSize,
    `${field}.duplicateGroupSize`,
    { integer: true, min: 1, max: MAX_REVISION_DUPLICATE_GROUP_SIZE },
  );
  if (!duplicateGroupSize.ok) return duplicateGroupSize;
  if (duplicateOccurrenceIndex.value >= duplicateGroupSize.value) {
    return failInvalid(`字段 ${field}.duplicateOccurrenceIndex 必须小于 duplicateGroupSize。`);
  }
  const sourceRevision = validateFiniteNumber(raw.sourceRevision, `${field}.sourceRevision`, {
    integer: true,
    min: 0,
    max: MAX_UINT32,
  });
  if (!sourceRevision.ok) return sourceRevision;
  const anchorContextHash = validateString(raw.anchorContextHash, `${field}.anchorContextHash`, {
    maxLen: MAX_REVISION_HASH_CHARS,
    nonEmpty: true,
  });
  if (!anchorContextHash.ok) return anchorContextHash;
  const sourceText = validateString(raw.sourceText, `${field}.sourceText`, {
    maxLen: MAX_REVISION_TEXT_CHARS,
    nonEmpty: true,
  });
  if (!sourceText.ok) return sourceText;
  const originalTranslation = validateString(
    raw.originalTranslation,
    `${field}.originalTranslation`,
    { maxLen: MAX_REVISION_TEXT_CHARS },
  );
  if (!originalTranslation.ok) return originalTranslation;
  const revisedTranslation = validateString(raw.revisedTranslation, `${field}.revisedTranslation`, {
    maxLen: MAX_REVISION_TEXT_CHARS,
    nonEmpty: true,
  });
  if (!revisedTranslation.ok) return revisedTranslation;
  const note = validateOptionalString(raw.note, `${field}.note`, {
    maxLen: MAX_USER_NOTE_CHARS,
  });
  if (!note.ok) return note;
  const createdAt = validateFiniteNumber(raw.createdAt, `${field}.createdAt`);
  if (!createdAt.ok) return createdAt;
  const updatedAt = validateFiniteNumber(raw.updatedAt, `${field}.updatedAt`);
  if (!updatedAt.ok) return updatedAt;

  return ok({
    revision: {
      id: id.value,
      pageUrl,
      style: style.value,
      occurrenceKey: occurrenceKey.value,
      sectionPathHash: sectionPathHash.value,
      tagName: tagName.value,
      sourceHash: sourceHash.value,
      duplicateOccurrenceIndex: duplicateOccurrenceIndex.value,
      duplicateGroupSize: duplicateGroupSize.value,
      sourceRevision: sourceRevision.value,
      anchorContextHash: anchorContextHash.value,
      sourceText: sourceText.value,
      originalTranslation: originalTranslation.value,
      revisedTranslation: revisedTranslation.value,
      ...(note.value !== undefined ? { note: note.value } : {}),
      createdAt: createdAt.value,
      updatedAt: updatedAt.value,
    },
    sanitizedUrlsCount: sanitized ? 1 : 0,
  });
}

function validateLearningEventEntry(
  raw: unknown,
  field: string,
): ValidationResult<LearningEvent> {
  if (!isPlainObject(raw)) return failInvalid(`字段 ${field} 必须是对象。`);
  const id = validateString(raw.id, `${field}.id`, {
    maxLen: MAX_DERIVED_EVENT_ID_CHARS,
    nonEmpty: true,
  });
  if (!id.ok) return id;
  const targetType = validateEnum<'word' | 'sentence'>(raw.targetType, `${field}.targetType`, [
    'word',
    'sentence',
  ]);
  if (!targetType.ok) return targetType;
  const targetId = validateString(raw.targetId, `${field}.targetId`, {
    maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
    nonEmpty: true,
  });
  if (!targetId.ok) return targetId;
  let senseId: string | null = null;
  if (raw.senseId !== null && raw.senseId !== undefined) {
    const senseRes = validateString(raw.senseId, `${field}.senseId`, {
      maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
      nonEmpty: true,
    });
    if (!senseRes.ok) return senseRes;
    senseId = senseRes.value;
  }
  if (targetType.value === 'sentence' && senseId !== null) {
    return failInvalid(`字段 ${field}.senseId 对句子事件必须为 null。`);
  }
  let itemId: string | null = null;
  if (raw.itemId !== null && raw.itemId !== undefined) {
    const itemIdRes = validateString(raw.itemId, `${field}.itemId`, {
      maxLen:
        targetType.value === 'sentence'
          ? MAX_DERIVED_SENTENCE_ITEM_ID_CHARS
          : MAX_DERIVED_ITEM_ID_CHARS,
      nonEmpty: true,
    });
    if (!itemIdRes.ok) return itemIdRes;
    itemId = itemIdRes.value;
    if (targetType.value === 'sentence') {
      if (itemId !== makeSentenceItemId(targetId.value)) {
        return failInvalid(`字段 ${field}.itemId 与句子 targetId 不匹配。`);
      }
    } else if (senseId === null || itemId !== makeWordSenseItemId(targetId.value, senseId)) {
      return failInvalid(`字段 ${field}.itemId 与单词 targetId/senseId 不匹配。`);
    }
  }
  const puzzleType = validateString(raw.puzzleType, `${field}.puzzleType`, {
    maxLen: MAX_PUZZLE_TYPE_LABEL_CHARS,
  });
  if (!puzzleType.ok) return puzzleType;
  const hintsUsed = validateFiniteNumber(raw.hintsUsed, `${field}.hintsUsed`, {
    integer: true,
    min: 0,
    max: MAX_REVIEW_HINTS_USED,
  });
  if (!hintsUsed.ok) return hintsUsed;
  const solved = validateBoolean(raw.solved, `${field}.solved`);
  if (!solved.ok) return solved;
  const ratingRaw = validateFiniteNumber(raw.rating, `${field}.rating`, {
    integer: true,
    min: 1,
    max: 4,
  });
  if (!ratingRaw.ok) return ratingRaw;
  const reflection = validateOptionalString(raw.reflection, `${field}.reflection`, {});
  if (!reflection.ok) return reflection;
  const reviewedAt = validateFiniteNumber(raw.reviewedAt, `${field}.reviewedAt`);
  if (!reviewedAt.ok) return reviewedAt;

  return ok({
    id: id.value,
    itemId,
    targetType: targetType.value,
    targetId: targetId.value,
    senseId,
    puzzleType: puzzleType.value,
    hintsUsed: hintsUsed.value,
    solved: solved.value,
    rating: ratingRaw.value as FsrsRating,
    ...(reflection.value !== undefined ? { reflection: reflection.value } : {}),
    reviewedAt: reviewedAt.value,
  });
}

type LegacyLearningItem = LearningItem & {
  kind: LegacyLearningItemKind;
  payload: LegacyLearningItemPayload;
};

function validateLearningItemV2Entry(
  raw: unknown,
  field: string,
): ValidationResult<{ item: LegacyLearningItem; sanitizedUrlsCount: number }> {
  if (!isPlainObject(raw)) return failInvalid(`字段 ${field} 必须是对象。`);
  const id = validateString(raw.id, `${field}.id`, {
    maxLen: MAX_DERIVED_ITEM_ID_CHARS,
    nonEmpty: true,
  });
  if (!id.ok) return id;
  const kind = validateEnum<LegacyLearningItemKind>(
    raw.kind,
    `${field}.kind`,
    LEGACY_LEARNING_ITEM_KINDS,
  );
  if (!kind.ok) return kind;
  const sourceId = validateString(raw.sourceId, `${field}.sourceId`, {
    maxLen: MAX_DERIVED_SOURCE_ID_CHARS,
    nonEmpty: true,
  });
  if (!sourceId.ok) return sourceId;
  const rawSourceUrlCheck = validateString(raw.rawSourceUrl, `${field}.rawSourceUrl`, {});
  if (!rawSourceUrlCheck.ok) return rawSourceUrlCheck;
  const { url: rawSourceUrl, sanitized } = sanitizeSourceUrlWithCounter(rawSourceUrlCheck.value);
  const sourceTitle = validateString(raw.sourceTitle, `${field}.sourceTitle`, {});
  if (!sourceTitle.ok) return sourceTitle;
  const dedupeKey = validateString(raw.dedupeKey, `${field}.dedupeKey`, { nonEmpty: true });
  if (!dedupeKey.ok) return dedupeKey;
  const fsrs = validateFsrsCardState(raw.fsrs, `${field}.fsrs`);
  if (!fsrs.ok) return fsrs;
  const masteryLevel = validateFiniteNumber(raw.masteryLevel, `${field}.masteryLevel`, {
    integer: true,
    min: 0,
    max: MASTERY_MAX,
  });
  if (!masteryLevel.ok) return masteryLevel;
  let dueAt: number | null;
  if (raw.dueAt === null) {
    dueAt = null;
  } else {
    const dueAtRes = validateFiniteNumber(raw.dueAt, `${field}.dueAt`);
    if (!dueAtRes.ok) return dueAtRes;
    dueAt = dueAtRes.value;
  }
  const muted = validateBoolean(raw.muted, `${field}.muted`);
  if (!muted.ok) return muted;
  const reviewCount = validateFiniteNumber(raw.reviewCount, `${field}.reviewCount`, {
    integer: true,
    min: 0,
  });
  if (!reviewCount.ok) return reviewCount;
  const lastReviewedAt = validateOptionalFiniteNumber(raw.lastReviewedAt, `${field}.lastReviewedAt`);
  if (!lastReviewedAt.ok) return lastReviewedAt;
  const createdAt = validateFiniteNumber(raw.createdAt, `${field}.createdAt`);
  if (!createdAt.ok) return createdAt;
  const updatedAt = validateFiniteNumber(raw.updatedAt, `${field}.updatedAt`);
  if (!updatedAt.ok) return updatedAt;

  if (kind.value === 'word_sense') {
    if (
      raw.sentenceId !== undefined ||
      raw.cachedPuzzles !== undefined ||
      raw.imitations !== undefined
    ) {
      return failInvalid(`字段 ${field} 包含与 word_sense 不兼容的句子字段。`);
    }
    const wordId = validateString(raw.wordId, `${field}.wordId`, {
      maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
      nonEmpty: true,
    });
    if (!wordId.ok) return wordId;
    const senseId = validateString(raw.senseId, `${field}.senseId`, {
      maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
      nonEmpty: true,
    });
    if (!senseId.ok) return senseId;
    if (id.value !== makeWordSenseItemId(wordId.value, senseId.value)) {
      return failInvalid(`字段 ${field}.id 与 wordId/senseId 派生主键不匹配。`);
    }
    const senseOrder = validateOptionalFiniteNumber(raw.senseOrder, `${field}.senseOrder`, {
      integer: true,
      min: 0,
    });
    if (!senseOrder.ok) return senseOrder;
    const lemma = validateString(raw.lemma, `${field}.lemma`, { nonEmpty: true });
    if (!lemma.ok) return lemma;
    const normalizedLemma = normalizeLemma(lemma.value);
    if (!normalizedLemma) {
      return failInvalid(`字段 ${field}.lemma 规范化后不能为空。`);
    }
    const displayWord = validateString(raw.displayWord, `${field}.displayWord`, {
      nonEmpty: true,
    });
    if (!displayWord.ok) return displayWord;
    let inflections: string[] | undefined;
    if (raw.inflections !== undefined) {
      const infRes = validateStringArray(raw.inflections, `${field}.inflections`, {});
      if (!infRes.ok) return infRes;
      inflections = infRes.value;
    }
    const wordMuted = validateOptionalBoolean(raw.wordMuted, `${field}.wordMuted`);
    if (!wordMuted.ok) return wordMuted;
    const wordCreatedAt = validateOptionalFiniteNumber(
      raw.wordCreatedAt,
      `${field}.wordCreatedAt`,
    );
    if (!wordCreatedAt.ok) return wordCreatedAt;
    const wordUpdatedAt = validateOptionalFiniteNumber(
      raw.wordUpdatedAt,
      `${field}.wordUpdatedAt`,
    );
    if (!wordUpdatedAt.ok) return wordUpdatedAt;
    const payload = validateWordSenseLearningPayload(raw.payload, `${field}.payload`);
    if (!payload.ok) return payload;

    const item: LegacyLearningItem = {
      id: id.value,
      kind: 'word_sense',
      wordId: wordId.value,
      senseId: senseId.value,
      ...(senseOrder.value !== undefined ? { senseOrder: senseOrder.value } : {}),
      lemma: normalizedLemma,
      displayWord: displayWord.value,
      ...(inflections !== undefined ? { inflections } : {}),
      ...(wordMuted.value !== undefined ? { wordMuted: wordMuted.value } : {}),
      ...(wordCreatedAt.value !== undefined ? { wordCreatedAt: wordCreatedAt.value } : {}),
      ...(wordUpdatedAt.value !== undefined ? { wordUpdatedAt: wordUpdatedAt.value } : {}),
      sourceId: sourceId.value,
      rawSourceUrl,
      sourceTitle: sourceTitle.value,
      dedupeKey: dedupeKey.value,
      payload: payload.value,
      fsrs: fsrs.value,
      masteryLevel: masteryLevel.value,
      dueAt,
      muted: muted.value,
      reviewCount: reviewCount.value,
      ...(lastReviewedAt.value !== undefined ? { lastReviewedAt: lastReviewedAt.value } : {}),
      createdAt: createdAt.value,
      updatedAt: updatedAt.value,
    };
    return ok({ item, sanitizedUrlsCount: sanitized ? 1 : 0 });
  }

  if (
    raw.wordId !== undefined ||
    raw.senseId !== undefined ||
    raw.senseOrder !== undefined ||
    raw.lemma !== undefined ||
    raw.displayWord !== undefined ||
    raw.inflections !== undefined ||
    raw.wordMuted !== undefined ||
    raw.wordCreatedAt !== undefined ||
    raw.wordUpdatedAt !== undefined
  ) {
    return failInvalid(`字段 ${field} 包含与 sentence 不兼容的生词字段。`);
  }
  if (id.value.length > MAX_DERIVED_SENTENCE_ITEM_ID_CHARS) {
    return failTooLarge(
      `字段 ${field}.id 长度超过上限（${MAX_DERIVED_SENTENCE_ITEM_ID_CHARS} 字符）。`,
    );
  }
  const sentenceId = validateString(raw.sentenceId, `${field}.sentenceId`, {
    maxLen: MAX_PERSISTED_RECORD_ID_CHARS,
    nonEmpty: true,
  });
  if (!sentenceId.ok) return sentenceId;
  if (id.value !== makeSentenceItemId(sentenceId.value)) {
    return failInvalid(`字段 ${field}.id 与 sentenceId 派生主键不匹配。`);
  }
  const payload = validateSentenceLearningPayload(raw.payload, `${field}.payload`);
  if (!payload.ok) return payload;

  let cachedPuzzles: CachedSentencePuzzles | undefined;
  if (raw.cachedPuzzles !== undefined) {
    const puzzlesRes = validateCachedSentencePuzzles(
      raw.cachedPuzzles,
      `${field}.cachedPuzzles`,
      sentenceId.value,
    );
    if (!puzzlesRes.ok) return puzzlesRes;
    cachedPuzzles = puzzlesRes.value;
  }

  let imitations: ImitationRecord[] | undefined;
  if (raw.imitations !== undefined) {
    const imitRes = validateImitationRecords(raw.imitations, `${field}.imitations`);
    if (!imitRes.ok) return imitRes;
    imitations = imitRes.value;
  }

  const item: LegacyLearningItem = {
    id: id.value,
    kind: 'sentence',
    sentenceId: sentenceId.value,
    sourceId: sourceId.value,
    rawSourceUrl,
    sourceTitle: sourceTitle.value,
    dedupeKey: dedupeKey.value,
    payload: payload.value,
    fsrs: fsrs.value,
    masteryLevel: masteryLevel.value,
    dueAt,
    muted: muted.value,
    reviewCount: reviewCount.value,
    ...(lastReviewedAt.value !== undefined ? { lastReviewedAt: lastReviewedAt.value } : {}),
    ...(cachedPuzzles !== undefined ? { cachedPuzzles } : {}),
    ...(imitations !== undefined ? { imitations } : {}),
    createdAt: createdAt.value,
    updatedAt: updatedAt.value,
  };

  return ok({ item, sanitizedUrlsCount: sanitized ? 1 : 0 });
}

function validateLearningItemV3Entry(
  raw: unknown,
  field: string,
): ValidationResult<{ item: LearningItem; sanitizedUrlsCount: number }> {
  if (!isPlainObject(raw)) return failInvalid(`字段 ${field} 必须是对象。`);
  if (raw.kind === 'word_sense' || raw.kind === 'sentence') {
    return validateLearningItemV2Entry(raw, field);
  }
  if (raw.kind !== 'concept') {
    return failInvalid(`字段 ${field}.kind 的枚举值无效。`);
  }

  const id = validateString(raw.id, `${field}.id`, {
    maxLen: MAX_DERIVED_CONCEPT_ITEM_ID_CHARS,
    nonEmpty: true,
  });
  if (!id.ok) return id;
  if (!id.value.startsWith('concept:') || id.value.length <= 'concept:'.length) {
    return failInvalid(`字段 ${field}.id 必须是有效的 concept: 主键。`);
  }
  if (
    raw.wordId !== undefined ||
    raw.senseId !== undefined ||
    raw.senseOrder !== undefined ||
    raw.lemma !== undefined ||
    raw.displayWord !== undefined ||
    raw.inflections !== undefined ||
    raw.wordMuted !== undefined ||
    raw.wordCreatedAt !== undefined ||
    raw.wordUpdatedAt !== undefined ||
    raw.sentenceId !== undefined ||
    raw.cachedPuzzles !== undefined ||
    raw.imitations !== undefined
  ) {
    return failInvalid(`字段 ${field} 包含与 concept 不兼容的生词或长难句字段。`);
  }

  const sourceId = validateString(raw.sourceId, `${field}.sourceId`, {
    maxLen: MAX_DERIVED_SOURCE_ID_CHARS,
    nonEmpty: true,
  });
  if (!sourceId.ok) return sourceId;
  const rawSourceUrlCheck = validateString(raw.rawSourceUrl, `${field}.rawSourceUrl`, {});
  if (!rawSourceUrlCheck.ok) return rawSourceUrlCheck;
  const { url: rawSourceUrl, sanitized } = sanitizeSourceUrlWithCounter(rawSourceUrlCheck.value);
  const sourceTitle = validateString(raw.sourceTitle, `${field}.sourceTitle`, {});
  if (!sourceTitle.ok) return sourceTitle;
  const dedupeKey = validateString(raw.dedupeKey, `${field}.dedupeKey`, { nonEmpty: true });
  if (!dedupeKey.ok) return dedupeKey;
  const fsrs = validateFsrsCardState(raw.fsrs, `${field}.fsrs`);
  if (!fsrs.ok) return fsrs;
  const masteryLevel = validateFiniteNumber(raw.masteryLevel, `${field}.masteryLevel`, {
    integer: true,
    min: 0,
    max: MASTERY_MAX,
  });
  if (!masteryLevel.ok) return masteryLevel;
  let dueAt: number | null;
  if (raw.dueAt === null) {
    dueAt = null;
  } else {
    const dueAtRes = validateFiniteNumber(raw.dueAt, `${field}.dueAt`);
    if (!dueAtRes.ok) return dueAtRes;
    dueAt = dueAtRes.value;
  }
  const muted = validateBoolean(raw.muted, `${field}.muted`);
  if (!muted.ok) return muted;
  const reviewCount = validateFiniteNumber(raw.reviewCount, `${field}.reviewCount`, {
    integer: true,
    min: 0,
  });
  if (!reviewCount.ok) return reviewCount;
  const lastReviewedAt = validateOptionalFiniteNumber(raw.lastReviewedAt, `${field}.lastReviewedAt`);
  if (!lastReviewedAt.ok) return lastReviewedAt;
  const createdAt = validateFiniteNumber(raw.createdAt, `${field}.createdAt`);
  if (!createdAt.ok) return createdAt;
  const updatedAt = validateFiniteNumber(raw.updatedAt, `${field}.updatedAt`);
  if (!updatedAt.ok) return updatedAt;
  const payload = validateConceptLearningPayload(raw.payload, `${field}.payload`);
  if (!payload.ok) return payload;

  const item: LearningItem = {
    id: id.value,
    kind: 'concept',
    sourceId: sourceId.value,
    rawSourceUrl,
    sourceTitle: sourceTitle.value,
    dedupeKey: dedupeKey.value,
    payload: payload.value,
    fsrs: fsrs.value,
    masteryLevel: masteryLevel.value,
    dueAt,
    muted: muted.value,
    reviewCount: reviewCount.value,
    ...(lastReviewedAt.value !== undefined ? { lastReviewedAt: lastReviewedAt.value } : {}),
    createdAt: createdAt.value,
    updatedAt: updatedAt.value,
  };

  return ok({ item, sanitizedUrlsCount: sanitized ? 1 : 0 });
}

function validateExportBundleObjectInternal(
  raw: unknown,
  byteLengthAlreadyChecked: boolean,
): ValidationResult<{ bundle: AnyExportBundle; sanitizedUrlsCount: number }> {
  if (!isPlainObject(raw)) {
    return failInvalid('导入失败：JSON 备份格式不正确，顶层必须是对象。');
  }
  const treeCheck = checkTreeSafety(raw);
  if (!treeCheck.ok) return treeCheck;

  if (!byteLengthAlreadyChecked) {
    let serialized: string;
    try {
      serialized = JSON.stringify(raw);
    } catch {
      return failInvalid('导入失败：备份对象包含无法序列化的数据。');
    }
    if (
      serialized.length > MAX_EXPORT_BUNDLE_BYTES ||
      new TextEncoder().encode(serialized).byteLength > MAX_EXPORT_BUNDLE_BYTES
    ) {
      return failTooLarge('导入失败：JSON 备份体积超过 10 MB 上限。');
    }
  }

  if (raw.version !== 1 && raw.version !== 2 && raw.version !== 3) {
    return failInvalid('导入失败：JSON 备份格式版本不受支持（仅支持 version: 1、2 或 3）。');
  }

  if (!Array.isArray(raw.words) || !Array.isArray(raw.sentences)) {
    return failInvalid('导入失败：JSON 备份格式不正确，缺少 words 或 sentences 数组。');
  }

  if (raw.words.length > MAX_IMPORT_WORDS) {
    return failTooLarge(`导入失败：生词条目数超过上限（${MAX_IMPORT_WORDS}）。`);
  }
  if (raw.sentences.length > MAX_IMPORT_SENTENCES) {
    return failTooLarge(`导入失败：长难句条目数超过上限（${MAX_IMPORT_SENTENCES}）。`);
  }

  const exportedAt =
    raw.exportedAt === undefined
      ? ok(Date.now())
      : validateFiniteNumber(raw.exportedAt, 'exportedAt');
  if (!exportedAt.ok) return exportedAt;

  let sanitizedUrlsCount = 0;
  const words: WordEntry[] = [];
  const seenWordIds = new Set<string>();
  for (let i = 0; i < raw.words.length; i += 1) {
    const wordRes = validateWordEntry(raw.words[i], `words[${i}]`, true);
    if (!wordRes.ok) return wordRes;
    if (seenWordIds.has(wordRes.value.word.id)) {
      return failInvalid(`导入失败：words 包含重复的 word.id：${wordRes.value.word.id}`);
    }
    seenWordIds.add(wordRes.value.word.id);
    words.push(wordRes.value.word);
    sanitizedUrlsCount += wordRes.value.sanitizedUrlsCount;
  }

  const sentences: SentenceEntry[] = [];
  const seenSentenceIds = new Set<string>();
  for (let i = 0; i < raw.sentences.length; i += 1) {
    const sentRes = validateSentenceEntry(raw.sentences[i], `sentences[${i}]`, true);
    if (!sentRes.ok) return sentRes;
    if (seenSentenceIds.has(sentRes.value.sentence.id)) {
      return failInvalid(`导入失败：sentences 包含重复的 sentence.id：${sentRes.value.sentence.id}`);
    }
    seenSentenceIds.add(sentRes.value.sentence.id);
    sentences.push(sentRes.value.sentence);
    sanitizedUrlsCount += sentRes.value.sanitizedUrlsCount;
  }

  if (raw.version === 1) {
    return ok({
      bundle: {
        version: 1,
        exportedAt: exportedAt.value,
        words,
        sentences,
      },
      sanitizedUrlsCount,
    });
  }

  const versionLabel = raw.version === 3 ? 'v3' : 'v2';
  const maxItemsCap =
    raw.version === 3
      ? MAX_IMPORT_WORDS + MAX_IMPORT_SENTENCES + MAX_IMPORT_CONCEPTS
      : MAX_IMPORT_WORDS + MAX_IMPORT_SENTENCES;

  if (
    !Array.isArray(raw.learningItems) ||
    !Array.isArray(raw.learningSources) ||
    !Array.isArray(raw.learningEvents)
  ) {
    return failInvalid(
      `导入失败：${versionLabel} JSON 备份缺少 learningItems、learningSources 或 learningEvents 数组。`,
    );
  }
  if (raw.learningItems.length > maxItemsCap) {
    return failTooLarge(`导入失败：${versionLabel} 学习条目数超过上限。`);
  }
  if (raw.learningSources.length > maxItemsCap) {
    return failTooLarge(`导入失败：${versionLabel} 来源条目数超过上限。`);
  }
  if (raw.learningEvents.length > 50_000) {
    return failTooLarge(`导入失败：${versionLabel} 复习事件数超过上限。`);
  }

  const seenLearningItemIds = new Set<string>();
  const seenWordSensePairsByWordId = new Map<string, Set<string>>();
  const seenLearningSentenceIds = new Set<string>();

  const learningSources: LearningSource[] = [];
  const seenLearningSourceIds = new Set<string>();
  for (let i = 0; i < raw.learningSources.length; i += 1) {
    const srcRes = validateLearningSourceEntry(raw.learningSources[i], `learningSources[${i}]`);
    if (!srcRes.ok) return srcRes;
    if (seenLearningSourceIds.has(srcRes.value.source.id)) {
      return failInvalid(`导入失败：learningSources 包含重复的 id：${srcRes.value.source.id}`);
    }
    seenLearningSourceIds.add(srcRes.value.source.id);
    learningSources.push(srcRes.value.source);
    sanitizedUrlsCount += srcRes.value.sanitizedUrlsCount;
  }

  const learningEvents: LearningEvent[] = [];
  const seenLearningEventIds = new Set<string>();
  for (let i = 0; i < raw.learningEvents.length; i += 1) {
    const evtRes = validateLearningEventEntry(raw.learningEvents[i], `learningEvents[${i}]`);
    if (!evtRes.ok) return evtRes;
    if (seenLearningEventIds.has(evtRes.value.id)) {
      return failInvalid(`导入失败：learningEvents 包含重复的 id：${evtRes.value.id}`);
    }
    seenLearningEventIds.add(evtRes.value.id);
    learningEvents.push(evtRes.value);
  }

  if (raw.version === 2) {
    const learningItemsV2: LegacyLearningItem[] = [];
    for (let i = 0; i < raw.learningItems.length; i += 1) {
      const itemRes = validateLearningItemV2Entry(raw.learningItems[i], `learningItems[${i}]`);
      if (!itemRes.ok) return itemRes;
      const item = itemRes.value.item;
      if (seenLearningItemIds.has(item.id)) {
        return failInvalid(`导入失败：learningItems 包含重复的 id：${item.id}`);
      }
      seenLearningItemIds.add(item.id);
      if (item.kind === 'word_sense' && item.wordId && item.senseId) {
        let seenSenses = seenWordSensePairsByWordId.get(item.wordId);
        if (!seenSenses) {
          seenSenses = new Set<string>();
          seenWordSensePairsByWordId.set(item.wordId, seenSenses);
        }
        if (seenSenses.has(item.senseId)) {
          return failInvalid(
            `导入失败：learningItems 包含重复的 (wordId, senseId)：(${item.wordId}, ${item.senseId})`,
          );
        }
        seenSenses.add(item.senseId);
      } else if (item.kind === 'sentence' && item.sentenceId) {
        if (seenLearningSentenceIds.has(item.sentenceId)) {
          return failInvalid(`导入失败：learningItems 包含重复的 sentenceId：${item.sentenceId}`);
        }
        seenLearningSentenceIds.add(item.sentenceId);
      }
      learningItemsV2.push(item);
      sanitizedUrlsCount += itemRes.value.sanitizedUrlsCount;
    }

    return ok({
      bundle: {
        version: 2,
        exportedAt: exportedAt.value,
        words,
        sentences,
        learningItems: learningItemsV2,
        learningSources,
        learningEvents,
      },
      sanitizedUrlsCount,
    });
  }

  if (!Array.isArray(raw.userGlossary) || !Array.isArray(raw.translationRevisions)) {
    return failInvalid('导入失败：v3 JSON 备份缺少 userGlossary 或 translationRevisions 数组。');
  }
  if (raw.userGlossary.length > MAX_IMPORT_GLOSSARY) {
    return failTooLarge(`导入失败：v3 自定义术语条目数超过上限（${MAX_IMPORT_GLOSSARY}）。`);
  }
  if (raw.translationRevisions.length > MAX_IMPORT_REVISIONS) {
    return failTooLarge(`导入失败：v3 译文修订条目数超过上限（${MAX_IMPORT_REVISIONS}）。`);
  }

  const learningItemsV3: LearningItem[] = [];
  for (let i = 0; i < raw.learningItems.length; i += 1) {
    const itemRes = validateLearningItemV3Entry(raw.learningItems[i], `learningItems[${i}]`);
    if (!itemRes.ok) return itemRes;
    const item = itemRes.value.item;
    if (seenLearningItemIds.has(item.id)) {
      return failInvalid(`导入失败：learningItems 包含重复的 id：${item.id}`);
    }
    seenLearningItemIds.add(item.id);
    if (item.kind === 'word_sense' && item.wordId && item.senseId) {
      let seenSenses = seenWordSensePairsByWordId.get(item.wordId);
      if (!seenSenses) {
        seenSenses = new Set<string>();
        seenWordSensePairsByWordId.set(item.wordId, seenSenses);
      }
      if (seenSenses.has(item.senseId)) {
        return failInvalid(
          `导入失败：learningItems 包含重复的 (wordId, senseId)：(${item.wordId}, ${item.senseId})`,
        );
      }
      seenSenses.add(item.senseId);
    } else if (item.kind === 'sentence' && item.sentenceId) {
      if (seenLearningSentenceIds.has(item.sentenceId)) {
        return failInvalid(`导入失败：learningItems 包含重复的 sentenceId：${item.sentenceId}`);
      }
      seenLearningSentenceIds.add(item.sentenceId);
    }
    learningItemsV3.push(item);
    sanitizedUrlsCount += itemRes.value.sanitizedUrlsCount;
  }

  const userGlossary: UserGlossaryEntry[] = [];
  const seenGlossaryIds = new Set<string>();
  for (let i = 0; i < raw.userGlossary.length; i += 1) {
    const gRes = validateUserGlossaryEntryForBackup(raw.userGlossary[i], `userGlossary[${i}]`);
    if (!gRes.ok) return gRes;
    if (seenGlossaryIds.has(gRes.value.entry.id)) {
      return failInvalid(`导入失败：userGlossary 包含重复的 id：${gRes.value.entry.id}`);
    }
    seenGlossaryIds.add(gRes.value.entry.id);
    userGlossary.push(gRes.value.entry);
    sanitizedUrlsCount += gRes.value.sanitizedUrlsCount;
  }

  const translationRevisions: TranslationRevisionRecord[] = [];
  const seenRevisionIds = new Set<string>();
  for (let i = 0; i < raw.translationRevisions.length; i += 1) {
    const rRes = validateTranslationRevisionForBackup(
      raw.translationRevisions[i],
      `translationRevisions[${i}]`,
    );
    if (!rRes.ok) return rRes;
    if (seenRevisionIds.has(rRes.value.revision.id)) {
      return failInvalid(`导入失败：translationRevisions 包含重复的 id：${rRes.value.revision.id}`);
    }
    seenRevisionIds.add(rRes.value.revision.id);
    translationRevisions.push(rRes.value.revision);
    sanitizedUrlsCount += rRes.value.sanitizedUrlsCount;
  }

  return ok({
    bundle: {
      version: 3,
      exportedAt: exportedAt.value,
      words,
      sentences,
      learningItems: learningItemsV3,
      learningSources,
      learningEvents,
      userGlossary,
      translationRevisions,
    },
    sanitizedUrlsCount,
  });
}

export function validateExportBundleObject(
  raw: unknown,
): ValidationResult<{ bundle: AnyExportBundle; sanitizedUrlsCount: number }> {
  return validateExportBundleObjectInternal(raw, false);
}

export function validateExportBundleJson(
  rawJson: string,
): ValidationResult<{ bundle: AnyExportBundle; sanitizedUrlsCount: number }> {
  if (typeof rawJson !== 'string') {
    return failInvalid('导入失败：输入内容必须是 JSON 字符串。');
  }
  if (
    rawJson.length > MAX_EXPORT_BUNDLE_BYTES ||
    new TextEncoder().encode(rawJson).byteLength > MAX_EXPORT_BUNDLE_BYTES
  ) {
    return failTooLarge('导入失败：JSON 备份体积超过 10 MB 上限。');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return failInvalid('导入失败：文件不是有效的 JSON 格式。');
  }

  return validateExportBundleObjectInternal(parsed, true);
}

export type { ImportNotebookResult };
