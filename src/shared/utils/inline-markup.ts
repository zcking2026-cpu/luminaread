export type InlineToken =
  | { type: 'text'; value: string }
  | { type: 'bold'; value: string; highlight?: boolean }
  | { type: 'highlight'; value: string; bold?: boolean };

export interface InlineMarkupOptions {
  enableHighlights?: boolean;
  streaming?: boolean;
}

const HL_OPEN = '[[hl]]';
const HL_CLOSE = '[[/hl]]';
const ESC_HL_OPEN = '\\[[hl]]';
const ESC_HL_CLOSE = '\\[[/hl]]';
const DBL_ESC_HL_OPEN = '\\\\[[hl]]';
const DBL_ESC_HL_CLOSE = '\\\\[[/hl]]';
const MAX_HIGHLIGHT_SPAN_CHARS = 120;

const STREAMING_PARTIAL_SEQUENCES = [
  DBL_ESC_HL_OPEN,
  DBL_ESC_HL_CLOSE,
  ESC_HL_OPEN,
  ESC_HL_CLOSE,
  HL_OPEN,
  HL_CLOSE,
] as const;

function isStrictStreamingTagPrefix(tail: string): boolean {
  if (!tail) return false;
  for (const seq of STREAMING_PARTIAL_SEQUENCES) {
    if (tail.length < seq.length && seq.startsWith(tail)) {
      return true;
    }
  }
  return false;
}

function collectClosingHighlightPositions(line: string): number[] {
  const positions: number[] = [];
  let j = 0;
  while (j < line.length) {
    if (line[j] === '`') {
      const closeTick = line.indexOf('`', j + 1);
      if (closeTick > j) {
        j = closeTick + 1;
        continue;
      }
    }
    if (line.startsWith(DBL_ESC_HL_OPEN, j)) {
      j += DBL_ESC_HL_OPEN.length;
      continue;
    }
    if (line.startsWith(DBL_ESC_HL_CLOSE, j)) {
      j += DBL_ESC_HL_CLOSE.length;
      continue;
    }
    if (line.startsWith(ESC_HL_OPEN, j)) {
      j += ESC_HL_OPEN.length;
      continue;
    }
    if (line.startsWith(ESC_HL_CLOSE, j)) {
      j += ESC_HL_CLOSE.length;
      continue;
    }
    if (line.startsWith(HL_CLOSE, j)) {
      positions.push(j);
      j += HL_CLOSE.length;
      continue;
    }
    j += 1;
  }
  return positions;
}

function collectBoldMarkerPositions(line: string): number[] {
  const positions: number[] = [];
  let j = 0;
  while (j < line.length) {
    if (line[j] === '`') {
      const closeTick = line.indexOf('`', j + 1);
      if (closeTick > j) {
        j = closeTick + 1;
        continue;
      }
    }
    if (line.startsWith('**', j)) {
      positions.push(j);
    }
    j += 1;
  }
  return positions;
}

function pushMergedToken(
  tokens: InlineToken[],
  value: string,
  inHighlight: boolean,
  inBold: boolean,
): void {
  if (!value) return;
  const next: InlineToken = inHighlight
    ? inBold
      ? { type: 'highlight', value, bold: true }
      : { type: 'highlight', value }
    : inBold
      ? { type: 'bold', value }
      : { type: 'text', value };

  const prev = tokens[tokens.length - 1];
  if (prev && prev.type === next.type) {
    if (prev.type === 'text' && next.type === 'text') {
      prev.value += next.value;
      return;
    }
    if (
      prev.type === 'bold' &&
      next.type === 'bold' &&
      Boolean(prev.highlight) === Boolean(next.highlight)
    ) {
      prev.value += next.value;
      return;
    }
    if (
      prev.type === 'highlight' &&
      next.type === 'highlight' &&
      Boolean(prev.bold) === Boolean(next.bold)
    ) {
      prev.value += next.value;
      return;
    }
  }
  tokens.push(next);
}

/**
 * Pure linear inline markup tokenizer supporting:
 * - Opaque single-line backtick inline code spans (`...`)
 * - Reversible highlight tag escapes (\[[hl]], \[[/hl]], \\[[hl]], \\[[/hl]])
 * - Unambiguous key-point highlight delimiters ([[hl]]...[[/hl]])
 * - Single-line **bold** spans (including 1-level nesting with [[hl]])
 * - Legacy mode (enableHighlights: false) preserving literal [[hl]] / \[[hl]] verbatim
 */
export function parseSafeInlineMarkup(
  text: string,
  options?: InlineMarkupOptions,
): InlineToken[] {
  if (!text) return [];

  const enableHighlights = options?.enableHighlights ?? true;
  const streaming = options?.streaming ?? false;
  const tokens: InlineToken[] = [];
  const lines = text.split('\n');

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    if (lineIdx > 0) {
      pushMergedToken(tokens, '\n', false, false);
    }

    const line = lines[lineIdx];
    const isLastLine = lineIdx === lines.length - 1;
    const closePositions = enableHighlights ? collectClosingHighlightPositions(line) : [];
    let closeCursor = 0;
    const boldPositions = collectBoldMarkerPositions(line);
    let boldCursor = 0;
    let inHighlight = false;
    let highlightCloseIndex = -1;
    let inBold = false;
    let i = 0;

    while (i < line.length) {
      // 1. Opaque single-line backtick code span
      if (line[i] === '`') {
        const closeTick = line.indexOf('`', i + 1);
        if (closeTick > i) {
          pushMergedToken(tokens, line.slice(i, closeTick + 1), inHighlight, inBold);
          i = closeTick + 1;
          continue;
        }
      }

      // 2. Highlight escapes, partial streaming tails, and [[hl]] / [[/hl]] delimiters
      if (enableHighlights) {
        if (line.startsWith(DBL_ESC_HL_OPEN, i)) {
          pushMergedToken(tokens, ESC_HL_OPEN, inHighlight, inBold);
          i += DBL_ESC_HL_OPEN.length;
          continue;
        }
        if (line.startsWith(DBL_ESC_HL_CLOSE, i)) {
          pushMergedToken(tokens, ESC_HL_CLOSE, inHighlight, inBold);
          i += DBL_ESC_HL_CLOSE.length;
          continue;
        }
        if (line.startsWith(ESC_HL_OPEN, i)) {
          pushMergedToken(tokens, HL_OPEN, inHighlight, inBold);
          i += ESC_HL_OPEN.length;
          continue;
        }
        if (line.startsWith(ESC_HL_CLOSE, i)) {
          pushMergedToken(tokens, HL_CLOSE, inHighlight, inBold);
          i += ESC_HL_CLOSE.length;
          continue;
        }

        if (streaming && isLastLine && isStrictStreamingTagPrefix(line.slice(i))) {
          break;
        }

        if (line.startsWith(HL_OPEN, i)) {
          if (inHighlight) {
            i += HL_OPEN.length;
            continue;
          }
          while (
            closeCursor < closePositions.length &&
            closePositions[closeCursor] < i + HL_OPEN.length
          ) {
            closeCursor += 1;
          }
          const closeIdx =
            closeCursor < closePositions.length ? closePositions[closeCursor] : -1;
          if (
            closeIdx > i + HL_OPEN.length &&
            closeIdx - (i + HL_OPEN.length) <= MAX_HIGHLIGHT_SPAN_CHARS
          ) {
            inHighlight = true;
            highlightCloseIndex = closeIdx;
            i += HL_OPEN.length;
            continue;
          }
          if (closeIdx < 0 && streaming && isLastLine) {
            inHighlight = true;
            highlightCloseIndex = line.length;
            i += HL_OPEN.length;
            continue;
          }
          // Orphaned unclosed or oversized [[hl]] marker: strip delimiter cleanly without losing prose
          i += HL_OPEN.length;
          continue;
        }

        if (line.startsWith(HL_CLOSE, i)) {
          if (inHighlight) {
            inHighlight = false;
            highlightCloseIndex = -1;
          }
          i += HL_CLOSE.length;
          continue;
        }
      }

      // 3. Single-line **bold** delimiters
      if (line.startsWith('**', i)) {
        if (inBold) {
          inBold = false;
          i += 2;
          continue;
        }
        const boldLimit = inHighlight && highlightCloseIndex >= 0 ? highlightCloseIndex : line.length;
        while (boldCursor < boldPositions.length && boldPositions[boldCursor] <= i + 2) {
          boldCursor += 1;
        }
        const closeBold = boldCursor < boldPositions.length ? boldPositions[boldCursor] : -1;
        if (closeBold > i + 2 && closeBold < boldLimit) {
          inBold = true;
          i += 2;
          continue;
        }
        pushMergedToken(tokens, '**', inHighlight, false);
        i += 2;
        continue;
      }

      // 4. Plain character
      pushMergedToken(tokens, line[i], inHighlight, inBold);
      i += 1;
    }
  }

  return tokens;
}

export function stripSafeInlineMarkup(
  text: string,
  options?: Pick<InlineMarkupOptions, 'enableHighlights'>,
): string {
  return parseSafeInlineMarkup(text, {
    enableHighlights: options?.enableHighlights ?? true,
    streaming: false,
  })
    .map((t) => t.value)
    .join('');
}
