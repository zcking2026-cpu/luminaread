import type { AnyExportBundle, ExportBundleV2, ExportBundleV3 } from '../types/learning';
import type { ExportBundle, SentenceEntry, WordEntry } from '../types/models';
import { validateExportBundleJson } from '../validation/runtime-schemas';
import { sanitizeHttpUrl } from '../validation/url-security';
import { MASTERY_LABELS } from './mastery';

export type { AnyExportBundle, ExportBundle, ExportBundleV2, ExportBundleV3 };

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

export function exportToJson(bundle: AnyExportBundle): string {
  return JSON.stringify(bundle, null, 2);
}

export function parseImportJson(raw: string): AnyExportBundle {
  const res = validateExportBundleJson(raw);
  if (!res.ok) {
    throw new Error(res.error);
  }
  return res.value.bundle;
}
