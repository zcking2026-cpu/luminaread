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
const SETTINGS_TYPES_TS_PATH = path.join(ROOT_DIR, 'src', 'shared', 'types', 'settings.ts');
const LIMITS_TS_PATH = path.join(ROOT_DIR, 'src', 'shared', 'validation', 'limits.ts');
const INLINE_MARKUP_TS_PATH = path.join(ROOT_DIR, 'src', 'shared', 'utils', 'inline-markup.ts');
const TEXT_UTILS_TS_PATH = path.join(ROOT_DIR, 'src', 'shared', 'utils', 'text.ts');
const LLM_SCHEMAS_TS_PATH = path.join(
  ROOT_DIR,
  'src',
  'shared',
  'validation',
  'llm-output-schemas.ts',
);
const STREAM_PARSER_TS_PATH = path.join(ROOT_DIR, 'src', 'shared', 'utils', 'stream-parser.ts');
const TRANSLATION_QUALITY_TS_PATH = path.join(
  ROOT_DIR,
  'src',
  'shared',
  'validation',
  'translation-quality.ts',
);
const PROMPTS_TS_PATH = path.join(ROOT_DIR, 'src', 'llm', 'prompts.ts');

const FP_MAX_RATE = 0.02;
const LIVE_CONCISE_FALLBACK_MAX_RATE = 0.1;
const LIVE_KEY_FACT_RETENTION_MIN_RATE = 0.995;
const LIVE_HOLDOUT_BATCH_SIZE = 3;

export const REQUIRED_DEFECT_CLASSES = Object.freeze([
  'missing_section',
  'truncated_unclosed',
  'late_duplicate_conflict',
  'positional_json_multi',
  'line_split_multi',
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
  'unbalanced_highlight',
]);

export const REQUIRED_ACCEPTED_ENCODINGS = Object.freeze([
  'section_marker',
  'keyed_json',
  'numbered_list',
]);

export const REQUIRED_CLEAN_ACCEPTED_PAIRS = Object.freeze([
  Object.freeze({ encoding: 'section_marker', scenario: 'clean_accepted' }),
  Object.freeze({ encoding: 'keyed_json', scenario: 'clean_accepted' }),
  Object.freeze({ encoding: 'numbered_list', scenario: 'clean_accepted' }),
]);

export const REQUIRED_DEFECT_ENCODING_SCENARIO_PAIRS = Object.freeze([
  // section_marker applicable defects
  Object.freeze({ encoding: 'section_marker', scenario: 'missing_section' }),
  Object.freeze({ encoding: 'section_marker', scenario: 'duplicate_id_conflict' }),
  Object.freeze({ encoding: 'section_marker', scenario: 'out_of_range_id' }),
  Object.freeze({ encoding: 'section_marker', scenario: 'merge_split_equal_count' }),
  Object.freeze({ encoding: 'section_marker', scenario: 'swapped_or_invalid_id' }),
  Object.freeze({ encoding: 'section_marker', scenario: 'truncated_unclosed' }),
  // keyed_json applicable defects
  Object.freeze({ encoding: 'keyed_json', scenario: 'missing_section' }),
  Object.freeze({ encoding: 'keyed_json', scenario: 'out_of_range_id' }),
  Object.freeze({ encoding: 'keyed_json', scenario: 'merge_split_equal_count' }),
  Object.freeze({ encoding: 'keyed_json', scenario: 'swapped_or_invalid_id' }),
  // numbered_list applicable defects
  Object.freeze({ encoding: 'numbered_list', scenario: 'missing_section' }),
  Object.freeze({ encoding: 'numbered_list', scenario: 'duplicate_id_conflict' }),
  Object.freeze({ encoding: 'numbered_list', scenario: 'merge_split_equal_count' }),
  Object.freeze({ encoding: 'numbered_list', scenario: 'swapped_or_invalid_id' }),
  // unverified positional downgrades
  Object.freeze({ encoding: 'positional_json', scenario: 'positional_json_downgrade' }),
  Object.freeze({ encoding: 'line_split', scenario: 'line_split_downgrade' }),
]);

export const REQUIRED_STRUCTURAL_ENCODING_SCENARIO_PAIRS = Object.freeze([
  ...REQUIRED_CLEAN_ACCEPTED_PAIRS,
  ...REQUIRED_DEFECT_ENCODING_SCENARIO_PAIRS,
]);

const AUTHORITATIVE_MULTI_ENCODINGS = new Set([
  'section_marker',
  'keyed_json',
  'numbered_list',
]);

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

const MODEL_FAMILY_PATTERNS = Object.freeze([
  { family: 'openai', regex: /^(?:gpt[-_.]|o[134](?:[-_.]|$)|chatgpt[-_.]|text-davinci)/i },
  { family: 'anthropic', regex: /^claude(?:[-_.]|$)/i },
  { family: 'google', regex: /^(?:gemini|gemma|palm)(?:[-_.]|$)/i },
  { family: 'deepseek', regex: /^deepseek(?:[-_.]|$)/i },
  { family: 'alibaba_qwen', regex: /^(?:qwen|qwq)(?:[-_.\d]|$)/i },
  { family: 'meta_llama', regex: /^(?:meta-)?llama(?:[-_.\d]|$)/i },
  { family: 'mistral', regex: /^(?:mistral|mixtral|codestral|pixtral|ministral)(?:[-_.]|$)/i },
  { family: 'xai', regex: /^grok(?:[-_.]|$)/i },
  { family: 'zhipu_glm', regex: /^(?:glm|chatglm)(?:[-_.\d]|$)/i },
  { family: 'moonshot_kimi', regex: /^(?:kimi|moonshot)(?:[-_.]|$)/i },
  { family: 'bytedance_doubao', regex: /^(?:doubao|skylark)(?:[-_.]|$)/i },
  { family: 'minimax', regex: /^(?:minimax|abab)(?:[-_.\d]|$)/i },
  { family: 'cohere', regex: /^command(?:[-_.]|$)/i },
  { family: 'baichuan', regex: /^baichuan(?:[-_.\d]|$)/i },
  { family: 'yi', regex: /^yi[-_.]/i },
]);

export function detectModelFamily(modelName) {
  if (typeof modelName !== 'string') return 'unknown';
  const trimmed = modelName.trim();
  if (!trimmed) return 'unknown';

  const segments = trimmed.split('/').filter(Boolean);
  const candidateToken = (segments[segments.length - 1] ?? trimmed)
    .replace(/:.*$/, '')
    .trim();

  for (const { family, regex } of MODEL_FAMILY_PATTERNS) {
    if (regex.test(candidateToken)) {
      return family;
    }
  }
  return 'unknown';
}

export function validateJudgeSectionVerdict(rawParsed, expectedFactCount, expectedRelationCount) {
  if (
    !rawParsed ||
    typeof rawParsed !== 'object' ||
    Array.isArray(rawParsed)
  ) {
    return { valid: false, error: 'Judge payload must be a JSON object.' };
  }

  if (!Array.isArray(rawParsed.factVerdicts)) {
    return { valid: false, error: 'Judge payload missing array field factVerdicts.' };
  }
  if (rawParsed.factVerdicts.length !== expectedFactCount) {
    return {
      valid: false,
      error: `Judge factVerdicts length (${rawParsed.factVerdicts.length}) !== expected keyFacts count (${expectedFactCount}).`,
    };
  }

  const seenFactIndices = new Set();
  let retainedCount = 0;
  for (let i = 0; i < rawParsed.factVerdicts.length; i += 1) {
    const item = rawParsed.factVerdicts[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { valid: false, error: `factVerdicts[${i}] must be an object.` };
    }
    if (
      typeof item.factIndex !== 'number' ||
      !Number.isInteger(item.factIndex) ||
      item.factIndex < 0 ||
      item.factIndex >= expectedFactCount
    ) {
      return { valid: false, error: `factVerdicts[${i}].factIndex out of range.` };
    }
    if (seenFactIndices.has(item.factIndex)) {
      return { valid: false, error: `Duplicate factIndex ${item.factIndex} in factVerdicts.` };
    }
    if (typeof item.retained !== 'boolean') {
      return { valid: false, error: `factVerdicts[${i}].retained must be boolean.` };
    }
    seenFactIndices.add(item.factIndex);
    if (item.retained) retainedCount += 1;
  }

  if (typeof rawParsed.negationConditionalAccurate !== 'boolean') {
    return { valid: false, error: 'negationConditionalAccurate must be boolean.' };
  }

  if (typeof rawParsed.semanticAlignedWithSourceId !== 'boolean') {
    return { valid: false, error: 'semanticAlignedWithSourceId must be boolean.' };
  }

  let relationErrors = 0;
  if (expectedRelationCount > 0) {
    if (!Array.isArray(rawParsed.negationConditionalVerdicts)) {
      return {
        valid: false,
        error: 'Judge payload missing negationConditionalVerdicts array for passage with relations.',
      };
    }
    if (rawParsed.negationConditionalVerdicts.length !== expectedRelationCount) {
      return {
        valid: false,
        error: `negationConditionalVerdicts length (${rawParsed.negationConditionalVerdicts.length}) !== expected relations (${expectedRelationCount}).`,
      };
    }
    const seenRelIndices = new Set();
    for (let i = 0; i < rawParsed.negationConditionalVerdicts.length; i += 1) {
      const item = rawParsed.negationConditionalVerdicts[i];
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return { valid: false, error: `negationConditionalVerdicts[${i}] must be an object.` };
      }
      if (
        typeof item.relationIndex !== 'number' ||
        !Number.isInteger(item.relationIndex) ||
        item.relationIndex < 0 ||
        item.relationIndex >= expectedRelationCount
      ) {
        return {
          valid: false,
          error: `negationConditionalVerdicts[${i}].relationIndex out of range.`,
        };
      }
      if (seenRelIndices.has(item.relationIndex)) {
        return {
          valid: false,
          error: `Duplicate relationIndex ${item.relationIndex} in negationConditionalVerdicts.`,
        };
      }
      if (typeof item.accurate !== 'boolean') {
        return {
          valid: false,
          error: `negationConditionalVerdicts[${i}].accurate must be boolean.`,
        };
      }
      seenRelIndices.add(item.relationIndex);
      if (!item.accurate) relationErrors += 1;
    }
    const derivedAllAccurate = relationErrors === 0;
    if (derivedAllAccurate !== rawParsed.negationConditionalAccurate) {
      return {
        valid: false,
        error: `Inconsistent negationConditionalAccurate (${rawParsed.negationConditionalAccurate}) vs per-relation verdicts (${relationErrors} errors).`,
      };
    }
  }

  return {
    valid: true,
    factsRetained: retainedCount,
    factsTotal: expectedFactCount,
    relationErrors,
    relationsTotal: expectedRelationCount,
    negationConditionalAccurate: rawParsed.negationConditionalAccurate,
    semanticAlignedWithSourceId: rawParsed.semanticAlignedWithSourceId,
    notes: typeof rawParsed.notes === 'string' ? rawParsed.notes : '',
  };
}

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

export async function withQualityModules(callback) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luminaread-tq-bench-'));
  try {
    const compilerOptions = {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
    };

    fs.mkdirSync(path.join(tmpDir, 'shared', 'types'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'shared', 'utils'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'shared', 'validation'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'llm'), { recursive: true });

    for (const typeStub of ['quality', 'messages', 'models', 'puzzle', 'context', 'pricing']) {
      fs.writeFileSync(
        path.join(tmpDir, 'shared', 'types', `${typeStub}.mjs`),
        'export {};\n',
        'utf8',
      );
    }
    fs.writeFileSync(path.join(tmpDir, 'llm', 'types.mjs'), 'export {};\n', 'utf8');

    const transpileTo = (srcAbsPath, relOutPath) => {
      const src = fs.readFileSync(srcAbsPath, 'utf8');
      const transpiled = rewriteRelativeTsImportsToMjs(
        ts.transpileModule(src, {
          compilerOptions,
          fileName: path.basename(srcAbsPath),
        }).outputText,
      );
      const outAbsPath = path.join(tmpDir, relOutPath);
      fs.writeFileSync(outAbsPath, transpiled, 'utf8');
      return outAbsPath;
    };

    transpileTo(SETTINGS_TYPES_TS_PATH, path.join('shared', 'types', 'settings.mjs'));
    transpileTo(LIMITS_TS_PATH, path.join('shared', 'validation', 'limits.mjs'));
    const inlineOutPath = transpileTo(
      INLINE_MARKUP_TS_PATH,
      path.join('shared', 'utils', 'inline-markup.mjs'),
    );
    transpileTo(TEXT_UTILS_TS_PATH, path.join('shared', 'utils', 'text.mjs'));
    transpileTo(
      LLM_SCHEMAS_TS_PATH,
      path.join('shared', 'validation', 'llm-output-schemas.mjs'),
    );
    const streamParserOutPath = transpileTo(
      STREAM_PARSER_TS_PATH,
      path.join('shared', 'utils', 'stream-parser.mjs'),
    );
    const tqOutPath = transpileTo(
      TRANSLATION_QUALITY_TS_PATH,
      path.join('shared', 'validation', 'translation-quality.mjs'),
    );
    const promptsOutPath = transpileTo(PROMPTS_TS_PATH, path.join('llm', 'prompts.mjs'));

    const inlineMarkupMod = await import(pathToFileURL(inlineOutPath).href);
    const streamParserMod = await import(pathToFileURL(streamParserOutPath).href);
    const translationQualityMod = await import(pathToFileURL(tqOutPath).href);
    const promptsMod = await import(pathToFileURL(promptsOutPath).href);

    return await callback({
      ...translationQualityMod,
      ...inlineMarkupMod,
      ...streamParserMod,
      ...promptsMod,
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
      translations: [
        '市政交通机构在 14 个城市替换了 420 辆柴油公交车。',
        '电力公司仍需升级场站变压器以平抑峰值电网需求。',
      ],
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

function splitIntoDeterministicChunks(raw, chunkSize = 17) {
  const chunks = [];
  for (let offset = 0; offset < raw.length; offset += chunkSize) {
    chunks.push(raw.slice(offset, offset + chunkSize));
  }
  return chunks.length > 0 ? chunks : [''];
}

function runSingleProductionParserPath(testCase, mode, tq) {
  const expectedCount = testCase.sources.length;
  let parsedEntries;
  let lateDuplicateIndices = new Set();

  if (mode === 'stream_parser') {
    const parser = new tq.SectionedTranslationStreamParser(expectedCount);
    const chunks =
      Array.isArray(testCase.chunks) && testCase.chunks.length > 0
        ? testCase.chunks
        : splitIntoDeterministicChunks(testCase.rawOutput, 17);
    for (const chunk of chunks) {
      parser.push(chunk);
    }
    parsedEntries = parser.finalizeDetailed({ truncated: Boolean(testCase.truncated) });
    lateDuplicateIndices = new Set(parser.getConflictedIndices());
  } else if (testCase.encoding === 'section_marker' && Boolean(testCase.truncated)) {
    // Production non-streaming RPC path (translation-service.ts) feeds the complete body in one shot
    // and propagates finishReason truncation into finalizeDetailed({ truncated: true }).
    const rpcParser = new tq.SectionedTranslationStreamParser(expectedCount);
    rpcParser.pushIncremental(testCase.rawOutput);
    parsedEntries = rpcParser.finalizeDetailed({ truncated: true });
    lateDuplicateIndices = new Set(rpcParser.getConflictedIndices());
  } else if (testCase.encoding === 'section_marker') {
    parsedEntries = tq.finalizeSectionedTranslationDetailed(testCase.rawOutput, expectedCount);
    for (const [key, entry] of Object.entries(parsedEntries)) {
      if (entry?.lateDuplicateConflict) {
        lateDuplicateIndices.add(Number(key));
      }
    }
  } else {
    parsedEntries = tq.parseBatchTranslationsDetailed(testCase.rawOutput, expectedCount);
  }

  const parsedAlignmentSources = new Set(
    Object.values(parsedEntries)
      .map((entry) => entry?.alignmentSource)
      .filter(Boolean),
  );
  const observedParsedAlignmentSource =
    parsedAlignmentSources.size === 1
      ? Array.from(parsedAlignmentSources)[0]
      : parsedAlignmentSources.size === 0
        ? null
        : Array.from(parsedAlignmentSources).join(',');

  const sectionResults = [];
  const emittedIssueCodes = new Set();
  const translationsForBatch = [];

  for (let i = 0; i < expectedCount; i += 1) {
    const entry = parsedEntries[i];
    translationsForBatch.push(entry?.text ?? '');
    const evalRes = tq.evaluateSectionAcceptance({
      sourceText: testCase.sources[i],
      translationText: entry?.text ?? '',
      expectedCount,
      style: 'standard',
      ...(entry ? { alignmentSource: entry.alignmentSource } : {}),
      ...(entry?.lateDuplicateConflict ? { lateDuplicateConflict: true } : {}),
      isTruncatedUnclosed: !entry && Boolean(testCase.truncated),
    });

    for (const issue of evalRes.issues) {
      emittedIssueCodes.add(issue.code);
    }
    sectionResults.push({
      index: i,
      alignmentSource: entry?.alignmentSource ?? null,
      accepted: evalRes.accepted,
      tier: evalRes.tier,
      status: evalRes.status,
      semanticVerified: evalRes.checks.semanticVerified,
      permissions: evalRes.permissions,
      issues: evalRes.issues.map((issue) => `${issue.code}:${issue.severity}`),
    });
  }

  const batchAlignmentSource =
    typeof observedParsedAlignmentSource === 'string' && !observedParsedAlignmentSource.includes(',')
      ? observedParsedAlignmentSource
      : 'section_marker';
  const batchRes = tq.detectBatchStructuralIssues({
    sources: testCase.sources,
    translations: translationsForBatch,
    alignmentSource: batchAlignmentSource,
    ...(lateDuplicateIndices.size > 0 ? { lateDuplicateIndices } : {}),
  });

  const failures = [];
  const exp = testCase.expected;

  if (observedParsedAlignmentSource !== exp.parsedAlignmentSource) {
    failures.push(
      `parsedAlignmentSource mismatch (${mode}): expected ${String(exp.parsedAlignmentSource)}, got ${String(observedParsedAlignmentSource)}`,
    );
  }

  const observedTiers = sectionResults.map((s) => s.tier);
  if (JSON.stringify(observedTiers) !== JSON.stringify(exp.sectionTiers)) {
    failures.push(
      `sectionTiers mismatch (${mode}): expected ${JSON.stringify(exp.sectionTiers)}, got ${JSON.stringify(observedTiers)}`,
    );
  }

  const allAcceptedObserved = sectionResults.every(
    (s) => s.accepted && s.tier === 'accepted' && s.issues.length === 0,
  );
  if (allAcceptedObserved !== exp.allAccepted) {
    failures.push(
      `allAccepted mismatch (${mode}): expected ${String(exp.allAccepted)}, got ${String(allAcceptedObserved)}`,
    );
  }

  if (sectionResults.some((s) => s.semanticVerified !== false)) {
    failures.push(`semanticVerified invariant violated (${mode})`);
  }

  if (testCase.scenario !== 'clean_accepted') {
    const affectedIndices = Array.isArray(exp.affectedIndices)
      ? exp.affectedIndices
      : exp.sectionTiers
          .map((tier, idx) => (tier !== 'accepted' ? idx : -1))
          .filter((idx) => idx >= 0);

    if (affectedIndices.length === 0) {
      failures.push(`Defect case '${testCase.id}' declared zero affectedIndices (${mode})`);
    }

    for (const idx of affectedIndices) {
      const sec = sectionResults[idx];
      if (!sec) {
        failures.push(`affectedIndex ${idx} out of range (${mode})`);
        continue;
      }
      if (sec.tier !== 'failed' && sec.tier !== 'provisional') {
        failures.push(
          `Affected section #${idx} returned tier '${sec.tier}' instead of 'failed'/'provisional' (${mode})`,
        );
      }
      if (
        sec.accepted !== false ||
        sec.permissions.canFinalizeDom !== false ||
        sec.permissions.canWriteIdbCache !== false ||
        sec.permissions.canWriteMemoryCache !== false ||
        sec.permissions.canSeedContext !== false
      ) {
        failures.push(
          `Affected section #${idx} must be blocked from DOM finalization and persistent/memory cache writes (${mode})`,
        );
      }
    }

    if (testCase.scenario === 'merge_split_equal_count') {
      if (affectedIndices.length < 2) {
        failures.push(
          `merge_split_equal_count case '${testCase.id}' must verify at least 2 affected sections (${mode})`,
        );
      }
      for (const idx of affectedIndices) {
        const sec = sectionResults[idx];
        if (!sec || sec.tier !== 'failed') {
          failures.push(
            `merge_split_equal_count affected section #${idx} must fail acceptance ('failed'), got '${sec?.tier ?? 'missing'}' (${mode})`,
          );
        }
        if (!batchRes.suspectedSwapOrDuplicateIndices.includes(idx)) {
          failures.push(
            `merge_split_equal_count affected section #${idx} missing from suspectedSwapOrDuplicateIndices (${mode})`,
          );
        }
      }
    }
  }

  if (
    testCase.scenario === 'positional_json_downgrade' ||
    testCase.scenario === 'line_split_downgrade'
  ) {
    for (const sec of sectionResults) {
      if (
        sec.tier !== 'provisional' ||
        sec.accepted !== false ||
        sec.permissions.canFinalizeDom !== false ||
        sec.permissions.canWriteIdbCache !== false
      ) {
        failures.push(`Unverified positional section #${sec.index} was not downgraded cleanly (${mode})`);
      }
    }
  }

  for (const requiredCode of exp.expectedIssueCodes) {
    if (!emittedIssueCodes.has(requiredCode)) {
      failures.push(
        `Missing expected issue code '${requiredCode}' (${mode}); observed [${Array.from(emittedIssueCodes).join(', ')}]`,
      );
    }
  }

  if (batchRes.hasBlockingMismatch !== exp.batchBlockingMismatch) {
    failures.push(
      `batchBlockingMismatch mismatch (${mode}): expected ${String(exp.batchBlockingMismatch)}, got ${String(batchRes.hasBlockingMismatch)}`,
    );
  }

  if (exp.suspectedSwapOrDuplicate === true && batchRes.suspectedSwapOrDuplicateIndices.length === 0) {
    failures.push(`Expected suspectedSwapOrDuplicateIndices to be non-empty (${mode})`);
  }

  return {
    mode,
    passed: failures.length === 0,
    observedParsedAlignmentSource,
    observedTiers,
    emittedIssueCodes: Array.from(emittedIssueCodes),
    batchBlockingMismatch: batchRes.hasBlockingMismatch,
    suspectedSwapOrDuplicateIndices: batchRes.suspectedSwapOrDuplicateIndices,
    failures,
  };
}

export function evaluateStructuralEncodingMatrix(corpus, tq) {
  const cases = Array.isArray(corpus.structuralEncodingCases)
    ? corpus.structuralEncodingCases
    : [];

  const caseResults = [];
  const casesByPairKey = new Map();
  let cleanAcceptedSectionsEvaluated = 0;
  let cleanAcceptedFalsePositives = 0;

  for (const testCase of cases) {
    const modesToRun =
      testCase.parserPath === 'both'
        ? ['stream_parser', 'batch_detailed']
        : [testCase.parserPath];

    const pathRuns = modesToRun.map((mode) =>
      runSingleProductionParserPath(testCase, mode, tq),
    );
    const executedBothPaths =
      modesToRun.includes('stream_parser') && modesToRun.includes('batch_detailed');
    const failures = [
      ...pathRuns.flatMap((run) => run.failures),
      ...(executedBothPaths
        ? []
        : [`Case '${testCase.id}' must exercise both 'stream_parser' and 'batch_detailed' paths`]),
    ];
    const passed = failures.length === 0;

    if (testCase.scenario === 'clean_accepted') {
      for (const run of pathRuns) {
        cleanAcceptedSectionsEvaluated += testCase.sources.length;
        if (!run.passed) {
          cleanAcceptedFalsePositives += 1;
        }
      }
    }

    const resultRow = {
      id: testCase.id,
      encoding: testCase.encoding,
      scenario: testCase.scenario,
      parserPathsExecuted: modesToRun,
      passed,
      observedParsedAlignmentSource: pathRuns[0]?.observedParsedAlignmentSource ?? null,
      observedTiers: pathRuns[0]?.observedTiers ?? [],
      emittedIssueCodes: Array.from(
        new Set(pathRuns.flatMap((run) => run.emittedIssueCodes)),
      ),
      failures,
    };
    caseResults.push(resultRow);

    const pairKey = `${testCase.encoding}::${testCase.scenario}`;
    const existingList = casesByPairKey.get(pairKey) ?? [];
    existingList.push(resultRow);
    casesByPairKey.set(pairKey, existingList);
  }

  const pairMatrix = [];
  const missingPairs = [];
  const failedPairs = [];

  for (const pair of REQUIRED_STRUCTURAL_ENCODING_SCENARIO_PAIRS) {
    const pairKey = `${pair.encoding}::${pair.scenario}`;
    const matched = casesByPairKey.get(pairKey) ?? [];
    const passedCount = matched.filter((row) => row.passed).length;
    const pairPassed = matched.length > 0 && passedCount === matched.length;
    if (matched.length === 0) {
      missingPairs.push(`${pair.encoding}:${pair.scenario}`);
    } else if (!pairPassed) {
      failedPairs.push(`${pair.encoding}:${pair.scenario}`);
    }
    pairMatrix.push({
      encoding: pair.encoding,
      scenario: pair.scenario,
      caseCount: matched.length,
      passedCaseCount: passedCount,
      caseIds: matched.map((row) => row.id),
      parserPaths: Array.from(new Set(matched.flatMap((row) => row.parserPathsExecuted))),
      passed: pairPassed,
    });
  }

  const passedCases = caseResults.filter((c) => c.passed).length;
  const passedPairCount = pairMatrix.filter((row) => row.passed).length;
  const requiredPairsComplete = missingPairs.length === 0 && failedPairs.length === 0;
  const passed =
    cases.length > 0 &&
    passedCases === cases.length &&
    requiredPairsComplete &&
    cleanAcceptedFalsePositives === 0;

  return {
    passed,
    totalCases: cases.length,
    passedCases,
    cleanAcceptedSectionsEvaluated,
    cleanAcceptedFalsePositives,
    requiredPairCount: REQUIRED_STRUCTURAL_ENCODING_SCENARIO_PAIRS.length,
    passedPairCount,
    requiredPairsComplete,
    missingPairs,
    failedPairs,
    pairMatrix,
    cases: caseResults,
  };
}

function validateHoldoutPartitionIntegrity(corpus) {
  const tier1Ids = new Set([
    ...(corpus.passages ?? []).map((p) => p.id),
    ...(corpus.conciseBenchmarkPassages ?? []).map((p) => p.id),
  ]);
  const holdoutPassages = Array.isArray(corpus.holdoutPassages) ? corpus.holdoutPassages : [];
  const overlappingIds = holdoutPassages
    .map((p) => p.id)
    .filter((id) => tier1Ids.has(id));
  const invalidSchemaIds = holdoutPassages
    .filter(
      (p) =>
        !p ||
        typeof p.id !== 'string' ||
        typeof p.source !== 'string' ||
        !Array.isArray(p.keyFacts) ||
        p.keyFacts.length === 0 ||
        !Array.isArray(p.negationConditionalRelations) ||
        !Array.isArray(p.terminology) ||
        typeof p.factDensityException !== 'boolean',
    )
    .map((p) => p?.id ?? 'unknown');

  return {
    count: holdoutPassages.length,
    disjointFromTier1: overlappingIds.length === 0,
    overlappingIds,
    validSchema: invalidSchemaIds.length === 0,
    invalidSchemaIds,
    passed:
      holdoutPassages.length >= 6 &&
      overlappingIds.length === 0 &&
      invalidSchemaIds.length === 0,
  };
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

  // 3. Synthetic defect cases (per-class recall + required class completeness + concise fallback)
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

  const missingDefectClasses = REQUIRED_DEFECT_CLASSES.filter(
    (cls) => !classBuckets.has(cls) || (classBuckets.get(cls)?.total ?? 0) === 0,
  );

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

  // 4. Production-parser structural encoding matrix (A1 F-006)
  const structuralEncodingMatrix = evaluateStructuralEncodingMatrix(corpus, tq);

  // 5. Tier 2 holdout partition structural integrity (disjoint from Tier 1)
  const holdoutIntegrity = validateHoldoutPartitionIntegrity(corpus);

  const tier1Passed =
    falsePositivePassed &&
    compressionFailures === 0 &&
    perClassFailedCount === 0 &&
    missingDefectClasses.length === 0 &&
    allConciseFallbackMatched &&
    structuralEncodingMatrix.passed &&
    holdoutIntegrity.passed;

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
      requiredDefectClasses: REQUIRED_DEFECT_CLASSES.length,
      structuralEncodingCases: structuralEncodingMatrix.totalCases,
      holdoutPassages: holdoutIntegrity.count,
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
      aggregateRecall: Number((totalDefects > 0 ? detectedDefects / totalDefects : 0).toFixed(4)),
      conciseFallbackMatches,
      conciseFallbackTotal,
      allFallbackFlagsMatched: allConciseFallbackMatched,
      requiredClassesComplete: missingDefectClasses.length === 0,
      missingDefectClasses,
      perClass: perClassRecall,
      cases: caseResults,
      passed:
        perClassFailedCount === 0 &&
        missingDefectClasses.length === 0 &&
        allConciseFallbackMatched,
    },
    structuralEncodingMatrix,
    holdoutIntegrity,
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

export function isTruncatedFinishReason(finishReason) {
  const normalized = typeof finishReason === 'string' ? finishReason.trim().toLowerCase() : '';
  return normalized === 'length' || normalized === 'max_tokens';
}

export async function callChatCompletion({
  baseUrl,
  apiKey,
  model,
  messages,
  systemPrompt,
  userPrompt,
  temperature = 0.2,
}) {
  const endpoint = buildChatCompletionsUrl(baseUrl);
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey && apiKey.trim()) {
    headers.Authorization = `Bearer ${apiKey.trim()}`;
  }

  const outboundMessages = Array.isArray(messages)
    ? messages
    : [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ];

  const response = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      temperature,
      messages: outboundMessages,
    }),
  });

  if (!response.ok) {
    const bodyText = await response.text().catch(() => '');
    throw new Error(`HTTP ${response.status} from ${endpoint}: ${bodyText.slice(0, 300)}`);
  }

  const data = await response.json();
  const choice = data?.choices?.[0];
  const content = choice?.message?.content;
  if (typeof content !== 'string') {
    throw new Error(`Invalid chat completion payload from ${endpoint}`);
  }
  const finishReason =
    typeof choice?.finish_reason === 'string' && choice.finish_reason.trim()
      ? choice.finish_reason.trim().toLowerCase()
      : 'unknown';

  return {
    content: content.trim(),
    finishReason,
  };
}

export function buildTier2BatchContextBefore(batchPassages) {
  const termPairs = [];
  const seenTerms = new Set();
  for (const passage of batchPassages) {
    for (const term of passage.terminology ?? []) {
      const en = typeof term?.sourceTerm === 'string' ? term.sourceTerm.trim() : '';
      const zh = typeof term?.targetTranslation === 'string' ? term.targetTranslation.trim() : '';
      if (!en || !zh) continue;
      const key = `${en.toLowerCase()}=>${zh}`;
      if (!seenTerms.has(key)) {
        seenTerms.add(key);
        termPairs.push(`${en} => ${zh}`);
      }
    }
  }
  return termPairs.length > 0 ? `[Terms] ${termPairs.join('; ')}` : undefined;
}

export function buildTier2BatchTitle(batchPassages) {
  const titles = batchPassages
    .map((passage) => (typeof passage?.title === 'string' ? passage.title.trim() : ''))
    .filter(Boolean);
  return titles.length > 0 ? titles.join(' | ') : 'LuminaRead Holdout Benchmark';
}

export function buildTier2CandidateMessages(batchPassages, style, buildSectionedBatchMessages) {
  if (typeof buildSectionedBatchMessages !== 'function') {
    throw new Error(
      'Production buildSectionedBatchMessages from src/llm/prompts.ts is required for Tier 2 requests.',
    );
  }
  const batchSources = batchPassages.map((passage) => passage.source);
  const batchTitle = buildTier2BatchTitle(batchPassages);
  const contextBefore = buildTier2BatchContextBefore(batchPassages);
  return buildSectionedBatchMessages(batchSources, batchTitle, style, contextBefore);
}

function buildJudgePrompt(passage, style, candidateText) {
  return {
    systemPrompt:
      'You are an independent bilingual translation quality auditor. Return ONLY a strict JSON object with this exact schema and no markdown fences or extra keys: ' +
      '{"factVerdicts":[{"factIndex":0,"retained":true,"reason":"short"}],' +
      '"negationConditionalVerdicts":[{"relationIndex":0,"accurate":true,"reason":"short"}],' +
      '"negationConditionalAccurate":true,' +
      '"semanticAlignedWithSourceId":true,' +
      '"notes":"short"}. ' +
      'Every fact in keyFacts MUST have an explicit boolean retained verdict with its exact 0-based factIndex. ' +
      'Every relation in negationConditionalRelations MUST have an explicit boolean accurate verdict with its exact 0-based relationIndex, and negationConditionalAccurate MUST equal whether ALL relations are accurate. ' +
      'semanticAlignedWithSourceId MUST be true ONLY if the Chinese translation actually translates this exact source passage (not a swapped/shifted section).',
    userPrompt: JSON.stringify({
      passageId: passage.id,
      style,
      source: passage.source,
      keyFacts: passage.keyFacts,
      negationConditionalRelations: passage.negationConditionalRelations,
      terminology: passage.terminology,
      candidateTranslation: candidateText,
    }),
  };
}

function createEmptyStyleMetrics() {
  return {
    passagesTotal: 0,
    deterministicAccepted: 0,
    validIdSectionsTotal: 0,
    factsRetained: 0,
    factsTotal: 0,
    scopeErrors: 0,
    relationsTotal: 0,
    negationConditionalPassagesAccurate: 0,
    misalignedValidIdSections: 0,
    invalidJudgeResponses: 0,
  };
}

function finalizeStyleMetrics(metrics, judgeEligible) {
  const validJudgeComplete = judgeEligible && metrics.invalidJudgeResponses === 0;
  const keyFactRetentionRate =
    validJudgeComplete && metrics.factsTotal > 0
      ? Number((metrics.factsRetained / metrics.factsTotal).toFixed(4))
      : 'UNVERIFIED';
  const negationConditionalScopeErrorRate =
    validJudgeComplete && metrics.relationsTotal > 0
      ? Number((metrics.scopeErrors / metrics.relationsTotal).toFixed(4))
      : 'UNVERIFIED';
  const idValidSemanticMisalignmentRate =
    validJudgeComplete && metrics.validIdSectionsTotal > 0
      ? Number((metrics.misalignedValidIdSections / metrics.validIdSectionsTotal).toFixed(4))
      : 'UNVERIFIED';

  return {
    passagesTotal: metrics.passagesTotal,
    deterministicAccepted: metrics.deterministicAccepted,
    deterministicAcceptanceRate:
      metrics.passagesTotal > 0
        ? Number((metrics.deterministicAccepted / metrics.passagesTotal).toFixed(4))
        : 0,
    validIdSectionsTotal: metrics.validIdSectionsTotal,
    keyFactRetention: {
      retained: validJudgeComplete ? metrics.factsRetained : null,
      total: metrics.factsTotal,
      rate: keyFactRetentionRate,
      targetMinRate: LIVE_KEY_FACT_RETENTION_MIN_RATE,
      status:
        validJudgeComplete && typeof keyFactRetentionRate === 'number'
          ? keyFactRetentionRate >= LIVE_KEY_FACT_RETENTION_MIN_RATE
            ? 'PASS'
            : 'FAIL'
          : 'UNVERIFIED',
    },
    negationConditionalScope: {
      scopeErrors: validJudgeComplete ? metrics.scopeErrors : null,
      relationsTotal: metrics.relationsTotal,
      errorRate: negationConditionalScopeErrorRate,
      accuratePassages: validJudgeComplete ? metrics.negationConditionalPassagesAccurate : null,
      passagesTotal: metrics.passagesTotal,
      status:
        validJudgeComplete && typeof negationConditionalScopeErrorRate === 'number'
          ? negationConditionalScopeErrorRate === 0
            ? 'PASS'
            : 'FAIL'
          : 'UNVERIFIED',
    },
    idValidSemanticMisalignment: {
      misalignedSections: validJudgeComplete ? metrics.misalignedValidIdSections : null,
      validIdSectionsTotal: metrics.validIdSectionsTotal,
      rate: idValidSemanticMisalignmentRate,
      status:
        validJudgeComplete && typeof idValidSemanticMisalignmentRate === 'number'
          ? idValidSemanticMisalignmentRate === 0
            ? 'PASS'
            : 'FAIL'
          : 'UNVERIFIED',
    },
    invalidJudgeResponses: metrics.invalidJudgeResponses,
  };
}

export function parseProductionMultiSectionOutput(
  rawOutput,
  expectedCount,
  tq,
  options = {},
) {
  const truncated = Boolean(options.truncated);
  const parser = new tq.SectionedTranslationStreamParser(expectedCount);
  parser.push(rawOutput);
  const parsedEntries = parser.finalizeDetailed({ truncated });
  const lateDuplicateIndices = new Set(parser.getConflictedIndices());
  return { parsedEntries, lateDuplicateIndices, truncated };
}

export async function runTier2CandidateBatch({ batchPassages, style, candidateConfig, tq }) {
  const batchSources = batchPassages.map((passage) => passage.source);
  const messages = buildTier2CandidateMessages(
    batchPassages,
    style,
    tq.buildSectionedBatchMessages,
  );
  const completion = await callChatCompletion({
    ...candidateConfig,
    messages,
  });
  const truncated = isTruncatedFinishReason(completion.finishReason);
  const parsed = parseProductionMultiSectionOutput(
    completion.content,
    batchPassages.length,
    tq,
    { truncated },
  );

  const firstEntry = Object.values(parsed.parsedEntries)[0];
  const batchStructural = tq.detectBatchStructuralIssues({
    sources: batchSources,
    translations: batchPassages.map((_, idx) => parsed.parsedEntries[idx]?.text ?? ''),
    alignmentSource: firstEntry?.alignmentSource ?? 'section_marker',
    ...(parsed.lateDuplicateIndices.size > 0
      ? { lateDuplicateIndices: parsed.lateDuplicateIndices }
      : {}),
  });

  const sectionEvaluations = batchPassages.map((passage, idx) => {
    const entry = parsed.parsedEntries[idx];
    const evaluation = tq.evaluateSectionAcceptance({
      sourceText: passage.source,
      translationText: entry?.text ?? '',
      expectedCount: batchPassages.length,
      style,
      ...(entry ? { alignmentSource: entry.alignmentSource } : {}),
      ...(entry?.lateDuplicateConflict ? { lateDuplicateConflict: true } : {}),
      isTruncatedUnclosed: !entry && truncated,
      confirmedTerms: passage.terminology,
    });
    return {
      index: idx,
      passageId: passage.id,
      entry: entry ?? null,
      evaluation,
    };
  });

  return {
    style,
    messages,
    rawContent: completion.content,
    finishReason: completion.finishReason,
    truncated,
    parsedEntries: parsed.parsedEntries,
    lateDuplicateIndices: parsed.lateDuplicateIndices,
    batchStructural,
    sectionEvaluations,
  };
}

export async function evaluateLiveTier2(corpus, tq, env = process.env) {
  const benchBaseUrl = env.LUMINAREAD_BENCH_BASE_URL?.trim() ?? '';
  const benchModel = env.LUMINAREAD_BENCH_MODEL?.trim() ?? '';
  const benchApiKey = env.LUMINAREAD_BENCH_API_KEY?.trim() ?? '';
  const judgeBaseUrl = env.LUMINAREAD_JUDGE_BASE_URL?.trim() ?? '';
  const judgeModel = env.LUMINAREAD_JUDGE_MODEL?.trim() ?? '';
  const judgeApiKey = env.LUMINAREAD_JUDGE_API_KEY?.trim() ?? '';

  if (!benchBaseUrl || !benchModel) {
    const err = new Error(
      'Missing required environment variables for --mode=live: LUMINAREAD_BENCH_BASE_URL and LUMINAREAD_BENCH_MODEL must both be set.',
    );
    err.exitCode = 2;
    throw err;
  }

  const holdoutIntegrity = validateHoldoutPartitionIntegrity(corpus);
  if (!holdoutIntegrity.passed) {
    throw new Error(
      `Holdout partition integrity failed: ${JSON.stringify(holdoutIntegrity)}`,
    );
  }

  const holdoutPassages = corpus.holdoutPassages;
  const candidateFamily = detectModelFamily(benchModel);
  const hasJudgeCreds = Boolean(judgeBaseUrl && judgeModel);
  const judgeFamily = hasJudgeCreds ? detectModelFamily(judgeModel) : 'unknown';

  let unverifiedReason = null;
  if (!hasJudgeCreds) {
    unverifiedReason =
      'Missing independent judge credentials (LUMINAREAD_JUDGE_BASE_URL / LUMINAREAD_JUDGE_MODEL).';
  } else if (candidateFamily === 'unknown' || judgeFamily === 'unknown') {
    unverifiedReason = `Unknown model family prevents verifying cross-family judge independence (candidate='${benchModel}' -> ${candidateFamily}, judge='${judgeModel}' -> ${judgeFamily}).`;
  } else if (candidateFamily === judgeFamily) {
    unverifiedReason = `Candidate model ('${benchModel}') and judge model ('${judgeModel}') belong to the same model family ('${candidateFamily}'); independent cross-family verification requires distinct known model families.`;
  }

  const differentFamilyJudgeEligible = unverifiedReason === null;

  const sharedCandidateConfig = {
    baseUrl: benchBaseUrl,
    apiKey: benchApiKey,
    model: benchModel,
    temperature: 0.2,
  };

  const styleMetrics = {
    standard: createEmptyStyleMetrics(),
    concise: createEmptyStyleMetrics(),
  };

  const perPassage = [];
  let conciseFallbacks = 0;
  let compressionFailures = 0;
  let truncatedBatches = 0;
  const batchStructuralIssues = [];

  for (let start = 0; start < holdoutPassages.length; start += LIVE_HOLDOUT_BATCH_SIZE) {
    const batchPassages = holdoutPassages.slice(start, start + LIVE_HOLDOUT_BATCH_SIZE);

    const stdBatch = await runTier2CandidateBatch({
      batchPassages,
      style: 'standard',
      candidateConfig: sharedCandidateConfig,
      tq,
    });
    const conBatch = await runTier2CandidateBatch({
      batchPassages,
      style: 'concise',
      candidateConfig: sharedCandidateConfig,
      tq,
    });

    for (const batchRun of [stdBatch, conBatch]) {
      if (batchRun.truncated) {
        truncatedBatches += 1;
      }
      batchStructuralIssues.push({
        batchStart: start,
        style: batchRun.style,
        finishReason: batchRun.finishReason,
        truncated: batchRun.truncated,
        hasBlockingMismatch: batchRun.batchStructural.hasBlockingMismatch || batchRun.truncated,
        missingIndices: batchRun.batchStructural.missingIndices,
        duplicateConflictedIndices: batchRun.batchStructural.duplicateConflictedIndices,
        suspectedSwapOrDuplicateIndices: batchRun.batchStructural.suspectedSwapOrDuplicateIndices,
      });
    }

    for (let idx = 0; idx < batchPassages.length; idx += 1) {
      const passage = batchPassages[idx];
      const stdSection = stdBatch.sectionEvaluations[idx];
      const conSection = conBatch.sectionEvaluations[idx];
      const stdEntry = stdSection.entry;
      const conEntry = conSection.entry;
      const stdEval = stdSection.evaluation;
      const conEval = conSection.evaluation;

      const stdValidId = Boolean(
        stdEntry &&
          AUTHORITATIVE_MULTI_ENCODINGS.has(stdEntry.alignmentSource) &&
          !stdEntry.lateDuplicateConflict,
      );
      const conValidId = Boolean(
        conEntry &&
          AUTHORITATIVE_MULTI_ENCODINGS.has(conEntry.alignmentSource) &&
          !conEntry.lateDuplicateConflict,
      );

      styleMetrics.standard.passagesTotal += 1;
      styleMetrics.concise.passagesTotal += 1;
      styleMetrics.standard.factsTotal += passage.keyFacts.length;
      styleMetrics.concise.factsTotal += passage.keyFacts.length;
      styleMetrics.standard.relationsTotal += passage.negationConditionalRelations.length;
      styleMetrics.concise.relationsTotal += passage.negationConditionalRelations.length;

      if (stdEval.accepted) styleMetrics.standard.deterministicAccepted += 1;
      if (conEval.accepted) styleMetrics.concise.deterministicAccepted += 1;
      if (stdValidId) styleMetrics.standard.validIdSectionsTotal += 1;
      if (conValidId) styleMetrics.concise.validIdSectionsTotal += 1;
      if (conEval.conciseFallbackRecommended) conciseFallbacks += 1;

      const stdVisible = tq.stripSafeInlineMarkup(stdEntry?.text ?? '', {
        enableHighlights: true,
      }).length;
      const conVisible = tq.stripSafeInlineMarkup(conEntry?.text ?? '', {
        enableHighlights: true,
      }).length;
      const ratio = stdVisible > 0 ? conVisible / stdVisible : 1;
      const maxAllowedRatio =
        passage.maxConciseCompressionRatio ?? (passage.factDensityException ? 0.95 : 0.7);
      const compressionOk = stdVisible > 0 && conVisible > 0 && ratio <= maxAllowedRatio;
      if (!compressionOk) compressionFailures += 1;

      const judgeVerdicts = { standard: null, concise: null };
      if (differentFamilyJudgeEligible) {
        for (const [styleName, entry, isValidId] of [
          ['standard', stdEntry, stdValidId],
          ['concise', conEntry, conValidId],
        ]) {
          const judgePrompt = buildJudgePrompt(passage, styleName, entry?.text ?? '');
          const judgeCompletion = await callChatCompletion({
            baseUrl: judgeBaseUrl,
            apiKey: judgeApiKey,
            model: judgeModel,
            temperature: 0,
            ...judgePrompt,
          });
          if (isTruncatedFinishReason(judgeCompletion.finishReason)) {
            styleMetrics[styleName].invalidJudgeResponses += 1;
            judgeVerdicts[styleName] = {
              valid: false,
              error: `Judge response truncated with finish_reason='${judgeCompletion.finishReason}'.`,
            };
            continue;
          }
          const judgeRaw = judgeCompletion.content;
          let parsedJson = null;
          let parseErr = null;
          try {
            const cleaned = judgeRaw
              .replace(/^```(?:json)?\s*/i, '')
              .replace(/\s*```$/i, '')
              .trim();
            parsedJson = JSON.parse(cleaned);
          } catch (err) {
            parseErr = err instanceof Error ? err.message : String(err);
          }

          if (parseErr) {
            styleMetrics[styleName].invalidJudgeResponses += 1;
            judgeVerdicts[styleName] = { valid: false, error: `JSON parse error: ${parseErr}` };
            continue;
          }

          const validated = validateJudgeSectionVerdict(
            parsedJson,
            passage.keyFacts.length,
            passage.negationConditionalRelations.length,
          );
          judgeVerdicts[styleName] = validated;
          if (!validated.valid) {
            styleMetrics[styleName].invalidJudgeResponses += 1;
            continue;
          }

          styleMetrics[styleName].factsRetained += validated.factsRetained;
          styleMetrics[styleName].scopeErrors += validated.relationErrors;
          if (validated.negationConditionalAccurate) {
            styleMetrics[styleName].negationConditionalPassagesAccurate += 1;
          }
          if (isValidId && !validated.semanticAlignedWithSourceId) {
            styleMetrics[styleName].misalignedValidIdSections += 1;
          }
        }
      }

      perPassage.push({
        id: passage.id,
        category: passage.category,
        factDensityException: Boolean(passage.factDensityException),
        standard: {
          alignmentSource: stdEntry?.alignmentSource ?? null,
          finishReason: stdBatch.finishReason,
          truncated: stdBatch.truncated,
          validId: stdValidId,
          accepted: stdEval.accepted,
          tier: stdEval.tier,
          issues: stdEval.issues.map((i) => `${i.code}:${i.severity}`),
          judge: judgeVerdicts.standard,
        },
        concise: {
          alignmentSource: conEntry?.alignmentSource ?? null,
          finishReason: conBatch.finishReason,
          truncated: conBatch.truncated,
          validId: conValidId,
          accepted: conEval.accepted,
          tier: conEval.tier,
          conciseFallbackRecommended: conEval.conciseFallbackRecommended,
          issues: conEval.issues.map((i) => `${i.code}:${i.severity}`),
          judge: judgeVerdicts.concise,
        },
        compressionRatio: Number(ratio.toFixed(4)),
        maxAllowedRatio,
        compressionPassed: compressionOk,
      });
    }
  }

  const total = holdoutPassages.length;
  const conciseFallbackRate = total > 0 ? conciseFallbacks / total : 1;
  const standardSummary = finalizeStyleMetrics(
    styleMetrics.standard,
    differentFamilyJudgeEligible,
  );
  const conciseSummary = finalizeStyleMetrics(
    styleMetrics.concise,
    differentFamilyJudgeEligible,
  );

  const totalInvalidJudgeResponses =
    styleMetrics.standard.invalidJudgeResponses + styleMetrics.concise.invalidJudgeResponses;
  if (differentFamilyJudgeEligible && totalInvalidJudgeResponses > 0) {
    unverifiedReason = `Judge returned ${totalInvalidJudgeResponses} schema-invalid or incomplete response(s); refusing to claim verified Tier 2 results.`;
  }

  const judgeVerificationComplete =
    differentFamilyJudgeEligible && totalInvalidJudgeResponses === 0;
  const deterministicAndCompressionOk =
    truncatedBatches === 0 &&
    conciseFallbackRate <= LIVE_CONCISE_FALLBACK_MAX_RATE &&
    compressionFailures === 0 &&
    batchStructuralIssues.every((b) => !b.hasBlockingMismatch);

  const judgeGatesPassed =
    judgeVerificationComplete &&
    standardSummary.keyFactRetention.status === 'PASS' &&
    conciseSummary.keyFactRetention.status === 'PASS' &&
    standardSummary.negationConditionalScope.status === 'PASS' &&
    conciseSummary.negationConditionalScope.status === 'PASS' &&
    standardSummary.idValidSemanticMisalignment.status === 'PASS' &&
    conciseSummary.idValidSemanticMisalignment.status === 'PASS';

  const tier2Status = !judgeVerificationComplete
    ? 'UNVERIFIED'
    : deterministicAndCompressionOk && judgeGatesPassed
      ? 'PASS'
      : 'FAIL';

  return {
    executed: true,
    status: tier2Status,
    passed: tier2Status === 'PASS',
    unverifiedReason,
    partition: 'holdoutPassages',
    holdoutPassageCount: total,
    sameConfigBothStyles: true,
    productionPromptSource: 'src/llm/prompts.ts#buildSectionedBatchMessages',
    truncatedBatches,
    candidate: {
      model: benchModel,
      family: candidateFamily,
      baseUrl: benchBaseUrl,
      temperature: sharedCandidateConfig.temperature,
    },
    judge: {
      model: hasJudgeCreds ? judgeModel : null,
      family: judgeFamily,
      differentFamilyVerified: differentFamilyJudgeEligible,
      schemaValidAllResponses: judgeVerificationComplete,
      invalidResponses: totalInvalidJudgeResponses,
      status: judgeVerificationComplete ? 'VERIFIED' : 'UNVERIFIED',
    },
    styles: {
      standard: standardSummary,
      concise: conciseSummary,
    },
    conciseCompression: {
      failures: compressionFailures,
      totalPassages: total,
      passed: compressionFailures === 0,
    },
    conciseFallback: {
      count: conciseFallbacks,
      totalPassages: total,
      rate: Number(conciseFallbackRate.toFixed(4)),
      maxAllowedRate: LIVE_CONCISE_FALLBACK_MAX_RATE,
      passed: conciseFallbackRate <= LIVE_CONCISE_FALLBACK_MAX_RATE,
    },
    batchStructuralIssues,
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
    '- **Single Source of Truth**: [translation-quality.ts](../../src/shared/validation/translation-quality.ts) + [stream-parser.ts](../../src/shared/utils/stream-parser.ts) + [prompts.ts](../../src/llm/prompts.ts)',
  );
  lines.push(
    '- **Corpus File**: [corpus.json](../../benchmarks/translation-quality/corpus.json)',
  );
  lines.push(`- **Generated At**: \`${generatedAt}\``);
  lines.push(`- **Node Runtime**: \`${process.version}\``);
  lines.push('');
  lines.push('> [!IMPORTANT]');
  lines.push(
    '> **Strict Evidence Boundary (`F-014`)**: Tier 1 verifies deterministic completeness, production-parser structural encoding alignment, fact-anchor retention, negation/conditional cues, terminology adherence, and false-positive rate offline (`0` network calls). Deterministic rule passes ALWAYS report `semanticVerified: false` and NEVER substitute for Tier 2 live cross-family holdout evaluation or Tier 3 human blind evaluation. Unexecuted or incomplete Tier 2 / Tier 3 metrics are explicitly marked **`UNVERIFIED`**.',
  );
  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push('## 1. Frozen Corpus Counts');
  lines.push('');
  lines.push('| Corpus Partition | Count | Notes |');
  lines.push('|---|---:|---|');
  lines.push(
    `| 10-Domain Benchmark Passages (\`passages\`) | ${tier1.counts.passages10Domain} | 10 domains + idiom non-negation + IPv6/multi-URL |`,
  );
  lines.push(
    `| Concise Mode Benchmark Passages (\`conciseBenchmarkPassages\`) | ${tier1.counts.conciseBenchmarkPassages} | TLS handshake, TryHackMe firewall log, UFW command |`,
  );
  lines.push(
    `| Total Tier 1 Frozen Passages | ${tier1.counts.totalPassages} | Sum of \`passages\` + \`conciseBenchmarkPassages\` |`,
  );
  lines.push(
    `| Valid Reference Translations & Variants | ${tier1.counts.totalValidTranslations} | \`referenceStandard\`, \`referenceConcise\`, and all \`acceptableVariants\` |`,
  );
  lines.push(
    `| Synthetic Defect Cases (\`syntheticDefectCases\`) | ${tier1.counts.syntheticDefectCases} | Across ${tier1.counts.defectClasses}/${tier1.counts.requiredDefectClasses} required defect classes |`,
  );
  lines.push(
    `| Raw-Output Production-Parser Encoding Cases (\`structuralEncodingCases\`) | ${tier1.counts.structuralEncodingCases} | Fed directly through \`SectionedTranslationStreamParser\` & \`parseBatchTranslationsDetailed\` |`,
  );
  lines.push(
    `| Frozen Tier 2 Holdout Passages (\`holdoutPassages\`) | ${tier1.counts.holdoutPassages} | Disjoint from Tier 1 (\`disjoint=${String(tier1.holdoutIntegrity.disjointFromTier1)}\`) |`,
  );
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
  lines.push('### 2.2 Per-Class Synthetic Defect Recall & Required Completeness');
  lines.push('');
  lines.push(
    `- **Aggregate Defect Detection**: ${tier1.defectRecall.totalDetected} / ${tier1.defectRecall.totalCases} (${formatPercent(tier1.defectRecall.aggregateRecall)})`,
  );
  lines.push(
    `- **Required Defect-Class Completeness**: ${tier1.counts.defectClasses} / ${tier1.counts.requiredDefectClasses} (**${tier1.defectRecall.requiredClassesComplete ? 'PASS' : 'FAIL'}**${tier1.defectRecall.missingDefectClasses.length > 0 ? `, missing: ${tier1.defectRecall.missingDefectClasses.join(', ')}` : ''})`,
  );
  lines.push(
    `- **Concise Fallback Recommendation Match**: ${tier1.defectRecall.conciseFallbackMatches} / ${tier1.defectRecall.conciseFallbackTotal} concise cases (all ${tier1.defectRecall.totalCases} cases matched: **${tier1.defectRecall.allFallbackFlagsMatched ? 'PASS' : 'FAIL'}**)`,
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
  lines.push('### 2.3 Production-Parser Structural Encoding Matrix (A1 F-006)');
  lines.push('');
  const sem = tier1.structuralEncodingMatrix;
  lines.push(
    `- **Matrix Status**: **${sem.passed ? 'PASS' : 'FAIL'}** (${sem.passedCases} / ${sem.totalCases} raw-output cases passed across both live \`stream_parser\` & RPC \`batch_detailed\` paths; clean multi-section FP: ${sem.cleanAcceptedFalsePositives} / ${sem.cleanAcceptedSectionsEvaluated} sections)`,
  );
  lines.push(
    `- **Explicit \`(encoding, scenario)\` Pair Matrix**: ${sem.passedPairCount} / ${sem.requiredPairCount} required pairs passed (**${sem.requiredPairsComplete ? 'PASS' : 'FAIL'}**${sem.missingPairs.length > 0 ? `, missing: ${sem.missingPairs.join(', ')}` : ''}${sem.failedPairs.length > 0 ? `, failed: ${sem.failedPairs.join(', ')}` : ''})`,
  );
  lines.push('');
  lines.push(
    '| Required `(encoding, scenario)` Pair | Cases | Parser Path(s) | Status |',
  );
  lines.push('|---|---:|---|---|');
  for (const pairRow of sem.pairMatrix) {
    lines.push(
      `| \`${pairRow.encoding}\` × \`${pairRow.scenario}\` | ${pairRow.passedCaseCount}/${pairRow.caseCount} | ${pairRow.parserPaths.map((p) => `\`${p}\``).join(', ')} | **${pairRow.passed ? 'PASS' : 'FAIL'}** |`,
    );
  }
  lines.push('');
  lines.push(
    '| Case ID | Encoding | Scenario | Parser Path(s) | Parsed Source | Section Tiers | Emitted Codes | Status |',
  );
  lines.push('|---|---|---|---|---|---|---|---|');
  for (const row of sem.cases) {
    lines.push(
      `| \`${row.id}\` | \`${row.encoding}\` | \`${row.scenario}\` | ${row.parserPathsExecuted.map((p) => `\`${p}\``).join(', ')} | \`${String(row.observedParsedAlignmentSource)}\` | ${row.observedTiers.map((t) => `\`${t}\``).join(', ')} | ${row.emittedIssueCodes.length > 0 ? row.emittedIssueCodes.map((c) => `\`${c}\``).join(', ') : '—'} | **${row.passed ? 'PASS' : 'FAIL'}** |`,
    );
  }
  lines.push('');
  lines.push('### 2.4 Concise Reference Compression Ratios (Visible Text)');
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
  lines.push('## 3. Tier 2 — Live Multi-Model Cross-Evaluation (Frozen Holdout Partition)');
  lines.push('');

  if (!tier2 || !tier2.executed) {
    lines.push(
      `- **Execution Status**: **\`UNVERIFIED\`** (\`--mode=live\` was not executed; requires candidate credentials \`LUMINAREAD_BENCH_BASE_URL\` / \`LUMINAREAD_BENCH_MODEL\` AND a known different-family judge \`LUMINAREAD_JUDGE_BASE_URL\` / \`LUMINAREAD_JUDGE_MODEL\` across the ${tier1.counts.holdoutPassages} frozen \`holdoutPassages\`).`,
    );
    lines.push('');
    lines.push('| Metric | Target | Standard | Concise | Status |');
    lines.push('|---|---|---|---|---|');
    lines.push('| Key Fact Retention (`factsRetained / factsTotal`) | >= 99.5% | `UNVERIFIED` | `UNVERIFIED` | **`UNVERIFIED`** |');
    lines.push('| Negation & Conditional Scope Error Rate (`scopeErrors / relationsTotal`) | 0.00% | `UNVERIFIED` | `UNVERIFIED` | **`UNVERIFIED`** |');
    lines.push('| ID-Valid Semantic Misalignment Rate (`misaligned / validIdSections`) | 0.00% | `UNVERIFIED` | `UNVERIFIED` | **`UNVERIFIED`** |');
    lines.push('| Same-Config `concise` vs `standard` Compression (honoring `factDensityException`) | <= 0.70x prose / <= 0.95x exception | — | `UNVERIFIED` | **`UNVERIFIED`** |');
    lines.push('| Concise Fallback-to-Standard Trigger Rate | <= 10.0% | — | `UNVERIFIED` | **`UNVERIFIED`** |');
  } else {
    lines.push(
      `- **Execution Status**: **${tier2.status}** (Candidate: \`${tier2.candidate.model}\` [${tier2.candidate.family}], Judge: ${tier2.judge.model ? `\`${tier2.judge.model}\` [${tier2.judge.family}]` : '`UNVERIFIED`'}, Holdout Partition: \`${tier2.partition}\` (${tier2.holdoutPassageCount} passages))`,
    );
    if (tier2.unverifiedReason) {
      lines.push(`- **Unverified Reason**: ${tier2.unverifiedReason}`);
    }
    lines.push('');
    lines.push('| Metric | Target | Standard | Concise | Status |');
    lines.push('|---|---|---|---|---|');
    const fmtRateCell = (rate, num, den) =>
      typeof rate === 'number' ? `${formatPercent(rate)} (${num}/${den})` : '`UNVERIFIED`';
    lines.push(
      `| Key Fact Retention | >= 99.5% | ${fmtRateCell(tier2.styles.standard.keyFactRetention.rate, tier2.styles.standard.keyFactRetention.retained, tier2.styles.standard.keyFactRetention.total)} | ${fmtRateCell(tier2.styles.concise.keyFactRetention.rate, tier2.styles.concise.keyFactRetention.retained, tier2.styles.concise.keyFactRetention.total)} | **${tier2.judge.status === 'VERIFIED' ? (tier2.styles.standard.keyFactRetention.status === 'PASS' && tier2.styles.concise.keyFactRetention.status === 'PASS' ? 'PASS' : 'FAIL') : 'UNVERIFIED'}** |`,
    );
    lines.push(
      `| Negation & Conditional Scope Error Rate | 0.00% | ${fmtRateCell(tier2.styles.standard.negationConditionalScope.errorRate, tier2.styles.standard.negationConditionalScope.scopeErrors, tier2.styles.standard.negationConditionalScope.relationsTotal)} | ${fmtRateCell(tier2.styles.concise.negationConditionalScope.errorRate, tier2.styles.concise.negationConditionalScope.scopeErrors, tier2.styles.concise.negationConditionalScope.relationsTotal)} | **${tier2.judge.status === 'VERIFIED' ? (tier2.styles.standard.negationConditionalScope.status === 'PASS' && tier2.styles.concise.negationConditionalScope.status === 'PASS' ? 'PASS' : 'FAIL') : 'UNVERIFIED'}** |`,
    );
    lines.push(
      `| ID-Valid Semantic Misalignment Rate | 0.00% | ${fmtRateCell(tier2.styles.standard.idValidSemanticMisalignment.rate, tier2.styles.standard.idValidSemanticMisalignment.misalignedSections, tier2.styles.standard.idValidSemanticMisalignment.validIdSectionsTotal)} | ${fmtRateCell(tier2.styles.concise.idValidSemanticMisalignment.rate, tier2.styles.concise.idValidSemanticMisalignment.misalignedSections, tier2.styles.concise.idValidSemanticMisalignment.validIdSectionsTotal)} | **${tier2.judge.status === 'VERIFIED' ? (tier2.styles.standard.idValidSemanticMisalignment.status === 'PASS' && tier2.styles.concise.idValidSemanticMisalignment.status === 'PASS' ? 'PASS' : 'FAIL') : 'UNVERIFIED'}** |`,
    );
    lines.push(
      `| Same-Config Concise Compression Gate Violations | 0 | — | ${tier2.conciseCompression.failures}/${tier2.conciseCompression.totalPassages} | **${tier2.conciseCompression.passed ? 'PASS' : 'FAIL'}** |`,
    );
    lines.push(
      `| Concise Fallback-to-Standard Trigger Rate | <= 10.0% | — | ${formatPercent(tier2.conciseFallback.rate)} (${tier2.conciseFallback.count}/${tier2.conciseFallback.totalPassages}) | **${tier2.conciseFallback.passed ? 'PASS' : 'FAIL'}** |`,
    );
  }

  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push('## 4. Tier 3 — Human Blind Evaluation');
  lines.push('');
  lines.push(
    '- **Execution Status**: **`UNVERIFIED`** (No human blind review session has been recorded yet.)',
  );
  lines.push('');
  lines.push('| Target Claim | Required Evidence | Current Status |');
  lines.push('|---|---|---|');
  lines.push(
    '| Standard Translation Semantic Accuracy >= 95% | Blind human rating sheet + explicit sample denominator | **`UNVERIFIED`** |',
  );
  lines.push(
    '| Key Fact Retention Rate >= 99.5% | Human fact checklist audit across frozen holdout passages | **`UNVERIFIED`** |',
  );
  lines.push(
    '| Negation & Conditional Scope Retention 100% | Human scope verification on conditional/negation subset | **`UNVERIFIED`** |',
  );
  lines.push(
    '| Terminology Consistency >= 98% | Human terminology audit across confirmed glossary terms | **`UNVERIFIED`** |',
  );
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
        '  --mode=live            Run Tier 1 + Tier 2 live holdout evaluation with cross-family judge',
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
          requiredClassesComplete: tier1.defectRecall.requiredClassesComplete,
          missingDefectClasses: tier1.defectRecall.missingDefectClasses,
          perClass: tier1.defectRecall.perClass,
          passed: tier1.defectRecall.passed,
        },
        structuralEncodingMatrix: tier1.structuralEncodingMatrix,
        holdoutIntegrity: tier1.holdoutIntegrity,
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
