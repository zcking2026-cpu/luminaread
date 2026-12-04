import type { ConfirmedTermExpectation } from './quality';
import type { TranslationStyle } from './settings';
import type { TermPair } from '../utils/glossary';

export interface ArticleExcerptManifestItem {
  excerptId: string;
  blockId: string;
  text: string;
  sourceRevision: number;
}

export type ArticleBlockRole =
  | 'heading'
  | 'paragraph'
  | 'list_item'
  | 'table_cell'
  | 'quote'
  | 'caption';

export type GlossaryDomain =
  | 'general'
  | 'cybersecurity'
  | 'ai_ml'
  | 'systems_engineering'
  | 'academic'
  | 'legal_policy';

export type GlossaryScope = 'global' | 'site' | 'article';

export interface ArticleOutlineHeading {
  blockId: string;
  level: 1 | 2 | 3 | 4 | 5 | 6;
  text: string;
  sectionPath: string;
}

export interface ArticleBlockMeta {
  blockId: string;
  role: ArticleBlockRole;
  tagName: string;
  sectionPath: string;
  headingText: string;
  orderIndex: number;
  text: string;
  sourceRevision: number;
}

export interface ArticleStructureSnapshot {
  pageUrl: string;
  pageTitle: string;
  language: string;
  domain: GlossaryDomain;
  headings: ArticleOutlineHeading[];
  blocks: ArticleBlockMeta[];
  totalEligibleBlockCount: number;
  generatedAt: number;
}

export interface ArticleSummaryInput {
  pageTitle: string;
  sourceUrl?: string;
  expectedPageUrl?: string;
  articleNavigationGeneration?: number;
  domain?: GlossaryDomain;
  outlineHeadings: string[];
  excerpts: ArticleExcerptManifestItem[];
  coveredBlockCount: number;
  totalEligibleBlockCount: number;
  coverageMode: 'full' | 'sampled_partial';
}

export interface ArticleSummaryResult {
  summaryProse: string;
  keyPoints: string[];
  coveredBlockCount: number;
  totalEligibleBlockCount: number;
  coverageMode: 'full' | 'sampled_partial';
  sectionHeadingsCount: number;
  citedExcerptIds: string[];
}

export interface ArticleContextLayers {
  pageTopic?: string;
  articleDomain?: GlossaryDomain;
  articleLanguage?: string;
  sectionPath?: string;
  sectionHeading?: string;
  siblingHeading?: string;
  userPreferenceNote?: string;
}

export interface UserGlossaryEntry {
  id: string;
  sourceTerm: string;
  normalizedSourceTerm: string;
  targetTranslation: string;
  alternatives: string[];
  domain: GlossaryDomain;
  scope: GlossaryScope;
  scopeKey: string;
  source: 'user' | 'builtin_domain';
  confirmed: boolean;
  notes?: string;
  createdAt: number;
  updatedAt: number;
}

export interface UserGlossaryEntryInput {
  id?: string;
  sourceTerm: string;
  targetTranslation: string;
  alternatives?: string[];
  domain?: GlossaryDomain;
  scope?: GlossaryScope;
  scopeKey?: string;
  confirmed?: boolean;
  notes?: string;
}

export interface GlossarySnapshot {
  glossaryRevision: number;
  entries: UserGlossaryEntry[];
}

export interface InferredTermSnapshot {
  navigationGeneration: number;
  inferredRevision: number;
  terms: TermPair[];
}

export interface GlossaryConflictRecord {
  sourceTerm: string;
  winnerTranslation: string;
  winnerSource: 'user_article' | 'user_site' | 'user_global' | 'builtin_domain' | 'article_inferred';
  conflictingTranslation: string;
  conflictingSource: 'user_article' | 'user_site' | 'user_global' | 'builtin_domain' | 'article_inferred';
}

export interface ResolvedGlossaryMatch {
  matchedTerms: TermPair[];
  confirmedExpectations: ConfirmedTermExpectation[];
  glossarySig: string;
  conflicts: GlossaryConflictRecord[];
}

export interface TranslationRevisionRecord {
  id: string;
  pageUrl: string;
  style: TranslationStyle;
  occurrenceKey: string;
  sectionPathHash: string;
  tagName: string;
  sourceHash: string;
  duplicateOccurrenceIndex: number;
  duplicateGroupSize: number;
  sourceRevision: number;
  anchorContextHash: string;
  sourceText: string;
  originalTranslation: string;
  revisedTranslation: string;
  note?: string;
  createdAt: number;
  updatedAt: number;
}

export type TranslationErrorCategory =
  | 'semantic_mistranslation'
  | 'fact_or_number_loss'
  | 'negation_or_condition_flip'
  | 'terminology_inconsistency'
  | 'omission_or_truncation'
  | 'alignment_or_layout_defect';

export interface TranslationErrorReportRecord {
  id: string;
  pageUrl: string;
  pageTitle: string;
  style: TranslationStyle;
  category: TranslationErrorCategory;
  sourceText: string;
  translatedText: string;
  expectedCorrection?: string;
  model: string;
  providerFingerprint: string;
  qualityStatus?: string;
  createdAt: number;
}

export interface TranslationRevisionInput {
  pageUrl: string;
  style: TranslationStyle;
  occurrenceKey: string;
  sectionPathHash: string;
  tagName: string;
  sourceHash: string;
  duplicateOccurrenceIndex: number;
  duplicateGroupSize: number;
  sourceRevision: number;
  anchorContextHash: string;
  sourceText: string;
  originalTranslation: string;
  revisedTranslation: string;
  note?: string;
}

export interface TranslationErrorReportInput {
  pageUrl: string;
  pageTitle: string;
  style: TranslationStyle;
  category: TranslationErrorCategory;
  sourceText: string;
  translatedText: string;
  expectedCorrection?: string;
  model?: string;
  providerFingerprint?: string;
  qualityStatus?: string;
}

export interface ExportedErrorReportBundle {
  format: 'luminaread-error-reports-v1';
  sanitized: boolean;
  exportedAt: number;
  reports: TranslationErrorReportRecord[];
}

export interface BlockOccurrenceDescriptor {
  occurrenceKey: string;
  sectionPathHash: string;
  tagName: string;
  sourceHash: string;
  duplicateOccurrenceIndex: number;
  duplicateGroupSize: number;
  sourceRevision: number;
  anchorContextHash: string;
  sourceText: string;
}

export interface BlockFeedbackTarget {
  descriptor: BlockOccurrenceDescriptor;
  currentTranslation: string;
  originalTranslation: string;
  style: TranslationStyle;
  effectiveStyle?: TranslationStyle;
  providerFingerprint?: string;
  qualityStatus?: string;
  existingRevision?: TranslationRevisionRecord | null;
}

export interface RebindTranslationRevisionInput {
  sourceRevisionId: string;
  pageUrl: string;
  style: TranslationStyle;
  targetDescriptor: BlockOccurrenceDescriptor;
}

export type UnappliedRevisionReason =
  | 'duplicate_sibling_deleted'
  | 'anchor_context_mismatch'
  | 'source_changed'
  | 'not_found';

export interface UnappliedRevisionEntry {
  revision: TranslationRevisionRecord;
  reason: UnappliedRevisionReason;
}
