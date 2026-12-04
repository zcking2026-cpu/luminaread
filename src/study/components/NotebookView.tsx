import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { sendBgMessage } from '../../shared/messaging';
import type { ImportNotebookResult } from '../../shared/types/messages';
import type { SentenceEntry, WordEntry, WordSense } from '../../shared/types/models';
import {
  exportToJson,
  exportToMarkdown,
  type ExportBundleV2,
} from '../../shared/utils/export';
import { MASTERY_LABELS, MASTERY_MAX } from '../../shared/utils/mastery';
import { normalizePageUrl } from '../../shared/utils/url';
import { MAX_EXPORT_BUNDLE_BYTES, MAX_USER_NOTE_CHARS } from '../../shared/validation/limits';
import { sanitizeHttpUrl } from '../../shared/validation/url-security';

export interface NotebookViewProps {
  onPracticeSentence: (sentenceId: string) => void;
  onDataChanged?: () => void;
}

type SubView = 'words' | 'sentences' | 'articles';
type LoadState = 'loading' | 'loaded' | 'error';

function SafeExternalLink({
  url,
  label,
}: {
  url: string | undefined | null;
  label: string;
}) {
  const safeHref = sanitizeHttpUrl(url);
  if (!safeHref) {
    return (
      <span className="study-muted" style={{ fontSize: 12.5 }}>
        {label}
      </span>
    );
  }
  return (
    <a
      href={safeHref}
      target="_blank"
      rel="noopener noreferrer"
      style={{ color: 'var(--accent-ink)', fontSize: 12.5 }}
    >
      {label}
    </a>
  );
}

function isValidExportBundleV2(value: unknown): value is ExportBundleV2 {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<ExportBundleV2>;
  return (
    candidate.version === 2 &&
    typeof candidate.exportedAt === 'number' &&
    Array.isArray(candidate.words) &&
    Array.isArray(candidate.sentences) &&
    Array.isArray(candidate.learningItems) &&
    Array.isArray(candidate.learningSources) &&
    Array.isArray(candidate.learningEvents)
  );
}

function triggerDownload(content: string, filename: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => {
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(url);
    }
  }, 1000);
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

export function NotebookView({ onPracticeSentence, onDataChanged }: NotebookViewProps) {
  const [subView, setSubView] = useState<SubView>('words');
  const [words, setWords] = useState<WordEntry[]>([]);
  const [sentences, setSentences] = useState<SentenceEntry[]>([]);
  const [loadState, setLoadState] = useState<LoadState>('loading');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [masteryFilter, setMasteryFilter] = useState<'all' | 'learning' | 'mastered'>('all');
  const [statusMsg, setStatusMsg] = useState<{ kind: 'calm' | 'warn'; text: string } | null>(null);
  const [editingNoteKey, setEditingNoteKey] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState('');
  const [savingNote, setSavingNote] = useState(false);
  const exportingJsonRef = useRef(false);

  const reload = useCallback(async (): Promise<boolean> => {
    setLoadState((prev) => (prev === 'loaded' ? 'loaded' : 'loading'));
    setLoadError(null);
    try {
      const [w, s] = await Promise.all([
        sendBgMessage<WordEntry[]>({ type: 'LIST_WORDS' }),
        sendBgMessage<SentenceEntry[]>({ type: 'LIST_SENTENCES' }),
      ]);
      setWords(w);
      setSentences(s);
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

  const lowerQ = query.trim().toLowerCase();

  const filteredWords = useMemo(() => {
    return words.filter((w) => {
      const matchesMastery =
        masteryFilter === 'all' ||
        (masteryFilter === 'mastered'
          ? w.senses.every((s) => s.masteryLevel >= MASTERY_MAX || s.muted)
          : w.senses.some((s) => s.masteryLevel < MASTERY_MAX && !s.muted));
      if (!matchesMastery) return false;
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
  }, [words, lowerQ, masteryFilter]);

  const filteredSentences = useMemo(() => {
    return sentences.filter((s) => {
      const matchesMastery =
        masteryFilter === 'all' ||
        (masteryFilter === 'mastered'
          ? s.masteryLevel >= MASTERY_MAX || s.muted
          : s.masteryLevel < MASTERY_MAX && !s.muted);
      if (!matchesMastery) return false;
      if (!lowerQ) return true;
      return (
        s.sentence.toLowerCase().includes(lowerQ) ||
        s.translation.toLowerCase().includes(lowerQ) ||
        s.sourceTitle.toLowerCase().includes(lowerQ) ||
        s.dissection.coreTrunk.toLowerCase().includes(lowerQ)
      );
    });
  }, [sentences, lowerQ, masteryFilter]);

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

    const groups = Array.from(map.values());
    if (!lowerQ) return groups;
    return groups.filter(
      (g) =>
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
        ),
    );
  }, [words, sentences, lowerQ]);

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
      const sanitizedHint =
        res.sanitizedUrlsCount > 0
          ? `（已安全过滤 ${res.sanitizedUrlsCount} 条无效来源链接）`
          : '';
      if (!reloaded) {
        setStatusMsg({
          kind: 'warn',
          text: `恢复成功（新增 ${res.wordsAdded} 个生词、合并 ${res.wordsMerged} 个生词、导入 ${res.sentencesAdded} 条长难句${sanitizedHint}），但刷新列表失败，请点击“重试加载”。`,
        });
        return;
      }
      setStatusMsg({
        kind: 'calm',
        text: `恢复成功：新增 ${res.wordsAdded} 个生词、合并 ${res.wordsMerged} 个生词、导入 ${res.sentencesAdded} 条长难句。${sanitizedHint}`,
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
    triggerDownload(md, `luminaread-notes-${new Date().toISOString().slice(0, 10)}.md`, 'text/markdown;charset=utf-8');
    setStatusMsg({ kind: 'calm', text: '已导出 Markdown 学习笔记。' });
  };

  const handleExportJson = async () => {
    if (loadState !== 'loaded') {
      setStatusMsg({ kind: 'warn', text: '学习记录尚未加载完成，暂无法导出。' });
      return;
    }
    if (exportingJsonRef.current) return;
    exportingJsonRef.current = true;
    try {
      let bundle: ExportBundleV2;
      try {
        const v2Bundle = await sendBgMessage<ExportBundleV2>({ type: 'EXPORT_NOTEBOOK_BUNDLE' });
        if (!isValidExportBundleV2(v2Bundle)) {
          setStatusMsg({ kind: 'warn', text: '导出完整 JSON 备份失败，请稍后重试。' });
          return;
        }
        bundle = v2Bundle;
      } catch (err) {
        const detail = err instanceof Error && err.message ? `：${err.message}` : '，请稍后重试。';
        setStatusMsg({ kind: 'warn', text: `导出完整 JSON 备份失败${detail}` });
        return;
      }
      const json = exportToJson(bundle);
      const byteLength = new TextEncoder().encode(json).byteLength;
      triggerDownload(
        json,
        `luminaread-backup-${new Date().toISOString().slice(0, 10)}.json`,
        'application/json;charset=utf-8',
      );
      if (byteLength > MAX_EXPORT_BUNDLE_BYTES) {
        const sizeMb = (byteLength / (1024 * 1024)).toFixed(1);
        setStatusMsg({
          kind: 'warn',
          text: `已导出 JSON 备份（约 ${sizeMb} MB），但文件体积超过 10 MB 恢复上限，无法直接导入恢复；如需后续恢复，请先精简记录或拆分备份。`,
        });
      } else {
        setStatusMsg({ kind: 'calm', text: '已导出完整 JSON 备份。' });
      }
    } finally {
      exportingJsonRef.current = false;
    }
  };

  const saveNote = async (target: { kind: 'sense'; wordId: string; senseId: string } | { kind: 'sentence'; id: string }) => {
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
            placeholder="搜索单词、释义、长难句或来源文章…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {subView !== 'articles' && (
            <select
              className="study-select"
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
        (filteredWords.length === 0 ? (
          <div className="study-card study-muted">
            {loadState === 'loading'
              ? '正在加载学习记录…'
              : loadState === 'error'
                ? '暂未能加载生词记录，请点击上方“重试加载”。'
                : '暂无匹配的生词记录。在英文网页划词后按快捷键（默认 Alt+Q）即可结合文章上下文学习并自动收录。'}
          </div>
        ) : (
          filteredWords.map((word) => (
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
        (filteredSentences.length === 0 ? (
          <div className="study-card study-muted">
            {loadState === 'loading'
              ? '正在加载学习记录…'
              : loadState === 'error'
                ? '暂未能加载长难句记录，请点击上方“重试加载”。'
                : '暂无匹配的长难句记录。在英文网页选中长难句后按快捷键（默认 Alt+Q）即可拆解并自动收录。'}
          </div>
        ) : (
          filteredSentences.map((s) => {
            const noteKey = `sent:${s.id}`;
            const isMastered = s.masteryLevel >= MASTERY_MAX;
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

      {subView === 'articles' &&
        (articleGroups.length === 0 ? (
          <div className="study-card study-muted">
            {loadState === 'loading'
              ? '正在加载学习记录…'
              : loadState === 'error'
                ? '暂未能加载按文章归档记录，请点击上方“重试加载”。'
                : '暂无按文章归档的学习记录。'}
          </div>
        ) : (
          articleGroups.map((group) => (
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
            </article>
          ))
        ))}
    </div>
  );
}
