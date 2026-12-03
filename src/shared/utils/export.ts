import type { ImportNotebookResult } from '../types/messages';
import type { SentenceEntry, WordEntry } from '../types/models';
import {
  validateExportBundleJson,
  validateExportBundleObject,
} from '../validation/runtime-schemas';
import { sanitizeHttpUrl } from '../validation/url-security';
import { MASTERY_LABELS } from './mastery';
import { normalizeLemma } from './text';
import { getDb } from '../../storage/db';

export interface ExportBundle {
  version: 1;
  exportedAt: number;
  words: WordEntry[];
  sentences: SentenceEntry[];
}

function makeImportId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function mergeNormalizedInflections(
  existing: string[],
  incoming: string[],
  lemma: string,
): string[] {
  const set = new Set<string>();
  for (const item of [...existing, ...incoming, lemma]) {
    const norm = normalizeLemma(item);
    if (norm) set.add(norm);
  }
  return Array.from(set);
}

function encodeMarkdownLinkDestination(url: string): string {
  return url
    .replace(/[\s()<>\\`"'[\]]/g, (ch) => {
      if (ch === '(') return '%28';
      if (ch === ')') return '%29';
      if (ch === "'") return '%27';
      return encodeURIComponent(ch);
    })
    .replace(/&/g, '&amp;');
}

export function escapeMarkdownText(text: string): string {
  return text
    .replace(/\r\n?|\n/g, ' ')
    .replace(/[\\[\]()!<>`*_]/g, (ch) => `\\${ch}`);
}

export function formatMarkdownSafeLink(url: string, label: string): string {
  const safeUrl = sanitizeHttpUrl(url);
  const effectiveLabel = label.trim() ? label : safeUrl ?? '未知来源';
  const safeLabel = escapeMarkdownText(effectiveLabel);
  if (!safeUrl) {
    return safeLabel;
  }
  const safeDest = encodeMarkdownLinkDestination(safeUrl);
  return `[${safeLabel}](${safeDest})`;
}

function formatMarkdownInlineCode(text: string): string {
  const singleLine = text.replace(/\r\n?|\n/g, ' ');
  const backtickRuns = singleLine.match(/`+/g);
  const maxRun = backtickRuns ? Math.max(...backtickRuns.map((r) => r.length)) : 0;
  const fence = '`'.repeat(maxRun + 1);
  const needsPadding =
    singleLine.startsWith('`') ||
    singleLine.endsWith('`') ||
    (singleLine.startsWith(' ') && singleLine.endsWith(' ') && singleLine.trim().length > 0);
  return needsPadding ? `${fence} ${singleLine} ${fence}` : `${fence}${singleLine}${fence}`;
}

export function exportToMarkdown(words: WordEntry[], sentences: SentenceEntry[]): string {
  const lines: string[] = [
    '# LuminaRead 英语学习记录',
    '',
    `> 导出时间：${new Date().toLocaleString('zh-CN')} · 生词 ${words.length} 个 · 长难句 ${sentences.length} 句`,
    '',
  ];

  lines.push('## 生词本', '');
  if (words.length === 0) {
    lines.push('（暂无生词记录）', '');
  } else {
    for (const word of words) {
      lines.push(`### ${escapeMarkdownText(word.displayWord)}${word.muted ? '（已静音）' : ''}`, '');
      for (const [idx, sense] of word.senses.entries()) {
        const label = MASTERY_LABELS[sense.masteryLevel] ?? '初遇';
        lines.push(
          `#### 义项 ${idx + 1}：${escapeMarkdownText(sense.contextMeaning)} ${sense.partOfSpeech ? `(${escapeMarkdownText(sense.partOfSpeech)})` : ''} · ${label}`,
        );
        if (sense.phonetic) lines.push(`- **音标**：${escapeMarkdownText(sense.phonetic)}`);
        if (sense.nuanceNote) lines.push(`- **语境辨析**：${escapeMarkdownText(sense.nuanceNote)}`);
        if (sense.otherSenses.length > 0) {
          lines.push(
            `- **常见其他义项**：${sense.otherSenses.map(escapeMarkdownText).join('；')}`,
          );
        }
        lines.push(`- **原句**：${escapeMarkdownText(sense.originalSentence)}`);
        lines.push(`- **来源**：${formatMarkdownSafeLink(sense.sourceUrl, sense.sourceTitle)}`);
        if (sense.userNote) lines.push(`- **个人备注**：${escapeMarkdownText(sense.userNote)}`);
        if (sense.followUpHistory.length > 0) {
          lines.push('- **追问笔记**：');
          for (const msg of sense.followUpHistory) {
            lines.push(
              `  - ${msg.role === 'user' ? '问' : '答'}：${escapeMarkdownText(msg.content)}`,
            );
          }
        }
        lines.push('');
      }
    }
  }

  lines.push('## 长难句本', '');
  if (sentences.length === 0) {
    lines.push('（暂无长难句记录）', '');
  } else {
    for (const [idx, s] of sentences.entries()) {
      const label = MASTERY_LABELS[s.masteryLevel] ?? '初遇';
      lines.push(`### ${idx + 1}. ${escapeMarkdownText(s.sentence)}`, '');
      lines.push(`- **参考译文**：${escapeMarkdownText(s.translation)}`);
      lines.push(`- **掌握度**：${label}`);
      lines.push(`- **来源**：${formatMarkdownSafeLink(s.sourceUrl, s.sourceTitle)}`);
      if (s.dissection.coreTrunk) {
        lines.push(`- **核心主干**：${escapeMarkdownText(s.dissection.coreTrunk)}`);
      }
      if (s.dissection.clauses.length > 0) {
        lines.push('- **结构拆解**：');
        for (const c of s.dissection.clauses) {
          lines.push(
            `  - **${escapeMarkdownText(c.role)}**（${formatMarkdownInlineCode(c.text)}）：${escapeMarkdownText(c.explanation)}`,
          );
        }
      }
      if (s.dissection.grammarPoints.length > 0) {
        lines.push(
          `- **语法要点**：${s.dissection.grammarPoints.map(escapeMarkdownText).join('；')}`,
        );
      }
      if (s.extensions.patterns.length > 0) {
        lines.push('- **可迁移句型**：');
        for (const p of s.extensions.patterns) {
          lines.push(
            `  - ${formatMarkdownInlineCode(p.template)} — ${escapeMarkdownText(p.explanation)}`,
          );
        }
      }
      if (s.extensions.examples.length > 0) {
        lines.push('- **拓展例句**：');
        for (const ex of s.extensions.examples) {
          lines.push(`  - ${escapeMarkdownText(ex.en)}（${escapeMarkdownText(ex.zh)}）`);
        }
      }
      if (s.userNote) lines.push(`- **个人备注**：${escapeMarkdownText(s.userNote)}`);
      lines.push('');
    }
  }

  return lines.join('\n');
}

export function exportToJson(bundle: ExportBundle): string {
  return JSON.stringify(bundle, null, 2);
}

export function parseImportJson(raw: string): ExportBundle {
  const res = validateExportBundleJson(raw);
  if (!res.ok) {
    throw new Error(res.error);
  }
  return res.value.bundle;
}

async function importValidatedBundleAtomic(
  bundle: ExportBundle,
  sanitizedUrlsCount: number,
): Promise<ImportNotebookResult> {
  const db = await getDb();
  const tx = db.transaction(['words', 'sentences'], 'readwrite');
  const wordStore = tx.objectStore('words');
  const wordLemmaIndex = wordStore.index('by-lemma');
  const sentenceStore = tx.objectStore('sentences');

  let wordsAdded = 0;
  let wordsMerged = 0;
  let sentencesAdded = 0;

  try {
    for (const word of bundle.words) {
      const normalizedLemma = normalizeLemma(word.lemma);
      if (!normalizedLemma) continue;

      const sanitizedSenses = word.senses.map((s) => ({
        ...s,
        sourceUrl: sanitizeHttpUrl(s.sourceUrl) ?? '',
      }));
      const normalizedInflections = mergeNormalizedInflections(
        [],
        word.inflections,
        normalizedLemma,
      );

      const existing = await wordLemmaIndex.get(normalizedLemma);
      if (existing) {
        const existingKeys = new Set(
          existing.senses.map((s) => `${s.sourceUrl}::${s.originalSentence.trim()}`),
        );
        const usedSenseIds = new Set(existing.senses.map((s) => s.senseId));
        const mergedSenses = [...existing.senses];
        for (const s of sanitizedSenses) {
          const key = `${s.sourceUrl}::${s.originalSentence.trim()}`;
          if (!existingKeys.has(key)) {
            let uniqueSenseId = s.senseId;
            while (usedSenseIds.has(uniqueSenseId)) {
              uniqueSenseId = makeImportId('sense');
            }
            usedSenseIds.add(uniqueSenseId);
            mergedSenses.push(uniqueSenseId === s.senseId ? s : { ...s, senseId: uniqueSenseId });
            existingKeys.add(key);
          }
        }
        const mergedWord: WordEntry = {
          ...existing,
          senses: mergedSenses,
          inflections: mergeNormalizedInflections(
            existing.inflections,
            normalizedInflections,
            normalizedLemma,
          ),
          updatedAt: Math.max(existing.updatedAt, word.updatedAt),
        };
        await wordStore.put(mergedWord);
        wordsMerged += 1;
      } else {
        const conflictingById = await wordStore.get(word.id);
        const targetId = conflictingById ? makeImportId('word') : word.id;
        const usedSenseIds = new Set<string>();
        const uniqueSenses = sanitizedSenses.map((s) => {
          let uniqueSenseId = s.senseId;
          while (usedSenseIds.has(uniqueSenseId)) {
            uniqueSenseId = makeImportId('sense');
          }
          usedSenseIds.add(uniqueSenseId);
          return uniqueSenseId === s.senseId ? s : { ...s, senseId: uniqueSenseId };
        });
        const wordToPut: WordEntry = {
          ...word,
          id: targetId,
          lemma: normalizedLemma,
          inflections: normalizedInflections,
          senses: uniqueSenses,
        };
        await wordStore.put(wordToPut);
        wordsAdded += 1;
      }
    }

    const existingSentences = await sentenceStore.getAll();
    const existingSentenceKeys = new Set(
      existingSentences.map((s) => `${s.sourceUrl}::${s.sentence.trim()}`),
    );
    const existingSentenceIds = new Set(existingSentences.map((s) => s.id));

    for (const sentence of bundle.sentences) {
      const safeSourceUrl = sanitizeHttpUrl(sentence.sourceUrl) ?? '';
      const trimmedSentence = sentence.sentence.trim();
      const dedupeKey = `${safeSourceUrl}::${trimmedSentence}`;
      if (existingSentenceKeys.has(dedupeKey)) {
        continue;
      }
      const targetId = existingSentenceIds.has(sentence.id)
        ? makeImportId('sent')
        : sentence.id;
      const sentenceToPut: SentenceEntry = {
        ...sentence,
        id: targetId,
        sentence: trimmedSentence,
        sourceUrl: safeSourceUrl,
      };
      await sentenceStore.put(sentenceToPut);
      existingSentenceKeys.add(dedupeKey);
      existingSentenceIds.add(targetId);
      sentencesAdded += 1;
    }

    await tx.done;
  } catch (err) {
    try {
      tx.abort();
    } catch {
      // Transaction may already be aborted or finished
    }
    await tx.done.catch(() => {});
    throw err;
  }

  return {
    wordsAdded,
    wordsMerged,
    sentencesAdded,
    sanitizedUrlsCount,
  };
}

export async function importBundleFromJson(rawJson: string): Promise<ImportNotebookResult> {
  const res = validateExportBundleJson(rawJson);
  if (!res.ok) {
    throw new Error(res.error);
  }
  return importValidatedBundleAtomic(res.value.bundle, res.value.sanitizedUrlsCount);
}

export async function importBundle(
  bundle: ExportBundle,
): Promise<{ wordsImported: number; sentencesImported: number }> {
  const res = validateExportBundleObject(bundle);
  if (!res.ok) {
    throw new Error(res.error);
  }
  const result = await importValidatedBundleAtomic(
    res.value.bundle,
    res.value.sanitizedUrlsCount,
  );
  return {
    wordsImported: result.wordsAdded + result.wordsMerged,
    sentencesImported: result.sentencesAdded,
  };
}
