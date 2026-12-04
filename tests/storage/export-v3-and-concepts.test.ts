import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleRuntimeMessage, resetRouterStateForTest } from '../../src/background/router';
import { recordActiveDocument, resetTrustStateForTest } from '../../src/background/trust';
import type {
  ConceptLearningPayload,
  ExportBundleV2,
  ExportBundleV3,
  LearningItem,
} from '../../src/shared/types/learning';
import type { ImportNotebookResult } from '../../src/shared/types/messages';
import {
  validateExportBundleJson,
  validateExportBundleObject,
  validateRuntimeRequest,
} from '../../src/shared/validation/runtime-schemas';
import { getDb, resetDbForTest } from '../../src/storage/db';
import {
  getGlossaryRevision,
  listUserGlossaryEntries,
  upsertUserGlossaryEntry,
} from '../../src/storage/glossary-repo';
import {
  deleteConceptCard,
  exportLearningBundleV2,
  exportLearningBundleV3,
  exportNotebookBundle,
  getDueLearningItems,
  listConceptCards,
  listItemsByWordId,
  listLearningEvents,
  listLearningItems,
  listLearningSources,
  recordLearningReviewAtomic,
  setSentenceItemState,
  setWordSenseItemState,
  upsertConceptCard,
  upsertSentenceItem,
  upsertWordSenseItem,
} from '../../src/storage/learning-repo';
import {
  importBundleFromJson,
  importNotebookBundle,
} from '../../src/storage/notebook-import-repo';
import {
  listAllRevisions,
  upsertTranslationRevision,
} from '../../src/storage/revision-repo';
import { resetSettingsStoreForTest } from '../../src/storage/settings-store';

const EXT_ID = 'luminaread-export-v3-test-ext';

function makeTab(url: string, id = 1): chrome.tabs.Tab {
  return {
    id,
    index: 0,
    pinned: false,
    highlighted: true,
    windowId: 1,
    active: true,
    incognito: false,
    selected: true,
    discarded: false,
    autoDiscardable: true,
    frozen: false,
    groupId: -1,
    url,
  };
}

const studySender: chrome.runtime.MessageSender = {
  id: EXT_ID,
  frameId: 0,
  url: `chrome-extension://${EXT_ID}/study.html#notebook`,
  tab: makeTab(`chrome-extension://${EXT_ID}/study.html#notebook`, 91),
};

function makeContentSender(
  url: string,
  tabId = 12,
  documentId = 'doc-concept-1',
): chrome.runtime.MessageSender {
  return {
    id: EXT_ID,
    frameId: 0,
    documentId,
    url,
    tab: makeTab(url, tabId),
  };
}

async function seedRichWorkspace(baseNow = 1_710_000_000_000) {
  const sharedUrl = 'https://shared.example.com/security-post';
  const conceptOnlyUrl = 'https://concept-only.example.com/systems-paper';

  const wordRes = await upsertWordSenseItem(
    {
      lemma: 'resilient',
      displayWord: 'resilient',
      wordForm: 'resilient',
      inflections: ['resilient', 'resilience'],
      phonetic: '/rɪˈzɪljənt/',
      partOfSpeech: 'adj.',
      contextMeaning: '有韧性的；能快速恢复的',
      nuanceNote: '强调在冲击或故障后能维持运行并恢复原状。',
      otherSenses: ['有弹性的'],
      distractors: [{ meaning: '脆弱的', distinctionNote: '反义词' }],
      originalSentence: 'A resilient architecture isolates blast radius during failures.',
      surroundingParagraph: 'A resilient architecture isolates blast radius during failures.',
      sourceUrl: sharedUrl,
      sourceTitle: 'Security Architecture Notes',
    },
    baseNow,
  );

  const sentRes = await upsertSentenceItem(
    {
      sentence: 'Not only did the defense contain the breach, but it also preserved auditability.',
      translation: '该防御机制不仅遏制了入侵，还完整保留了可审计性。',
      surroundingParagraph:
        'Not only did the defense contain the breach, but it also preserved auditability.',
      sourceUrl: sharedUrl,
      sourceTitle: 'Security Architecture Notes',
      dissection: {
        coreTrunk: 'the defense contained the breach and preserved auditability',
        clauses: [
          {
            text: 'Not only did the defense contain the breach',
            role: '倒装分句',
            explanation: 'Not only 置于句首引起部分倒装',
          },
        ],
        grammarPoints: ['Not only ... but also 部分倒装'],
      },
      extensions: {
        patterns: [
          {
            template: 'Not only did X do A, but it also did B.',
            explanation: '强调双重收益或递进结果',
          },
        ],
        examples: [
          {
            en: 'Not only did the cache reduce latency, but it also lowered token cost.',
            zh: '缓存不仅降低了延迟，还减少了 Token 成本。',
          },
        ],
      },
    },
    baseNow + 100,
  );

  await recordLearningReviewAtomic({
    targetType: 'word',
    targetId: wordRes.word.id,
    senseId: wordRes.sense.senseId,
    solved: true,
    puzzleType: 'in-page-meaning',
    hintsUsed: 0,
    clientOpId: 'op-v3-word-1',
    now: baseNow + 200,
  });

  await recordLearningReviewAtomic({
    targetType: 'sentence',
    targetId: sentRes.entry.id,
    solved: true,
    puzzleType: 'structure',
    hintsUsed: 1,
    reflection: '识别了 Not only 倒装结构',
    clientOpId: 'op-v3-sent-1',
    now: baseNow + 300,
  });

  const conceptShared = await upsertConceptCard(
    {
      conceptName: 'Zero Trust Architecture',
      domain: 'cybersecurity',
      definition: 'A security model that verifies every identity and request regardless of network location.',
      plainExplanation: '不管请求来自公司内网还是公网，每次访问都要先验证身份和权限，绝不默认信任。',
      practicalRole: '防止攻击者突破边界后在内网横向移动，把单点失陷的影响降到最低。',
      examples: [
        '微服务间强制启用 mTLS 双向认证',
        '员工访问内部控制台必须经过短期 SSO 令牌与设备健康校验',
      ],
      misconceptions: [
        '零信任不是完全不使用 VPN，而是不再把 VPN 接入等同于全网放行',
      ],
      relatedConcepts: ['Least Privilege', 'Microsegmentation', 'mTLS'],
      surroundingParagraph: 'Modern enterprises adopt Zero Trust Architecture to limit lateral movement.',
      sourceUrl: sharedUrl,
      sourceTitle: 'Security Architecture Notes',
      userNote: '重点区分与传统边界防御模型的差异',
    },
    baseNow + 400,
  );

  const conceptOnly = await upsertConceptCard(
    {
      conceptName: 'Write-Ahead Logging',
      domain: 'systems_engineering',
      definition: 'A durability technique that appends state mutations to an immutable log before applying them to primary storage.',
      plainExplanation: '改数据库主表之前先把变更按顺序写进日记本，万一突然断电还能照着日记恢复。',
      practicalRole: '保证事务原子性与崩溃恢复能力，同时把随机写转化为顺序写提升吞吐。',
      examples: ['PostgreSQL WAL', 'SQLite WAL mode'],
      misconceptions: ['开启 WAL 不等于不需要备份，它只解决崩溃恢复而非物理介质丢失'],
      relatedConcepts: ['ACID', 'Checkpoint', 'Idempotency'],
      surroundingParagraph: 'Storage engines rely on Write-Ahead Logging for crash recovery.',
      sourceUrl: conceptOnlyUrl,
      sourceTitle: 'Systems Paper',
    },
    baseNow + 500,
  );

  const glossaryGlobal = await upsertUserGlossaryEntry(
    {
      sourceTerm: 'Zero Trust',
      targetTranslation: '零信任',
      alternatives: ['零信任架构'],
      domain: 'cybersecurity',
      scope: 'global',
      confirmed: true,
      notes: '安全类文章统一译法',
    },
    baseNow + 600,
  );

  const glossarySite = await upsertUserGlossaryEntry(
    {
      sourceTerm: 'Blast Radius',
      targetTranslation: '影响范围',
      alternatives: ['爆炸半径'],
      domain: 'systems_engineering',
      scope: 'site',
      scopeKey: sharedUrl,
      confirmed: true,
    },
    baseNow + 700,
  );

  const glossaryArticle = await upsertUserGlossaryEntry(
    {
      sourceTerm: 'Lateral Movement',
      targetTranslation: '横向移动',
      domain: 'cybersecurity',
      scope: 'article',
      scopeKey: sharedUrl,
      confirmed: true,
    },
    baseNow + 800,
  );

  const rev1 = await upsertTranslationRevision(
    {
      pageUrl: sharedUrl,
      style: 'professional',
      occurrenceKey: 'sec1:p:hash1:0',
      sectionPathHash: 'sec1',
      tagName: 'p',
      sourceHash: 'hash1',
      duplicateOccurrenceIndex: 0,
      duplicateGroupSize: 1,
      sourceRevision: 101,
      anchorContextHash: 'ctx1',
      sourceText: 'Zero Trust limits lateral movement.',
      originalTranslation: '零信任限制侧向运动。',
      revisedTranslation: '零信任可有效限制内网横向移动。',
      note: '使用安全行业标准术语',
    },
    baseNow + 900,
  );

  const rev2 = await upsertTranslationRevision(
    {
      pageUrl: conceptOnlyUrl,
      style: 'standard',
      occurrenceKey: 'sec2:p:hash2:0',
      sectionPathHash: 'sec2',
      tagName: 'p',
      sourceHash: 'hash2',
      duplicateOccurrenceIndex: 0,
      duplicateGroupSize: 1,
      sourceRevision: 202,
      anchorContextHash: 'ctx2',
      sourceText: 'WAL guarantees crash durability.',
      originalTranslation: 'WAL 保证崩溃耐用性。',
      revisedTranslation: '预写日志可保障崩溃后的持久性。',
    },
    baseNow + 1000,
  );

  return {
    sharedUrl,
    conceptOnlyUrl,
    wordRes,
    sentRes,
    conceptShared,
    conceptOnly,
    glossaryEntries: [glossaryGlobal.entry, glossarySite.entry, glossaryArticle.entry],
    revisions: [rev1, rev2],
  };
}

describe('Phase 5 & Phase 7 Wave 1 Part B: Concept Cards, FSRS Preservation, V2 Strict Closure, V3 Round-Trip, and Runtime Validation', () => {
  beforeEach(async () => {
    await resetDbForTest();
    await resetSettingsStoreForTest();
    await resetTrustStateForTest();
    resetRouterStateForTest();

    vi.stubGlobal('chrome', {
      runtime: {
        id: EXT_ID,
        getURL: (p: string) => `chrome-extension://${EXT_ID}/${p}`,
      },
      storage: {
        local: {
          get: vi.fn(async () => ({})),
          set: vi.fn(async () => undefined),
          remove: vi.fn(async () => undefined),
        },
        session: {
          get: vi.fn(async () => ({})),
          set: vi.fn(async () => undefined),
          remove: vi.fn(async () => undefined),
        },
      },
      tabs: {
        get: vi.fn(async (tabId: number) => makeTab('https://content.example.com/article', tabId)),
        query: vi.fn(async () => []),
      },
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await resetTrustStateForTest();
    resetRouterStateForTest();
    await resetSettingsStoreForTest();
    await resetDbForTest();
  });

  it('creates, deduplicates via by-dedupeKey, lists, and deletes 6-element concept cards with atomic learningSources updates', async () => {
    const t0 = 1_710_000_000_000;
    const first = await upsertConceptCard(
      {
        conceptName: '  Retrieval-Augmented   Generation  ',
        domain: 'ai_ml',
        definition: 'Combining external knowledge retrieval with generative language models.',
        plainExplanation: '让大模型回答前先去翻资料库，再结合查到的资料作答，减少胡说八道。',
        practicalRole: '在不重新训练模型的情况下提供最新、可溯源的领域知识。',
        examples: ['企业内部文档问答助手', '代码库语义检索问答'],
        misconceptions: ['RAG 并不能自动保证检索结果百分之百准确'],
        relatedConcepts: ['Vector Embeddings', 'Hybrid Search', 'Reranking'],
        surroundingParagraph: 'RAG bridges static LLM weights and live enterprise corpora.',
        sourceUrl: 'https://ai.example.com/rag-guide',
        sourceTitle: 'RAG Guide',
        userNote: '注意分块与重排质量',
      },
      t0,
    );

    expect(first.deduplicated).toBe(false);
    expect(first.item.kind).toBe('concept');
    expect(first.item.id.startsWith('concept:')).toBe(true);
    const payload1 = first.item.payload as ConceptLearningPayload;
    expect(payload1.conceptName).toBe('Retrieval-Augmented Generation');
    expect(payload1.normalizedName).toBe('retrieval-augmented generation');
    expect(payload1.definition).toContain('external knowledge retrieval');
    expect(payload1.plainExplanation).toContain('翻资料库');
    expect(payload1.practicalRole).toContain('可溯源');
    expect(payload1.examples).toEqual(['企业内部文档问答助手', '代码库语义检索问答']);
    expect(payload1.misconceptions).toEqual(['RAG 并不能自动保证检索结果百分之百准确']);
    expect(payload1.relatedConcepts).toEqual(['Vector Embeddings', 'Hybrid Search', 'Reranking']);
    expect(payload1.userNote).toBe('注意分块与重排质量');

    // Deduplicate via normalizedName + sourceUrl (case & whitespace insensitive on conceptName)
    const updated = await upsertConceptCard(
      {
        conceptName: 'retrieval-augmented generation',
        domain: 'ai_ml',
        definition: 'Updated formal definition of RAG.',
        plainExplanation: '更新后的大白话解释。',
        practicalRole: '更新后的实际作用说明。',
        examples: ['企业知识库检索', '企业知识库检索'], // duplicate trimmed away
        misconceptions: ['并非所有长上下文场景都需要 RAG'],
        relatedConcepts: ['BM25', 'Dense Retrieval'],
        sourceUrl: 'https://ai.example.com/rag-guide',
        sourceTitle: 'RAG Guide',
      },
      t0 + 5_000,
    );

    expect(updated.deduplicated).toBe(true);
    expect(updated.item.id).toBe(first.item.id);
    expect(updated.item.createdAt).toBe(t0);
    expect(updated.item.updatedAt).toBe(t0 + 5_000);
    expect(updated.item.fsrs).toEqual(first.item.fsrs);
    const payload2 = updated.item.payload as ConceptLearningPayload;
    expect(payload2.examples).toEqual(['企业知识库检索']);
    expect(payload2.userNote).toBe('注意分块与重排质量'); // preserved when omitted

    // Different URL creates a separate concept card
    const second = await upsertConceptCard(
      {
        conceptName: 'Retrieval-Augmented Generation',
        domain: 'ai_ml',
        definition: 'Second source definition.',
        plainExplanation: '另一篇文章中的解释。',
        practicalRole: '降低模型幻觉。',
        sourceUrl: 'https://other.example.com/rag-2',
        sourceTitle: 'RAG Part 2',
      },
      t0 + 10_000,
    );
    expect(second.deduplicated).toBe(false);
    expect(second.item.id).not.toBe(first.item.id);

    const listed = await listConceptCards();
    expect(listed.map((c) => c.id)).toEqual([second.item.id, first.item.id]);

    const sourcesBeforeDelete = await listLearningSources();
    expect(sourcesBeforeDelete).toHaveLength(2);
    expect(sourcesBeforeDelete.every((s) => s.itemCount === 1)).toBe(true);

    // Delete first concept card -> source count cleaned cleanly
    expect(await deleteConceptCard(first.item.id)).toBe(true);
    expect(await deleteConceptCard(first.item.id)).toBe(false);
    expect(await listConceptCards()).toHaveLength(1);

    const db = await getDb();
    const rawSourcesAfterDelete = await db.getAll('learningSources');
    expect(rawSourcesAfterDelete.find((s) => s.id === 'https://ai.example.com/rag-guide')).toBeUndefined();
    expect(rawSourcesAfterDelete.find((s) => s.id === 'https://other.example.com/rag-2')?.itemCount).toBe(1);
  });

  it('utilizes IDB v5 by-wordId index via listItemsByWordId and preserves FSRS difficulty & lapses on manual masteryLevel edits', async () => {
    const t0 = 1_710_000_000_000;
    const word1 = await upsertWordSenseItem(
      {
        lemma: 'ephemeral',
        displayWord: 'ephemeral',
        wordForm: 'ephemeral',
        inflections: ['ephemeral'],
        contextMeaning: '短暂的；转瞬即逝的',
        nuanceNote: '常形容短暂存在的资源或现象',
        otherSenses: [],
        distractors: [{ meaning: '永恒的', distinctionNote: '反义' }],
        originalSentence: 'Ephemeral credentials reduce exposure windows.',
        surroundingParagraph: 'Ephemeral credentials reduce exposure windows.',
        sourceUrl: 'https://sec.example.com/1',
        sourceTitle: 'Sec 1',
      },
      t0,
    );
    const word2 = await upsertWordSenseItem(
      {
        lemma: 'ephemeral',
        displayWord: 'ephemeral',
        wordForm: 'ephemeral',
        inflections: ['ephemeral'],
        contextMeaning: '朝生暮死的',
        nuanceNote: '文学化表达',
        otherSenses: [],
        distractors: [],
        originalSentence: 'Fame is often ephemeral.',
        surroundingParagraph: 'Fame is often ephemeral.',
        sourceUrl: 'https://sec.example.com/2',
        sourceTitle: 'Sec 2',
      },
      t0 + 100,
    );

    const indexedWordItems = await listItemsByWordId(word1.word.id);
    expect(indexedWordItems).toHaveLength(2);
    expect(indexedWordItems.map((i) => i.senseId)).toEqual([
      word1.sense.senseId,
      word2.sense.senseId,
    ]);

    // Drive real FSRS reviews including misses so difficulty != 5 and lapses >= 2
    await recordLearningReviewAtomic({
      targetType: 'word',
      targetId: word1.word.id,
      senseId: word1.sense.senseId,
      solved: false,
      puzzleType: 'in-page-meaning',
      hintsUsed: 0,
      now: t0 + 1_000,
    });
    const afterMiss2 = await recordLearningReviewAtomic({
      targetType: 'word',
      targetId: word1.word.id,
      senseId: word1.sense.senseId,
      solved: false,
      puzzleType: 'in-page-meaning',
      hintsUsed: 0,
      now: t0 + 20_000,
    });
    const expectedWordDifficulty = afterMiss2.item.fsrs.difficulty;
    const expectedWordLapses = afterMiss2.item.fsrs.lapses;
    expect(expectedWordDifficulty).not.toBe(5);
    expect(expectedWordLapses).toBe(2);

    // Manually edit word masteryLevel -> FSRS difficulty and lapses MUST be preserved!
    await setWordSenseItemState(word1.word.id, word1.sense.senseId, { masteryLevel: 3 });
    const afterManualWordEdit = (await listItemsByWordId(word1.word.id)).find(
      (i) => i.senseId === word1.sense.senseId,
    );
    expect(afterManualWordEdit?.masteryLevel).toBe(3);
    expect(afterManualWordEdit?.fsrs.difficulty).toBe(expectedWordDifficulty);
    expect(afterManualWordEdit?.fsrs.lapses).toBe(expectedWordLapses);

    // Also test manual masteryLevel edit on a sentence
    const sent = await upsertSentenceItem(
      {
        sentence: 'Had the invariant held, no data loss would have occurred.',
        translation: '如果该不变量成立，就不会发生数据丢失。',
        surroundingParagraph: 'Had the invariant held, no data loss would have occurred.',
        sourceUrl: 'https://sec.example.com/1',
        sourceTitle: 'Sec 1',
        dissection: { coreTrunk: 'no data loss would have occurred', clauses: [], grammarPoints: ['虚拟语气倒装'] },
        extensions: { patterns: [], examples: [] },
      },
      t0 + 2_000,
    );
    const afterSentMiss = await recordLearningReviewAtomic({
      targetType: 'sentence',
      targetId: sent.entry.id,
      solved: false,
      puzzleType: 'structure',
      hintsUsed: 2,
      now: t0 + 30_000,
    });
    const expectedSentDifficulty = afterSentMiss.item.fsrs.difficulty;
    const expectedSentLapses = afterSentMiss.item.fsrs.lapses;
    expect(expectedSentDifficulty).not.toBe(5);
    expect(expectedSentLapses).toBe(1);

    await setSentenceItemState(sent.entry.id, { masteryLevel: 4 });
    const sentItems = await listLearningItems({ kind: 'sentence' });
    expect(sentItems[0].masteryLevel).toBe(4);
    expect(sentItems[0].dueAt).toBeNull();
    expect(sentItems[0].fsrs.difficulty).toBe(expectedSentDifficulty);
    expect(sentItems[0].fsrs.lapses).toBe(expectedSentLapses);
  });

  it('F-012 / INV-8: keeps ExportBundleV2 strictly closed (zero concepts, zero concept-only sources, accurate counts) and rejects V2 bundles containing concepts', async () => {
    const seeded = await seedRichWorkspace();

    const v2Bundle = await exportNotebookBundle(2, 1_710_000_500_000);
    const v2Direct = await exportLearningBundleV2(1_710_000_500_000);
    expect(v2Direct).toEqual(v2Bundle);
    expect(v2Bundle.version).toBe(2);
    expect('userGlossary' in v2Bundle).toBe(false);
    expect('translationRevisions' in v2Bundle).toBe(false);

    // Strictly ZERO concept items in V2
    expect(v2Bundle.learningItems.every((it) => it.kind === 'word_sense' || it.kind === 'sentence')).toBe(true);
    expect(v2Bundle.learningItems).toHaveLength(2);
    expect(v2Bundle.words).toHaveLength(1);
    expect(v2Bundle.sentences).toHaveLength(1);

    // Strictly ZERO concept-only sources in V2, and shared source itemCount excludes the concept card!
    expect(v2Bundle.learningSources).toHaveLength(1);
    expect(v2Bundle.learningSources[0].id).toBe(seeded.sharedUrl);
    expect(v2Bundle.learningSources[0].itemCount).toBe(2);
    expect(v2Bundle.learningSources.find((s) => s.id === seeded.conceptOnlyUrl)).toBeUndefined();

    // Passes strict V2 schema validation
    const v2Json = JSON.stringify(v2Bundle);
    const v2Validated = validateExportBundleJson(v2Json);
    expect(v2Validated.ok).toBe(true);
    if (v2Validated.ok) {
      expect(v2Validated.value.bundle.version).toBe(2);
    }

    // Corrupted V2 bundle containing a kind:'concept' item MUST be rejected!
    const corruptedV2 = {
      ...v2Bundle,
      learningItems: [...v2Bundle.learningItems, seeded.conceptShared.item],
    };
    expect(validateExportBundleObject(corruptedV2)).toMatchObject({
      ok: false,
      code: 'INVALID_PAYLOAD',
    });
    expect(validateExportBundleJson(JSON.stringify(corruptedV2))).toMatchObject({
      ok: false,
      code: 'INVALID_PAYLOAD',
    });

    // V2 bundle imports cleanly into a fresh DB
    await resetDbForTest();
    const v2ImportRes = await importBundleFromJson(v2Json);
    expect(v2ImportRes).toEqual({
      wordsAdded: 1,
      wordsMerged: 0,
      sentencesAdded: 1,
      sanitizedUrlsCount: 0,
    });
    expect(await listConceptCards()).toHaveLength(0);
    const sourcesAfterV2Import = await listLearningSources();
    expect(sourcesAfterV2Import).toHaveLength(1);
    expect(sourcesAfterV2Import[0].itemCount).toBe(2);
  });

  it('F-012: round-trips ExportBundleV3 losslessly across DB wipe (words, sentences, 6-element concepts, userGlossary, translationRevisions, sources, events) and is idempotent on re-import', async () => {
    const seeded = await seedRichWorkspace();

    const v3Bundle = await exportNotebookBundle(3, 1_710_000_600_000);
    expect(v3Bundle.version).toBe(3);
    expect(v3Bundle.words).toHaveLength(1);
    expect(v3Bundle.sentences).toHaveLength(1);
    expect(v3Bundle.learningItems).toHaveLength(4); // 1 word_sense + 1 sentence + 2 concepts
    expect(v3Bundle.learningItems.filter((it) => it.kind === 'concept')).toHaveLength(2);
    expect(v3Bundle.learningSources).toHaveLength(2);
    expect(v3Bundle.learningSources.find((s) => s.id === seeded.sharedUrl)?.itemCount).toBe(3);
    expect(v3Bundle.learningSources.find((s) => s.id === seeded.conceptOnlyUrl)?.itemCount).toBe(1);
    expect(v3Bundle.learningEvents).toHaveLength(2);
    expect(v3Bundle.userGlossary).toHaveLength(3);
    expect(v3Bundle.translationRevisions).toHaveLength(2);

    const v3Json = JSON.stringify(v3Bundle);
    const v3Validated = validateExportBundleJson(v3Json);
    expect(v3Validated.ok).toBe(true);
    if (v3Validated.ok) {
      expect(v3Validated.value.bundle.version).toBe(3);
    }

    // Wipe DB completely and restore from V3 JSON
    await resetDbForTest();
    expect(await listLearningItems()).toHaveLength(0);
    expect(await listUserGlossaryEntries()).toHaveLength(0);
    expect(await listAllRevisions()).toHaveLength(0);

    const importRes = await importNotebookBundle(v3Json);
    expect(importRes).toEqual({
      wordsAdded: 1,
      wordsMerged: 0,
      sentencesAdded: 1,
      sanitizedUrlsCount: 0,
      conceptsAdded: 2,
      glossaryMerged: 3,
      revisionsMerged: 2,
      detectedVersion: 3,
    });

    // Verify 100% lossless restoration of all 6 concept elements
    const restoredConcepts = await listConceptCards();
    expect(restoredConcepts).toHaveLength(2);
    const restoredZeroTrust = restoredConcepts.find(
      (c) => (c.payload as ConceptLearningPayload).conceptName === 'Zero Trust Architecture',
    );
    expect(restoredZeroTrust).toBeDefined();
    expect(restoredZeroTrust?.payload).toEqual(seeded.conceptShared.item.payload);
    expect(restoredZeroTrust?.rawSourceUrl).toBe(seeded.sharedUrl);

    const restoredWal = restoredConcepts.find(
      (c) => (c.payload as ConceptLearningPayload).conceptName === 'Write-Ahead Logging',
    );
    expect(restoredWal?.payload).toEqual(seeded.conceptOnly.item.payload);

    // Verify learningSources exact itemCounts (3 on shared, 1 on concept-only)
    const restoredSources = await listLearningSources();
    expect(restoredSources).toHaveLength(2);
    expect(restoredSources.find((s) => s.id === seeded.sharedUrl)?.itemCount).toBe(3);
    expect(restoredSources.find((s) => s.id === seeded.conceptOnlyUrl)?.itemCount).toBe(1);

    // Verify learningEvents restored
    expect(await listLearningEvents()).toHaveLength(2);

    // Verify userGlossary restored & glossaryRevision incremented
    const restoredGlossary = await listUserGlossaryEntries();
    expect(restoredGlossary).toHaveLength(3);
    expect(restoredGlossary.map((g) => g.sourceTerm).sort()).toEqual([
      'Blast Radius',
      'Lateral Movement',
      'Zero Trust',
    ]);
    expect(await getGlossaryRevision()).toBe(1);

    // Verify translationRevisions restored
    const restoredRevisions = await listAllRevisions();
    expect(restoredRevisions).toHaveLength(2);
    expect(restoredRevisions.map((r) => r.revisedTranslation).sort()).toEqual(
      ['预写日志可保障崩溃后的持久性。', '零信任可有效限制内网横向移动。'].sort(),
    );

    // Re-importing exact same V3 JSON is 100% idempotent (zero duplicates)
    const reImportRes = await importNotebookBundle(v3Json);
    expect(reImportRes).toEqual({
      wordsAdded: 0,
      wordsMerged: 1,
      sentencesAdded: 0,
      sanitizedUrlsCount: 0,
      conceptsAdded: 0,
      glossaryMerged: 0,
      revisionsMerged: 0,
      detectedVersion: 3,
    });
    expect(await listLearningItems()).toHaveLength(4);
    expect(await listUserGlossaryEntries()).toHaveLength(3);
    expect(await listAllRevisions()).toHaveLength(2);
    expect(await getGlossaryRevision()).toBe(1);
  });

  it('V3 merge honors confirmed glossary entries, keeps newer revision updatedAt, and sanitizes unsafe URLs', async () => {
    const baseNow = 1_710_000_000_000;
    const seeded = await seedRichWorkspace(baseNow);
    const v3Base = await exportLearningBundleV3(baseNow + 2_000);

    // Incoming bundle attempts to downgrade confirmed 'Zero Trust' with an unconfirmed newer entry,
    // updates rev1 with a newer revisedTranslation, and injects javascript: URLs
    const mutatedV3: ExportBundleV3 = {
      ...v3Base,
      userGlossary: [
        {
          ...seeded.glossaryEntries[0],
          targetTranslation: '未确认覆盖译法',
          confirmed: false,
          updatedAt: baseNow + 99_000,
        },
        {
          ...seeded.glossaryEntries[1],
          scopeKey: 'javascript:alert(1)',
          updatedAt: baseNow + 99_000,
        },
      ],
      translationRevisions: [
        {
          ...seeded.revisions[0],
          revisedTranslation: '零信任架构可从根本上遏制内网横向移动。',
          updatedAt: baseNow + 99_000,
        },
        {
          ...seeded.revisions[1],
          revisedTranslation: '旧版不应覆盖新版本。',
          updatedAt: baseNow - 1_000,
        },
      ],
    };

    const res = await importNotebookBundle(JSON.stringify(mutatedV3));
    expect(res.detectedVersion).toBe(3);
    expect(res.sanitizedUrlsCount).toBe(1); // javascript: on site glossary scopeKey
    expect(res.glossaryMerged).toBe(0); // confirmed local entry honored; unsafe site entry skipped
    expect(res.revisionsMerged).toBe(1); // rev1 updated, rev2 older skipped

    const glossary = await listUserGlossaryEntries();
    const zeroTrust = glossary.find((g) => g.normalizedSourceTerm === 'zero trust');
    expect(zeroTrust?.targetTranslation).toBe('零信任');
    expect(zeroTrust?.confirmed).toBe(true);

    const revisions = await listAllRevisions();
    expect(revisions.find((r) => r.id === seeded.revisions[0].id)?.revisedTranslation).toBe(
      '零信任架构可从根本上遏制内网横向移动。',
    );
    expect(revisions.find((r) => r.id === seeded.revisions[1].id)?.revisedTranslation).toBe(
      '预写日志可保障崩溃后的持久性。',
    );
  });

  it('validates Phase 5 runtime schemas (SET_SCOPED_PREFERENCE, SAVE_SETTINGS scoped prefs, UPSERT/DELETE_CONCEPT_CARD, EXPORT formatVersion, concept learning queries)', () => {
    // SET_SCOPED_PREFERENCE
    expect(
      validateRuntimeRequest({
        type: 'SET_SCOPED_PREFERENCE',
        scope: 'site',
        scopeKey: 'https://docs.example.com',
        translationStyle: 'professional',
        preferredTranslationMode: 'annotated',
      }),
    ).toMatchObject({ ok: true });
    expect(
      validateRuntimeRequest({
        type: 'SET_SCOPED_PREFERENCE',
        scope: 'article',
        scopeKey: 'https://docs.example.com/a',
        clear: true,
      }),
    ).toMatchObject({ ok: true });
    expect(
      validateRuntimeRequest({
        type: 'SET_SCOPED_PREFERENCE',
        scope: 'tab',
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_PAYLOAD' });
    expect(
      validateRuntimeRequest({
        type: 'SET_SCOPED_PREFERENCE',
        scope: 'article',
        scopeKey: `https://example.com/${'a'.repeat(520)}`,
      }),
    ).toMatchObject({ ok: false, code: 'PAYLOAD_TOO_LARGE' });

    // SAVE_SETTINGS.patch with scoped preference fields
    expect(
      validateRuntimeRequest({
        type: 'SAVE_SETTINGS',
        patch: {
          persistScopedPreferences: true,
          proactiveAssistEnabled: true,
          sitePreferences: {
            'https://docs.example.com': {
              translationStyle: 'concise',
              preferredTranslationMode: 'bilingual',
              updatedAt: 1_710_000_000_000,
            },
          },
          articlePreferences: {
            'https://docs.example.com/post-1': {
              translationStyle: 'learning',
              updatedAt: 1_710_000_001_000,
            },
          },
        },
      }),
    ).toMatchObject({ ok: true });
    expect(
      validateRuntimeRequest({
        type: 'SAVE_SETTINGS',
        patch: {
          sitePreferences: {
            'https://docs.example.com': {
              translationStyle: 'invalid-style',
              updatedAt: 1_710_000_000_000,
            },
          },
        },
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_PAYLOAD' });

    // UPSERT_CONCEPT_CARD bounds
    const validConceptReq = {
      type: 'UPSERT_CONCEPT_CARD',
      input: {
        conceptName: 'Idempotency',
        domain: 'systems_engineering',
        definition: 'Repeated execution produces the same state as a single execution.',
        plainExplanation: '同一请求重试多次结果和只执行一次完全一样。',
        practicalRole: '让网络超时后的自动重试安全可靠。',
        examples: ['PUT /orders/123', 'clientOpId 去重'],
        misconceptions: ['幂等不等于每次响应体字节完全一致'],
        relatedConcepts: ['Retry', 'Exactly-Once'],
        surroundingParagraph: 'Distributed APIs rely on idempotency keys.',
        sourceUrl: 'https://api.example.com/idempotency',
        sourceTitle: 'API Design',
        userNote: '重点',
      },
    };
    expect(validateRuntimeRequest(validConceptReq)).toMatchObject({ ok: true });
    expect(
      validateRuntimeRequest({
        ...validConceptReq,
        input: { ...validConceptReq.input, conceptName: 'x'.repeat(161) },
      }),
    ).toMatchObject({ ok: false, code: 'PAYLOAD_TOO_LARGE' });
    expect(
      validateRuntimeRequest({
        ...validConceptReq,
        input: { ...validConceptReq.input, examples: Array.from({ length: 9 }, (_, i) => `ex ${i}`) },
      }),
    ).toMatchObject({ ok: false, code: 'PAYLOAD_TOO_LARGE' });
    expect(
      validateRuntimeRequest({
        ...validConceptReq,
        input: {
          ...validConceptReq.input,
          relatedConcepts: Array.from({ length: 13 }, (_, i) => `rel ${i}`),
        },
      }),
    ).toMatchObject({ ok: false, code: 'PAYLOAD_TOO_LARGE' });

    // DELETE_CONCEPT_CARD
    expect(validateRuntimeRequest({ type: 'DELETE_CONCEPT_CARD', id: 'concept:abc' })).toMatchObject({
      ok: true,
    });
    expect(validateRuntimeRequest({ type: 'DELETE_CONCEPT_CARD', id: '   ' })).toMatchObject({
      ok: false,
      code: 'INVALID_PAYLOAD',
    });

    // EXPORT_NOTEBOOK_BUNDLE formatVersion
    expect(validateRuntimeRequest({ type: 'EXPORT_NOTEBOOK_BUNDLE' })).toMatchObject({ ok: true });
    expect(
      validateRuntimeRequest({ type: 'EXPORT_NOTEBOOK_BUNDLE', formatVersion: 2 }),
    ).toMatchObject({ ok: true, value: { type: 'EXPORT_NOTEBOOK_BUNDLE', formatVersion: 2 } });
    expect(
      validateRuntimeRequest({ type: 'EXPORT_NOTEBOOK_BUNDLE', formatVersion: 3 }),
    ).toMatchObject({ ok: true, value: { type: 'EXPORT_NOTEBOOK_BUNDLE', formatVersion: 3 } });
    expect(
      validateRuntimeRequest({ type: 'EXPORT_NOTEBOOK_BUNDLE', formatVersion: 1 }),
    ).toMatchObject({ ok: false, code: 'INVALID_PAYLOAD' });

    // LIST_LEARNING_ITEMS / GET_DUE_LEARNING_ITEMS with concept kind
    expect(
      validateRuntimeRequest({ type: 'LIST_LEARNING_ITEMS', kind: 'concept' }),
    ).toMatchObject({ ok: true });
    expect(
      validateRuntimeRequest({ type: 'GET_DUE_LEARNING_ITEMS', kind: 'concept' }),
    ).toMatchObject({ ok: true });
  });

  it('wires notebook-service RPCs with trust boundaries, GET_STATS dueWordCount + conceptCount, and V2/V3 EXPORT_NOTEBOOK_BUNDLE', async () => {
    await seedRichWorkspace(Date.now() - 5_000);

    // Content tab can upsert concept card (clamping sourceUrl to tab URL & ignoring spoofed id)
    const contentUrl = 'https://content.example.com/article';
    const contentSender = makeContentSender(contentUrl, 12, 'doc-concept-1');
    await recordActiveDocument(12, { documentId: 'doc-concept-1', url: contentUrl });

    const contentUpsert = await handleRuntimeMessage(
      {
        type: 'UPSERT_CONCEPT_CARD',
        input: {
          id: 'concept:spoofed-cross-origin',
          conceptName: 'Circuit Breaker',
          domain: 'systems_engineering',
          definition: 'Stops cascading failures by tripping open when downstream error rates spike.',
          plainExplanation: '下游服务快挂的时候先主动断开请求，防止把整个系统拖垮。',
          practicalRole: '快速失败并保护上游线程池与用户响应时间。',
          sourceUrl: 'https://evil.other-origin.example/spoof',
          sourceTitle: 'Spoof Attempt',
        },
      },
      contentSender,
    );
    expect(contentUpsert.ok).toBe(true);
    if (contentUpsert.ok) {
      const receipt = contentUpsert.data as { id: string; conceptName: string; deduplicated: boolean };
      expect(receipt.deduplicated).toBe(false);
      expect(receipt.id).not.toBe('concept:spoofed-cross-origin');
      expect(receipt.conceptName).toBe('Circuit Breaker');
    }

    // Stored concept sourceUrl was clamped to authoritative content tab URL
    const allConcepts = await listConceptCards();
    const cb = allConcepts.find(
      (c) => (c.payload as ConceptLearningPayload).conceptName === 'Circuit Breaker',
    );
    expect(cb?.rawSourceUrl).toBe(contentUrl);

    // Content tab is FORBIDDEN from DELETE_CONCEPT_CARD
    const forbiddenDelete = await handleRuntimeMessage(
      { type: 'DELETE_CONCEPT_CARD', id: cb!.id },
      contentSender,
    );
    expect(forbiddenDelete).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // GET_STATS returns all existing fields + dueWordCount + conceptCount
    // Seed an immediately due word so dueWordCount is 1 (the seeded reviewed word is in FSRS cooldown)
    await upsertWordSenseItem({
      lemma: 'candor',
      displayWord: 'candor',
      wordForm: 'candor',
      inflections: ['candor'],
      contextMeaning: '坦率；直言不讳',
      nuanceNote: '正面褒义',
      otherSenses: [],
      distractors: [],
      originalSentence: 'Her candor earned immediate trust.',
      surroundingParagraph: 'Her candor earned immediate trust.',
      sourceUrl: contentUrl,
      sourceTitle: 'Article',
    });

    const statsRes = await handleRuntimeMessage({ type: 'GET_STATS' }, studySender);
    expect(statsRes.ok).toBe(true);
    if (statsRes.ok) {
      expect(statsRes.data).toEqual({
        wordCount: 2,
        senseCount: 2,
        sentenceCount: 1,
        dueSentenceCount: 0,
        dueWordCount: 1,
        conceptCount: 3,
      });
    }

    // LIST_LEARNING_ITEMS & GET_DUE_LEARNING_ITEMS with kind: 'concept'
    const listRes = await handleRuntimeMessage(
      { type: 'LIST_LEARNING_ITEMS', kind: 'concept' },
      studySender,
    );
    expect(listRes.ok).toBe(true);
    if (listRes.ok) {
      expect(listRes.data as LearningItem[]).toHaveLength(3);
    }
    const dueConcepts = await getDueLearningItems(Date.now(), 'concept');
    expect(dueConcepts).toHaveLength(3);

    // EXPORT_NOTEBOOK_BUNDLE defaults to strictly closed V2, and supports formatVersion: 3
    const exportV2Res = await handleRuntimeMessage({ type: 'EXPORT_NOTEBOOK_BUNDLE' }, studySender);
    expect(exportV2Res.ok).toBe(true);
    if (exportV2Res.ok) {
      const b2 = exportV2Res.data as ExportBundleV2;
      expect(b2.version).toBe(2);
      expect(b2.learningItems.some((it) => (it.kind as string) === 'concept')).toBe(false);
    }

    const exportV3Res = await handleRuntimeMessage(
      { type: 'EXPORT_NOTEBOOK_BUNDLE', formatVersion: 3 },
      studySender,
    );
    expect(exportV3Res.ok).toBe(true);
    if (exportV3Res.ok) {
      const b3 = exportV3Res.data as ExportBundleV3;
      expect(b3.version).toBe(3);
      expect(b3.learningItems.filter((it) => it.kind === 'concept')).toHaveLength(3);
      expect(b3.userGlossary).toHaveLength(3);
      expect(b3.translationRevisions).toHaveLength(2);

      // Trusted IMPORT_NOTEBOOK_BUNDLE accepts V3 JSON cleanly
      await resetDbForTest();
      const importedViaRouter = await handleRuntimeMessage(
        { type: 'IMPORT_NOTEBOOK_BUNDLE', rawJson: JSON.stringify(b3) },
        studySender,
      );
      expect(importedViaRouter.ok).toBe(true);
      if (importedViaRouter.ok) {
        const summary = importedViaRouter.data as ImportNotebookResult;
        expect(summary.detectedVersion).toBe(3);
        expect(summary.conceptsAdded).toBe(3);
        expect(summary.glossaryMerged).toBe(3);
        expect(summary.revisionsMerged).toBe(2);
      }
    }

    // Trusted Study surface can delete a concept card
    const afterRestoreConcepts = await listConceptCards();
    const deleteRes = await handleRuntimeMessage(
      { type: 'DELETE_CONCEPT_CARD', id: afterRestoreConcepts[0].id },
      studySender,
    );
    expect(deleteRes).toEqual({ ok: true, data: true });
    expect(await listConceptCards()).toHaveLength(2);
  });

  it('A2 F-006: V3 export/import round-trips persisted revision pageUrl and article glossary scopeKey exceeding 2048 chars after CJK percent-encoding', async () => {
    // Raw URL is 294 chars (< 2048), but UTF-8 percent-encoding expands 260 CJK chars to 2340 ASCII chars (~2374 chars total)
    const rawCjkUrl = `https://docs.example.com/articles/${'安全'.repeat(130)}`;
    expect(rawCjkUrl.length).toBeLessThan(2048);

    const glossarySaved = await upsertUserGlossaryEntry(
      {
        sourceTerm: 'Zero Trust',
        targetTranslation: '零信任',
        domain: 'cybersecurity',
        scope: 'article',
        scopeKey: rawCjkUrl,
        confirmed: true,
      },
      1_710_001_000_000,
    );
    expect(glossarySaved.entry.scopeKey.length).toBeGreaterThan(2048);

    const revisionSaved = await upsertTranslationRevision(
      {
        pageUrl: rawCjkUrl,
        style: 'standard',
        occurrenceKey: 'sec-cjk:p:hash-cjk:0',
        sectionPathHash: 'sec-cjk',
        tagName: 'p',
        sourceHash: 'hash-cjk',
        duplicateOccurrenceIndex: 0,
        duplicateGroupSize: 1,
        sourceRevision: 77,
        anchorContextHash: 'ctx-cjk',
        sourceText: 'Zero Trust requires continuous verification.',
        originalTranslation: '零信任需要持续验证。',
        revisedTranslation: '零信任架构要求持续进行身份与权限校验。',
      },
      1_710_001_100_000,
    );
    expect(revisionSaved.pageUrl.length).toBeGreaterThan(2048);
    expect(revisionSaved.pageUrl).toBe(glossarySaved.entry.scopeKey);

    const v3Bundle = await exportNotebookBundle(3, 1_710_001_200_000);
    const v3Json = JSON.stringify(v3Bundle);

    const validated = validateExportBundleJson(v3Json);
    expect(validated.ok).toBe(true);

    // Wipe DB and round-trip import
    await resetDbForTest();
    const importRes = await importNotebookBundle(v3Json);
    expect(importRes.detectedVersion).toBe(3);
    expect(importRes.sanitizedUrlsCount).toBe(0);
    expect(importRes.glossaryMerged).toBe(1);
    expect(importRes.revisionsMerged).toBe(1);

    const restoredGlossary = await listUserGlossaryEntries();
    expect(restoredGlossary).toHaveLength(1);
    expect(restoredGlossary[0].scopeKey).toBe(glossarySaved.entry.scopeKey);

    const restoredRevisions = await listAllRevisions();
    expect(restoredRevisions).toHaveLength(1);
    expect(restoredRevisions[0].pageUrl).toBe(revisionSaved.pageUrl);
    expect(restoredRevisions[0].revisedTranslation).toBe('零信任架构要求持续进行身份与权限校验。');
  });
});
