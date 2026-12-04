import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { sendBgMessage } from '../../shared/messaging';
import type {
  LearningItem,
  UpsertConceptCardInput,
} from '../../shared/types/learning';
import type { ImportNotebookResult } from '../../shared/types/messages';
import type { SentenceEntry, WordEntry, WordSense } from '../../shared/types/models';
import {
  exportToJson,
  exportToMarkdown,
  type ExportBundleV2,
  type ExportBundleV3,
} from '../../shared/utils/export';
import { MASTERY_LABELS, MASTERY_MAX } from '../../shared/utils/mastery';
import { normalizePageUrl } from '../../shared/utils/url';
import { MAX_EXPORT_BUNDLE_BYTES, MAX_USER_NOTE_CHARS } from '../../shared/validation/limits';
import { sanitizeHttpUrl } from '../../shared/validation/url-security';
import {
  NotebookConceptSection,
  type ConceptLearningItem,
} from './NotebookConceptSection';
import { SafeExternalLink } from './SafeExternalLink';
import {
  extractSiteHostname,
  formatFsrsScheduleSummary,
  triggerTextDownload,
} from './study-ui-helpers';

export const NOTEBOOK_PAGE_SIZE = 30;

export interface NotebookViewProps {
  onPracticeSentence: (sentenceId: string) => void;
  onDataChanged?: () => void;
}

type SubView = 'words' | 'sentences' | 'concepts' | 'articles';
type LoadState = 'loading' | 'loaded' | 'error';

function isConceptLearningItem(value: unknown): value is ConceptLearningItem {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<LearningItem>;
  return (
    item.kind === 'concept' &&
    Boolean(item.payload) &&
    typeof item.payload === 'object' &&
    item.payload?.kind === 'concept'
  );
}

function isValidExportBundle(value: unknown): value is ExportBundleV2 | ExportBundleV3 {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  const hasCoreV2 =
    typeof candidate.exportedAt === 'number' &&
    Array.isArray(candidate.words) &&
    Array.isArray(candidate.sentences) &&
    Array.isArray(candidate.learningItems) &&
    Array.isArray(candidate.learningSources) &&
    Array.isArray(candidate.learningEvents);
  if (!hasCoreV2) return false;
  if (candidate.version === 2) return true;
  if (candidate.version === 3) {
    return (
      Array.isArray(candidate.userGlossary) &&
      Array.isArray(candidate.translationRevisions)
    );
  }
  return false;
}

function MasteryDots({ level }: { level: number }) {
  return (
    <span className="study-dots" title={`掌握度：${MASTERY_LABELS[level] ?? '初遇'}`}>
      {Array.from({ length: MASTERY_MAX }, (_, idx) => (
        <span key={idx} className={`study-dot ${idx < level ? 'study-dot--filled' : ''}`} />
      ))}
      <span className="study-muted" style={{ marginLeft: 4 }}>
        {MASTERY_LABELS[level] ?? '初遇'}
      </span>
    </span>
  );
}

function InlineNoteEditor({
  value,
  placeholder,
  saving,
  onChange,
  onSave,
  onCancel,
}: {
  value: string;
  placeholder: string;
  saving: boolean;
  onChange: (next: string) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="study-row" style={{ flexWrap: 'wrap' }}>
      <input
        type="text"
        className="study-input"
        style={{ flex: 1, minWidth: 200 }}
        maxLength={MAX_USER_NOTE_CHARS}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
      />
      <span className="study-muted" style={{ fontSize: 12 }}>
        {value.length}/{MAX_USER_NOTE_CHARS}
      </span>
      <button
        type="button"
        className="study-btn study-btn--primary"
        disabled={saving}
        onClick={onSave}
      >
        保存
      </button>
      <button
        type="button"
        className="study-btn"
        disabled={saving}
        onClick={onCancel}
      >
        取消
      </button>
    </div>
  );
}

function readFileAsText(file: File): Promise<string> {
  if (typeof file.text === 'function') {
    return file.text();
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error('文件读取失败'));
    reader.readAsText(file);
  });
}

export function NotebookView({ onPracticeSentence, onDataChanged }: NotebookViewProps) {
  const [subView, setSubView] = useState<SubView>('words');
  const [words, setWords] = useState<WordEntry[]>([]);
  const [sentences, setSentences] = useState<SentenceEntry[]>([]);
  const [concepts, setConcepts] = useState<ConceptLearningItem[]>([]);
  const [loadState, setLoadState] = useState<LoadState>('loading');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [masteryFilter, setMasteryFilter] = useState<'all' | 'learning' | 'mastered'>('all');
  const [siteFilter, setSiteFilter] = useState<string>('all');
  const [currentPage, setCurrentPage] = useState(1);
  const [statusMsg, setStatusMsg] = useState<{ kind: 'calm' | 'warn'; text: string } | null>(null);
  const [editingNoteKey, setEditingNoteKey] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState('');
  const [savingNote, setSavingNote] = useState(false);
  const exportingJsonRef = useRef(false);

  const reload = useCallback(async (): Promise<boolean> => {
    setLoadState((prev) => (prev === 'loaded' ? 'loaded' : 'loading'));
    setLoadError(null);
    try {
      const [w, s, rawConcepts] = await Promise.all([
        sendBgMessage<WordEntry[]>({ type: 'LIST_WORDS' }),
        sendBgMessage<SentenceEntry[]>({ type: 'LIST_SENTENCES' }),
        sendBgMessage<LearningItem[]>({ type: 'LIST_LEARNING_ITEMS', kind: 'concept' }).catch(
          () => [] as LearningItem[],
        ),
      ]);
      setWords(w);
      setSentences(s);
      setConcepts(
        Array.isArray(rawConcepts) ? rawConcepts.filter(isConceptLearningItem) : [],
      );
      setLoadError(null);
      setLoadState('loaded');
      onDataChanged?.();
      return true;
    } catch (err) {
      setLoadState('error');
      setLoadError(
        err instanceof Error && err.message ? err.message : '加载学习记录失败，请稍后重试。',
      );
      return false;
    }
  }, [onDataChanged]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    setCurrentPage(1);
  }, [subView, query, masteryFilter, siteFilter]);

  const availableSites = useMemo(() => {
    const hosts = new Set<string>();
    for (const w of words) {
      for (const s of w.senses) {
        const host = extractSiteHostname(s.sourceUrl);
        if (host) hosts.add(host);
      }
    }
    for (const s of sentences) {
      const host = extractSiteHostname(s.sourceUrl);
      if (host) hosts.add(host);
    }
    for (const c of concepts) {
      const host = extractSiteHostname(c.rawSourceUrl);
      if (host) hosts.add(host);
    }
    return Array.from(hosts).sort();
  }, [words, sentences, concepts]);

  const lowerQ = query.trim().toLowerCase();

  const filteredWords = useMemo(() => {
    return words.filter((w) => {
      const matchesMastery =
        masteryFilter === 'all' ||
        (masteryFilter === 'mastered'
          ? w.senses.every((s) => s.masteryLevel >= MASTERY_MAX || s.muted)
          : w.senses.some((s) => s.masteryLevel < MASTERY_MAX && !s.muted));
      if (!matchesMastery) return false;
      if (
        siteFilter !== 'all' &&
        !w.senses.some((s) => extractSiteHostname(s.sourceUrl) === siteFilter)
      ) {
        return false;
      }
      if (!lowerQ) return true;
      return (
        w.displayWord.toLowerCase().includes(lowerQ) ||
        w.lemma.toLowerCase().includes(lowerQ) ||
        w.senses.some(
          (s) =>
            s.contextMeaning.toLowerCase().includes(lowerQ) ||
            s.originalSentence.toLowerCase().includes(lowerQ) ||
            s.sourceTitle.toLowerCase().includes(lowerQ),
        )
      );
    });
  }, [words, lowerQ, masteryFilter, siteFilter]);

  const filteredSentences = useMemo(() => {
    return sentences.filter((s) => {
      const matchesMastery =
        masteryFilter === 'all' ||
        (masteryFilter === 'mastered'
          ? s.masteryLevel >= MASTERY_MAX || s.muted
          : s.masteryLevel < MASTERY_MAX && !s.muted);
      if (!matchesMastery) return false;
      if (siteFilter !== 'all' && extractSiteHostname(s.sourceUrl) !== siteFilter) {
        return false;
      }
      if (!lowerQ) return true;
      return (
        s.sentence.toLowerCase().includes(lowerQ) ||
        s.translation.toLowerCase().includes(lowerQ) ||
        s.sourceTitle.toLowerCase().includes(lowerQ) ||
        s.dissection.coreTrunk.toLowerCase().includes(lowerQ)
      );
    });
  }, [sentences, lowerQ, masteryFilter, siteFilter]);

  const filteredConcepts = useMemo(() => {
    return concepts.filter((c) => {
      const matchesMastery =
        masteryFilter === 'all' ||
        (masteryFilter === 'mastered'
          ? c.masteryLevel >= MASTERY_MAX || c.muted
          : c.masteryLevel < MASTERY_MAX && !c.muted);
      if (!matchesMastery) return false;
      if (siteFilter !== 'all' && extractSiteHostname(c.rawSourceUrl) !== siteFilter) {
        return false;
      }
      if (!lowerQ) return true;
      const p = c.payload;
      return (
        p.conceptName.toLowerCase().includes(lowerQ) ||
        p.definition.toLowerCase().includes(lowerQ) ||
        p.plainExplanation.toLowerCase().includes(lowerQ) ||
        p.practicalRole.toLowerCase().includes(lowerQ) ||
        p.examples.some((ex) => ex.toLowerCase().includes(lowerQ)) ||
        p.misconceptions.some((mis) => mis.toLowerCase().includes(lowerQ)) ||
        p.relatedConcepts.some((rel) => rel.toLowerCase().includes(lowerQ)) ||
        c.sourceTitle.toLowerCase().includes(lowerQ) ||
        c.rawSourceUrl.toLowerCase().includes(lowerQ)
      );
    });
  }, [concepts, lowerQ, masteryFilter, siteFilter]);

  const articleGroups = useMemo(() => {
    const map = new Map<
      string,
      {
        key: string;
        sourceUrl: string;
        sourceTitle: string;
        hasExplicitTitle: boolean;
        wordSenses: Array<{ word: WordEntry; sense: WordSense }>;
        sentences: SentenceEntry[];
        concepts: ConceptLearningItem[];
      }
    >();

    const getOrCreateGroup = (sourceUrl: string, sourceTitle: string) => {
      const normalizedUrl = sourceUrl ? normalizePageUrl(sourceUrl) : '';
      const key = normalizedUrl || sourceTitle || '未记录来源';
      const displayUrl = sourceUrl
        ? sanitizeHttpUrl(sourceUrl)
          ? normalizedUrl
          : sourceUrl
        : '';
      const existing = map.get(key);
      if (existing) {
        if (!existing.hasExplicitTitle && sourceTitle) {
          existing.sourceTitle = sourceTitle;
          existing.hasExplicitTitle = true;
        }
        return existing;
      }
      const created = {
        key,
        sourceUrl: displayUrl,
        sourceTitle: sourceTitle || displayUrl || '未命名网页',
        hasExplicitTitle: Boolean(sourceTitle),
        wordSenses: [] as Array<{ word: WordEntry; sense: WordSense }>,
        sentences: [] as SentenceEntry[],
        concepts: [] as ConceptLearningItem[],
      };
      map.set(key, created);
      return created;
    };

    for (const w of words) {
      for (const s of w.senses) {
        const group = getOrCreateGroup(s.sourceUrl, s.sourceTitle);
        group.wordSenses.push({ word: w, sense: s });
      }
    }

    for (const s of sentences) {
      const group = getOrCreateGroup(s.sourceUrl, s.sourceTitle);
      group.sentences.push(s);
    }

    for (const c of concepts) {
      const group = getOrCreateGroup(c.rawSourceUrl, c.sourceTitle);
      group.concepts.push(c);
    }

    return Array.from(map.values()).filter((g) => {
      if (siteFilter !== 'all' && extractSiteHostname(g.sourceUrl) !== siteFilter) {
        return false;
      }
      if (!lowerQ) return true;
      return (
        g.sourceTitle.toLowerCase().includes(lowerQ) ||
        g.sourceUrl.toLowerCase().includes(lowerQ) ||
        g.wordSenses.some(
          ({ word, sense }) =>
            word.displayWord.toLowerCase().includes(lowerQ) ||
            sense.contextMeaning.toLowerCase().includes(lowerQ) ||
            sense.sourceUrl.toLowerCase().includes(lowerQ),
        ) ||
        g.sentences.some(
          (s) =>
            s.sentence.toLowerCase().includes(lowerQ) ||
            s.sourceUrl.toLowerCase().includes(lowerQ),
        ) ||
        g.concepts.some(
          (c) =>
            c.payload.conceptName.toLowerCase().includes(lowerQ) ||
            c.payload.definition.toLowerCase().includes(lowerQ),
        )
      );
    });
  }, [words, sentences, concepts, lowerQ, siteFilter]);

  const activeTotalCount =
    subView === 'words'
      ? filteredWords.length
      : subView === 'sentences'
        ? filteredSentences.length
        : subView === 'concepts'
          ? filteredConcepts.length
          : articleGroups.length;
  const totalPages = Math.max(1, Math.ceil(activeTotalCount / NOTEBOOK_PAGE_SIZE));
  const safePage = Math.min(currentPage, totalPages);
  const pageStartIdx = (safePage - 1) * NOTEBOOK_PAGE_SIZE;
  const pageEndIdx = Math.min(activeTotalCount, pageStartIdx + NOTEBOOK_PAGE_SIZE);

  const pagedWords = useMemo(
    () => filteredWords.slice(pageStartIdx, pageStartIdx + NOTEBOOK_PAGE_SIZE),
    [filteredWords, pageStartIdx],
  );
  const pagedSentences = useMemo(
    () => filteredSentences.slice(pageStartIdx, pageStartIdx + NOTEBOOK_PAGE_SIZE),
    [filteredSentences, pageStartIdx],
  );
  const pagedConcepts = useMemo(
    () => filteredConcepts.slice(pageStartIdx, pageStartIdx + NOTEBOOK_PAGE_SIZE),
    [filteredConcepts, pageStartIdx],
  );
  const pagedArticleGroups = useMemo(
    () => articleGroups.slice(pageStartIdx, pageStartIdx + NOTEBOOK_PAGE_SIZE),
    [articleGroups, pageStartIdx],
  );

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const text = await readFileAsText(file);
      const res = await sendBgMessage<ImportNotebookResult>({
        type: 'IMPORT_NOTEBOOK_BUNDLE',
        rawJson: text,
      });
      const reloaded = await reload();
      const extraParts: string[] = [];
      if ((res.conceptsAdded ?? 0) > 0) {
        extraParts.push(`新增 ${res.conceptsAdded} 张概念卡`);
      }
      if ((res.glossaryMerged ?? 0) > 0) {
        extraParts.push(`合并 ${res.glossaryMerged} 条术语`);
      }
      if ((res.revisionsMerged ?? 0) > 0) {
        extraParts.push(`合并 ${res.revisionsMerged} 条译文修订`);
      }
      const extraText = extraParts.length > 0 ? `、${extraParts.join('、')}` : '';
      const sanitizedHint =
        res.sanitizedUrlsCount > 0
          ? `（已安全过滤 ${res.sanitizedUrlsCount} 条无效来源链接）`
          : '';
      if (!reloaded) {
        setStatusMsg({
          kind: 'warn',
          text: `恢复成功（新增 ${res.wordsAdded} 个生词、合并 ${res.wordsMerged} 个生词、导入 ${res.sentencesAdded} 条长难句${extraText}${sanitizedHint}），但刷新列表失败，请点击“重试加载”。`,
        });
        return;
      }
      setStatusMsg({
        kind: 'calm',
        text: `恢复成功：新增 ${res.wordsAdded} 个生词、合并 ${res.wordsMerged} 个生词、导入 ${res.sentencesAdded} 条长难句${extraText}。${sanitizedHint}`,
      });
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : '';
      const text = rawMsg
        ? rawMsg.startsWith('导入失败')
          ? rawMsg
          : `导入失败：${rawMsg}`
        : '导入失败，请检查文件格式。';
      setStatusMsg({
        kind: 'warn',
        text,
      });
    }
  };

  const handleExportMd = () => {
    if (loadState !== 'loaded') {
      setStatusMsg({ kind: 'warn', text: '学习记录尚未加载完成，暂无法导出。' });
      return;
    }
    const md = exportToMarkdown(words, sentences);
    triggerTextDownload(
      md,
      `luminaread-notes-${new Date().toISOString().slice(0, 10)}.md`,
      'text/markdown;charset=utf-8',
    );
    setStatusMsg({ kind: 'calm', text: '已导出 Markdown 学习笔记。' });
  };

  const handleExportJson = async (formatVersion?: 3) => {
    if (loadState !== 'loaded') {
      setStatusMsg({ kind: 'warn', text: '学习记录尚未加载完成，暂无法导出。' });
      return;
    }
    if (exportingJsonRef.current) return;
    exportingJsonRef.current = true;
    try {
      let bundle: ExportBundleV2 | ExportBundleV3;
      try {
        const req =
          formatVersion === 3
            ? ({ type: 'EXPORT_NOTEBOOK_BUNDLE', formatVersion: 3 } as const)
            : ({ type: 'EXPORT_NOTEBOOK_BUNDLE' } as const);
        const exported = await sendBgMessage<ExportBundleV2 | ExportBundleV3>(req);
        if (!isValidExportBundle(exported)) {
          setStatusMsg({ kind: 'warn', text: '导出完整 JSON 备份失败，请稍后重试。' });
          return;
        }
        bundle = exported;
      } catch (err) {
        const detail = err instanceof Error && err.message ? `：${err.message}` : '，请稍后重试。';
        setStatusMsg({ kind: 'warn', text: `导出完整 JSON 备份失败${detail}` });
        return;
      }
      const json = exportToJson(bundle);
      const byteLength = new TextEncoder().encode(json).byteLength;
      const dateStr = new Date().toISOString().slice(0, 10);
      const filename =
        formatVersion === 3
          ? `luminaread-backup-v3-${dateStr}.json`
          : `luminaread-backup-${dateStr}.json`;
      triggerTextDownload(json, filename, 'application/json;charset=utf-8');
      if (byteLength > MAX_EXPORT_BUNDLE_BYTES) {
        const sizeMb = (byteLength / (1024 * 1024)).toFixed(1);
        setStatusMsg({
          kind: 'warn',
          text: `已导出 JSON 备份（约 ${sizeMb} MB），但文件体积超过 10 MB 恢复上限，无法直接导入恢复；如需后续恢复，请先精简记录或拆分备份。`,
        });
      } else if (formatVersion === 3) {
        setStatusMsg({
          kind: 'calm',
          text: '已导出完整备份 (V3)，包含概念卡、术语库与译文修订。',
        });
      } else {
        setStatusMsg({ kind: 'calm', text: '已导出完整 JSON 备份。' });
      }
    } finally {
      exportingJsonRef.current = false;
    }
  };

  const handleCreateConcept = async (input: UpsertConceptCardInput): Promise<boolean> => {
    setStatusMsg(null);
    try {
      await sendBgMessage({ type: 'UPSERT_CONCEPT_CARD', input });
      await reload();
      setStatusMsg({ kind: 'calm', text: `已保存专业概念卡「${input.conceptName}」。` });
      return true;
    } catch (err) {
      setStatusMsg({
        kind: 'warn',
        text: err instanceof Error && err.message ? `保存概念卡失败：${err.message}` : '保存概念卡失败，请稍后重试。',
      });
      return false;
    }
  };

  const handleDeleteConcept = async (id: string): Promise<void> => {
    setStatusMsg(null);
    try {
      await sendBgMessage({ type: 'DELETE_CONCEPT_CARD', id });
      await reload();
      setStatusMsg({ kind: 'calm', text: '已删除该专业概念卡。' });
    } catch (err) {
      setStatusMsg({
        kind: 'warn',
        text: err instanceof Error && err.message ? `删除概念卡失败：${err.message}` : '删除概念卡失败，请稍后重试。',
      });
    }
  };

  const saveNote = async (
    target: { kind: 'sense'; wordId: string; senseId: string } | { kind: 'sentence'; id: string },
  ) => {
    if (savingNote) return;
    const trimmed = noteDraft.trim();
    if (trimmed.length > MAX_USER_NOTE_CHARS) {
      setStatusMsg({
        kind: 'warn',
        text: `备注保存失败：最多支持 ${MAX_USER_NOTE_CHARS} 个字符（当前 ${trimmed.length} 字符）。`,
      });
      return;
    }
    setSavingNote(true);
    try {
      if (target.kind === 'sense') {
        await sendBgMessage({
          type: 'SET_SENSE_STATE',
          wordId: target.wordId,
          senseId: target.senseId,
          patch: { userNote: trimmed },
        });
      } else {
        await sendBgMessage({
          type: 'SET_SENTENCE_STATE',
          id: target.id,
          patch: { userNote: trimmed },
        });
      }
      const reloaded = await reload();
      setEditingNoteKey(null);
      if (!reloaded) {
        setStatusMsg({
          kind: 'warn',
          text: '备注已保存，但刷新列表失败，请点击“重试加载”。',
        });
      } else {
        setStatusMsg((prev) => (prev?.kind === 'warn' ? null : prev));
      }
    } catch (err) {
      const msg = err instanceof Error && err.message ? err.message : '请稍后重试。';
      setStatusMsg({
        kind: 'warn',
        text: `备注保存失败：${msg}`,
      });
    } finally {
      setSavingNote(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <section className="study-card">
        <div className="study-row study-row--between">
          <div className="study-tabs">
            <button
              type="button"
              className={`study-tab ${subView === 'words' ? 'study-tab--active' : ''}`}
              onClick={() => setSubView('words')}
            >
              生词本 ({words.length})
            </button>
            <button
              type="button"
              className={`study-tab ${subView === 'sentences' ? 'study-tab--active' : ''}`}
              onClick={() => setSubView('sentences')}
            >
              长难句本 ({sentences.length})
            </button>
            <button
              type="button"
              className={`study-tab ${subView === 'concepts' ? 'study-tab--active' : ''}`}
              onClick={() => setSubView('concepts')}
            >
              专业概念卡 ({concepts.length})
            </button>
            <button
              type="button"
              className={`study-tab ${subView === 'articles' ? 'study-tab--active' : ''}`}
              onClick={() => setSubView('articles')}
            >
              按文章浏览 ({articleGroups.length})
            </button>
          </div>

          <div className="study-row">
            <button
              type="button"
              className="study-btn"
              disabled={loadState !== 'loaded'}
              onClick={handleExportMd}
            >
              导出 Markdown
            </button>
            <button
              type="button"
              className="study-btn study-btn--primary"
              disabled={loadState !== 'loaded'}
              onClick={() => void handleExportJson(3)}
            >
              导出完整备份 (V3)
            </button>
            <button
              type="button"
              className="study-btn"
              disabled={loadState !== 'loaded'}
              onClick={() => void handleExportJson()}
            >
              导出 JSON 备份
            </button>
            <label className="study-btn" style={{ cursor: 'pointer' }}>
              导入 JSON 备份
              <input
                type="file"
                accept="application/json,.json"
                aria-label="导入 JSON 备份"
                style={{ display: 'none' }}
                onChange={(e) => void handleImportFile(e)}
              />
            </label>
          </div>
        </div>

        <div className="study-row">
          <input
            type="search"
            className="study-input"
            style={{ flex: 1, minWidth: 220 }}
            placeholder="搜索单词、释义、长难句、概念卡或来源文章…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <select
            className="study-select"
            aria-label="按来源站点筛选"
            style={{ width: 190 }}
            value={siteFilter}
            onChange={(e) => setSiteFilter(e.target.value)}
          >
            <option value="all">全部来源站点</option>
            {availableSites.map((host) => (
              <option key={host} value={host}>
                {host}
              </option>
            ))}
          </select>
          {subView !== 'articles' && (
            <select
              className="study-select"
              aria-label="按掌握度筛选"
              style={{ width: 160 }}
              value={masteryFilter}
              onChange={(e) =>
                setMasteryFilter(e.target.value as 'all' | 'learning' | 'mastered')
              }
            >
              <option value="all">全部掌握度</option>
              <option value="learning">仍在巩固</option>
              <option value="mastered">已掌握 / 已静音</option>
            </select>
          )}
        </div>

        {loadError && (
          <div className="study-notice study-notice--warn" role="alert">
            <div className="study-row study-row--between" style={{ flexWrap: 'wrap', gap: 10 }}>
              <span>加载失败：{loadError}</span>
              <button
                type="button"
                className="study-btn study-btn--primary"
                onClick={() => void reload()}
              >
                重试加载
              </button>
            </div>
          </div>
        )}

        {statusMsg && (
          <div className={`study-notice ${statusMsg.kind === 'warn' ? 'study-notice--warn' : ''}`}>
            {statusMsg.text}
          </div>
        )}
      </section>

      {subView === 'words' &&
        (pagedWords.length === 0 ? (
          <div className="study-card study-muted">
            {loadState === 'loading'
              ? '正在加载学习记录…'
              : loadState === 'error'
                ? '暂未能加载生词记录，请点击上方“重试加载”。'
                : '暂无匹配的生词记录。在英文网页划词后按快捷键（默认 Alt+Q）即可结合文章上下文学习并自动收录。'}
          </div>
        ) : (
          pagedWords.map((word) => (
            <article key={word.id} className="study-card">
              <div className="study-row study-row--between">
                <div className="study-row">
                  <strong style={{ fontSize: 19, fontFamily: 'Georgia, serif' }}>
                    {word.displayWord}
                  </strong>
                  <span className="study-pill study-pill--accent">
                    {word.senses.length} 个语境义项
                  </span>
                  {word.muted && <span className="study-pill">整词已静音</span>}
                </div>
                <div className="study-row">
                  <button
                    type="button"
                    className="study-btn"
                    onClick={async () => {
                      await sendBgMessage({
                        type: 'SET_WORD_MUTED',
                        wordId: word.id,
                        muted: !word.muted,
                      });
                      await reload();
                    }}
                  >
                    {word.muted ? '恢复网页重遇' : '整词静音'}
                  </button>
                  <button
                    type="button"
                    className="study-btn study-btn--danger"
                    onClick={async () => {
                      await sendBgMessage({ type: 'DELETE_WORD', wordId: word.id });
                      await reload();
                    }}
                  >
                    删除整词
                  </button>
                </div>
              </div>

              {word.senses.map((sense, idx) => {
                const noteKey = `sense:${word.id}:${sense.senseId}`;
                const isMastered = sense.masteryLevel >= MASTERY_MAX;
                const fsrsSummary = formatFsrsScheduleSummary(sense.fsrs, sense.nextEligibleAt);
                const trimmedParagraph = sense.surroundingParagraph.trim();
                const hasDistinctParagraph =
                  trimmedParagraph.length > 0 &&
                  trimmedParagraph !== sense.originalSentence.trim();
                const hasExtraContext = sense.otherSenses.length > 0 || hasDistinctParagraph;
                return (
                  <div
                    key={sense.senseId}
                    style={{
                      padding: 14,
                      borderRadius: 12,
                      background: 'var(--surface-soft)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 8,
                    }}
                  >
                    <div className="study-row study-row--between">
                      <div className="study-row">
                        <strong>
                          义项 {idx + 1}：{sense.contextMeaning}
                        </strong>
                        {sense.partOfSpeech && <span className="study-pill">{sense.partOfSpeech}</span>}
                        {sense.phonetic && <span className="study-muted">{sense.phonetic}</span>}
                        {sense.muted && <span className="study-pill">义项已静音</span>}
                      </div>
                      <MasteryDots level={sense.masteryLevel} />
                    </div>

                    {fsrsSummary && (
                      <div className="study-muted" style={{ fontSize: 12 }}>
                        {fsrsSummary}
                      </div>
                    )}

                    {sense.nuanceNote && <div className="study-muted">{sense.nuanceNote}</div>}

                    <div style={{ fontFamily: 'Georgia, serif', fontSize: 14.5 }}>
                      “{sense.originalSentence}”
                    </div>

                    <div className="study-row study-row--between">
                      <SafeExternalLink
                        url={sense.sourceUrl}
                        label={sense.sourceTitle || sense.sourceUrl || '未记录来源'}
                      />
                      <div className="study-row">
                        <button
                          type="button"
                          className="study-btn"
                          onClick={async () => {
                            await sendBgMessage({
                              type: 'SET_SENSE_STATE',
                              wordId: word.id,
                              senseId: sense.senseId,
                              patch: { masteryLevel: isMastered ? 1 : MASTERY_MAX },
                            });
                            await reload();
                          }}
                        >
                          {isMastered ? '放回复习' : '标为已掌握'}
                        </button>
                        <button
                          type="button"
                          className="study-btn"
                          onClick={async () => {
                            await sendBgMessage({
                              type: 'SET_SENSE_STATE',
                              wordId: word.id,
                              senseId: sense.senseId,
                              patch: { muted: !sense.muted },
                            });
                            await reload();
                          }}
                        >
                          {sense.muted ? '恢复此义项' : '静音此义项'}
                        </button>
                        <button
                          type="button"
                          className="study-btn"
                          onClick={() => {
                            setEditingNoteKey(noteKey);
                            setNoteDraft(sense.userNote ?? '');
                          }}
                        >
                          备注
                        </button>
                        <button
                          type="button"
                          className="study-btn study-btn--danger"
                          onClick={async () => {
                            await sendBgMessage({
                              type: 'REMOVE_WORD_SENSE',
                              wordId: word.id,
                              senseId: sense.senseId,
                            });
                            await reload();
                          }}
                        >
                          移除义项
                        </button>
                      </div>
                    </div>

                    {sense.userNote && editingNoteKey !== noteKey && (
                      <div className="study-notice">个人备注：{sense.userNote}</div>
                    )}

                    {editingNoteKey === noteKey && (
                      <InlineNoteEditor
                        value={noteDraft}
                        placeholder="写一句帮助自己记住的联想或备注…"
                        saving={savingNote}
                        onChange={setNoteDraft}
                        onSave={() =>
                          void saveNote({ kind: 'sense', wordId: word.id, senseId: sense.senseId })
                        }
                        onCancel={() => setEditingNoteKey(null)}
                      />
                    )}

                    {hasExtraContext && (
                      <details>
                        <summary className="study-muted" style={{ cursor: 'pointer' }}>
                          查看语境段落与其他义项
                        </summary>
                        <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                          {sense.otherSenses.length > 0 && (
                            <div className="study-muted">
                              <strong>常见其他义项：</strong>
                              {sense.otherSenses.join('；')}
                            </div>
                          )}
                          {hasDistinctParagraph && (
                            <div className="study-muted">
                              <strong>上下文段落：</strong>
                              {trimmedParagraph}
                            </div>
                          )}
                        </div>
                      </details>
                    )}

                    {sense.followUpHistory.length > 0 && (
                      <details>
                        <summary className="study-muted" style={{ cursor: 'pointer' }}>
                          查看气泡追问记录（{sense.followUpHistory.length} 条）
                        </summary>
                        <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                          {sense.followUpHistory.map((m, i) => (
                            <div key={i} className="study-muted">
                              <strong>{m.role === 'user' ? '问：' : '答：'}</strong>
                              {m.content}
                            </div>
                          ))}
                        </div>
                      </details>
                    )}
                  </div>
                );
              })}
            </article>
          ))
        ))}

      {subView === 'sentences' &&
        (pagedSentences.length === 0 ? (
          <div className="study-card study-muted">
            {loadState === 'loading'
              ? '正在加载学习记录…'
              : loadState === 'error'
                ? '暂未能加载长难句记录，请点击上方“重试加载”。'
                : '暂无匹配的长难句记录。在英文网页选中长难句后按快捷键（默认 Alt+Q）即可拆解并自动收录。'}
          </div>
        ) : (
          pagedSentences.map((s) => {
            const noteKey = `sent:${s.id}`;
            const isMastered = s.masteryLevel >= MASTERY_MAX;
            const fsrsSummary = formatFsrsScheduleSummary(s.fsrs, s.nextEligibleAt);
            const trimmedParagraph = s.surroundingParagraph.trim();
            const hasDistinctParagraph =
              trimmedParagraph.length > 0 && trimmedParagraph !== s.sentence.trim();
            const hasExtraDetails = s.dissection.grammarPoints.length > 0 || hasDistinctParagraph;
            return (
              <article key={s.id} className="study-card">
                <div className="study-row study-row--between">
                  <div className="study-row">
                    <MasteryDots level={s.masteryLevel} />
                    {s.imitations && s.imitations.length > 0 && (
                      <span className="study-pill study-pill--accent">
                        已仿写 {s.imitations.length} 次
                      </span>
                    )}
                  </div>
                  <div className="study-row">
                    <button
                      type="button"
                      className="study-btn study-btn--soft"
                      onClick={() => onPracticeSentence(s.id)}
                    >
                      针对此句出题复习
                    </button>
                    <button
                      type="button"
                      className="study-btn"
                      onClick={async () => {
                        await sendBgMessage({
                          type: 'SET_SENTENCE_STATE',
                          id: s.id,
                          patch: { masteryLevel: isMastered ? 1 : MASTERY_MAX },
                        });
                        await reload();
                      }}
                    >
                      {isMastered ? '放回复习' : '标为已掌握'}
                    </button>
                    <button
                      type="button"
                      className="study-btn"
                      onClick={() => {
                        setEditingNoteKey(noteKey);
                        setNoteDraft(s.userNote ?? '');
                      }}
                    >
                      备注
                    </button>
                    <button
                      type="button"
                      className="study-btn study-btn--danger"
                      onClick={async () => {
                        await sendBgMessage({ type: 'DELETE_SENTENCE', id: s.id });
                        await reload();
                      }}
                    >
                      删除
                    </button>
                  </div>
                </div>

                {fsrsSummary && (
                  <div className="study-muted" style={{ fontSize: 12 }}>
                    {fsrsSummary}
                  </div>
                )}

                <div className="study-quote">{s.sentence}</div>
                <div>{s.translation}</div>

                {s.dissection.coreTrunk && (
                  <div className="study-hint-box">
                    <strong>核心主干：</strong>
                    {s.dissection.coreTrunk}
                  </div>
                )}

                {s.dissection.clauses.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {s.dissection.clauses.map((c, idx) => (
                      <div key={idx} className="study-muted">
                        <strong>{c.role}</strong>（{c.text}）：{c.explanation}
                      </div>
                    ))}
                  </div>
                )}

                {s.extensions.patterns.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <div className="study-label" style={{ fontSize: 12.5 }}>
                      可迁移句型与拓展
                    </div>
                    {s.extensions.patterns.map((p, idx) => (
                      <div key={idx} className="study-muted">
                        <code>{p.template}</code> — {p.explanation}
                      </div>
                    ))}
                    {s.extensions.examples.map((ex, idx) => (
                      <div key={idx} className="study-muted">
                        {ex.en}（{ex.zh}）
                      </div>
                    ))}
                  </div>
                )}

                {s.userNote && editingNoteKey !== noteKey && (
                  <div className="study-notice">个人备注：{s.userNote}</div>
                )}

                {editingNoteKey === noteKey && (
                  <InlineNoteEditor
                    value={noteDraft}
                    placeholder="记录自己对这句的理解心得…"
                    saving={savingNote}
                    onChange={setNoteDraft}
                    onSave={() => void saveNote({ kind: 'sentence', id: s.id })}
                    onCancel={() => setEditingNoteKey(null)}
                  />
                )}

                {hasExtraDetails && (
                  <details>
                    <summary className="study-muted" style={{ cursor: 'pointer' }}>
                      查看语法要点与上下文段落
                    </summary>
                    <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                      {s.dissection.grammarPoints.length > 0 && (
                        <div className="study-muted">
                          <strong>语法要点：</strong>
                          {s.dissection.grammarPoints.join('；')}
                        </div>
                      )}
                      {hasDistinctParagraph && (
                        <div className="study-muted">
                          <strong>上下文段落：</strong>
                          {trimmedParagraph}
                        </div>
                      )}
                    </div>
                  </details>
                )}

                {s.followUpHistory.length > 0 && (
                  <details>
                    <summary className="study-muted" style={{ cursor: 'pointer' }}>
                      查看气泡追问记录（{s.followUpHistory.length} 条）
                    </summary>
                    <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                      {s.followUpHistory.map((m, i) => (
                        <div key={i} className="study-muted">
                          <strong>{m.role === 'user' ? '问：' : '答：'}</strong>
                          {m.content}
                        </div>
                      ))}
                    </div>
                  </details>
                )}

                <SafeExternalLink
                  url={s.sourceUrl}
                  label={`来源：${s.sourceTitle || s.sourceUrl || '未记录来源'}`}
                />
              </article>
            );
          })
        ))}

      {subView === 'concepts' && (
        <NotebookConceptSection
          items={pagedConcepts}
          totalCount={filteredConcepts.length}
          loadState={loadState}
          onCreateConcept={handleCreateConcept}
          onDeleteConcept={handleDeleteConcept}
        />
      )}

      {subView === 'articles' &&
        (pagedArticleGroups.length === 0 ? (
          <div className="study-card study-muted">
            {loadState === 'loading'
              ? '正在加载学习记录…'
              : loadState === 'error'
                ? '暂未能加载按文章归档记录，请点击上方“重试加载”。'
                : '暂无按文章归档的学习记录。'}
          </div>
        ) : (
          pagedArticleGroups.map((group) => (
            <article key={group.key} className="study-card">
              <div className="study-row study-row--between">
                <div>
                  <h3 className="study-card-title">{group.sourceTitle}</h3>
                  {group.sourceUrl && (
                    <SafeExternalLink url={group.sourceUrl} label={group.sourceUrl} />
                  )}
                </div>
                <span className="study-pill study-pill--accent">
                  {group.wordSenses.length} 个生词义项 · {group.sentences.length} 条长难句
                  {group.concepts.length > 0 ? ` · ${group.concepts.length} 张概念卡` : ''}
                </span>
              </div>

              {group.wordSenses.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <div className="study-label" style={{ fontSize: 12.5 }}>
                    本篇生词
                  </div>
                  {group.wordSenses.map(({ word, sense }) => (
                    <div key={sense.senseId} className="study-muted">
                      <strong style={{ color: 'var(--ink)' }}>{word.displayWord}</strong>：
                      {sense.contextMeaning} — “{sense.originalSentence}”
                    </div>
                  ))}
                </div>
              )}

              {group.sentences.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <div className="study-label" style={{ fontSize: 12.5 }}>
                    本篇长难句
                  </div>
                  {group.sentences.map((s) => (
                    <div key={s.id} className="study-row study-row--between">
                      <span style={{ fontFamily: 'Georgia, serif', fontSize: 14, flex: 1 }}>
                        {s.sentence}
                      </span>
                      <button
                        type="button"
                        className="study-btn study-btn--soft"
                        onClick={() => onPracticeSentence(s.id)}
                      >
                        出题复习
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {group.concepts.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <div className="study-label" style={{ fontSize: 12.5 }}>
                    本篇专业概念卡
                  </div>
                  {group.concepts.map((c) => (
                    <div key={c.id} className="study-muted">
                      <strong style={{ color: 'var(--ink)' }}>{c.payload.conceptName}</strong>：
                      {c.payload.definition}
                    </div>
                  ))}
                </div>
              )}
            </article>
          ))
        ))}

      {activeTotalCount > NOTEBOOK_PAGE_SIZE && (
        <nav className="study-card" aria-label="学习记录分页">
          <div className="study-row study-row--between">
            <span className="study-muted">
              第 {safePage} / {totalPages} 页（共 {activeTotalCount} 条，当前显示 {pageStartIdx + 1}–{pageEndIdx}）
            </span>
            <div className="study-row">
              <button
                type="button"
                className="study-btn"
                disabled={safePage <= 1}
                onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
              >
                上一页
              </button>
              <button
                type="button"
                className="study-btn"
                disabled={safePage >= totalPages}
                onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
              >
                下一页
              </button>
            </div>
          </div>
        </nav>
      )}
    </div>
  );
}
