/**
 * Centralized Phase 1 security & resource boundary limits for LuminaRead.
 *
 * Every untrusted message boundary, LLM payload, concurrency slot, response
 * size guard, and import/export cap should reference these constants rather
 * than duplicating magic numbers.
 */

// Batch translation & cache lookup bounds
export const MAX_BATCH_TEXTS = 24;
export const MAX_BATCH_ITEM_CHARS = 4000;
/**
 * Bounded whole-block cache lookup ONLY — never sent raw to an LLM endpoint.
 */
export const MAX_CACHE_LOOKUP_ITEM_CHARS = 24000;
export const MAX_BATCH_TOTAL_CHARS = 16000;
export const MAX_CONTEXT_BEFORE_CHARS = 2000;
export const MAX_BATCH_CONTEXT_CHARS = 1300;

// Page metadata & study / query text bounds
export const MAX_PAGE_TITLE_CHARS = 200;
export const MAX_WORD_CHARS = 120;
export const MAX_SENTENCE_CHARS = 2000;
export const MAX_PARAGRAPH_CHARS = 3000;
export const MAX_QUICK_TEXT_CHARS = 4000;
export const MAX_QUESTION_CHARS = 1500;
export const MAX_USER_IMITATION_CHARS = 3000;
export const MAX_USER_NOTE_CHARS = 2000;

// Follow-up conversation history bounds
export const MAX_FOLLOWUP_HISTORY_TURNS = 12;
export const MAX_FOLLOWUP_TURN_CHARS = 3000;
export const MAX_PERSISTED_FOLLOWUP_TURNS = 40;
export const MAX_MANUAL_SAVE_FOLLOWUP_TURNS = 200;
export const MAX_MANUAL_SAVE_FOLLOWUP_TURN_CHARS = 32_000;

// Request-level DOM excerpt manifest bounds (F-010)
export const MAX_EXCERPT_MANIFEST_ITEMS = 12;
export const MAX_EXCERPT_MANIFEST_TOTAL_CHARS = 2_400;
export const MAX_EXCERPT_ITEM_CHARS = 600;
export const MAX_EXCERPT_ID_CHARS = 32;
export const MAX_EXCERPT_BLOCK_ID_CHARS = 128;

// Article summary coverage contract bounds (F-006 / F-010)
export const MAX_ARTICLE_SUMMARY_CHARS = 8_000;
export const MAX_ARTICLE_SUMMARY_EXCERPTS = 32;
export const MAX_ARTICLE_SUMMARY_OUTLINE_HEADINGS = 24;
export const MAX_ARTICLE_SUMMARY_HEADING_CHARS = 200;
export const MAX_FOLLOWUP_OUTLINE_HEADINGS = 24;
export const MAX_FOLLOWUP_OUTLINE_HEADING_CHARS = 160;

// Persistent user glossary & inferred snapshot bounds (F-008)
export const MAX_GLOSSARY_ENTRIES = 2_000;
export const MAX_GLOSSARY_TERM_CHARS = 120;
export const MAX_GLOSSARY_TRANSLATION_CHARS = 120;
export const MAX_GLOSSARY_ALTERNATIVES = 10;
export const MAX_GLOSSARY_NOTES_CHARS = 500;
export const MAX_INFERRED_TERMS_SNAPSHOT = 32;

// Cost & token budget guard bounds (F-002)
export const MAX_BUDGET_LIMIT_USD = 100_000;
export const MAX_BUDGET_LIMIT_TOKENS = 1_000_000_000;

// Settings collection bounds
export const MAX_MUTED_DOMAINS = 200;
export const MAX_HIDDEN_DOCK_DOMAINS = 200;
export const MAX_CUSTOM_MODEL_PRICING = 100;
export const MAX_SITE_AUTO_ATTACH_ORIGINS = 200;

// Concurrency & timeout guards
export const MAX_CONCURRENT_STREAMS_PER_TAB = 3;
export const MAX_CONCURRENT_LLM_TASKS_GLOBAL = 6;
export const MAX_CONCURRENT_DIAGNOSTIC_TASKS = 1;
export const LLM_STREAM_TIMEOUT_MS = 90_000;
export const LLM_DIAGNOSTIC_TIMEOUT_MS = 20_000;
export const BUDGET_RESERVATION_TTL_MS = LLM_STREAM_TIMEOUT_MS + 10_000;

// Bounded batch translation recovery limits (F-005)
export const MAX_RECOVERY_ROUNDS_PER_OP = 1;
export const MAX_RECOVERY_BUDGET_MS = 20_000;
export const MAX_AUTO_RETRY_MISSING_PERCENT = 50;

// Response & transfer size caps
export const MAX_STREAM_RESPONSE_BYTES = 2 * 1024 * 1024;
export const MAX_JSON_RESPONSE_BYTES = 512 * 1024;
export const MAX_ERROR_BODY_BYTES = 32 * 1024;
export const MAX_EXPORT_BUNDLE_BYTES = 10 * 1024 * 1024;

// Import item caps
export const MAX_IMPORT_WORDS = 10_000;
export const MAX_IMPORT_SENTENCES = 10_000;
