import type { SentenceEntry, WordEntry } from '../types/models';
import { MASTERY_LABELS } from './mastery';
import { getDb } from '../../storage/db';

export interface ExportBundle {
  version: 1;
  exportedAt: number;
  words: WordEntry[];
  sentences: SentenceEntry[];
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
      lines.push(`### ${word.displayWord}${word.muted ? '（已静音）' : ''}`, '');
      for (const [idx, sense] of word.senses.entries()) {
        const label = MASTERY_LABELS[sense.masteryLevel] ?? '初遇';
        lines.push(
          `#### 义项 ${idx + 1}：${sense.contextMeaning} ${sense.partOfSpeech ? `(${sense.partOfSpeech})` : ''} · ${label}`,
        );
        if (sense.phonetic) lines.push(`- **音标**：${sense.phonetic}`);
        if (sense.nuanceNote) lines.push(`- **语境辨析**：${sense.nuanceNote}`);
        if (sense.otherSenses.length > 0) {
          lines.push(`- **常见其他义项**：${sense.otherSenses.join('；')}`);
        }
        lines.push(`- **原句**：${sense.originalSentence}`);
        lines.push(`- **来源**：[${sense.sourceTitle || sense.sourceUrl}](${sense.sourceUrl})`);
        if (sense.userNote) lines.push(`- **个人备注**：${sense.userNote}`);
        if (sense.followUpHistory.length > 0) {
          lines.push('- **追问笔记**：');
          for (const msg of sense.followUpHistory) {
            lines.push(`  - ${msg.role === 'user' ? '问' : '答'}：${msg.content}`);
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
      lines.push(`### ${idx + 1}. ${s.sentence}`, '');
      lines.push(`- **参考译文**：${s.translation}`);
      lines.push(`- **掌握度**：${label}`);
      lines.push(`- **来源**：[${s.sourceTitle || s.sourceUrl}](${s.sourceUrl})`);
      if (s.dissection.coreTrunk) {
        lines.push(`- **核心主干**：${s.dissection.coreTrunk}`);
      }
      if (s.dissection.clauses.length > 0) {
        lines.push('- **结构拆解**：');
        for (const c of s.dissection.clauses) {
          lines.push(`  - **${c.role}**（\`${c.text}\`）：${c.explanation}`);
        }
      }
      if (s.dissection.grammarPoints.length > 0) {
        lines.push(`- **语法要点**：${s.dissection.grammarPoints.join('；')}`);
      }
      if (s.extensions.patterns.length > 0) {
        lines.push('- **可迁移句型**：');
        for (const p of s.extensions.patterns) {
          lines.push(`  - \`${p.template}\` — ${p.explanation}`);
        }
      }
      if (s.extensions.examples.length > 0) {
        lines.push('- **拓展例句**：');
        for (const ex of s.extensions.examples) {
          lines.push(`  - ${ex.en}（${ex.zh}）`);
        }
      }
      if (s.userNote) lines.push(`- **个人备注**：${s.userNote}`);
      lines.push('');
    }
  }

  return lines.join('\n');
}

export function exportToJson(bundle: ExportBundle): string {
  return JSON.stringify(bundle, null, 2);
}

export function parseImportJson(raw: string): ExportBundle {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('导入失败：文件不是有效的 JSON 格式。');
  }

  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !Array.isArray((parsed as Partial<ExportBundle>).words) ||
    !Array.isArray((parsed as Partial<ExportBundle>).sentences)
  ) {
    throw new Error('导入失败：JSON 备份格式不正确，缺少 words 或 sentences 数组。');
  }

  const candidate = parsed as ExportBundle;
  return {
    version: 1,
    exportedAt: typeof candidate.exportedAt === 'number' ? candidate.exportedAt : Date.now(),
    words: candidate.words,
    sentences: candidate.sentences,
  };
}

export async function importBundle(
  bundle: ExportBundle,
): Promise<{ wordsImported: number; sentencesImported: number }> {
  const db = await getDb();
  let wordsImported = 0;
  let sentencesImported = 0;

  for (const word of bundle.words) {
    if (!word?.id || !word?.lemma || !Array.isArray(word.senses)) continue;
    const existing = await db.getFromIndex('words', 'by-lemma', word.lemma);
    if (existing) {
      const existingKeys = new Set(
        existing.senses.map((s) => `${s.sourceUrl}::${s.originalSentence.trim()}`),
      );
      const mergedSenses = [...existing.senses];
      for (const s of word.senses) {
        const key = `${s.sourceUrl}::${s.originalSentence.trim()}`;
        if (!existingKeys.has(key)) {
          mergedSenses.push(s);
          existingKeys.add(key);
        }
      }
      existing.senses = mergedSenses;
      existing.inflections = Array.from(new Set([...existing.inflections, ...(word.inflections ?? [])]));
      existing.updatedAt = Math.max(existing.updatedAt, word.updatedAt ?? Date.now());
      await db.put('words', existing);
    } else {
      await db.put('words', word);
    }
    wordsImported += 1;
  }

  for (const sentence of bundle.sentences) {
    if (!sentence?.id || !sentence?.sentence) continue;
    await db.put('sentences', sentence);
    sentencesImported += 1;
  }

  return { wordsImported, sentencesImported };
}
