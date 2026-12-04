import { describe, it, expect } from 'vitest';
import {
  META_DELIMITER,
  MAX_META_JSON_CHARS,
  MAX_ANALYSIS_META_JSON_CHARS,
  SECTION_MARKER_PREFIX,
  SECTION_MARKER_REGEX,
  splitStreamOutput,
  splitStreamProseAndMeta,
  getStreamingProsePrefix,
  parseWordAnalysis,
  parseSentenceAnalysis,
  parseFollowUpMeta,
  parseImitationFeedbackMeta,
  parseBatchTranslations,
  parseSectionedTranslationStream,
  finalizeSectionedTranslationStream,
  createSectionedTranslationParser,
  shouldEmitPartialProgress,
  stripStreamingOuterWrappers,
  stripQuickTranslateWrappers,
  parseSentencePuzzle,
} from '../../src/shared/utils/stream-parser';
import {
  sanitizeBoundedProse,
  validateFollowUpMeta,
  validateImitationFeedbackMeta,
  validatePositionalBatchTranslations,
  validateSentenceAnalysisOutput,
  validateSentencePuzzleOutput,
  validateWordAnalysisOutput,
} from '../../src/shared/validation/llm-output-schemas';

describe('stream-parser (tolerant streaming & JSON extraction)', () => {
  it('hides delimiter and trailing JSON during live streaming prose', () => {
    const partial1 = '### 当前语境释义\n这里指正面处理。';
    expect(splitStreamOutput(partial1)).toEqual({ prose: partial1, jsonText: null });

    // Partial delimiter prefix at tail should be trimmed so user never sees <<<LUMIN...
    const partialDelimiter = '### 当前语境释义\n这里指正面处理。\n<<<LUMIN';
    expect(splitStreamOutput(partialDelimiter).prose).toBe('### 当前语境释义\n这里指正面处理。');

    const full = `### 当前语境释义\n处理问题。\n${META_DELIMITER}\n{"lemma":"address"}`;
    expect(splitStreamOutput(full)).toEqual({
      prose: '### 当前语境释义\n处理问题。',
      jsonText: '{"lemma":"address"}',
    });
  });

  it('parses fenced JSON after delimiter for word and sentence analysis', () => {
    const rawWord = `### 语境讲解\n这里的 addressed 指正面应对。\n${META_DELIMITER}\n\`\`\`json\n{
      "lemma": "address",
      "displayWord": "address",
      "inflections": ["addressed", "addressing"],
      "phonetic": "/əˈdres/",
      "partOfSpeech": "v.",
      "contextMeaning": "处理；应对",
      "nuanceNote": "偏向严肃正式地解决问题",
      "otherSenses": ["演讲", "地址"],
      "distractors": [
        {"meaning": "核查；审计", "distinctionNote": "只查不解"},
        {"meaning": "宣称；断言", "distinctionNote": "只说不做"},
        {"meaning": "搁置；延迟", "distinctionNote": "语义相反"}
      ]
    }\n\`\`\``;

    const wordRes = parseWordAnalysis(rawWord, 'addressed');
    expect(wordRes.prose).toContain('这里的 addressed 指正面应对');
    expect(wordRes.structured?.lemma).toBe('address');
    expect(wordRes.structured?.distractors).toHaveLength(3);

    const rawSentence = `### 参考译文\n尽管起初看似简单，但论证很快站不住脚。\n${META_DELIMITER}\n{
      "translation": "尽管起初看似简单，但论证很快站不住脚。",
      "dissection": {
        "coreTrunk": "the argument quickly collapsed",
        "clauses": [{"text": "Although it seemed simple", "role": "让步状语从句", "explanation": "交代转折前提"}],
        "grammarPoints": ["although 引导让步状语从句"]
      },
      "extensions": {
        "patterns": [{"template": "Although X seemed A, Y quickly B.", "explanation": "先扬后抑"}],
        "examples": [{"en": "Although the plan seemed safe, costs quickly surged.", "zh": "尽管计划看似稳妥，成本却很快飙升。"}]
      }
    }`;
    const sentRes = parseSentenceAnalysis(rawSentence);
    expect(sentRes.structured?.dissection.coreTrunk).toBe('the argument quickly collapsed');
    expect(sentRes.structured?.extensions.examples).toHaveLength(1);
  });

  it('gracefully falls back to prose with structured=null on malformed or truncated JSON', () => {
    const truncated = `### 语境讲解\n这里表示温和的克制。\n${META_DELIMITER}\n{"lemma": "restraint", "contextMean`;
    const res = parseWordAnalysis(truncated, 'restraint');
    expect(res.prose).toContain('这里表示温和的克制');
    expect(res.structured).toBeNull();

    const noJson = '这是一段直接输出的讲解文字，模型忘了加分隔符。';
    expect(parseSentenceAnalysis(noJson)).toEqual({ prose: noJson, structured: null });
  });

  it('parses batch translations from JSON array or numbered fallback lines', () => {
    expect(parseBatchTranslations('```json\n["第一段", "第二段"]\n```', 2)).toEqual([
      '第一段',
      '第二段',
    ]);
    expect(parseBatchTranslations('[1] 第一段\n[2] 第二段', 2)).toEqual([
      '第一段',
      '第二段',
    ]);
  });

  it('parses valid SentencePuzzle with 3 progressive hints and rejects broken JSON safely', () => {
    const raw = `\`\`\`json\n{
      "type": "structure",
      "prompt": "这句话里真正发出核心动作的主语是什么？",
      "displaySentence": "What makes the argument compelling is not its novelty, but its restraint.",
      "options": [
        {"id": "a", "label": "What makes the argument compelling 整个主语从句", "explanation": "正确"},
        {"id": "b", "label": "the argument", "explanation": "它只是从句内部宾语"},
        {"id": "c", "label": "its novelty", "explanation": "这是表语的一部分"}
      ],
      "correctOptionId": "a",
      "hints": ["先找到全句唯一的系动词 is", "is 前面整块由 what 引导的结构充当主语", "全句主干是 [What...] is not X, but Y"],
      "walkthrough": "先定位主系动词 is，即可一眼看清主语从句。"
    }\n\`\`\``;
    const puzzle = parseSentencePuzzle(raw, 'sent_1');
    expect(puzzle).not.toBeNull();
    expect(puzzle?.sentenceId).toBe('sent_1');
    expect(puzzle?.hints).toHaveLength(3);
    expect(puzzle?.correctOptionId).toBe('a');

    expect(parseSentencePuzzle('broken {{{', 'sent_1')).toBeNull();
  });

  it('incrementally parses <<<P1>>> sectioned translation stream and hides trailing partial markers', () => {
    expect(SECTION_MARKER_PREFIX).toBe('<<<P');
    expect(SECTION_MARKER_REGEX).toBeInstanceOf(RegExp);

    const chunk1 = '<<<P1>>>\n第一段正在';
    expect(parseSectionedTranslationStream(chunk1, 2)).toEqual({
      completed: {},
      partial: { index: 0, text: '第一段正在' },
    });

    // Trailing partial marker fragments must never flash in partial.text
    for (const frag of ['<', '<<', '<<<', '<<<P', '<<<P2', '<<<P2>', '<<<P2>>']) {
      const res = parseSectionedTranslationStream(`<<<P1>>>\n第一段完成\n${frag}`, 2);
      expect(res).toEqual({
        completed: {},
        partial: { index: 0, text: '第一段完成' },
      });
    }

    // Once <<<P2>>> arrives, P1 becomes completed and P2 becomes partial
    const chunk2 = '<<<P1>>>\n第一段完成\n<<<P2>>>\n第二段正在流式';
    expect(parseSectionedTranslationStream(chunk2, 2)).toEqual({
      completed: { 0: '第一段完成' },
      partial: { index: 1, text: '第二段正在流式' },
    });

    // Strips leading markdown fence if model wrapped output
    const fenced = '```text\n<<<P1>>>\n第一段\n<<<P2>>>\n第二段';
    expect(parseSectionedTranslationStream(fenced, 2)).toEqual({
      completed: { 0: '第一段' },
      partial: { index: 1, text: '第二段' },
    });
  });

  it('finalizes sectioned translation stream, ignores out-of-range markers, and falls back when markers are absent', () => {
    const fenced = '```\n<<<P1>>>\n第一段译文\n\n<<<P2>>>\n第二段译文\n<<<P99>>>\n越界段落\n```';
    expect(finalizeSectionedTranslationStream(fenced, 2)).toEqual({
      0: '第一段译文',
      1: '第二段译文',
    });

    // Fallback to JSON array when model ignored <<<Pn>>> format
    expect(finalizeSectionedTranslationStream('```json\n["甲", "乙"]\n```', 2)).toEqual({
      0: '甲',
      1: '乙',
    });

    // Fallback to numbered lines when model ignored <<<Pn>>> format
    expect(finalizeSectionedTranslationStream('1. 段落一\n2. 段落二', 2)).toEqual({
      0: '段落一',
      1: '段落二',
    });
  });

  it('preserves full multi-line bullet translations when expectedCount=1 without <<<P1>>> and strips echoed untrusted_source wrappers', () => {
    const multiLineSingle = [
      '已收到防火墙日志。分析结果：',
      '',
      '- 日志显示来自外部 IP 的 22 端口连接尝试。',
      '- 该连接已被 UFW 阻止。',
      '',
      '日志分析完成。第 1 步完成。',
    ].join('\n');

    // Regression: previously parseBatchTranslations(raw, 1) split on \n and sliced to line 0, truncating bullets 2..N
    expect(finalizeSectionedTranslationStream(multiLineSingle, 1)).toEqual({
      0: multiLineSingle,
    });
    expect(parseBatchTranslations(multiLineSingle, 1)).toEqual([multiLineSingle]);

    // Echoed <untrusted_source> wrapper tags (outer AND per-section) must be stripped cleanly
    const wrapped = '<untrusted_source>\n<<<P1>>>\n<untrusted_source>\n第一行\n- 列表项\n</untrusted_source>\n<<<P2>>>\n<untrusted_source>\n第二段\n</untrusted_source>\n</untrusted_source>';
    expect(finalizeSectionedTranslationStream(wrapped, 2)).toEqual({
      0: '第一行\n- 列表项',
      1: '第二段',
    });
    expect(parseSectionedTranslationStream('<<<P1>>>\n<untrusted_source>\n流式内容\n</untrusted_s', 1)).toEqual({
      completed: {},
      partial: { index: 0, text: '流式内容' },
    });
    expect(stripStreamingOuterWrappers('<untrusted_sou')).toBe('');
    expect(stripStreamingOuterWrappers('<untrusted_source>\n你好世界</untrusted_s')).toBe('你好世界');

    // Multi-item numbered fallback groups multi-line bullets AND preserves indented/nested ordered sublists (F-003)
    const multiNumbered = '1. 第一段标题\n- 要点 A\n- 要点 B\n2. 第二段总结\n- 要点 C';
    expect(parseBatchTranslations(multiNumbered, 2)).toEqual([
      '第一段标题\n- 要点 A\n- 要点 B',
      '第二段总结\n- 要点 C',
    ]);

    const bracketWithSublist =
      '[1] 第一段说明：\n  1. 子步骤一\n  2. 子步骤二\n[2] 第二段结论。';
    expect(parseBatchTranslations(bracketWithSublist, 2)).toEqual([
      '第一段说明：\n  1. 子步骤一\n  2. 子步骤二',
      '第二段结论。',
    ]);

    // F-003: Ambiguous unindented ordered sublist inside plain numbered sections must NOT shift step 2 into section 2
    const ambiguousPlainSublist = '1. 第一段说明：\n1. 子步骤一\n2. 子步骤二\n2. 第二段结论。';
    expect(parseBatchTranslations(ambiguousPlainSublist, 2)).toEqual([]);

    // F-014: Single-section prose containing embedded "[1, 2]" JSON array or an ordered list stays intact
    const proseWithArray = '该配置数组包含 [1, 2] 两个端口。';
    expect(finalizeSectionedTranslationStream(proseWithArray, 1)).toEqual({
      0: proseWithArray,
    });
    const orderedSingle = '1. 检查防火墙日志\n2. 排查可疑邮件';
    expect(finalizeSectionedTranslationStream(orderedSingle, 1)).toEqual({
      0: orderedSingle,
    });

    // F-004: Unclosed echoed <untrusted_title> / <untrusted_context> metadata blocks are suppressed during streaming
    expect(stripStreamingOuterWrappers('<untrusted_title>标题尚未闭合')).toBe('');
    expect(stripStreamingOuterWrappers('<untrusted_context>上下文尚未闭合')).toBe('');
    expect(
      stripStreamingOuterWrappers(
        '<untrusted_title>标题</untrusted_title>\n<untrusted_context>上下文</untrusted_context>\n<untrusted_source>\n干净译文',
      ),
    ).toBe('干净译文');

    // F-003 + F-009: Repeated unindented "2." must be rejected BEFORE both blank-line and single-line fallbacks
    const repeatedTwoNoBlank = '1. 第一段标题\n2. 第一段子步骤\n2. 第二段总结';
    expect(parseBatchTranslations(repeatedTwoNoBlank, 2)).toEqual([]);
    const repeatedTwoWithBlank = '1. 第一段标题\n\n2. 第一段子步骤\n\n2. 第二段总结';
    expect(parseBatchTranslations(repeatedTwoWithBlank, 2)).toEqual([]);

    // F-014: expectedCount === 1 strips leading "[1] " bracket wrapper only, NEVER a real "1. " list item
    expect(parseBatchTranslations('[1] 只有一段译文', 1)).toEqual(['只有一段译文']);
    expect(parseBatchTranslations('1. 单条有序列表步骤', 1)).toEqual(['1. 单条有序列表步骤']);

    // F-004 + F-010: Unified quick-translate cleaner suppresses leading/trailing closed & unclosed metadata
    // and preserves clean prose before AND after closed echoes in both DELTA (streaming) and DONE (final)
    expect(stripQuickTranslateWrappers('前半段译文<untrusted_context>泄露中', { streaming: true })).toBe(
      '前半段译文',
    );
    expect(stripQuickTranslateWrappers('前半段译文<untrusted_context>泄露截断', { streaming: false })).toBe(
      '前半段译文',
    );
    expect(
      stripQuickTranslateWrappers(
        '前半段译文<untrusted_context>被回显上下文</untrusted_context>后半段译文',
        { streaming: true },
      ),
    ).toBe('前半段译文后半段译文');
    expect(
      stripQuickTranslateWrappers(
        '前半段译文<untrusted_context>被回显上下文</untrusted_context>后半段译文',
        { streaming: false },
      ),
    ).toBe('前半段译文后半段译文');
    expect(stripQuickTranslateWrappers('干净译文<untrusted_tit', { streaming: true })).toBe(
      '干净译文',
    );
  });

  it('F-008: preserves positional slots in validatePositionalBatchTranslations and parseBatchTranslations without shifting index 1 to 0', () => {
    expect(validatePositionalBatchTranslations([null, '第二段译文'], 2)).toEqual([
      undefined,
      '第二段译文',
    ]);
    expect(validatePositionalBatchTranslations([123, '', { bad: true }], 3)).toBeNull();

    const jsonWithNullFirst = '```json\n[null, "第二段译文"]\n```';
    expect(parseBatchTranslations(jsonWithNullFirst, 2)).toEqual(['', '第二段译文']);
    expect(finalizeSectionedTranslationStream(jsonWithNullFirst, 2)).toEqual({
      1: '第二段译文',
    });

    const emptyFirstBracket = '[1] \n[2] 第二段译文';
    expect(finalizeSectionedTranslationStream(emptyFirstBracket, 2)).toEqual({
      1: '第二段译文',
    });
  });

  it('F-006: keeps incremental SectionedTranslationStreamParser O(N) on pathological trailing whitespace, avoids copying completed map, and bounds geometric partial bytes linearly', () => {
    // 1) Pathological trailing whitespace chunks + split closing tag + more trailing whitespace
    const parser = createSectionedTranslationParser(2);
    const step0 = parser.push('<<<P1>>>\n第一段有效译文');
    expect(step0.partial).toEqual({ index: 0, text: '第一段有效译文' });

    const startMs = performance.now();
    let mismatches = 0;
    for (let i = 0; i < 5_000; i += 1) {
      const wsStep = parser.push(i % 100 === 0 ? '\n' : ' ');
      if (
        wsStep.partial?.index !== 0 ||
        wsStep.partial?.text !== '第一段有效译文' ||
        wsStep.completed !== step0.completed
      ) {
        mismatches += 1;
      }
    }
    for (const ch of '</untrusted_source>') {
      const tagStep = parser.push(ch);
      if (tagStep.partial?.index !== 0 || tagStep.partial?.text !== '第一段有效译文') {
        mismatches += 1;
      }
    }
    for (let i = 0; i < 2_000; i += 1) {
      const wsAfterStep = parser.push(' ');
      if (wsAfterStep.partial?.index !== 0 || wsAfterStep.partial?.text !== '第一段有效译文') {
        mismatches += 1;
      }
    }
    const elapsedMs = performance.now() - startMs;
    expect(mismatches).toBe(0);
    expect(elapsedMs).toBeLessThan(250);

    const closeStep = parser.push('\n<<<P2>>>\n第二段');
    expect(closeStep.newlyCompleted).toEqual([{ index: 0, text: '第一段有效译文' }]);
    expect(closeStep.completed[0]).toBe('第一段有效译文');
    const finalized = parser.finalize();
    expect(finalized).toEqual({ 0: '第一段有效译文', 1: '第二段' });
    expect(finalized).not.toBe(closeStep.completed);

    // 2) Geometric coalescing bounds total emitted bytes to O(N) on 1-char-per-chunk slow stream
    const sectionBody = '这是一段较长的译文内容，用于验证几何步长节流在逐字符流式场景下保持线性字节总量。'.repeat(
      50,
    );
    const streamPayload = `<<<P1>>>\n${sectionBody}`;
    const slowParser = createSectionedTranslationParser(1);
    let lastEmittedLen: number | undefined;
    let totalEmittedPartialBytes = 0;
    let partialEmitCount = 0;

    for (let i = 0; i < streamPayload.length; i += 1) {
      const res = slowParser.push(streamPayload[i]);
      if (res.partial && shouldEmitPartialProgress(res.partial.text.length, lastEmittedLen)) {
        lastEmittedLen = res.partial.text.length;
        totalEmittedPartialBytes += res.partial.text.length;
        partialEmitCount += 1;
      }
    }
    const slowFinal = slowParser.finalize();
    expect(slowFinal).toEqual({ 0: sectionBody });
    // Cumulative partial bytes <= 3N, total including final done <= 4N, and emit count is logarithmic
    expect(totalEmittedPartialBytes).toBeLessThanOrEqual(sectionBody.length * 3 + 128);
    expect(partialEmitCount).toBeLessThan(30);
  });

  it('F-007: holds back split META_DELIMITER prefixes while streaming and validates/sanitizes FollowUpMeta and ImitationFeedbackMeta', () => {
    // Single '<' and '<<' held back when streaming, preserved at final EOF when not followed by delimiter
    expect(getStreamingProsePrefix('核心意思是克制。\n<')).toBe('核心意思是克制。');
    expect(getStreamingProsePrefix('核心意思是克制。\n<<')).toBe('核心意思是克制。');
    expect(splitStreamProseAndMeta('比较表达式 a <', { streaming: false })).toEqual({
      prose: '比较表达式 a <',
      metaJson: null,
      hasDelimiter: false,
    });

    const fullFollowUp = `这是清晰解释。\n${META_DELIMITER}\n\`\`\`json\n{
      "keyTakeaway": "  restraint 强调主动收敛\\u0000<script>alert(1)</script>  ",
      "relatedTerms": ["self-control", "self-control", "moderation", "temperance", "discipline", "poise", "reserve", "extra-7"]
    }\n\`\`\``;
    const splitFollow = splitStreamProseAndMeta(fullFollowUp, { streaming: false });
    expect(splitFollow.prose).toBe('这是清晰解释。');
    expect(splitFollow.hasDelimiter).toBe(true);
    expect(parseFollowUpMeta(splitFollow.metaJson ?? '')).toEqual({
      keyTakeaway: 'restraint 强调主动收敛',
      relatedTerms: ['self-control', 'moderation', 'temperance', 'discipline', 'poise', 'reserve'],
    });

    // Rejects malformed, non-object, empty, or oversized FollowUpMeta
    expect(validateFollowUpMeta(null)).toBeNull();
    expect(validateFollowUpMeta({})).toBeNull();
    expect(validateFollowUpMeta({ keyTakeaway: 123 })).toBeNull();
    expect(validateFollowUpMeta({ keyTakeaway: 'ok', relatedTerms: 'not-array' })).toBeNull();
    expect(parseFollowUpMeta('{"keyTakeaway": broken')).toBeNull();
    expect(parseFollowUpMeta(JSON.stringify({ keyTakeaway: 'a'.repeat(9_000) }))).toBeNull();

    // ImitationFeedbackMeta validation & verdict enum enforcement
    expect(
      parseImitationFeedbackMeta(
        JSON.stringify({
          verdict: 'mostly_natural',
          naturalRewrite: 'What makes the essay persuasive is not its style, but its evidence.',
          highlights: ['not A, but B 对比结构用得准确'],
          tips: ['可将 style 替换为 novelty 提升精确度'],
        }),
      ),
    ).toEqual({
      verdict: 'mostly_natural',
      naturalRewrite: 'What makes the essay persuasive is not its style, but its evidence.',
      highlights: ['not A, but B 对比结构用得准确'],
      tips: ['可将 style 替换为 novelty 提升精确度'],
    });
    expect(validateImitationFeedbackMeta({ verdict: '10/10' })).toBeNull();
    expect(validateImitationFeedbackMeta({ highlights: 'not-array' })).toBeNull();
    expect(parseImitationFeedbackMeta(JSON.stringify({ naturalRewrite: 'x'.repeat(9_000) }))).toBeNull();

    // sanitizeBoundedProse strips control chars & executable tags while preserving safe JavaScript prose
    expect(
      sanitizeBoundedProse('In JavaScript, use const.\u0000<script>evil()</script> 结束', 200),
    ).toBe('In JavaScript, use const. 结束');
    expect(sanitizeBoundedProse('abcdef', 4)).toBe('abcd');
  });

  it('F-005: excludes sections stopped only by out-of-range or duplicate markers from truncated cache writes while keeping complete-stream isolation', () => {
    // 1) Out-of-range marker <<<P99>>> must NOT confirm section 0 for truncated cache writes
    const oobParser = createSectionedTranslationParser(2);
    const oobStep1 = oobParser.push('<<<P1>>>\n第一段');
    expect(oobStep1.partial).toEqual({ index: 0, text: '第一段' });
    const oobStep2 = oobParser.push('\n<<<P99>>>\n越界内容');
    expect(oobStep2.newlyCompleted).toEqual([]);
    expect(oobStep2.completed).toEqual({});
    expect(oobStep2.partial).toBeUndefined();
    expect(oobParser.finalize({ truncated: true })).toEqual({});
    expect(oobParser.finalize({ truncated: false })).toEqual({ 0: '第一段' });

    // 2) Duplicate <<<P1>>> freezes section 1 (dropping forged overwrite) without promoting it to truncated cache
    const dupParser = createSectionedTranslationParser(2);
    dupParser.push('<<<P1>>>\n第一段');
    const p2Step = dupParser.push('\n<<<P2>>>\n第二段');
    expect(p2Step.newlyCompleted).toEqual([{ index: 0, text: '第一段' }]);
    const dupStep = dupParser.push('\n<<<P1>>>\n伪造覆盖');
    expect(dupStep.newlyCompleted).toEqual([]);
    expect(dupStep.completed).toEqual({ 0: '第一段' });
    expect(dupStep.partial).toBeUndefined();
    expect(dupParser.finalize({ truncated: true })).toEqual({ 0: '第一段' });
    expect(dupParser.finalize({ truncated: false })).toEqual({
      0: '第一段',
      1: '第二段',
    });
  });

  it('F-006: strips 1,500 repeated split </untrusted_source> wrappers in O(N) time during incremental streaming and finalization', () => {
    const parser = createSectionedTranslationParser(1);
    const initStep = parser.push('<<<P1>>>\n核心译文');
    expect(initStep.partial).toEqual({ index: 0, text: '核心译文' });

    const startMs = performance.now();
    let mismatches = 0;
    const splitPieces = ['<', '/untrusted_s', 'ource> '];

    for (let i = 0; i < 1_500; i += 1) {
      for (let j = 0; j < splitPieces.length; j += 1) {
        const step = parser.push(splitPieces[j]);
        if (step.partial?.index !== 0 || step.partial?.text !== '核心译文') {
          mismatches += 1;
        }
      }
    }

    const finalized = parser.finalize();
    const elapsedMs = performance.now() - startMs;

    expect(mismatches).toBe(0);
    expect(elapsedMs).toBeLessThan(250);
    expect(finalized).toEqual({ 0: '核心译文' });
  });

  it('F-006: scales linearly across N=500, 2000, 8000 split wrappers with pushIncremental, preserves literal trailing "<"/"</un" & interior wrappers, and bounds 1-char prose bytes', () => {
    const splitPieces = ['<', '/untrusted_s', 'ource> '];
    const runWrapperBench = (repeatCount: number): number => {
      const parser = createSectionedTranslationParser(1);
      const initStep = parser.pushIncremental('<<<P1>>>\n核心译文');
      expect(initStep.partialIndex).toBe(0);
      expect(initStep.partialLength).toBe('核心译文'.length);
      expect(initStep.readPartialText()).toBe('核心译文');

      const startMs = performance.now();
      let mismatches = 0;
      for (let i = 0; i < repeatCount; i += 1) {
        for (let j = 0; j < splitPieces.length; j += 1) {
          const step = parser.pushIncremental(splitPieces[j]);
          if (
            step.partialIndex !== 0 ||
            step.partialLength !== '核心译文'.length ||
            step.readPartialText() !== '核心译文'
          ) {
            mismatches += 1;
          }
        }
      }
      const finalized = parser.finalize();
      const elapsedMs = performance.now() - startMs;
      expect(mismatches).toBe(0);
      expect(finalized).toEqual({ 0: '核心译文' });
      return elapsedMs;
    };

    const elapsed500 = runWrapperBench(500);
    const elapsed2000 = runWrapperBench(2_000);
    const elapsed8000 = runWrapperBench(8_000);

    expect(elapsed2000).toBeLessThan(250);
    expect(elapsed8000).toBeLessThan(250);
    expect(elapsed8000 / Math.max(elapsed500, 1)).toBeLessThan(64);

    // Slow 1-char-per-chunk prose via pushIncremental + shouldEmitPartialProgress
    const longProse =
      '这是用于验证零扁平化增量解析器在逐字符流式输出下的懒加载物化字节总量。'.repeat(80);
    const slowPayload = `<<<P1>>>\n${longProse}`;
    const slowParser = createSectionedTranslationParser(1);
    let lastEmittedLen: number | undefined;
    let totalMaterializedBytes = 0;
    let emitCount = 0;

    for (let i = 0; i < slowPayload.length; i += 1) {
      const step = slowParser.pushIncremental(slowPayload[i]);
      if (
        step.partialIndex !== null &&
        shouldEmitPartialProgress(step.partialLength, lastEmittedLen)
      ) {
        const text = step.readPartialText();
        lastEmittedLen = text.length;
        totalMaterializedBytes += text.length;
        emitCount += 1;
      }
    }
    expect(slowParser.finalize()).toEqual({ 0: longProse });
    expect(totalMaterializedBytes).toBeLessThanOrEqual(longProse.length * 3 + 128);
    expect(emitCount).toBeLessThan(30);

    // Literal non-tag trailing "<" / "</un" and middle "<" are preserved accurately on finalize()
    const literalParser = createSectionedTranslationParser(3);
    literalParser.pushIncremental('<<<P1>>>\n2 < 3\n<<<P2>>>\nend <\n<<<P3>>>\nend </un');
    expect(literalParser.finalize()).toEqual({
      0: '2 < 3',
      1: 'end <',
      2: 'end </un',
    });

    // Interior closing tag followed by real prose is preserved intact
    const interiorParser = createSectionedTranslationParser(1);
    interiorParser.pushIncremental('<<<P1>>>\n前半段 ');
    interiorParser.pushIncremental('</untrusted_source>');
    const afterInterior = interiorParser.pushIncremental(' 后半段');
    expect(afterInterior.readPartialText()).toBe('前半段 </untrusted_source> 后半段');
    expect(interiorParser.finalize()).toEqual({ 0: '前半段 </untrusted_source> 后半段' });
  });

  it('F-008: preserves long 400-char sentenceId in parseSentencePuzzle up to MAX_PUZZLE_SENTENCE_ID_CHARS', () => {
    const longSentenceId = 's'.repeat(400);
    const validJson = JSON.stringify({
      type: 'structure',
      prompt: '这句话的核心谓语是什么？',
      displaySentence: 'What makes the argument compelling is its restraint.',
      options: [
        { id: 'a', label: 'is', explanation: '系动词构成主干' },
        { id: 'b', label: 'makes', explanation: '从句内谓语' },
      ],
      correctOptionId: 'a',
      hints: ['找主句动词', '识别主语从句', '主干是 What... is ...'],
      walkthrough: '主语从句作主语，核心系动词为 is。',
    });

    const puzzle = parseSentencePuzzle(validJson, longSentenceId);
    expect(puzzle).not.toBeNull();
    expect(puzzle?.sentenceId).toBe(longSentenceId);
    expect(puzzle?.sentenceId).toHaveLength(400);
  });

  it('F-005: keeps numbered fallback linear across 3,000 continuation lines with identical trimmed output', () => {
    const continuationLines = Array.from({ length: 3_000 }, (_, i) => `line ${i}  `);
    const expectedFirst = ['first', ...continuationLines.map((l) => l.trimEnd())].join('\n');
    const raw = `[1] first  \n${continuationLines.join('\n')}\n\n[2] second  \n  nested item  `;

    const startMs = performance.now();
    const parsed = parseBatchTranslations(raw, 2);
    const elapsedMs = performance.now() - startMs;

    expect(elapsedMs).toBeLessThan(100);
    expect(parsed).toEqual([expectedFirst, 'second\n  nested item']);
  });

  it('F-005: recognizes >32-space indented and >10-digit leading-zero markers identically to batch grammar while rejecting huge/duplicate markers from confirming sections', () => {
    // 1) Valid indented zero-padded marker streaming 1 char per chunk
    const validParser = createSectionedTranslationParser(2);
    const validInput = '   <<<P001>>>\n第一段\n   <<<P002>>>\n第二段';
    for (let i = 0; i < validInput.length; i += 1) {
      validParser.push(validInput[i]);
    }
    expect(validParser.finalize()).toEqual({ 0: '第一段', 1: '第二段' });

    // 2) >32 leading spaces + <<<P2>>> followed by <<<P3>>>: P2 must NOT merge into P1 (both truncated and complete)
    const indentedStream =
      `<<<P1>>>\n第一段译文\n${' '.repeat(33)}<<<P2>>>\n第二段译文\n<<<P3>>>\n第三段未完`;
    const indentedParser = createSectionedTranslationParser(3);
    const p1Step = indentedParser.pushIncremental('<<<P1>>>\n第一段译文\n');
    expect(p1Step.completed).toEqual({});
    expect(p1Step.readPartialText()).toBe('第一段译文');

    const p2Step = indentedParser.pushIncremental(`${' '.repeat(33)}<<<P2>>>\n第二段译文\n`);
    expect(p2Step.newlyCompleted).toEqual([{ index: 0, text: '第一段译文' }]);
    expect(p2Step.completed).toEqual({ 0: '第一段译文' });
    expect(p2Step.partialIndex).toBe(1);
    expect(p2Step.readPartialText()).toBe('第二段译文');

    const p3Step = indentedParser.pushIncremental('<<<P3>>>\n第三段未完');
    expect(p3Step.newlyCompleted).toEqual([{ index: 1, text: '第二段译文' }]);
    expect(p3Step.completed).toEqual({ 0: '第一段译文', 1: '第二段译文' });
    expect(indentedParser.finalize({ truncated: true })).toEqual({
      0: '第一段译文',
      1: '第二段译文',
    });
    expect(indentedParser.finalize({ truncated: false })).toEqual({
      0: '第一段译文',
      1: '第二段译文',
      2: '第三段未完',
    });
    expect(finalizeSectionedTranslationStream(indentedStream, 3)).toEqual({
      0: '第一段译文',
      1: '第二段译文',
      2: '第三段未完',
    });

    // 3) >10-digit leading-zero in-range marker (<<<P000000000002>>>) & inline text after >>>
    const zeroPadParser = createSectionedTranslationParser(2);
    zeroPadParser.pushIncremental('<<<P1>>>\n第一段\n<<<P000000000002>>>  第二段');
    expect(zeroPadParser.finalize({ truncated: true })).toEqual({ 0: '第一段' });
    expect(zeroPadParser.finalize({ truncated: false })).toEqual({
      0: '第一段',
      1: '第二段',
    });

    // 4) Huge out-of-range marker (<<<P999999999999999>>>), <<<P0>>>, and indented zero-padded duplicate <<<P1>>>
    //    must NEVER confirm P1 even if a later valid marker arrives
    const hugeOobParser = createSectionedTranslationParser(3);
    hugeOobParser.pushIncremental('<<<P1>>>\n第一段\n<<<P999999999999999>>>\n越界内容\n<<<P2>>>\n第二段');
    expect(hugeOobParser.finalize({ truncated: true })).toEqual({});
    expect(hugeOobParser.finalize({ truncated: false })).toEqual({
      0: '第一段',
      1: '第二段',
    });

    const zeroMarkerParser = createSectionedTranslationParser(2);
    zeroMarkerParser.pushIncremental('<<<P1>>>\n第一段\n<<<P0>>>\n零号伪造\n<<<P2>>>\n第二段');
    expect(zeroMarkerParser.finalize({ truncated: true })).toEqual({});
    expect(zeroMarkerParser.finalize({ truncated: false })).toEqual({
      0: '第一段',
      1: '第二段',
    });

    const indentedDupParser = createSectionedTranslationParser(2);
    indentedDupParser.pushIncremental(
      `<<<P1>>>\n第一段\n${' '.repeat(40)}<<<P000000000001>>>\n伪造覆盖\n<<<P2>>>\n第二段`,
    );
    expect(indentedDupParser.finalize({ truncated: true })).toEqual({});
    expect(indentedDupParser.finalize({ truncated: false })).toEqual({
      0: '第一段',
      1: '第二段',
    });

    // 5) EOF edge cases: final marker without trailing newline vs partial marker at EOF
    const eofMarkerOnly = createSectionedTranslationParser(2);
    eofMarkerOnly.pushIncremental('<<<P1>>>\n第一段\n<<<P2>>>');
    expect(eofMarkerOnly.finalize({ truncated: true })).toEqual({ 0: '第一段' });
    expect(eofMarkerOnly.finalize({ truncated: false })).toEqual({ 0: '第一段' });

    const eofPartialMarker = createSectionedTranslationParser(2);
    const eofStep = eofPartialMarker.pushIncremental('<<<P1>>>\n第一段\n   <<<P0002');
    expect(eofStep.readPartialText()).toBe('第一段');
    expect(eofPartialMarker.finalize({ truncated: true })).toEqual({});
    expect(eofPartialMarker.finalize({ truncated: false })).toEqual({ 0: '第一段\n   <<<P0002' });
  });

  it('F-005: keeps O(1) scanner state and linear O(N) performance on 50,000 leading spaces and 50,000 digits pushed in small chunks', () => {
    // 1) 50,000 leading spaces pushed as 1-char chunks before <<<P001>>>, as a blank line, and directly indenting <<<P002>>>
    const spaceParser = createSectionedTranslationParser(2);
    const startSpacesMs = performance.now();
    for (let i = 0; i < 50_000; i += 1) {
      spaceParser.push(' ');
    }
    spaceParser.push('   <<<P001>>>\n第一段\n');
    for (let i = 0; i < 50_000; i += 1) {
      spaceParser.push(' ');
    }
    spaceParser.push('\n');
    for (let i = 0; i < 50_000; i += 1) {
      spaceParser.push(' ');
    }
    const p2Step = spaceParser.push('<<<P002>>>\n第二段');
    const spacesResult = spaceParser.finalize();
    const spacesElapsedMs = performance.now() - startSpacesMs;

    expect(p2Step.newlyCompleted).toEqual([{ index: 0, text: '第一段' }]);
    expect(spacesElapsedMs).toBeLessThan(250);
    expect(spacesResult).toEqual({ 0: '第一段', 1: '第二段' });

    // 2) Pathological <<<P + 50,000 zeros arriving as 1-char chunks (both literal flush on \n and valid resolution on 2>>>)
    const zerosLiteralParser = createSectionedTranslationParser(2);
    const startZerosMs = performance.now();
    for (const ch of '<<<P') {
      zerosLiteralParser.pushIncremental(ch);
    }
    for (let i = 0; i < 50_000; i += 1) {
      zerosLiteralParser.pushIncremental('0');
    }
    zerosLiteralParser.pushIncremental('\n   <<<P001>>>\n第一段\n');
    for (const ch of '<<<P') {
      zerosLiteralParser.pushIncremental(ch);
    }
    for (let i = 0; i < 50_000; i += 1) {
      zerosLiteralParser.pushIncremental('0');
    }
    zerosLiteralParser.pushIncremental('\n   <<<P002>>>\n第二段');
    const zerosResult = zerosLiteralParser.finalize();
    const zerosElapsedMs = performance.now() - startZerosMs;

    expect(zerosElapsedMs).toBeLessThan(250);
    expect(zerosResult).toEqual({
      0: `第一段\n<<<P${'0'.repeat(50_000)}`,
      1: '第二段',
    });

    const zerosValidParser = createSectionedTranslationParser(2);
    const startValidZerosMs = performance.now();
    zerosValidParser.push('<<<P1>>>\n第一段\n<<<P');
    for (let i = 0; i < 50_000; i += 1) {
      zerosValidParser.push('0');
    }
    const validZeroStep = zerosValidParser.push('2>>>\n第二段');
    const validZerosElapsedMs = performance.now() - startValidZerosMs;

    expect(validZerosElapsedMs).toBeLessThan(250);
    expect(validZeroStep.newlyCompleted).toEqual([{ index: 0, text: '第一段' }]);
    expect(zerosValidParser.finalize()).toEqual({ 0: '第一段', 1: '第二段' });
  });

  it('F-007: strictly rejects duplicate, ambiguous normalized, and oversized puzzle option IDs and correctOptionId without truncation', () => {
    const basePuzzle = {
      type: 'structure',
      prompt: '核心结构是什么？',
      displaySentence: 'What matters is clarity.',
      hints: ['h1', 'h2', 'h3'],
      walkthrough: '主干是 What matters is clarity.',
    };

    // 1) Duplicate option IDs even when >= 2 other unique options exist or correctOptionId is distinct
    expect(
      validateSentencePuzzleOutput(
        {
          ...basePuzzle,
          options: [
            { id: 'A', label: 'Opt A1', explanation: 'e1' },
            { id: 'A', label: 'Opt A2', explanation: 'e2' },
            { id: 'B', label: 'Opt B', explanation: 'e3' },
          ],
          correctOptionId: 'A',
        },
        'sent_1',
      ),
    ).toBeNull();

    expect(
      validateSentencePuzzleOutput(
        {
          ...basePuzzle,
          options: [
            { id: 'A', label: 'Opt A1', explanation: 'e1' },
            { id: 'A', label: 'Opt A2', explanation: 'e2' },
            { id: 'B', label: 'Opt B', explanation: 'e3' },
          ],
          correctOptionId: 'B',
        },
        'sent_1',
      ),
    ).toBeNull();

    // 2) Ambiguous duplicates after trimming or control-character stripping
    expect(
      validateSentencePuzzleOutput(
        {
          ...basePuzzle,
          options: [
            { id: ' A ', label: 'Opt A1', explanation: 'e1' },
            { id: 'A', label: 'Opt A2', explanation: 'e2' },
            { id: 'B', label: 'Opt B', explanation: 'e3' },
          ],
          correctOptionId: 'A',
        },
        'sent_1',
      ),
    ).toBeNull();

    expect(
      validateSentencePuzzleOutput(
        {
          ...basePuzzle,
          options: [
            { id: 'A\u0000', label: 'Opt A1', explanation: 'e1' },
            { id: 'A', label: 'Opt A2', explanation: 'e2' },
          ],
          correctOptionId: 'A',
        },
        'sent_1',
      ),
    ).toBeNull();

    // 3) Oversized option ID (> 32 chars, requiring truncation) must reject whole puzzle
    const longId = 'A'.repeat(40);
    expect(
      validateSentencePuzzleOutput(
        {
          ...basePuzzle,
          options: [
            { id: longId, label: 'Opt Long', explanation: 'e1' },
            { id: 'B', label: 'Opt B', explanation: 'e2' },
          ],
          correctOptionId: longId,
        },
        'sent_1',
      ),
    ).toBeNull();

    // 4) Oversized correctOptionId (> 32 chars) must NOT truncate to match a 32-char option ID
    const maxLenId = 'A'.repeat(32);
    expect(
      validateSentencePuzzleOutput(
        {
          ...basePuzzle,
          options: [
            { id: maxLenId, label: 'Opt Max', explanation: 'e1' },
            { id: 'B', label: 'Opt B', explanation: 'e2' },
          ],
          correctOptionId: longId,
        },
        'sent_1',
      ),
    ).toBeNull();

    // 5) Exact 32-char unique option ID + matching 32-char correctOptionId remains valid
    const validBoundary = validateSentencePuzzleOutput(
      {
        ...basePuzzle,
        options: [
          { id: `  ${maxLenId}  `, label: 'Opt Max', explanation: 'e1' },
          { id: 'B', label: 'Opt B', explanation: 'e2' },
        ],
        correctOptionId: maxLenId,
      },
      'sent_1',
    );
    expect(validBoundary).not.toBeNull();
    expect(validBoundary?.correctOptionId).toBe(maxLenId);
    expect(validBoundary?.options.map((o) => o.id)).toEqual([maxLenId, 'B']);
  });

  it('P0-5h-parser: enforces MAX_ANALYSIS_META_JSON_CHARS before JSON extraction in parseWordAnalysis, parseSentenceAnalysis, and parseSentencePuzzle', () => {
    expect(MAX_META_JSON_CHARS).toBe(8_192);
    expect(MAX_ANALYSIS_META_JSON_CHARS).toBe(24_576);

    const oversizedWordJson = JSON.stringify({
      lemma: 'restraint',
      contextMeaning: '克制',
      nuanceNote: 'a'.repeat(MAX_ANALYSIS_META_JSON_CHARS),
    });
    expect(oversizedWordJson.length).toBeGreaterThan(MAX_ANALYSIS_META_JSON_CHARS);
    const wordRes = parseWordAnalysis(
      `这是词义讲解。\n${META_DELIMITER}\n${oversizedWordJson}`,
      'restraint',
    );
    expect(wordRes.prose).toBe('这是词义讲解。');
    expect(wordRes.structured).toBeNull();

    const oversizedSentenceJson = JSON.stringify({
      translation: '译文',
      dissection: {
        coreTrunk: 'x'.repeat(MAX_ANALYSIS_META_JSON_CHARS),
        clauses: [],
        grammarPoints: [],
      },
      extensions: { patterns: [], examples: [] },
    });
    expect(oversizedSentenceJson.length).toBeGreaterThan(MAX_ANALYSIS_META_JSON_CHARS);
    const sentRes = parseSentenceAnalysis(
      `这是句法讲解。\n${META_DELIMITER}\n${oversizedSentenceJson}`,
    );
    expect(sentRes.prose).toBe('这是句法讲解。');
    expect(sentRes.structured).toBeNull();

    const oversizedPuzzleJson = JSON.stringify({
      type: 'structure',
      prompt: 'Q?',
      displaySentence: 'd'.repeat(MAX_ANALYSIS_META_JSON_CHARS),
      options: [
        { id: 'a', label: 'A', explanation: 'e1' },
        { id: 'b', label: 'B', explanation: 'e2' },
      ],
      correctOptionId: 'a',
      hints: ['h1', 'h2', 'h3'],
      walkthrough: 'w',
    });
    expect(oversizedPuzzleJson.length).toBeGreaterThan(MAX_ANALYSIS_META_JSON_CHARS);
    expect(parseSentencePuzzle(oversizedPuzzleJson, 'sent_1')).toBeNull();
  });

  it('P0-5h-parser: strips <script>, onerror=, and javascript: payloads across word, sentence, and puzzle outputs while preserving legitimate English code snippets', () => {
    const wordWithXss = parseWordAnalysis(
      `讲解正文。\n${META_DELIMITER}\n${JSON.stringify({
        lemma: '<script>alert(1)</script>render',
        displayWord: 'render<img src=x onerror=alert(1)>',
        phonetic: '/ˈrendər/<script>x()</script>',
        partOfSpeech: 'v.',
        contextMeaning: '渲染<script>alert(1)</script>输出',
        nuanceNote: 'In JavaScript, Array<T> maps cleanly. <img src=x onerror="evil()">javascript:alert(2)',
        otherSenses: ['提供<script>bad()</script>', 'javascript:提交'],
        distractors: [
          {
            meaning: '忽略<img onerror=hack()>',
            distinctionNote: '与 javascript:alert(1) 无关，<script>x</script>应过滤',
          },
        ],
      })}`,
      'Array<T>',
    );
    expect(wordWithXss.structured).toEqual({
      lemma: 'render',
      displayWord: 'render<img src=x>',
      inflections: [],
      phonetic: '/ˈrendər/',
      partOfSpeech: 'v.',
      contextMeaning: '渲染输出',
      nuanceNote: 'In JavaScript, Array<T> maps cleanly. <img src=x>alert(2)',
      otherSenses: ['提供', '提交'],
      distractors: [
        {
          meaning: '忽略<img>',
          distinctionNote: '与 alert(1) 无关，应过滤',
        },
      ],
    });
    // Word with only executable payload in contextMeaning rejects cleanly
    expect(
      validateWordAnalysisOutput({ contextMeaning: '<script>alert(1)</script>' }, 'render'),
    ).toBeNull();

    const sentenceWithXss = parseSentenceAnalysis(
      `句解正文。\n${META_DELIMITER}\n${JSON.stringify({
        translation: '使用 Array<string> 进行映射。<script>alert(1)</script>',
        dissection: {
          coreTrunk: 'In JavaScript, map transforms Array<T>.<img src=x onerror=alert(1)>',
          clauses: [
            {
              text: 'when Array<T> resolves',
              role: '时间状语从句<script>x</script>',
              explanation: '说明条件 javascript:alert(1)',
            },
          ],
          grammarPoints: ['Generic <T> syntax <img onerror=evil()>'],
        },
        extensions: {
          patterns: [
            {
              template: 'map<T>(fn)<script>bad()</script>',
              explanation: '泛型模式 javascript:void(0)',
            },
          ],
          examples: [
            {
              en: 'In JavaScript, const list: Array<string> = [];<script>x</script>',
              zh: '创建字符串数组。<img src=x onerror=alert(1)>',
            },
          ],
          nuanceNote: '保留 <T> 语义，剔除 <script>evil()</script> 和 javascript:payload',
        },
      })}`,
    );
    expect(sentenceWithXss.structured).toEqual({
      translation: '使用 Array<string> 进行映射。',
      dissection: {
        coreTrunk: 'In JavaScript, map transforms Array<T>.<img src=x>',
        clauses: [
          {
            text: 'when Array<T> resolves',
            role: '时间状语从句',
            explanation: '说明条件 alert(1)',
          },
        ],
        grammarPoints: ['Generic <T> syntax <img>'],
      },
      extensions: {
        patterns: [
          {
            template: 'map<T>(fn)',
            explanation: '泛型模式 void(0)',
          },
        ],
        examples: [
          {
            en: 'In JavaScript, const list: Array<string> = [];',
            zh: '创建字符串数组。<img src=x>',
          },
        ],
        nuanceNote: '保留 <T> 语义，剔除  和 payload',
      },
    });
    expect(
      validateSentenceAnalysisOutput({
        translation: '<script>alert(1)</script>',
        dissection: { coreTrunk: '<script>evil()</script>' },
      }),
    ).toBeNull();

    const puzzleWithXss = parseSentencePuzzle(
      JSON.stringify({
        type: 'structure',
        prompt: 'In JavaScript, what does Array<T> represent?<script>alert(1)</script>',
        displaySentence: 'const items: Array<string> = [];<img src=x onerror=alert(1)>',
        options: [
          {
            id: 'a',
            label: 'Generic array<script>evil()</script>',
            explanation: '正确 <img onerror=alert(1)> javascript:void(0)',
          },
          {
            id: 'b',
            label: 'javascript:invalid option',
            explanation: '错误<script>x()</script>',
          },
        ],
        correctOptionId: 'a',
        hints: [
          '线索一<script>evil()</script>',
          '线索二 <img src=x onerror=alert(1)>',
          '线索三 javascript:alert(1)',
        ],
        walkthrough: 'In JavaScript, Array<T> is generic.<script>bad()</script>',
      }),
      'sent_xss',
    );
    expect(puzzleWithXss).toMatchObject({
      sentenceId: 'sent_xss',
      prompt: 'In JavaScript, what does Array<T> represent?',
      displaySentence: 'const items: Array<string> = [];<img src=x>',
      options: [
        {
          id: 'a',
          label: 'Generic array',
          explanation: '正确 <img> void(0)',
        },
        {
          id: 'b',
          label: 'invalid option',
          explanation: '错误',
        },
      ],
      correctOptionId: 'a',
      hints: ['线索一', '线索二 <img src=x>', '线索三 alert(1)'],
      walkthrough: 'In JavaScript, Array<T> is generic.',
    });
    expect(
      validateSentencePuzzleOutput(
        {
          type: 'structure',
          prompt: '<script>alert(1)</script>',
          options: [
            { id: 'a', label: 'Opt A', explanation: 'e1' },
            { id: 'b', label: 'Opt B', explanation: 'e2' },
          ],
          correctOptionId: 'a',
        },
        'sent_xss',
      ),
    ).toBeNull();
  });
});
