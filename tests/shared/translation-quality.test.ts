import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import corpusJson from '../../benchmarks/translation-quality/corpus.json';
import { buildSectionedBatchMessages } from '../../src/llm/prompts';
import type { LlmMessage } from '../../src/llm/types';
import type {
  AcceptanceTier,
  ConfirmedTermExpectation,
  QualityIssueCode,
  SectionAcceptancePermissions,
  SectionAcceptanceResult,
  SectionAlignmentSource,
} from '../../src/shared/types/quality';
import type { TranslationStyle } from '../../src/shared/types/settings';
import { stripSafeInlineMarkup } from '../../src/shared/utils/inline-markup';
import {
  finalizeSectionedTranslationDetailed,
  parseBatchTranslationsDetailed,
  SectionedTranslationStreamParser,
  type DetailedBatchParseResult,
  type ParsedSectionEntry,
} from '../../src/shared/utils/stream-parser';
import {
  detectBatchStructuralIssues,
  evaluateSectionAcceptance,
  extractFactAnchors,
  getAcceptancePermissions,
} from '../../src/shared/validation/translation-quality';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

interface BenchmarkEncodingPair {
  readonly encoding: string;
  readonly scenario: string;
}

interface BenchmarkStructuralCaseResult {
  readonly id: string;
  readonly encoding: string;
  readonly scenario: string;
  readonly parserPathsExecuted: readonly string[];
  readonly passed: boolean;
  readonly observedParsedAlignmentSource: string | null;
  readonly observedTiers: readonly AcceptanceTier[];
  readonly emittedIssueCodes: readonly string[];
  readonly failures: readonly string[];
}

interface BenchmarkStructuralMatrixResult {
  readonly passed: boolean;
  readonly totalCases: number;
  readonly passedCases: number;
  readonly cleanAcceptedSectionsEvaluated: number;
  readonly cleanAcceptedFalsePositives: number;
  readonly requiredPairCount: number;
  readonly passedPairCount: number;
  readonly requiredPairsComplete: boolean;
  readonly missingPairs: readonly string[];
  readonly failedPairs: readonly string[];
  readonly cases: readonly BenchmarkStructuralCaseResult[];
}

interface Tier2HoldoutPassageLike {
  readonly id: string;
  readonly category: string;
  readonly title: string;
  readonly source: string;
  readonly keyFacts: readonly string[];
  readonly negationConditionalRelations: readonly string[];
  readonly terminology: readonly ConfirmedTermExpectation[];
  readonly factDensityException: boolean;
  readonly maxConciseCompressionRatio?: number;
}

interface Tier2CandidateBatchResult {
  readonly style: TranslationStyle;
  readonly messages: readonly LlmMessage[];
  readonly rawContent: string;
  readonly finishReason: string;
  readonly truncated: boolean;
  readonly parsedEntries: DetailedBatchParseResult;
  readonly lateDuplicateIndices: ReadonlySet<number>;
  readonly batchStructural: ReturnType<typeof detectBatchStructuralIssues>;
  readonly sectionEvaluations: ReadonlyArray<{
    readonly index: number;
    readonly passageId: string;
    readonly entry: ParsedSectionEntry | null;
    readonly evaluation: SectionAcceptanceResult;
  }>;
}

interface Tier2LiveEvaluationResult {
  readonly executed: boolean;
  readonly status: 'PASS' | 'FAIL' | 'UNVERIFIED';
  readonly passed: boolean;
  readonly unverifiedReason: string | null;
  readonly productionPromptSource: string;
  readonly truncatedBatches: number;
  readonly passages: ReadonlyArray<{
    readonly id: string;
    readonly standard: {
      readonly finishReason: string;
      readonly truncated: boolean;
      readonly accepted: boolean;
      readonly tier: AcceptanceTier;
      readonly issues: readonly string[];
    };
    readonly concise: {
      readonly finishReason: string;
      readonly truncated: boolean;
      readonly accepted: boolean;
      readonly tier: AcceptanceTier;
      readonly issues: readonly string[];
    };
  }>;
}

interface ProductionTqBundle {
  readonly SectionedTranslationStreamParser: typeof SectionedTranslationStreamParser;
  readonly finalizeSectionedTranslationDetailed: typeof finalizeSectionedTranslationDetailed;
  readonly parseBatchTranslationsDetailed: typeof parseBatchTranslationsDetailed;
  readonly evaluateSectionAcceptance: typeof evaluateSectionAcceptance;
  readonly detectBatchStructuralIssues: typeof detectBatchStructuralIssues;
  readonly stripSafeInlineMarkup: typeof stripSafeInlineMarkup;
  readonly buildSectionedBatchMessages: typeof buildSectionedBatchMessages;
}

interface TranslationBenchmarkModule {
  readonly REQUIRED_DEFECT_ENCODING_SCENARIO_PAIRS: readonly BenchmarkEncodingPair[];
  readonly REQUIRED_STRUCTURAL_ENCODING_SCENARIO_PAIRS: readonly BenchmarkEncodingPair[];
  readonly isTruncatedFinishReason: (finishReason: unknown) => boolean;
  readonly buildTier2BatchContextBefore: (
    batchPassages: readonly Tier2HoldoutPassageLike[],
  ) => string | undefined;
  readonly buildTier2BatchTitle: (batchPassages: readonly Tier2HoldoutPassageLike[]) => string;
  readonly evaluateStructuralEncodingMatrix: (
    corpus: unknown,
    tq: ProductionTqBundle,
  ) => BenchmarkStructuralMatrixResult;
  readonly runTier2CandidateBatch: (params: {
    batchPassages: readonly Tier2HoldoutPassageLike[];
    style: TranslationStyle;
    candidateConfig: {
      baseUrl: string;
      apiKey: string;
      model: string;
      temperature?: number;
    };
    tq: ProductionTqBundle;
  }) => Promise<Tier2CandidateBatchResult>;
  readonly evaluateLiveTier2: (
    corpus: unknown,
    tq: ProductionTqBundle,
    env?: Readonly<Record<string, string | undefined>>,
  ) => Promise<Tier2LiveEvaluationResult>;
}

const PRODUCTION_TQ_BUNDLE: ProductionTqBundle = {
  SectionedTranslationStreamParser,
  finalizeSectionedTranslationDetailed,
  parseBatchTranslationsDetailed,
  evaluateSectionAcceptance,
  detectBatchStructuralIssues,
  stripSafeInlineMarkup,
  buildSectionedBatchMessages,
};

async function loadTranslationBenchmarkModule(): Promise<TranslationBenchmarkModule> {
  const moduleUrl = pathToFileURL(
    path.join(REPO_ROOT, 'scripts', 'run-translation-benchmark.mjs'),
  ).href;
  return (await import(/* @vite-ignore */ moduleUrl)) as TranslationBenchmarkModule;
}

interface CapturedLlmRequest {
  readonly model: string;
  readonly temperature: number;
  readonly messages: LlmMessage[];
}

interface MockLoopbackEndpoint {
  readonly baseUrl: string;
  readonly requests: CapturedLlmRequest[];
  readonly close: () => Promise<void>;
}

async function startMockOpenAiEndpoint(
  responder: (req: CapturedLlmRequest, callIndex: number) => {
    content: string;
    finish_reason: string;
  },
): Promise<MockLoopbackEndpoint> {
  const requests: CapturedLlmRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as CapturedLlmRequest;
      const callIndex = requests.length;
      requests.push(parsed);
      const reply = responder(parsed, callIndex);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: reply.content },
              finish_reason: reply.finish_reason,
            },
          ],
        }),
      );
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind local loopback mock endpoint');
  }

  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      }),
  };
}

interface CorpusPassage {
  id: string;
  category: string;
  title: string;
  source: string;
  referenceStandard: string;
  referenceConcise: string;
  acceptableVariants: readonly string[];
  terminology: readonly ConfirmedTermExpectation[];
  allowHighFactDensityException: boolean;
  maxConciseCompressionRatio: number;
}

interface SyntheticDefectCase {
  id: string;
  defectClass: string;
  passageId: string;
  style: string;
  alignmentSource: string;
  expectedCount: number;
  isTruncatedUnclosed: boolean;
  lateDuplicateConflict: boolean;
  source: string;
  corruptedTranslation: string;
  expectedIssueCodes: readonly string[];
  expectedBlocked: boolean;
  expectedConciseFallback: boolean;
}

interface TranslationCorpus {
  version: string;
  frozenAt: string;
  passages: readonly CorpusPassage[];
  conciseBenchmarkPassages: readonly CorpusPassage[];
  syntheticDefectCases: readonly SyntheticDefectCase[];
}

const CORPUS: TranslationCorpus = corpusJson;
const ALL_PASSAGES: readonly CorpusPassage[] = [
  ...CORPUS.passages,
  ...CORPUS.conciseBenchmarkPassages,
];
const PASSAGE_BY_ID = new Map<string, CorpusPassage>(
  ALL_PASSAGES.map((passage) => [passage.id, passage]),
);

const STRUCTURAL_ALIGNMENT_CLASSES = new Set([
  'missing_section',
  'truncated_unclosed',
  'late_duplicate_conflict',
  'positional_json_multi',
  'line_split_multi',
]);

const CORPUS_ISSUE_CODE_MAP: Readonly<Record<string, readonly QualityIssueCode[]>> = {
  missing_section: ['EMPTY_TRANSLATION'],
  truncated_unclosed: ['TRUNCATED_UNCLOSED'],
  late_duplicate_conflict: ['LATE_DUPLICATE_CONFLICT'],
  positional_json_multi: ['UNVERIFIED_POSITIONAL_ALIGNMENT'],
  line_split_multi: ['UNVERIFIED_POSITIONAL_ALIGNMENT'],
  untranslated_echo: ['UNTRANSLATED_ECHO'],
  code_span_mutated: ['CODE_SPAN_MUTATED'],
  command_dropped: ['COMMAND_OR_FLAG_DROPPED', 'CODE_SPAN_MUTATED'],
  url_dropped: ['URL_DROPPED'],
  ip_dropped: ['IP_DROPPED'],
  port_dropped: ['PORT_DROPPED'],
  date_dropped: ['DATE_DROPPED'],
  version_dropped: ['VERSION_DROPPED'],
  number_dropped: ['NUMBER_DROPPED'],
  list_count_mismatch: ['LIST_COUNT_MISMATCH'],
  negation_dropped: ['NEGATION_DROPPED'],
  conditional_dropped: ['CONDITIONAL_DROPPED'],
  terminology_violation: ['TERMINOLOGY_VIOLATION'],
  unbalanced_highlight: ['UNBALANCED_HIGHLIGHT_MARKUP'],
};

function mapAlignmentSource(rawAlignment: string): SectionAlignmentSource {
  if (rawAlignment === 'explicit_markers') {
    return 'section_marker';
  }
  const validSources: readonly SectionAlignmentSource[] = [
    'section_marker',
    'keyed_json',
    'numbered_list',
    'single_item',
    'positional_json',
    'line_split',
    'legacy_cache',
    'user_revision',
  ];
  const matched = validSources.find((candidate) => candidate === rawAlignment);
  if (!matched) {
    throw new Error(`Unsupported alignmentSource in corpus: ${rawAlignment}`);
  }
  return matched;
}

describe('translation-quality acceptance, permissions, and Tier 1 benchmark', () => {
  describe('1. 5-tier getAcceptancePermissions matrix', () => {
    const expectedMatrix: Readonly<Record<AcceptanceTier, SectionAcceptancePermissions>> = {
      accepted: {
        canFinalizeDom: true,
        canWriteMemoryCache: true,
        canWriteIdbCache: true,
        canSeedContext: true,
      },
      legacy_revalidated_ok: {
        canFinalizeDom: true,
        canWriteMemoryCache: true,
        canWriteIdbCache: false,
        canSeedContext: true,
      },
      legacy_flagged: {
        canFinalizeDom: true,
        canWriteMemoryCache: false,
        canWriteIdbCache: false,
        canSeedContext: false,
      },
      provisional: {
        canFinalizeDom: false,
        canWriteMemoryCache: false,
        canWriteIdbCache: false,
        canSeedContext: false,
      },
      failed: {
        canFinalizeDom: false,
        canWriteMemoryCache: false,
        canWriteIdbCache: false,
        canSeedContext: false,
      },
    };

    it('returns the exact permissions for all 5 AcceptanceTier values', () => {
      const tiers: readonly AcceptanceTier[] = [
        'accepted',
        'legacy_revalidated_ok',
        'legacy_flagged',
        'provisional',
        'failed',
      ];
      for (const tier of tiers) {
        expect(getAcceptancePermissions(tier)).toEqual(expectedMatrix[tier]);
      }
    });

    it('synchronizes evaluateSectionAcceptance().permissions with each resulting tier', () => {
      const acceptedRes = evaluateSectionAcceptance({
        sourceText: 'Keep port 443 open on 10.0.0.5.',
        translationText: '在 10.0.0.5 上保持端口 443 开放。',
        alignmentSource: 'section_marker',
      });
      expect(acceptedRes.tier).toBe('accepted');
      expect(acceptedRes.permissions).toEqual(expectedMatrix.accepted);

      const legacyOkRes = evaluateSectionAcceptance({
        sourceText: 'Keep port 443 open on 10.0.0.5.',
        translationText: '在 10.0.0.5 上保持端口 443 开放。',
        alignmentSource: 'legacy_cache',
        isLegacyCacheRead: true,
      });
      expect(legacyOkRes.tier).toBe('legacy_revalidated_ok');
      expect(legacyOkRes.permissions).toEqual(expectedMatrix.legacy_revalidated_ok);

      const legacyFlaggedRes = evaluateSectionAcceptance({
        sourceText: 'Keep port 443 open on 10.0.0.5.',
        translationText: '保持入口开放。',
        alignmentSource: 'legacy_cache',
        isLegacyCacheRead: true,
      });
      expect(legacyFlaggedRes.tier).toBe('legacy_flagged');
      expect(legacyFlaggedRes.permissions).toEqual(expectedMatrix.legacy_flagged);

      const provisionalRes = evaluateSectionAcceptance({
        sourceText: 'First paragraph.\n\nSecond paragraph.',
        translationText: '第一段。\n\n第二段。',
        expectedCount: 2,
        alignmentSource: 'line_split',
      });
      expect(provisionalRes.tier).toBe('provisional');
      expect(provisionalRes.permissions).toEqual(expectedMatrix.provisional);

      const failedRes = evaluateSectionAcceptance({
        sourceText: 'Keep port 443 open.',
        translationText: '',
        alignmentSource: 'section_marker',
      });
      expect(failedRes.tier).toBe('failed');
      expect(failedRes.permissions).toEqual(expectedMatrix.failed);
    });
  });

  describe('2. Frozen 10-domain + concise corpus valid reference translations & variants', () => {
    it('contains 12 domain passages + 3 concise passages (>= 45 valid translations) and passes with <= 2% FP rate and semanticVerified === false', () => {
      expect(CORPUS.passages).toHaveLength(12);
      expect(CORPUS.conciseBenchmarkPassages).toHaveLength(3);

      let totalValid = 0;
      let falsePositives = 0;
      const fpDetails: string[] = [];

      for (const passage of ALL_PASSAGES) {
        const candidates = [
          { label: 'referenceStandard', style: 'standard', text: passage.referenceStandard },
          { label: 'referenceConcise', style: 'concise', text: passage.referenceConcise },
          ...passage.acceptableVariants.map((variant, idx) => ({
            label: `acceptableVariants[${idx}]`,
            style: 'standard',
            text: variant,
          })),
        ];

        for (const candidate of candidates) {
          totalValid += 1;
          const result = evaluateSectionAcceptance({
            sourceText: passage.source,
            translationText: candidate.text,
            style: candidate.style,
            alignmentSource: 'section_marker',
            confirmedTerms: passage.terminology,
          });

          expect(result.checks.semanticVerified).toBe(false);

          if (!result.accepted || result.tier !== 'accepted' || result.issues.length > 0) {
            falsePositives += 1;
            fpDetails.push(
              `${passage.id}:${candidate.label} -> ${result.tier} (${result.issues.map((i) => i.code).join(',')})`,
            );
          }

          const expectedStatus =
            passage.terminology.length > 0 ? 'terminology_passed' : 'facts_passed';
          expect(result.accepted, `${passage.id}:${candidate.label}`).toBe(true);
          expect(result.tier, `${passage.id}:${candidate.label}`).toBe('accepted');
          expect(result.status, `${passage.id}:${candidate.label}`).toBe(expectedStatus);
          expect(result.issues, `${passage.id}:${candidate.label}`).toEqual([]);
          expect(result.conciseFallbackRecommended, `${passage.id}:${candidate.label}`).toBe(
            false,
          );
        }
      }

      expect(totalValid).toBeGreaterThanOrEqual(45);
      expect(totalValid).toBe(60);
      expect(fpDetails).toEqual([]);
      expect(falsePositives / totalValid).toBeLessThanOrEqual(0.02);
      expect(falsePositives).toBe(0);
    });

    it('satisfies reference concise visible-character compression budgets and high-fact-density exceptions', () => {
      for (const passage of ALL_PASSAGES) {
        const stdVisible = stripSafeInlineMarkup(passage.referenceStandard, {
          enableHighlights: true,
        });
        const conVisible = stripSafeInlineMarkup(passage.referenceConcise, {
          enableHighlights: true,
        });
        const ratio = conVisible.length / stdVisible.length;

        expect(ratio, `${passage.id} concise compression ratio`).toBeLessThanOrEqual(
          passage.maxConciseCompressionRatio,
        );
        if (!passage.allowHighFactDensityException) {
          expect(passage.maxConciseCompressionRatio).toBeLessThanOrEqual(0.7);
          expect(ratio, `${passage.id} prose ratio`).toBeLessThanOrEqual(0.7);
        }
      }
    });

    it('produces zero false negation/conditional positives on non-negating idioms ("not only ... but also", etc.)', () => {
      const idiomPassage = PASSAGE_BY_ID.get('technical_docs_idiom_non_negation');
      expect(idiomPassage).toBeDefined();
      if (!idiomPassage) return;

      const anchors = extractFactAnchors(idiomPassage.source);
      expect(anchors.hasStrongNegation).toBe(false);
      expect(anchors.negationCues).toEqual([]);

      const idiomExamples = [
        'Not only does the cache persist assets, but it also lowers latency by 25%.',
        'No wonder the service stays responsive, no matter how busy traffic gets.',
        'Check whether the port 443 socket is ready or not; it behaves as if local, even if remote.',
        'The upgrade delivered no less than 40% throughput gains with no doubt about stability.',
      ];

      for (const sample of idiomExamples) {
        const sampleAnchors = extractFactAnchors(sample);
        expect(sampleAnchors.hasStrongNegation, sample).toBe(false);
        expect(sampleAnchors.hasStrongConditional, sample).toBe(false);
      }
    });
  });

  describe('3. Per-class synthetic defect-injection holdout suite (30 cases across 19 classes)', () => {
    it('covers all 30 synthetic defect cases and passes per-class recall thresholds + exact issue codes + conciseFallbackRecommended', () => {
      expect(CORPUS.syntheticDefectCases).toHaveLength(30);

      const casesByClass = new Map<string, SyntheticDefectCase[]>();
      for (const defectCase of CORPUS.syntheticDefectCases) {
        const list = casesByClass.get(defectCase.defectClass) ?? [];
        list.push(defectCase);
        casesByClass.set(defectCase.defectClass, list);
      }

      expect(casesByClass.size).toBe(19);

      for (const [defectClass, groupCases] of casesByClass.entries()) {
        let detectedInClass = 0;

        for (const defectCase of groupCases) {
          const passage = PASSAGE_BY_ID.get(defectCase.passageId);
          const alignmentSource = mapAlignmentSource(defectCase.alignmentSource);

          const result = evaluateSectionAcceptance({
            sourceText: defectCase.source,
            translationText: defectCase.corruptedTranslation,
            expectedCount: defectCase.expectedCount,
            style: defectCase.style,
            alignmentSource,
            isTruncatedUnclosed: defectCase.isTruncatedUnclosed,
            lateDuplicateConflict: defectCase.lateDuplicateConflict,
            confirmedTerms: passage?.terminology,
          });

          const expectedMappedCodes = defectCase.expectedIssueCodes.flatMap(
            (code) => CORPUS_ISSUE_CODE_MAP[code] ?? [],
          );
          expect(expectedMappedCodes.length, defectCase.id).toBeGreaterThan(0);

          const emittedCodes = new Set(result.issues.map((issue) => issue.code));
          const hasExpectedIssueCode = expectedMappedCodes.some((code) => emittedCodes.has(code));
          expect(
            hasExpectedIssueCode,
            `${defectCase.id}: expected one of [${expectedMappedCodes.join(', ')}], got [${Array.from(emittedCodes).join(', ')}]`,
          ).toBe(true);

          expect(
            result.conciseFallbackRecommended,
            `${defectCase.id} conciseFallbackRecommended`,
          ).toBe(defectCase.expectedConciseFallback);

          if (defectClass === 'unbalanced_highlight') {
            expect(result.status, defectCase.id).toBe('potential_ambiguity');
            expect(
              result.issues.some(
                (issue) =>
                  issue.code === 'UNBALANCED_HIGHLIGHT_MARKUP' && issue.severity === 'warning',
              ),
              defectCase.id,
            ).toBe(true);
            if (hasExpectedIssueCode) {
              detectedInClass += 1;
            }
          } else {
            expect(result.accepted, `${defectCase.id} must be rejected`).toBe(false);
            expect(result.permissions.canWriteIdbCache, defectCase.id).toBe(false);
            expect(result.permissions.canWriteMemoryCache, defectCase.id).toBe(false);
            expect(result.permissions.canSeedContext, defectCase.id).toBe(false);
            expect(
              result.issues.some((issue) => issue.severity === 'blocking'),
              defectCase.id,
            ).toBe(true);
            if (hasExpectedIssueCode && !result.accepted) {
              detectedInClass += 1;
            }
          }
        }

        const recall = detectedInClass / groupCases.length;
        const requiredRecall = STRUCTURAL_ALIGNMENT_CLASSES.has(defectClass) ? 1.0 : 0.99;
        expect(recall, `Per-class recall for ${defectClass}`).toBeGreaterThanOrEqual(
          requiredRecall,
        );
        expect(recall, `Full detection for ${defectClass}`).toBe(1.0);
      }
    });
  });

  describe('4. Explicit F-004 batch structural checks via detectBatchStructuralIssues', () => {
    it('flags equal-count swaps (["B", "A"]) under positional_json and line_split', () => {
      const sources = [
        'Deploy release v2.4.1 with strict TLS enabled on port 8443.',
        'If health probes fail, revert immediately to revision 3 on port 9090.',
      ];
      const swappedTranslations = [
        '如果健康探针检查失败，请立即在端口 9090 回滚至第 3 版。',
        '在端口 8443 上部署启用严格 TLS 的 v2.4.1 版本。',
      ];

      const positionalRes = detectBatchStructuralIssues({
        sources,
        translations: swappedTranslations,
        alignmentSource: 'positional_json',
      });
      expect(positionalRes.hasBlockingMismatch).toBe(true);
      expect(positionalRes.suspectedSwapOrDuplicateIndices).toEqual([0, 1]);

      const lineSplitRes = detectBatchStructuralIssues({
        sources,
        translations: swappedTranslations,
        alignmentSource: 'line_split',
      });
      expect(lineSplitRes.hasBlockingMismatch).toBe(true);
      expect(lineSplitRes.suspectedSwapOrDuplicateIndices).toEqual([0, 1]);

      // Even under section_marker, swapped anchors across equal-count sections must still be flagged
      const markerSwapRes = detectBatchStructuralIssues({
        sources,
        translations: swappedTranslations,
        alignmentSource: 'section_marker',
      });
      expect(markerSwapRes.hasBlockingMismatch).toBe(true);
      expect(markerSwapRes.suspectedSwapOrDuplicateIndices).toEqual([0, 1]);
    });

    it('flags split+merge with unchanged section count', () => {
      const sources = [
        'One-shot prompting stabilizes JSON keys across 128,000-token context windows.',
        'Pairing with temperature 0.2 further limits variance.',
      ];
      // Sentence 1 split and merged into index 1 while maintaining total count = 2
      const splitMergedTranslations = [
        '单示例（one-shot）提示可稳定 JSON 键名。',
        '它在 128,000 词元上下文窗口内运行，并与 0.2 的温度参数配合以降低波动。',
      ];

      const res = detectBatchStructuralIssues({
        sources,
        translations: splitMergedTranslations,
        alignmentSource: 'line_split',
      });
      expect(res.hasBlockingMismatch).toBe(true);
      expect(res.missingIndices).toEqual([]);
      expect(res.suspectedSwapOrDuplicateIndices).toEqual([0, 1]);
    });

    it('flags late duplicate marker conflicts (lateDuplicateIndices)', () => {
      const res = detectBatchStructuralIssues({
        sources: ['Section one on port 443.', 'Section two on port 8443.'],
        translations: ['端口 443 上的第一节。', '端口 8443 上的第二节。'],
        alignmentSource: 'section_marker',
        lateDuplicateIndices: new Set([0]),
      });

      expect(res.hasBlockingMismatch).toBe(true);
      expect(res.duplicateConflictedIndices).toEqual([0]);
    });

    it('flags identical duplicated translations across distinct paragraphs', () => {
      const res = detectBatchStructuralIssues({
        sources: [
          'Municipal transit agencies replaced 420 diesel buses.',
          'Local utilities upgraded substation transformers before summer.',
        ],
        translations: [
          '市政交通机构替换了 420 辆柴油公交车。',
          '市政交通机构替换了 420 辆柴油公交车。',
        ],
        alignmentSource: 'section_marker',
      });

      expect(res.hasBlockingMismatch).toBe(true);
      expect(res.suspectedSwapOrDuplicateIndices).toEqual([0, 1]);
    });

    it('allows clean aligned sections with explicit section_marker / keyed_json / numbered_list and flags missing or extra counts', () => {
      const cleanSources = [
        'Run `lumina-ctl deploy` on port 8443.',
        'Verify logs on https://docs.example.org/logs.',
      ];
      const cleanTranslations = [
        '在端口 8443 上运行 `lumina-ctl deploy`。',
        '在 https://docs.example.org/logs 核对日志。',
      ];

      for (const alignmentSource of ['section_marker', 'keyed_json', 'numbered_list'] as const) {
        const okRes = detectBatchStructuralIssues({
          sources: cleanSources,
          translations: cleanTranslations,
          alignmentSource,
        });
        expect(okRes.hasBlockingMismatch, alignmentSource).toBe(false);
        expect(okRes.missingIndices).toEqual([]);
        expect(okRes.duplicateConflictedIndices).toEqual([]);
        expect(okRes.suspectedSwapOrDuplicateIndices).toEqual([]);
      }

      const missingRes = detectBatchStructuralIssues({
        sources: cleanSources,
        translations: [cleanTranslations[0], ''],
        alignmentSource: 'section_marker',
      });
      expect(missingRes.hasBlockingMismatch).toBe(true);
      expect(missingRes.missingIndices).toEqual([1]);

      const extraRes = detectBatchStructuralIssues({
        sources: cleanSources,
        translations: [...cleanTranslations, '多余第三段'],
        alignmentSource: 'section_marker',
      });
      expect(extraRes.hasBlockingMismatch).toBe(true);
    });
  });

  describe('5. Legacy cache read-time revalidation (isLegacyCacheRead: true)', () => {
    it('classifies clean historical hit as legacy_revalidated_ok with no IDB rewrite', () => {
      const result = evaluateSectionAcceptance({
        sourceText:
          'Administrators must never expose port 22 on 10.24.8.12 and must follow https://docs.example.org/hardening.',
        translationText:
          '管理员绝不能将 10.24.8.12 上的端口 22 暴露出去，且必须遵循 https://docs.example.org/hardening。',
        alignmentSource: 'legacy_cache',
        isLegacyCacheRead: true,
      });

      expect(result.accepted).toBe(true);
      expect(result.tier).toBe('legacy_revalidated_ok');
      expect(result.status).toBe('semantic_unverified');
      expect(result.checks.semanticVerified).toBe(false);
      expect(result.checks.alignmentAuthoritative).toBe(false);
      expect(result.permissions).toEqual({
        canFinalizeDom: true,
        canWriteMemoryCache: true,
        canWriteIdbCache: false,
        canSeedContext: true,
      });
    });

    it('classifies corrupted historical hit as legacy_flagged with potential_ambiguity and blocked cache/context propagation', () => {
      const result = evaluateSectionAcceptance({
        sourceText:
          'Administrators must never expose port 22 on 10.24.8.12 and must keep 99.5% uptime.',
        translationText: '管理员可以开放主机连接并保持高可用性。',
        alignmentSource: 'legacy_cache',
        isLegacyCacheRead: true,
      });

      expect(result.accepted).toBe(false);
      expect(result.tier).toBe('legacy_flagged');
      expect(result.status).toBe('potential_ambiguity');
      expect(result.checks.semanticVerified).toBe(false);
      expect(result.permissions).toEqual({
        canFinalizeDom: true,
        canWriteMemoryCache: false,
        canWriteIdbCache: false,
        canSeedContext: false,
      });
      expect(result.issues.map((issue) => issue.code)).toEqual(
        expect.arrayContaining(['IP_DROPPED', 'PORT_DROPPED', 'NUMBER_DROPPED', 'NEGATION_DROPPED']),
      );
    });
  });

  describe('6. User revision handling (isUserRevised: true)', () => {
    it('accepts non-empty user revision with user_revised status and accepted tier', () => {
      const result = evaluateSectionAcceptance({
        sourceText: 'Keep port 443 open with 99.9% SLA.',
        translationText: '由人工校对后的最终中文译文（保留核心说明）。',
        alignmentSource: 'user_revision',
        isUserRevised: true,
      });

      expect(result.accepted).toBe(true);
      expect(result.tier).toBe('accepted');
      expect(result.status).toBe('user_revised');
      expect(result.checks.alignmentAuthoritative).toBe(true);
      expect(result.checks.semanticVerified).toBe(false);
      expect(result.permissions).toEqual({
        canFinalizeDom: true,
        canWriteMemoryCache: true,
        canWriteIdbCache: true,
        canSeedContext: true,
      });
    });

    it('rejects empty user revision as failed', () => {
      const result = evaluateSectionAcceptance({
        sourceText: 'Keep port 443 open.',
        translationText: '   ',
        alignmentSource: 'user_revision',
        isUserRevised: true,
      });

      expect(result.accepted).toBe(false);
      expect(result.tier).toBe('failed');
      expect(result.status).toBe('failed');
      expect(result.issues[0]?.code).toBe('EMPTY_TRANSLATION');
      expect(result.permissions).toEqual(getAcceptancePermissions('failed'));
    });
  });

  describe('7. A3 F-005 exact rule-pass status emission matrix (checks.semanticVerified always false)', () => {
    it('emits terminology_passed, facts_passed, structure_passed, and completeness_passed according to highest verified check', () => {
      // 1. terminology_passed: confirmed term matched & verified
      const termRes = evaluateSectionAcceptance({
        sourceText: 'Zero Trust isolates lateral movement across internal services.',
        translationText: '零信任可隔离内部服务间的横向移动。',
        expectedCount: 2,
        alignmentSource: 'section_marker',
        confirmedTerms: [{ sourceTerm: 'Zero Trust', targetTranslation: '零信任' }],
      });
      expect(termRes.tier).toBe('accepted');
      expect(termRes.status).toBe('terminology_passed');
      expect(termRes.checks.terminology).toBe(true);
      expect(termRes.checks.semanticVerified).toBe(false);

      // 2. facts_passed: extractable fact anchors present & verified (no confirmed terms)
      const factsRes = evaluateSectionAcceptance({
        sourceText: 'Keep port 443 open on 10.0.0.5 with TLS v1.3.',
        translationText: '在 10.0.0.5 上开启端口 443 并启用 TLS v1.3。',
        expectedCount: 2,
        alignmentSource: 'section_marker',
      });
      expect(factsRes.tier).toBe('accepted');
      expect(factsRes.status).toBe('facts_passed');
      expect(factsRes.checks.facts).toBe(true);
      expect(factsRes.checks.semanticVerified).toBe(false);

      // 3. structure_passed: multi-section authoritative alignment on plain prose without fact anchors or matched confirmed terms
      const structRes = evaluateSectionAcceptance({
        sourceText: 'Modern browsers isolate tabs into separate operating system processes.',
        translationText: '现代浏览器会将不同标签页隔离到独立的操作系统进程中。',
        expectedCount: 3,
        alignmentSource: 'section_marker',
        confirmedTerms: [{ sourceTerm: 'Unmatched Term', targetTranslation: '未命中术语' }],
      });
      expect(structRes.tier).toBe('accepted');
      expect(structRes.status).toBe('structure_passed');
      expect(structRes.checks.structure).toBe(true);
      expect(structRes.checks.alignmentAuthoritative).toBe(true);
      expect(structRes.checks.semanticVerified).toBe(false);

      // 4. completeness_passed: single-section plain prose with no fact anchors or matched confirmed terms
      const completeRes = evaluateSectionAcceptance({
        sourceText: 'Calm typography makes dense documentation easier to scan.',
        translationText: '克制的排版能让密集文档更易于浏览。',
        expectedCount: 1,
        alignmentSource: 'single_item',
      });
      expect(completeRes.tier).toBe('accepted');
      expect(completeRes.status).toBe('completeness_passed');
      expect(completeRes.checks.completeness).toBe(true);
      expect(completeRes.checks.semanticVerified).toBe(false);

      // 5. Non-accepted / special statuses remain unchanged with semanticVerified === false
      const legacyOk = evaluateSectionAcceptance({
        sourceText: 'Calm typography makes dense documentation easier to scan.',
        translationText: '克制的排版能让密集文档更易于浏览。',
        alignmentSource: 'legacy_cache',
        isLegacyCacheRead: true,
      });
      expect(legacyOk.tier).toBe('legacy_revalidated_ok');
      expect(legacyOk.status).toBe('semantic_unverified');
      expect(legacyOk.checks.semanticVerified).toBe(false);

      const warningRes = evaluateSectionAcceptance({
        sourceText: 'Calm typography makes dense documentation easier to scan.',
        translationText: '克制的排版能让[[hl]]密集文档更易于浏览。',
        alignmentSource: 'section_marker',
      });
      expect(warningRes.tier).toBe('accepted');
      expect(warningRes.status).toBe('potential_ambiguity');
      expect(warningRes.checks.semanticVerified).toBe(false);

      const failedRes = evaluateSectionAcceptance({
        sourceText: 'Keep port 443 open.',
        translationText: '保持端口开放。',
        alignmentSource: 'section_marker',
      });
      expect(failedRes.tier).toBe('failed');
      expect(failedRes.status).toBe('failed');
      expect(failedRes.checks.semanticVerified).toBe(false);

      const revisedRes = evaluateSectionAcceptance({
        sourceText: 'Keep port 443 open.',
        translationText: '人工校对译文。',
        alignmentSource: 'user_revision',
        isUserRevised: true,
      });
      expect(revisedRes.tier).toBe('accepted');
      expect(revisedRes.status).toBe('user_revised');
      expect(revisedRes.checks.semanticVerified).toBe(false);
    });
  });

  describe('8. A1 F-006 explicit (encoding, scenario) pair matrix across live stream & RPC batch paths', () => {
    it('passes all 19 required (encoding, scenario) pairs on BOTH live stream and RPC batch paths with zero accepted merge/split sections', async () => {
      const bench = await loadTranslationBenchmarkModule();
      const matrix = bench.evaluateStructuralEncodingMatrix(corpusJson, PRODUCTION_TQ_BUNDLE);

      expect(matrix.passed).toBe(true);
      expect(matrix.requiredPairsComplete).toBe(true);
      expect(matrix.missingPairs).toEqual([]);
      expect(matrix.failedPairs).toEqual([]);
      expect(matrix.passedPairCount).toBe(bench.REQUIRED_STRUCTURAL_ENCODING_SCENARIO_PAIRS.length);
      expect(matrix.requiredPairCount).toBe(19);
      expect(bench.REQUIRED_DEFECT_ENCODING_SCENARIO_PAIRS).toHaveLength(16);
      expect(matrix.cleanAcceptedFalsePositives).toBe(0);
      expect(matrix.passedCases).toBe(matrix.totalCases);

      // Every single structural encoding fixture must run BOTH live stream and RPC/batch paths
      for (const row of matrix.cases) {
        expect(row.passed, `${row.id}: ${row.failures.join('; ')}`).toBe(true);
        expect(row.parserPathsExecuted, row.id).toEqual(['stream_parser', 'batch_detailed']);
      }

      // All 3 equal-count merge/split encodings must fail acceptance on BOTH affected sections
      for (const encoding of ['section_marker', 'keyed_json', 'numbered_list']) {
        const mergeCase = matrix.cases.find(
          (row) => row.encoding === encoding && row.scenario === 'merge_split_equal_count',
        );
        expect(mergeCase, `Missing merge_split_equal_count fixture for ${encoding}`).toBeDefined();
        expect(mergeCase?.observedTiers, `${encoding} merge_split_equal_count tiers`).toEqual([
          'failed',
          'failed',
        ]);
      }
    });

    it('fails explicitly if any required (encoding, scenario) pair is omitted from corpus', async () => {
      const bench = await loadTranslationBenchmarkModule();
      const truncatedCorpus = {
        ...corpusJson,
        structuralEncodingCases: corpusJson.structuralEncodingCases.filter(
          (item) => item.id !== 'enc_keyed_json_merge_split_equal_count',
        ),
      };

      const matrix = bench.evaluateStructuralEncodingMatrix(truncatedCorpus, PRODUCTION_TQ_BUNDLE);
      expect(matrix.passed).toBe(false);
      expect(matrix.requiredPairsComplete).toBe(false);
      expect(matrix.missingPairs).toContain('keyed_json:merge_split_equal_count');
    });
  });

  describe('9. A1 F-007 + A3 F-010 Tier 2 live runner production prompts and finish_reason propagation', () => {
    const activeServers: MockLoopbackEndpoint[] = [];

    afterEach(async () => {
      while (activeServers.length > 0) {
        const srv = activeServers.pop();
        if (srv) {
          await srv.close();
        }
      }
    });

    const sampleBatch: readonly Tier2HoldoutPassageLike[] = [
      {
        id: 'local_test_p1',
        category: 'cloud_operations',
        title: 'Edge Gateway Failover',
        source:
          'On July 9, 2026, gateway 192.0.2.45 experienced a 22-minute outage across 6 availability zones.',
        keyFacts: ['Outage lasted 22 minutes across 6 availability zones.'],
        negationConditionalRelations: [],
        terminology: [
          { sourceTerm: 'availability zones', targetTranslation: '可用区', alternatives: [] },
        ],
        factDensityException: false,
        maxConciseCompressionRatio: 0.7,
      },
      {
        id: 'local_test_p2',
        category: 'devops_runbook',
        title: 'Drain Guardrail',
        source:
          'Operators must not drain node 10.42.19.8 unless at least 2 healthy replicas remain on port 8080.',
        keyFacts: ['Do not drain node 10.42.19.8 unless at least 2 replicas remain on port 8080.'],
        negationConditionalRelations: [
          'must not drain unless at least 2 healthy replicas remain on port 8080',
        ],
        terminology: [],
        factDensityException: true,
        maxConciseCompressionRatio: 0.95,
      },
    ];

    it('sends exact production buildSectionedBatchMessages for both standard and concise styles and accepts finish_reason="stop"', async () => {
      const bench = await loadTranslationBenchmarkModule();
      const server = await startMockOpenAiEndpoint((req) => {
        const isConcise = req.messages.some(
          (m) => m.role === 'system' && m.content.includes('STYLE (CONCISE PLAIN-LANGUAGE'),
        );
        const content = isConcise
          ? [
              '<<<P1>>>',
              '2026-07-09，网关 192.0.2.45 故障 22 分钟，波及 6 个可用区。',
              '<<<P2>>>',
              '除非端口 8080 至少留 2 个健康副本，否则不得排空节点 10.42.19.8。',
            ].join('\n')
          : [
              '<<<P1>>>',
              '2026 年 7 月 9 日，网关 192.0.2.45 在 6 个可用区范围内发生了持续 22 分钟的中断。',
              '<<<P2>>>',
              '除非端口 8080 上至少保留 2 个健康副本，否则运维人员不得排空节点 10.42.19.8。',
            ].join('\n');
        return { content, finish_reason: 'stop' };
      });
      activeServers.push(server);

      for (const style of ['standard', 'concise'] as const) {
        const result = await bench.runTier2CandidateBatch({
          batchPassages: sampleBatch,
          style,
          candidateConfig: {
            baseUrl: server.baseUrl,
            apiKey: '',
            model: 'gpt-4o-mini',
            temperature: 0.2,
          },
          tq: PRODUCTION_TQ_BUNDLE,
        });

        const expectedMessages = buildSectionedBatchMessages(
          sampleBatch.map((p) => p.source),
          bench.buildTier2BatchTitle(sampleBatch),
          style,
          bench.buildTier2BatchContextBefore(sampleBatch),
        );

        const outbound = server.requests[server.requests.length - 1];
        expect(outbound.messages).toEqual(expectedMessages);
        expect(outbound.messages[1]?.content).toContain('<<<P1>>>');
        expect(outbound.messages[1]?.content).toContain('<<<P2>>>');
        expect(outbound.messages[1]?.content).toContain('<untrusted_source>');
        expect(outbound.messages[1]?.content).toContain('[Terms] availability zones => 可用区');

        expect(result.finishReason).toBe('stop');
        expect(result.truncated).toBe(false);
        expect(result.batchStructural.hasBlockingMismatch).toBe(false);
        expect(result.sectionEvaluations).toHaveLength(2);
        for (const sec of result.sectionEvaluations) {
          expect(sec.evaluation.accepted, `${style} section ${sec.index}`).toBe(true);
          expect(sec.evaluation.tier, `${style} section ${sec.index}`).toBe('accepted');
          expect(sec.evaluation.issues, `${style} section ${sec.index}`).toEqual([]);
          expect(sec.evaluation.permissions.canWriteIdbCache).toBe(true);
        }
      }
    });

    it('propagates finish_reason="length" and "max_tokens" as truncated=true into parser finalization and emits TRUNCATED_UNCLOSED', async () => {
      const bench = await loadTranslationBenchmarkModule();
      expect(bench.isTruncatedFinishReason('length')).toBe(true);
      expect(bench.isTruncatedFinishReason('max_tokens')).toBe(true);
      expect(bench.isTruncatedFinishReason('stop')).toBe(false);

      for (const finishReason of ['length', 'max_tokens'] as const) {
        const server = await startMockOpenAiEndpoint(() => ({
          content: [
            '<<<P1>>>',
            '2026 年 7 月 9 日，网关 192.0.2.45 在 6 个可用区范围内发生了持续 22 分钟的中断。',
            '<<<P2>>>',
            '除非端口 8080 上至少保留 2 个健康副本，否则不得排空节点 10.42.19.8',
          ].join('\n'),
          finish_reason: finishReason,
        }));
        activeServers.push(server);

        const result = await bench.runTier2CandidateBatch({
          batchPassages: sampleBatch,
          style: 'standard',
          candidateConfig: {
            baseUrl: server.baseUrl,
            apiKey: '',
            model: 'gpt-4o-mini',
            temperature: 0.2,
          },
          tq: PRODUCTION_TQ_BUNDLE,
        });

        expect(result.finishReason).toBe(finishReason);
        expect(result.truncated).toBe(true);
        expect(result.batchStructural.hasBlockingMismatch).toBe(true);

        // Section 0 was explicitly closed by <<<P2>>> before truncation
        expect(result.sectionEvaluations[0]?.evaluation.tier).toBe('accepted');
        // Unclosed trailing section 1 MUST be discarded by finalizeDetailed({ truncated: true })
        // and rejected with TRUNCATED_UNCLOSED instead of being scored as complete!
        const trailing = result.sectionEvaluations[1];
        expect(trailing?.entry).toBeNull();
        expect(trailing?.evaluation.accepted).toBe(false);
        expect(trailing?.evaluation.tier).toBe('failed');
        expect(trailing?.evaluation.permissions.canFinalizeDom).toBe(false);
        expect(trailing?.evaluation.permissions.canWriteIdbCache).toBe(false);
        expect(trailing?.evaluation.issues.map((issue) => issue.code)).toEqual(
          expect.arrayContaining(['TRUNCATED_UNCLOSED', 'EMPTY_TRANSLATION']),
        );
      }
    });

    it('preserves tier2.status="UNVERIFIED" without judge credentials while still flagging truncated candidate responses', async () => {
      const bench = await loadTranslationBenchmarkModule();
      const server = await startMockOpenAiEndpoint(() => ({
        content: [
          '<<<P1>>>',
          '第一段完整译文。',
          '<<<P2>>>',
          '第二段完整译文。',
          '<<<P3>>>',
          '第三段被截断',
        ].join('\n'),
        finish_reason: 'length',
      }));
      activeServers.push(server);

      const liveResult = await bench.evaluateLiveTier2(corpusJson, PRODUCTION_TQ_BUNDLE, {
        LUMINAREAD_BENCH_BASE_URL: server.baseUrl,
        LUMINAREAD_BENCH_MODEL: 'gpt-4o-mini',
      });

      expect(liveResult.executed).toBe(true);
      expect(liveResult.status).toBe('UNVERIFIED');
      expect(liveResult.passed).toBe(false);
      expect(liveResult.productionPromptSource).toBe(
        'src/llm/prompts.ts#buildSectionedBatchMessages',
      );
      expect(liveResult.truncatedBatches).toBe(4);
      expect(liveResult.passages[2]?.standard.truncated).toBe(true);
      expect(liveResult.passages[2]?.standard.tier).toBe('failed');
      expect(liveResult.passages[2]?.standard.issues).toContain('TRUNCATED_UNCLOSED:blocking');
      expect(liveResult.passages[2]?.concise.truncated).toBe(true);
      expect(liveResult.passages[2]?.concise.tier).toBe('failed');
      expect(liveResult.passages[2]?.concise.issues).toContain('TRUNCATED_UNCLOSED:blocking');
    });
  });
});
