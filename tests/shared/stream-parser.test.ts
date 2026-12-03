import { describe, it, expect } from 'vitest';
import {
  META_DELIMITER,
  SECTION_MARKER_PREFIX,
  SECTION_MARKER_REGEX,
  splitStreamOutput,
  parseWordAnalysis,
  parseSentenceAnalysis,
  parseBatchTranslations,
  parseSectionedTranslationStream,
  finalizeSectionedTranslationStream,
  stripStreamingOuterWrappers,
  stripQuickTranslateWrappers,
  parseSentencePuzzle,
} from '../../src/shared/utils/stream-parser';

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
});
