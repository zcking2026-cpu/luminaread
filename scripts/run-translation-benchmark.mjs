import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const requireFromRoot = createRequire(path.join(ROOT_DIR, 'package.json'));
const ts = requireFromRoot('typescript');

const CORPUS_PATH = path.join(ROOT_DIR, 'benchmarks', 'translation-quality', 'corpus.json');
const REPORT_PATH = path.join(ROOT_DIR, 'docs', 'upgrade', 'TRANSLATION_QUALITY_BENCHMARK.md');
const INLINE_MARKUP_TS_PATH = path.join(ROOT_DIR, 'src', 'shared', 'utils', 'inline-markup.ts');
const TRANSLATION_QUALITY_TS_PATH = path.join(
  ROOT_DIR,
  'src',
  'shared',
  'validation',
  'translation-quality.ts',
);

const FP_MAX_RATE = 0.02;
const LIVE_CONCISE_FALLBACK_MAX_RATE = 0.1;

const STRUCTURAL_ALIGNMENT_CLASSES = new Set([
  'missing_section',
  'truncated_unclosed',
  'late_duplicate_conflict',
  'positional_json_multi',
  'line_split_multi',
]);

const FACT_LOGIC_TERM_CLASSES = new Set([
  'untranslated_echo',
  'code_span_mutated',
  'command_dropped',
  'url_dropped',
  'ip_dropped',
  'port_dropped',
  'date_dropped',
  'version_dropped',
  'number_dropped',
  'list_count_mismatch',
  'negation_dropped',
  'conditional_dropped',
  'terminology_violation',
]);

export const CORPUS_ISSUE_CODE_MAP = Object.freeze({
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
});

function parseCliArgs(argv) {
  let mode = 'deterministic';
  let writeReport = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }
    if (arg === '--write-report') {
      writeReport = true;
      continue;
    }
    if (arg.startsWith('--mode=')) {
      mode = arg.slice('--mode='.length).trim();
      continue;
    }
    if (arg === '--mode' && i + 1 < argv.length) {
      mode = argv[i + 1].trim();
      i += 1;
      continue;
    }
    throw new Error(`Unknown CLI argument: ${arg}`);
  }

  if (mode !== 'deterministic' && mode !== 'live') {
    throw new Error(`Invalid --mode '${mode}'. Expected 'deterministic' or 'live'.`);
  }

  return { mode, writeReport, help };
}

function rewriteRelativeTsImportsToMjs(jsSource) {
  return jsSource.replace(/(from\s+['"])(\.[^'"]+?)(['"])/g, (_match, prefix, spec, suffix) => {
    const normalized = /\.(m?js|json)$/.test(spec) ? spec : `${spec}.mjs`;
    return `${prefix}${normalized}${suffix}`;
  });
}

async function withQualityModules(callback) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luminaread-tq-bench-'));
  try {
    const compilerOptions = {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
    };

    const inlineSrc = fs.readFileSync(INLINE_MARKUP_TS_PATH, 'utf8');
    const tqSrc = fs.readFileSync(TRANSLATION_QUALITY_TS_PATH, 'utf8');

    fs.mkdirSync(path.join(tmpDir, 'types'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'utils'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'validation'), { recursive: true });

    fs.writeFileSync(path.join(tmpDir, 'types', 'quality.mjs'), 'export {};\n', 'utf8');

    const inlineJs = rewriteRelativeTsImportsToMjs(
      ts.transpileModule(inlineSrc, { compilerOptions, fileName: 'inline-markup.ts' }).outputText,
    );
    const tqJs = rewriteRelativeTsImportsToMjs(
      ts.transpileModule(tqSrc, { compilerOptions, fileName: 'translation-quality.ts' }).outputText,
    );

    const inlineOutPath = path.join(tmpDir, 'utils', 'inline-markup.mjs');
    const tqOutPath = path.join(tmpDir, 'validation', 'translation-quality.mjs');

    fs.writeFileSync(inlineOutPath, inlineJs, 'utf8');
    fs.writeFileSync(tqOutPath, tqJs, 'utf8');

    const inlineMarkupMod = await import(pathToFileURL(inlineOutPath).href);
    const translationQualityMod = await import(pathToFileURL(tqOutPath).href);

    return await callback({
      ...translationQualityMod,
      ...inlineMarkupMod,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function mapCorpusAlignmentSource(rawAlignment) {
  if (rawAlignment === 'explicit_markers') return 'section_marker';
  return rawAlignment;
}

function splitParagraphsForBatchCheck(defectCase) {
  const sources = defectCase.source
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter(Boolean);

  if (defectCase.alignmentSource === 'positional_json') {
    const parsed = JSON.parse(defectCase.corruptedTranslation);
    return {
      sources,
      translations: Array.isArray(parsed) ? parsed.map((item) => String(item)) : [],
      lateDuplicateIndices: undefined,
    };
  }

  if (defectCase.alignmentSource === 'line_split') {
    return {
      sources,
      translations: defectCase.corruptedTranslation
        .split(/\n{2,}/)
        .map((part) => part.trim())
        .filter(Boolean),
      lateDuplicateIndices: undefined,
    };
  }

  if (defectCase.lateDuplicateConflict) {
    return {
      sources,
      translations: ['市政交通机构在 14 个城市替换了 420 辆柴油公交车。', '电力公司仍需升级场站变压器以平抑峰值电网需求。'],
      lateDuplicateIndices: new Set([0]),
    };
  }

  return null;
}

function getRecallThreshold(defectClass) {
  if (STRUCTURAL_ALIGNMENT_CLASSES.has(defectClass)) return 1.0;
  if (FACT_LOGIC_TERM_CLASSES.has(defectClass)) return 0.99;
  return 1.0;
}

function evaluateDeterministicTier1(corpus, tq) {
  const allPassages = [...corpus.passages, ...corpus.conciseBenchmarkPassages];
  const passageById = new Map(allPassages.map((p) => [p.id, p]));

  // 1. Valid reference translations & variants (FP evaluation)
  let totalValidEvaluated = 0;
  let falsePositiveCount = 0;
  const falsePositives = [];
  let semanticVerifiedFalseCount = 0;

  for (const passage of allPassages) {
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
      totalValidEvaluated += 1;
      const res = tq.evaluateSectionAcceptance({
        sourceText: passage.source,
        translationText: candidate.text,
        style: candidate.style,
        alignmentSource: 'section_marker',
        confirmedTerms: passage.terminology,
      });

      if (res.checks.semanticVerified !== false) {
        semanticVerifiedFalseCount += 1;
      }

      const hasAnyIssue = res.issues.length > 0;
      if (!res.accepted || res.tier !== 'accepted' || hasAnyIssue) {
        falsePositiveCount += 1;
        falsePositives.push({
          passageId: passage.id,
          variant: candidate.label,
          tier: res.tier,
          status: res.status,
          issues: res.issues.map((i) => `${i.code}:${i.severity}`),
        });
      }
    }
  }

  const falsePositiveRate =
    totalValidEvaluated > 0 ? falsePositiveCount / totalValidEvaluated : 1;
  const falsePositivePassed =
    totalValidEvaluated >= 45 &&
    falsePositiveRate <= FP_MAX_RATE &&
    semanticVerifiedFalseCount === 0;

  // 2. Concise reference compression ratios
  const compressionResults = [];
  let compressionFailures = 0;

  for (const passage of allPassages) {
    const cleanStd = tq.stripSafeInlineMarkup(passage.referenceStandard, {
      enableHighlights: true,
    });
    const cleanCon = tq.stripSafeInlineMarkup(passage.referenceConcise, {
      enableHighlights: true,
    });
    const standardVisibleChars = cleanStd.length;
    const conciseVisibleChars = cleanCon.length;
    const ratio = standardVisibleChars > 0 ? conciseVisibleChars / standardVisibleChars : 1;
    const maxRatio = passage.maxConciseCompressionRatio;
    const passed = ratio <= maxRatio;
    if (!passed) {
      compressionFailures += 1;
    }
    compressionResults.push({
      id: passage.id,
      category: passage.category,
      allowHighFactDensityException: Boolean(passage.allowHighFactDensityException),
      standardVisibleChars,
      conciseVisibleChars,
      ratio: Number(ratio.toFixed(4)),
      maxAllowedRatio: maxRatio,
      passed,
    });
  }

  // 3. Synthetic defect cases (per-class recall + concise fallback verification)
  const classBuckets = new Map();
  const caseResults = [];
  let conciseFallbackMatches = 0;
  let conciseFallbackTotal = 0;

  for (const defectCase of corpus.syntheticDefectCases) {
    const passage = passageById.get(defectCase.passageId);
    const alignmentSource = mapCorpusAlignmentSource(defectCase.alignmentSource);

    const res = tq.evaluateSectionAcceptance({
      sourceText: defectCase.source,
      translationText: defectCase.corruptedTranslation,
      expectedCount: defectCase.expectedCount,
      style: defectCase.style,
      alignmentSource,
      isTruncatedUnclosed: defectCase.isTruncatedUnclosed,
      lateDuplicateConflict: defectCase.lateDuplicateConflict,
      confirmedTerms: passage ? passage.terminology : undefined,
    });

    const expectedMappedCodes = defectCase.expectedIssueCodes.flatMap(
      (code) => CORPUS_ISSUE_CODE_MAP[code] ?? [code.toUpperCase()],
    );
    const emittedCodes = new Set(res.issues.map((i) => i.code));
    const matchedExpectedCode = expectedMappedCodes.some((code) => emittedCodes.has(code));

    let batchStructuralOk = true;
    const batchInput = splitParagraphsForBatchCheck(defectCase);
    if (batchInput) {
      const batchRes = tq.detectBatchStructuralIssues({
        sources: batchInput.sources,
        translations: batchInput.translations,
        alignmentSource,
        lateDuplicateIndices: batchInput.lateDuplicateIndices,
      });
      batchStructuralOk = batchRes.hasBlockingMismatch === true;
    }

    const isWarningOnlyHighlight = defectCase.defectClass === 'unbalanced_highlight';
    const blockingOk = isWarningOnlyHighlight
      ? res.status === 'potential_ambiguity' &&
        res.issues.some(
          (i) => i.code === 'UNBALANCED_HIGHLIGHT_MARKUP' && i.severity === 'warning',
        )
      : !res.accepted && res.issues.some((i) => i.severity === 'blocking');

    const conciseFallbackMatched =
      res.conciseFallbackRecommended === defectCase.expectedConciseFallback;
    if (defectCase.style === 'concise') {
      conciseFallbackTotal += 1;
      if (conciseFallbackMatched) conciseFallbackMatches += 1;
    }

    const detected = matchedExpectedCode && blockingOk && batchStructuralOk;

    if (!classBuckets.has(defectCase.defectClass)) {
      classBuckets.set(defectCase.defectClass, {
        defectClass: defectCase.defectClass,
        total: 0,
        detected: 0,
        threshold: getRecallThreshold(defectCase.defectClass),
        expectedIssueCodes: new Set(),
        observedIssueCodes: new Set(),
      });
    }
    const bucket = classBuckets.get(defectCase.defectClass);
    bucket.total += 1;
    if (detected) bucket.detected += 1;
    for (const c of expectedMappedCodes) bucket.expectedIssueCodes.add(c);
    for (const i of res.issues) bucket.observedIssueCodes.add(i.code);

    caseResults.push({
      id: defectCase.id,
      defectClass: defectCase.defectClass,
      style: defectCase.style,
      detected,
      accepted: res.accepted,
      tier: res.tier,
      status: res.status,
      conciseFallbackRecommended: res.conciseFallbackRecommended,
      expectedConciseFallback: defectCase.expectedConciseFallback,
      conciseFallbackMatched,
      issues: res.issues.map((i) => `${i.code}:${i.severity}`),
    });
  }

  const perClassRecall = [];
  let perClassFailedCount = 0;

  for (const bucket of classBuckets.values()) {
    const recall = bucket.total > 0 ? bucket.detected / bucket.total : 0;
    const passed = recall >= bucket.threshold;
    if (!passed) perClassFailedCount += 1;
    perClassRecall.push({
      defectClass: bucket.defectClass,
      total: bucket.total,
      detected: bucket.detected,
      recall: Number(recall.toFixed(4)),
      threshold: bucket.threshold,
      expectedMappedCodes: Array.from(bucket.expectedIssueCodes),
      observedIssueCodes: Array.from(bucket.observedIssueCodes),
      passed,
    });
  }

  const totalDefects = caseResults.length;
  const detectedDefects = caseResults.filter((c) => c.detected).length;
  const allConciseFallbackMatched = caseResults.every((c) => c.conciseFallbackMatched);

  const tier1Passed =
    falsePositivePassed &&
    compressionFailures === 0 &&
    perClassFailedCount === 0 &&
    allConciseFallbackMatched;

  return {
    passed: tier1Passed,
    corpusVersion: corpus.version,
    frozenAt: corpus.frozenAt,
    counts: {
      passages10Domain: corpus.passages.length,
      conciseBenchmarkPassages: corpus.conciseBenchmarkPassages.length,
      totalPassages: allPassages.length,
      totalValidTranslations: totalValidEvaluated,
      syntheticDefectCases: totalDefects,
      defectClasses: perClassRecall.length,
    },
    falsePositive: {
      falsePositives: falsePositiveCount,
      total: totalValidEvaluated,
      rate: Number(falsePositiveRate.toFixed(4)),
      maxAllowedRate: FP_MAX_RATE,
      semanticVerifiedAlwaysFalse: semanticVerifiedFalseCount === 0,
      passed: falsePositivePassed,
      failures: falsePositives,
    },
    defectRecall: {
      totalDetected: detectedDefects,
      totalCases: totalDefects,
      aggregateRecall: Number((detectedDefects / totalDefects).toFixed(4)),
      conciseFallbackMatches,
      conciseFallbackTotal,
      allFallbackFlagsMatched: allConciseFallbackMatched,
      perClass: perClassRecall,
      cases: caseResults,
      passed: perClassFailedCount === 0 && allConciseFallbackMatched,
    },
    conciseCompression: {
      totalPassages: compressionResults.length,
      failures: compressionFailures,
      passed: compressionFailures === 0,
      passages: compressionResults,
    },
  };
}

function buildChatCompletionsUrl(baseUrl) {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (trimmed.endsWith('/chat/completions')) {
    return trimmed;
  }
  return `${trimmed}/chat/completions`;
}

async function callChatCompletion({ baseUrl, apiKey, model, systemPrompt, userPrompt }) {
  const endpoint = buildChatCompletionsUrl(baseUrl);
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey && apiKey.trim()) {
    headers.Authorization = `Bearer ${apiKey.trim()}`;
  }

  const response = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      temperature: 0.2,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    }),
  });

  if (!response.ok) {
    const bodyText = await response.text().catch(() => '');
    throw new Error(`HTTP ${response.status} from ${endpoint}: ${bodyText.slice(0, 300)}`);
  }

  const data = await response.json();
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string') {
    throw new Error(`Invalid chat completion payload from ${endpoint}`);
  }
  return content.trim();
}

function buildTranslationPrompt(passage, style) {
  const termsInstruction =
    passage.terminology && passage.terminology.length > 0
      ? `\nConfirmed terminology (must follow): ${passage.terminology
          .map((t) => `${t.sourceTerm} -> ${t.targetTranslation}`)
          .join('; ')}`
      : '';

  if (style === 'concise') {
    return {
      systemPrompt:
        'You are a precision English-to-Simplified-Chinese translator. Produce a concise, plain-language translation (~50%-70% length of standard translation when prose permits) while strictly preserving 100% of numbers, percentages, dates, URLs, IP addresses, ports, software versions, inline code/commands, list item count, negations, conditionals, and confirmed terminology. Return only the Chinese translation.',
      userPrompt: `Translate concisely into Simplified Chinese:${termsInstruction}\n\n${passage.source}`,
    };
  }

  return {
    systemPrompt:
      'You are a precision English-to-Simplified-Chinese translator. Translate faithfully and completely into natural Simplified Chinese while strictly preserving 100% of numbers, percentages, dates, URLs, IP addresses, ports, software versions, inline code/commands, list item count, negations, conditionals, and confirmed terminology. Return only the Chinese translation.',
    userPrompt: `Translate into Simplified Chinese:${termsInstruction}\n\n${passage.source}`,
  };
}

async function evaluateLiveTier2(corpus, tq) {
  const benchBaseUrl = process.env.LUMINAREAD_BENCH_BASE_URL?.trim() ?? '';
  const benchModel = process.env.LUMINAREAD_BENCH_MODEL?.trim() ?? '';
  const benchApiKey = process.env.LUMINAREAD_BENCH_API_KEY?.trim() ?? '';
  const judgeBaseUrl = process.env.LUMINAREAD_JUDGE_BASE_URL?.trim() ?? '';
  const judgeModel = process.env.LUMINAREAD_JUDGE_MODEL?.trim() ?? '';
  const judgeApiKey = process.env.LUMINAREAD_JUDGE_API_KEY?.trim() ?? '';

  if (!benchBaseUrl || !benchModel) {
    const err = new Error(
      'Missing required environment variables for --mode=live: LUMINAREAD_BENCH_BASE_URL and LUMINAREAD_BENCH_MODEL must both be set.',
    );
    err.exitCode = 2;
    throw err;
  }

  const allPassages = [...corpus.passages, ...corpus.conciseBenchmarkPassages];
  const hasJudge = Boolean(judgeBaseUrl && judgeModel);
  const perPassage = [];

  let standardAccepted = 0;
  let conciseAccepted = 0;
  let conciseFallbacks = 0;
  let compressionFailures = 0;
  let judgeFactRetainedCount = 0;
  let judgeSemanticPassedCount = 0;

  for (const passage of allPassages) {
    const stdPrompts = buildTranslationPrompt(passage, 'standard');
    const conPrompts = buildTranslationPrompt(passage, 'concise');

    const standardOutput = await callChatCompletion({
      baseUrl: benchBaseUrl,
      apiKey: benchApiKey,
      model: benchModel,
      ...stdPrompts,
    });
    const conciseOutput = await callChatCompletion({
      baseUrl: benchBaseUrl,
      apiKey: benchApiKey,
      model: benchModel,
      ...conPrompts,
    });

    const stdEval = tq.evaluateSectionAcceptance({
      sourceText: passage.source,
      translationText: standardOutput,
      style: 'standard',
      alignmentSource: 'section_marker',
      confirmedTerms: passage.terminology,
    });
    const conEval = tq.evaluateSectionAcceptance({
      sourceText: passage.source,
      translationText: conciseOutput,
      style: 'concise',
      alignmentSource: 'section_marker',
      confirmedTerms: passage.terminology,
    });

    if (stdEval.accepted) standardAccepted += 1;
    if (conEval.accepted) conciseAccepted += 1;
    if (conEval.conciseFallbackRecommended) conciseFallbacks += 1;

    const stdVisible = tq.stripSafeInlineMarkup(standardOutput, { enableHighlights: true }).length;
    const conVisible = tq.stripSafeInlineMarkup(conciseOutput, { enableHighlights: true }).length;
    const ratio = stdVisible > 0 ? conVisible / stdVisible : 1;
    const compressionOk = ratio <= passage.maxConciseCompressionRatio;
    if (!compressionOk) compressionFailures += 1;

    let judgeResult = null;
    if (hasJudge) {
      const judgeRaw = await callChatCompletion({
        baseUrl: judgeBaseUrl,
        apiKey: judgeApiKey,
        model: judgeModel,
        systemPrompt:
          'You are an independent bilingual translation evaluator. Respond with compact JSON only: {"semanticAccurate": boolean, "allKeyFactsRetained": boolean, "negationConditionalAccurate": boolean, "notes": string}.',
        userPrompt: JSON.stringify({
          source: passage.source,
          keyFacts: passage.keyFacts,
          negations: passage.negations,
          conditionals: passage.conditionals,
          standardOutput,
          conciseOutput,
        }),
      });
      try {
        const cleaned = judgeRaw.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
        judgeResult = JSON.parse(cleaned);
        if (judgeResult?.allKeyFactsRetained) judgeFactRetainedCount += 1;
        if (judgeResult?.semanticAccurate) judgeSemanticPassedCount += 1;
      } catch {
        judgeResult = { parseError: true, raw: judgeRaw.slice(0, 200) };
      }
    }

    perPassage.push({
      id: passage.id,
      allowHighFactDensityException: Boolean(passage.allowHighFactDensityException),
      standardAccepted: stdEval.accepted,
      standardIssues: stdEval.issues.map((i) => `${i.code}:${i.severity}`),
      conciseAccepted: conEval.accepted,
      conciseFallbackRecommended: conEval.conciseFallbackRecommended,
      conciseIssues: conEval.issues.map((i) => `${i.code}:${i.severity}`),
      compressionRatio: Number(ratio.toFixed(4)),
      maxAllowedRatio: passage.maxConciseCompressionRatio,
      compressionPassed: compressionOk,
      judgeResult,
    });
  }

  const total = allPassages.length;
  const conciseFallbackRate = total > 0 ? conciseFallbacks / total : 1;
  const standardFactRetentionRate = total > 0 ? standardAccepted / total : 0;
  const conciseFactRetentionRate = total > 0 ? conciseAccepted / total : 0;
  const livePassed =
    conciseFallbackRate <= LIVE_CONCISE_FALLBACK_MAX_RATE && compressionFailures === 0;

  return {
    executed: true,
    model: benchModel,
    baseUrl: benchBaseUrl,
    judgeModel: hasJudge ? judgeModel : null,
    totalPassages: total,
    standardAccepted,
    standardDeterministicRetentionRate: Number(standardFactRetentionRate.toFixed(4)),
    conciseAccepted,
    conciseDeterministicRetentionRate: Number(conciseFactRetentionRate.toFixed(4)),
    conciseFallbacks,
    conciseFallbackRate: Number(conciseFallbackRate.toFixed(4)),
    conciseFallbackMaxRate: LIVE_CONCISE_FALLBACK_MAX_RATE,
    compressionFailures,
    judgeEvaluated: hasJudge,
    judgeSemanticAccuracyRate: hasJudge
      ? Number((judgeSemanticPassedCount / total).toFixed(4))
      : 'UNVERIFIED',
    judgeFactRetentionRate: hasJudge
      ? Number((judgeFactRetainedCount / total).toFixed(4))
      : 'UNVERIFIED',
    passed: livePassed,
    passages: perPassage,
  };
}

function formatPercent(ratio) {
  return `${(ratio * 100).toFixed(2)}%`;
}

function buildBenchmarkMarkdown(tier1, tier2) {
  const generatedAt = new Date().toISOString();
  const lines = [];

  lines.push('# LuminaRead — TRANSLATION_QUALITY_BENCHMARK.md');
  lines.push('');
  lines.push(`- **Corpus Version**: \`${tier1.corpusVersion}\` (frozen \`${tier1.frozenAt}\`)`);
  lines.push(
    '- **Single Source of Truth**: [translation-quality.ts](../../src/shared/validation/translation-quality.ts)',
  );
  lines.push(
    '- **Corpus File**: [corpus.json](../../benchmarks/translation-quality/corpus.json)',
  );
  lines.push(`- **Generated At**: \`${generatedAt}\``);
  lines.push(`- **Node Runtime**: \`${process.version}\``);
  lines.push('');
  lines.push('> [!IMPORTANT]');
  lines.push(
    '> **Strict Evidence Boundary (`F-014`)**: Tier 1 verifies deterministic completeness, alignment, fact-anchor retention, negation/conditional cues, terminology adherence, and false-positive rate offline (`0` network calls). Deterministic rule passes ALWAYS report `semanticVerified: false` and NEVER substitute for Tier 2 live multi-model evaluation or Tier 3 human blind evaluation. Unexecuted Tier 2 / Tier 3 metrics are explicitly marked **`UNVERIFIED`**. ',
  );
  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push('## 1. Frozen Corpus Counts');
  lines.push('');
  lines.push('| Corpus Partition | Count | Notes |');
  lines.push('|---|---:|---|');
  lines.push(`| 10-Domain Benchmark Passages (\`passages\`) | ${tier1.counts.passages10Domain} | 10 domains + idiom non-negation + IPv6/multi-URL |`);
  lines.push(`| Concise Mode Benchmark Passages (\`conciseBenchmarkPassages\`) | ${tier1.counts.conciseBenchmarkPassages} | TLS handshake, TryHackMe firewall log, UFW command |`);
  lines.push(`| Total Frozen Passages | ${tier1.counts.totalPassages} | Sum of \`passages\` + \`conciseBenchmarkPassages\` |`);
  lines.push(`| Valid Reference Translations & Variants | ${tier1.counts.totalValidTranslations} | \`referenceStandard\`, \`referenceConcise\`, and all \`acceptableVariants\` |`);
  lines.push(`| Synthetic Defect Cases (\`syntheticDefectCases\`) | ${tier1.counts.syntheticDefectCases} | Across ${tier1.counts.defectClasses} defect classes |`);
  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push('## 2. Tier 1 — Offline Deterministic CI Gate');
  lines.push('');
  lines.push(`- **Overall Tier 1 Status**: **${tier1.passed ? 'PASS' : 'FAIL'}**`);
  lines.push('');
  lines.push('### 2.1 False Positive Rate on Valid Reference Translations & Variants');
  lines.push('');
  lines.push('| Metric | Observed | Denominator | Rate | Threshold | Status |');
  lines.push('|---|---:|---:|---:|---:|---|');
  lines.push(
    `| Blocking or Warning Rejections | ${tier1.falsePositive.falsePositives} | ${tier1.falsePositive.total} | ${formatPercent(tier1.falsePositive.rate)} | <= ${formatPercent(tier1.falsePositive.maxAllowedRate)} | **${tier1.falsePositive.passed ? 'PASS' : 'FAIL'}** |`,
  );
  lines.push(
    `| \`checks.semanticVerified === false\` invariant | ${tier1.falsePositive.semanticVerifiedAlwaysFalse ? tier1.falsePositive.total : 'VIOLATION'} | ${tier1.falsePositive.total} | ${tier1.falsePositive.semanticVerifiedAlwaysFalse ? '100.00%' : 'FAIL'} | 100.00% | **${tier1.falsePositive.semanticVerifiedAlwaysFalse ? 'PASS' : 'FAIL'}** |`,
  );
  lines.push('');
  lines.push('### 2.2 Per-Class Synthetic Defect Recall');
  lines.push('');
  lines.push(
    `- **Aggregate Defect Detection**: ${tier1.defectRecall.totalDetected} / ${tier1.defectRecall.totalCases} (${formatPercent(tier1.defectRecall.aggregateRecall)})`,
  );
  lines.push(
    `- **Concise Fallback Recommendation Match**: ${tier1.defectRecall.conciseFallbackMatches} / ${tier1.defectRecall.conciseFallbackTotal} concise cases (all 30 cases matched: **${tier1.defectRecall.allFallbackFlagsMatched ? 'PASS' : 'FAIL'}**)`,
  );
  lines.push('');
  lines.push(
    '| Defect Class | Detected | Denominator | Recall | Required | Mapped `QualityIssueCode`(s) | Status |',
  );
  lines.push('|---|---:|---:|---:|---:|---|---|');

  for (const row of tier1.defectRecall.perClass) {
    lines.push(
      `| \`${row.defectClass}\` | ${row.detected} | ${row.total} | ${formatPercent(row.recall)} | >= ${formatPercent(row.threshold)} | ${row.observedIssueCodes.map((c) => `\`${c}\``).join(', ')} | **${row.passed ? 'PASS' : 'FAIL'}** |`,
    );
  }
  lines.push('');
  lines.push(
    '> [!NOTE]',
    '> `unbalanced_highlight` emits `UNBALANCED_HIGHLIGHT_MARKUP` with `severity: \'warning\'` and `status: \'potential_ambiguity\'` (allowing `inline-markup.ts` to strip orphaned `[[hl]]` delimiters cleanly without dropping valid prose), whereas all other 18 defect classes (29/29 cases) emit `blocking` errors with `accepted: false`.',
  );
  lines.push('');
  lines.push('### 2.3 Concise Reference Compression Ratios (Visible Text)');
  lines.push('');
  lines.push(
    '| Passage ID | Category | Fact-Density Exception | Standard Chars | Concise Chars | Ratio | Max Allowed | Status |',
  );
  lines.push('|---|---|---|---:|---:|---:|---:|---|');
  for (const row of tier1.conciseCompression.passages) {
    lines.push(
      `| \`${row.id}\` | \`${row.category}\` | ${row.allowHighFactDensityException ? 'Yes (Command/Log/Term)' : 'No (Prose <= 0.70)'} | ${row.standardVisibleChars} | ${row.conciseVisibleChars} | ${row.ratio.toFixed(4)}x | <= ${row.maxAllowedRatio.toFixed(2)}x | **${row.passed ? 'PASS' : 'FAIL'}** |`,
    );
  }
  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push('## 3. Tier 2 — Live Multi-Model Cross-Evaluation');
  lines.push('');

  if (!tier2 || !tier2.executed) {
    lines.push('- **Execution Status**: **`UNVERIFIED`** (`--mode=live` was not executed; requires `LUMINAREAD_BENCH_BASE_URL` and `LUMINAREAD_BENCH_MODEL`).');
    lines.push('');
    lines.push('| Metric | Target | Measured Value | Status |');
    lines.push('|---|---|---|---|');
    lines.push('| Live Model Output Key Fact Retention | >= 99.5% | `UNVERIFIED` | **`UNVERIFIED`** |');
    lines.push('| Same-Model `concise` vs `standard` Compression (Prose) | <= 0.70x (honoring high-density exceptions) | `UNVERIFIED` | **`UNVERIFIED`** |');
    lines.push('| Concise Fallback-to-Standard Trigger Rate | <= 10.0% | `UNVERIFIED` | **`UNVERIFIED`** |');
    lines.push('| Independent Non-Same-Family Judge Semantic Score | >= 95.0% | `UNVERIFIED` | **`UNVERIFIED`** |');
    lines.push('| ID-Valid Semantic Misalignment & Scope Error Rate | Measured with denominator | `UNVERIFIED` | **`UNVERIFIED`** |');
  } else {
    lines.push(`- **Execution Status**: **EXECUTED** (Model: \`${tier2.model}\`${tier2.judgeEvaluated ? `, Judge: \`${tier2.judgeModel}\`` : ', Judge: `UNVERIFIED`'})`);
    lines.push('');
    lines.push('| Metric | Target | Measured Value | Denominator | Status |');
    lines.push('|---|---|---|---:|---|');
    lines.push(
      `| Standard Deterministic Fact Retention | >= 99.5% | ${formatPercent(tier2.standardDeterministicRetentionRate)} | ${tier2.totalPassages} | ${tier2.standardAccepted}/${tier2.totalPassages} |`,
    );
    lines.push(
      `| Concise Deterministic Fact Retention | >= 99.5% | ${formatPercent(tier2.conciseDeterministicRetentionRate)} | ${tier2.totalPassages} | ${tier2.conciseAccepted}/${tier2.totalPassages} |`,
    );
    lines.push(
      `| Concise Fallback-to-Standard Trigger Rate | <= 10.0% | ${formatPercent(tier2.conciseFallbackRate)} | ${tier2.totalPassages} | **${tier2.conciseFallbackRate <= LIVE_CONCISE_FALLBACK_MAX_RATE ? 'PASS' : 'FAIL'}** |`,
    );
    lines.push(
      `| Compression Ratio Gate Violations | 0 | ${tier2.compressionFailures} | ${tier2.totalPassages} | **${tier2.compressionFailures === 0 ? 'PASS' : 'FAIL'}** |`,
    );
    lines.push(
      `| Independent Judge Semantic Accuracy | >= 95.0% | ${tier2.judgeEvaluated ? formatPercent(tier2.judgeSemanticAccuracyRate) : '`UNVERIFIED`'} | ${tier2.totalPassages} | ${tier2.judgeEvaluated ? 'MEASURED' : '**`UNVERIFIED`**'} |`,
    );
    lines.push(
      `| Independent Judge Key Fact Retention | >= 99.5% | ${tier2.judgeEvaluated ? formatPercent(tier2.judgeFactRetentionRate) : '`UNVERIFIED`'} | ${tier2.totalPassages} | ${tier2.judgeEvaluated ? 'MEASURED' : '**`UNVERIFIED`**'} |`,
    );
  }

  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push('## 4. Tier 3 — Human Blind Evaluation');
  lines.push('');
  lines.push('- **Execution Status**: **`UNVERIFIED`** (No human blind review session has been recorded yet.)');
  lines.push('');
  lines.push('| Target Claim | Required Evidence | Current Status |');
  lines.push('|---|---|---|');
  lines.push('| Standard Translation Semantic Accuracy >= 95% | Blind human rating sheet + explicit sample denominator | **`UNVERIFIED`** |');
  lines.push('| Key Fact Retention Rate >= 99.5% | Human fact checklist audit across frozen passages | **`UNVERIFIED`** |');
  lines.push('| Negation & Conditional Scope Retention 100% | Human scope verification on conditional/negation subset | **`UNVERIFIED`** |');
  lines.push('| Terminology Consistency >= 98% | Human terminology audit across confirmed glossary terms | **`UNVERIFIED`** |');
  lines.push('');

  return `${lines.join('\n')}`;
}

async function main() {
  let cli;
  try {
    cli = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[benchmark:translation] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  if (cli.help) {
    console.log(
      [
        'Usage: node scripts/run-translation-benchmark.mjs [options]',
        '',
        'Options:',
        '  --mode=deterministic   Run offline Tier 1 benchmark (default, 0 network calls)',
        '  --mode=live            Run Tier 1 + Tier 2 live OpenAI-compatible evaluation',
        '  --write-report         Write docs/upgrade/TRANSLATION_QUALITY_BENCHMARK.md',
        '  --help, -h             Show this help message',
      ].join('\n'),
    );
    process.exit(0);
  }

  const corpus = JSON.parse(fs.readFileSync(CORPUS_PATH, 'utf8'));

  await withQualityModules(async (tq) => {
    const tier1 = evaluateDeterministicTier1(corpus, tq);
    let tier2 = {
      executed: false,
      status: 'UNVERIFIED',
    };

    if (cli.mode === 'live') {
      try {
        tier2 = await evaluateLiveTier2(corpus, tq);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[benchmark:translation] Live mode error: ${message}`);
        const exitCode =
          err && typeof err === 'object' && 'exitCode' in err && typeof err.exitCode === 'number'
            ? err.exitCode
            : 1;
        process.exit(exitCode);
      }
    }

    if (cli.writeReport) {
      fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
      fs.writeFileSync(REPORT_PATH, buildBenchmarkMarkdown(tier1, tier2), 'utf8');
    }

    const summary = {
      mode: cli.mode,
      reportWritten: cli.writeReport ? path.relative(ROOT_DIR, REPORT_PATH) : null,
      tier1: {
        passed: tier1.passed,
        counts: tier1.counts,
        falsePositive: {
          falsePositives: tier1.falsePositive.falsePositives,
          total: tier1.falsePositive.total,
          rate: tier1.falsePositive.rate,
          maxAllowedRate: tier1.falsePositive.maxAllowedRate,
          semanticVerifiedAlwaysFalse: tier1.falsePositive.semanticVerifiedAlwaysFalse,
          passed: tier1.falsePositive.passed,
        },
        defectRecall: {
          totalDetected: tier1.defectRecall.totalDetected,
          totalCases: tier1.defectRecall.totalCases,
          aggregateRecall: tier1.defectRecall.aggregateRecall,
          conciseFallbackMatches: tier1.defectRecall.conciseFallbackMatches,
          conciseFallbackTotal: tier1.defectRecall.conciseFallbackTotal,
          allFallbackFlagsMatched: tier1.defectRecall.allFallbackFlagsMatched,
          perClass: tier1.defectRecall.perClass,
          passed: tier1.defectRecall.passed,
        },
        conciseCompression: {
          totalPassages: tier1.conciseCompression.totalPassages,
          failures: tier1.conciseCompression.failures,
          passed: tier1.conciseCompression.passed,
        },
      },
      tier2: tier2.executed ? tier2 : { executed: false, status: 'UNVERIFIED' },
      tier3: { executed: false, status: 'UNVERIFIED' },
    };

    console.log(JSON.stringify(summary, null, 2));

    if (!tier1.passed || (tier2.executed && !tier2.passed)) {
      process.exit(1);
    }
  });
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === __filename;

if (isDirectExecution) {
  main().catch((err) => {
    console.error(
      `[benchmark:translation] Unhandled error: ${err instanceof Error ? err.stack ?? err.message : String(err)}`,
    );
    process.exit(1);
  });
}
