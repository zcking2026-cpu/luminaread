import type { SelectionKind } from '../types/messages';

const CLAUSE_PUNCTUATION = /[,;:?!.\u3002\uff0c\uff1b\uff1a\uff1f\uff01]/;
const SENTENCE_END_SEGMENT = /[.!?。！？]+(?:\s+|$)/g;
const VERSION_TOKEN_REGEX = /\bv?\d+(?:\.\d+)+\b/g;
const DOTTED_TECH_TOKEN_REGEX =
  /(?:^|(?<=\s))(?:[A-Za-z][A-Za-z0-9_-]*\.(?:js|ts|jsx|tsx|mjs|cjs|net|io|ai|py|rs|go|rb|php|css|html|json|yaml|yml|toml|sql|sh)|\.NET)(?=$|[\s/-])/gi;
const ALL_CAPS_TECH_TOKEN_REGEX = /^[A-Z]{2,}[0-9A-Za-z/+.-]*$/;
const TECH_SYMBOL_TOKEN_REGEX = /^(?:[A-Za-z][A-Za-z0-9]*(?:[+#]+|\/[A-Za-z0-9]+))$/;
const DOTTED_FRAMEWORK_SINGLE_REGEX =
  /^(?:[A-Za-z][A-Za-z0-9_-]*\.(?:js|ts|jsx|tsx|mjs|cjs|net|io|ai|py|rs|go)|\.NET)$/i;
const VERSIONED_TECH_PHRASE_REGEX =
  /^(?:[A-Z][A-Za-z0-9/+-]*)\s+v?\d+(?:\.\d+)*$/;
const TITLE_CASE_CONNECTORS = new Set([
  'of',
  'in',
  'for',
  'and',
  'to',
  'on',
  'by',
  'the',
  'with',
  'a',
  'an',
  'via',
  'from',
]);

const SINGLE_TOKEN_TECH_CONCEPTS = new Set([
  'idempotency',
  'quantization',
  'sharding',
  'fine-tuning',
  'micro-frontend',
  'microfrontend',
  'tokenization',
  'backpropagation',
  'polymorphism',
  'memoization',
  'virtualization',
  'containerization',
  'cryptography',
  'steganography',
  'serialization',
  'deserialization',
  'compaction',
  'consensus',
  'embedding',
  'embeddings',
]);

const MULTI_WORD_TECH_KEYWORDS = new Set([
  'theorem',
  'algorithm',
  'protocol',
  'architecture',
  'injection',
  'overflow',
  'escalation',
  'descent',
  'attention',
  'consensus',
  'isolation',
  'serialization',
  'compaction',
  'sharding',
  'embedding',
  'embeddings',
  'quantization',
  'fine-tuning',
  'idempotency',
  'cryptography',
  'handshake',
  'middleware',
  'scheduler',
  'compiler',
  'interpreter',
  'runtime',
  'sandbox',
  'hypervisor',
  'mutex',
  'semaphore',
  'coroutine',
  'tokenizer',
  'transformer',
  'backpropagation',
  'regularization',
  'overfitting',
  'hallucination',
  'distillation',
]);

const MULTI_WORD_TECH_PHRASES = [
  'zero trust',
  'micro-frontend',
  'micro frontend',
  'shadow dom',
  'service worker',
  'event loop',
  'memory leak',
  'race condition',
  'side channel',
  'side-channel',
  'rate limiting',
  'rate limit',
  'circuit breaker',
  'load balancing',
  'load balancer',
  'reverse proxy',
  'dependency injection',
  'garbage collection',
  'gradient descent',
  'neural network',
  'language model',
  'context window',
  'supply chain',
  'fault tolerance',
  'access control',
  'public key',
  'private key',
  'key exchange',
  'man-in-the-middle',
  'cross-site',
  'buffer overflow',
  'privilege escalation',
  'cache invalidation',
  'eventual consistency',
  'vector database',
  'knowledge graph',
  'prompt injection',
  'chain of thought',
  'chain-of-thought',
  'retrieval augmented',
  'few-shot',
  'zero-shot',
  'b+ tree',
  'b-tree',
  'red-black tree',
  'hash table',
  'bloom filter',
  'merkle tree',
  'state machine',
  'virtual machine',
  'content security policy',
  'same-origin policy',
];

const VERSIONED_KNOWN_PREFIXES = new Set([
  'oauth',
  'tls',
  'ssl',
  'http',
  'https',
  'ipv4',
  'ipv6',
  'ssh',
  'sql',
  'rfc',
  'iso',
  'ieee',
  'sha',
  'aes',
  'rsa',
  'gpt',
  'llama',
  'claude',
  'gemini',
  'python',
  'node',
  'react',
  'vue',
  'typescript',
  'ecmascript',
  'es',
  'webgl',
  'opengl',
  'usb',
  'pcie',
  'cve',
  'html',
  'css',
]);

function hasNonTechClausePunctuation(cleaned: string): boolean {
  const withoutTechDots = cleaned
    .replace(VERSION_TOKEN_REGEX, ' ')
    .replace(DOTTED_TECH_TOKEN_REGEX, ' ');
  return CLAUSE_PUNCTUATION.test(withoutTechDots);
}

function isMixedCaseTechToken(token: string): boolean {
  if (token.length < 2) return false;
  if (ALL_CAPS_TECH_TOKEN_REGEX.test(token)) return true;
  if (TECH_SYMBOL_TOKEN_REGEX.test(token)) return true;
  if (DOTTED_FRAMEWORK_SINGLE_REGEX.test(token)) return true;
  const upperCount = (token.match(/[A-Z]/g) ?? []).length;
  if (upperCount >= 2 && /[A-Za-z]/.test(token)) return true;
  if (/[a-z][A-Z]/.test(token) && /\d/.test(token)) return true;
  return false;
}

function isVersionedTechTerm(cleaned: string, tokens: string[]): boolean {
  if (tokens.length !== 2) return false;
  if (!VERSIONED_TECH_PHRASE_REGEX.test(cleaned)) return false;
  const [head, ver] = tokens;
  if (ALL_CAPS_TECH_TOKEN_REGEX.test(head) || isMixedCaseTechToken(head)) return true;
  if (VERSIONED_KNOWN_PREFIXES.has(head.toLowerCase())) return true;
  if (/\d+\.\d+/.test(ver)) return true;
  return false;
}

function isTitleCaseCompound(tokens: string[]): boolean {
  if (tokens.length < 2 || tokens.length > 4) return false;
  let capitalizedCount = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const isMiddle = i > 0 && i < tokens.length - 1;
    if (isMiddle && TITLE_CASE_CONNECTORS.has(token.toLowerCase())) {
      continue;
    }
    if (!/^[A-Z][A-Za-z0-9/+-]*$/.test(token)) {
      return false;
    }
    capitalizedCount += 1;
  }
  return capitalizedCount >= 2;
}

function isTechnicalConcept(cleaned: string, tokens: string[]): boolean {
  if (tokens.length < 1 || tokens.length > 4) return false;

  if (tokens.length === 1) {
    const token = tokens[0];
    if (isMixedCaseTechToken(token)) return true;
    return SINGLE_TOKEN_TECH_CONCEPTS.has(token.toLowerCase());
  }

  if (isVersionedTechTerm(cleaned, tokens)) return true;

  const lower = cleaned.toLowerCase();
  for (const phrase of MULTI_WORD_TECH_PHRASES) {
    if (lower.includes(phrase)) return true;
  }

  for (const token of tokens) {
    const lowerToken = token.toLowerCase();
    if (MULTI_WORD_TECH_KEYWORDS.has(lowerToken)) return true;
    if (
      ALL_CAPS_TECH_TOKEN_REGEX.test(token) ||
      TECH_SYMBOL_TOKEN_REGEX.test(token) ||
      DOTTED_FRAMEWORK_SINGLE_REGEX.test(token)
    ) {
      return true;
    }
  }

  if (isTitleCaseCompound(tokens)) return true;

  return false;
}

export function classifySelectionDetailed(text: string): SelectionKind {
  const raw = text.trim();
  if (!raw) return 'word';

  const nonEmptyLines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const cleaned = raw.replace(/\s+/g, ' ');
  const sentenceEndMatches = cleaned.match(SENTENCE_END_SEGMENT) ?? [];

  if (
    nonEmptyLines.length >= 2 ||
    cleaned.length > 220 ||
    (cleaned.length > 80 && sentenceEndMatches.length >= 2)
  ) {
    return 'paragraph';
  }

  const tokens = cleaned.split(' ').filter(Boolean);
  if (cleaned.length > 55 || hasNonTechClausePunctuation(cleaned) || tokens.length > 5) {
    return 'sentence';
  }

  if (isTechnicalConcept(cleaned, tokens)) {
    return 'concept';
  }

  if (tokens.length >= 2) {
    return 'phrase';
  }

  return 'word';
}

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
