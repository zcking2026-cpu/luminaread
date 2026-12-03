const CLAUSE_PUNCTUATION = /[,;:?!.\u3002\uff0c\uff1b\uff1a\uff1f\uff01]/;

export function classifySelection(text: string): 'word' | 'sentence' {
  const cleaned = text.trim().replace(/\s+/g, ' ');
  if (!cleaned) return 'word';
  if (cleaned.length > 40 || CLAUSE_PUNCTUATION.test(cleaned)) {
    return 'sentence';
  }
  const tokens = cleaned.split(' ').filter(Boolean);
  return tokens.length <= 3 ? 'word' : 'sentence';
}

export function normalizeLemma(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, '')
    .replace(/\s+/g, ' ');
}

export function isEnglishText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 12) return false;
  const latinMatches = trimmed.match(/[A-Za-z]/g) ?? [];
  if (latinMatches.length < 12) return false;
  const cjkMatches = trimmed.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? [];
  const letterTotal = latinMatches.length + cjkMatches.length;
  if (letterTotal === 0) return false;
  return latinMatches.length / letterTotal >= 0.45;
}

const PURE_URL_OR_PATH_REGEX =
  /^(?:https?:\/\/\S+|\/[\w./:-]+|\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?|[\d:./\-+,\s]+)$/i;

export function isTranslatableProseText(
  text: string,
  options?: { minChars?: number; minLatin?: number },
): boolean {
  const trimmed = text.trim();
  const minChars = options?.minChars ?? 8;
  const minLatin = options?.minLatin ?? 6;
  if (trimmed.length < minChars) return false;
  if (PURE_URL_OR_PATH_REGEX.test(trimmed)) return false;

  const latinMatches = trimmed.match(/[A-Za-z]/g) ?? [];
  if (latinMatches.length < minLatin) return false;

  const cjkMatches = trimmed.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? [];
  const letterTotal = latinMatches.length + cjkMatches.length;
  if (letterTotal === 0) return false;
  if (latinMatches.length / letterTotal < 0.45) return false;

  if (latinMatches.length < 12) {
    const words = trimmed.match(/[A-Za-z]{2,}/g) ?? [];
    const hasTwoWords = words.length >= 2;
    const hasSubstantiveWordWithPunct =
      words.some((w) => w.length >= 6) && /[.!?:,;'"()-]/.test(trimmed);
    if (!hasTwoWords && !hasSubstantiveWordWithPunct) {
      return false;
    }
  }

  return true;
}

const SHORT_TWO_LETTER_TABLE_WORDS = new Set(['no', 'on', 'up', 'by', 'to', 'or', 'in']);

export function isTranslatableTableCellText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (PURE_URL_OR_PATH_REGEX.test(trimmed)) return false;

  const latinMatches = trimmed.match(/[A-Za-z]/g) ?? [];
  if (latinMatches.length === 0) return false;

  const cjkMatches = trimmed.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? [];
  const letterTotal = latinMatches.length + cjkMatches.length;
  if (letterTotal === 0 || latinMatches.length / letterTotal < 0.5) return false;

  const hasWhitespace = /\s/.test(trimmed);

  // Full multi-word prose inside a table cell (may legitimately cite code, flags, or versions inline)
  if (
    hasWhitespace &&
    !/^--[A-Za-z]/.test(trimmed) &&
    isTranslatableProseText(trimmed, { minChars: 8, minLatin: 6 })
  ) {
    return true;
  }

  // Reject single-token or short code literals, CLI flags, dotted identifiers/versions, camelCase, and digit-glued units
  if (/[`{}[\]<>\\_=|@$%^&*+]/.test(trimmed)) return false;
  if (/^[-./]/.test(trimmed)) return false;
  if (/[A-Za-z0-9]\.[A-Za-z0-9]/.test(trimmed)) return false;
  if (/[a-z][A-Z]/.test(trimmed)) return false;
  if (/[A-Za-z]\d|\d[A-Za-z]/.test(trimmed)) return false;

  const words = trimmed.match(/[A-Za-z]+(?:[-'][A-Za-z]+)*/g) ?? [];
  if (words.length === 0) return false;

  if (words.length === 1) {
    const word = words[0];
    // Skip short all-caps technical acronyms (ID, IP, OK, API, SSH, TCP, HTTP, JSON, URL, N/A, etc.)
    if (/^[A-Z-]+$/.test(word) && word.length <= 5) return false;
    if (word.length >= 3) return true;
    return !/^[A-Z]+$/.test(word) && SHORT_TWO_LETTER_TABLE_WORDS.has(word.toLowerCase());
  }

  return latinMatches.length >= 3;
}

export function truncateContextAround(
  paragraph: string,
  target: string,
  maxChars: number = 700,
): string {
  const normalized = paragraph.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) {
    return normalized;
  }

  const targetTrimmed = target.trim();
  const idx = targetTrimmed
    ? normalized.toLowerCase().indexOf(targetTrimmed.toLowerCase())
    : -1;

  if (idx < 0) {
    return normalized.slice(0, maxChars).trimEnd() + '…';
  }

  const targetEnd = idx + targetTrimmed.length;
  const remaining = Math.max(0, maxChars - targetTrimmed.length);
  const half = Math.floor(remaining / 2);

  let start = Math.max(0, idx - half);
  let end = Math.min(normalized.length, targetEnd + half);

  // Rebalance if one side hit boundary
  if (start === 0) {
    end = Math.min(normalized.length, maxChars);
  } else if (end === normalized.length) {
    start = Math.max(0, normalized.length - maxChars);
  }

  const prefix = start > 0 ? '…' : '';
  const suffix = end < normalized.length ? '…' : '';
  return `${prefix}${normalized.slice(start, end).trim()}${suffix}`;
}
