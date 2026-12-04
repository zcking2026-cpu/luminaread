export type TranslationQualityStatus =
  | 'completeness_passed'
  | 'structure_passed'
  | 'facts_passed'
  | 'terminology_passed'
  | 'semantic_unverified'
  | 'potential_ambiguity'
  | 'failed'
  | 'user_revised';

export type AcceptanceTier =
  | 'accepted'
  | 'legacy_revalidated_ok'
  | 'legacy_flagged'
  | 'provisional'
  | 'failed';

export type SectionAlignmentSource =
  | 'section_marker'
  | 'keyed_json'
  | 'numbered_list'
  | 'single_item'
  | 'positional_json'
  | 'line_split'
  | 'legacy_cache'
  | 'user_revision';

export type QualityIssueSeverity = 'blocking' | 'warning';

export type QualityIssueCode =
  | 'EMPTY_TRANSLATION'
  | 'TRUNCATED_UNCLOSED'
  | 'LATE_DUPLICATE_CONFLICT'
  | 'UNVERIFIED_POSITIONAL_ALIGNMENT'
  | 'UNTRANSLATED_ECHO'
  | 'CODE_SPAN_MUTATED'
  | 'COMMAND_OR_FLAG_DROPPED'
  | 'URL_DROPPED'
  | 'IP_DROPPED'
  | 'PORT_DROPPED'
  | 'DATE_DROPPED'
  | 'VERSION_DROPPED'
  | 'NUMBER_DROPPED'
  | 'LIST_COUNT_MISMATCH'
  | 'NEGATION_DROPPED'
  | 'CONDITIONAL_DROPPED'
  | 'TERMINOLOGY_VIOLATION'
  | 'UNBALANCED_HIGHLIGHT_MARKUP';

export interface QualityIssue {
  code: QualityIssueCode;
  severity: QualityIssueSeverity;
  message: string;
  expected?: string;
  found?: string;
}

export interface ConfirmedTermExpectation {
  sourceTerm: string;
  targetTranslation: string;
  alternatives?: readonly string[];
}

export interface TranslationFactAnchors {
  codeSpans: string[];
  cliFlags: string[];
  urls: string[];
  ips: string[];
  ports: string[];
  dates: Array<{ raw: string; year: number; month: number; day: number }>;
  versions: string[];
  numbers: Array<{ raw: string; normalized: string; value: number; isPercent: boolean }>;
  acronyms: string[];
  listItemCount: number;
  stepNumbers: string[];
  hasStrongNegation: boolean;
  negationCues: string[];
  hasStrongConditional: boolean;
  conditionalCues: string[];
}

export interface QualityChecksSummary {
  completeness: boolean;
  structure: boolean;
  facts: boolean;
  terminology: boolean;
  alignmentAuthoritative: boolean;
  semanticVerified: boolean;
}

export interface SectionAcceptancePermissions {
  canFinalizeDom: boolean;
  canWriteMemoryCache: boolean;
  canWriteIdbCache: boolean;
  canSeedContext: boolean;
}

export interface SectionAcceptanceResult {
  accepted: boolean;
  tier: AcceptanceTier;
  status: TranslationQualityStatus;
  checks: QualityChecksSummary;
  permissions: SectionAcceptancePermissions;
  issues: QualityIssue[];
  conciseFallbackRecommended: boolean;
  anchors: TranslationFactAnchors;
}

export interface EvaluateSectionAcceptanceInput {
  sourceText: string;
  translationText: string;
  expectedCount?: number;
  style?: string;
  alignmentSource?: SectionAlignmentSource;
  isLegacyCacheRead?: boolean;
  isTruncatedUnclosed?: boolean;
  lateDuplicateConflict?: boolean;
  confirmedTerms?: readonly ConfirmedTermExpectation[];
  isUserRevised?: boolean;
}
