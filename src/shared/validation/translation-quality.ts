import type {
  AcceptanceTier,
  ConfirmedTermExpectation,
  EvaluateSectionAcceptanceInput,
  QualityChecksSummary,
  QualityIssue,
  QualityIssueCode,
  SectionAcceptancePermissions,
  SectionAcceptanceResult,
  SectionAlignmentSource,
  TranslationFactAnchors,
  TranslationQualityStatus,
} from '../types/quality';
import { stripSafeInlineMarkup } from '../utils/inline-markup';

interface TextSpan {
  start: number;
  end: number;
}

interface ExtractedConditionalCue {
  cue: string;
  blocking: boolean;
}

const CONCISE_FALLBACK_ISSUE_CODES = new Set<QualityIssueCode>([
  'CODE_SPAN_MUTATED',
  'COMMAND_OR_FLAG_DROPPED',
  'URL_DROPPED',
  'IP_DROPPED',
  'PORT_DROPPED',
  'DATE_DROPPED',
  'VERSION_DROPPED',
  'NUMBER_DROPPED',
  'LIST_COUNT_MISMATCH',
  'NEGATION_DROPPED',
  'CONDITIONAL_DROPPED',
  'TERMINOLOGY_VIOLATION',
]);

const COMPLETENESS_BLOCKING_CODES = new Set<QualityIssueCode>([
  'EMPTY_TRANSLATION',
  'TRUNCATED_UNCLOSED',
  'UNTRANSLATED_ECHO',
]);

const STRUCTURE_BLOCKING_CODES = new Set<QualityIssueCode>([
  'LATE_DUPLICATE_CONFLICT',
  'UNVERIFIED_POSITIONAL_ALIGNMENT',
  'LIST_COUNT_MISMATCH',
]);

const FACTS_BLOCKING_CODES = new Set<QualityIssueCode>([
  'CODE_SPAN_MUTATED',
  'COMMAND_OR_FLAG_DROPPED',
  'URL_DROPPED',
  'IP_DROPPED',
  'PORT_DROPPED',
  'DATE_DROPPED',
  'VERSION_DROPPED',
  'NUMBER_DROPPED',
  'NEGATION_DROPPED',
  'CONDITIONAL_DROPPED',
  'TERMINOLOGY_VIOLATION',
]);

const MONTH_NAME_TO_NUMBER: Readonly<Record<string, number>> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

const NUMBER_TO_MONTH_NAMES: Readonly<Record<number, readonly string[]>> = {
  1: ['January', 'Jan'],
  2: ['February', 'Feb'],
  3: ['March', 'Mar'],
  4: ['April', 'Apr'],
  5: ['May'],
  6: ['June', 'Jun'],
  7: ['July', 'Jul'],
  8: ['August', 'Aug'],
  9: ['September', 'Sept', 'Sep'],
  10: ['October', 'Oct'],
  11: ['November', 'Nov'],
  12: ['December', 'Dec'],
};

const ENGLISH_SUFFIX_FRAGMENTS = new Set([
  'ed',
  'es',
  'er',
  'ly',
  'en',
  'al',
  'ic',
  'ty',
  'ry',
  'or',
  'ar',
  'th',
  'st',
  'nd',
  'rd',
  'ing',
  'tion',
  'ment',
  'ness',
  'able',
  'ible',
  'ful',
  'less',
  'ous',
  'ive',
  'ize',
  'ise',
  'est',
]);

const NON_ACRONYM_CAPS = new Set([
  'AM',
  'AN',
  'AS',
  'AT',
  'BE',
  'BY',
  'DO',
  'GO',
  'HE',
  'IF',
  'IN',
  'IS',
  'IT',
  'ME',
  'MY',
  'NO',
  'OF',
  'ON',
  'OR',
  'SO',
  'TO',
  'UP',
  'US',
  'WE',
  'ALL',
  'AND',
  'ANY',
  'ARE',
  'BUT',
  'CAN',
  'DID',
  'FOR',
  'GET',
  'HAD',
  'HAS',
  'HER',
  'HIM',
  'HIS',
  'HOW',
  'ITS',
  'LET',
  'MAY',
  'NEW',
  'NOT',
  'NOW',
  'OFF',
  'OLD',
  'ONE',
  'OUR',
  'OUT',
  'OWN',
  'PUT',
  'RUN',
  'SAY',
  'SEE',
  'SET',
  'SHE',
  'THE',
  'TOO',
  'TOP',
  'TRY',
  'TWO',
  'USE',
  'WAR',
  'WAS',
  'WAY',
  'WHO',
  'WHY',
  'YOU',
  'ALSO',
  'BACK',
  'BEEN',
  'BOTH',
  'CALL',
  'CAME',
  'COME',
  'DOES',
  'DONE',
  'DOWN',
  'EACH',
  'ELSE',
  'EVEN',
  'EVER',
  'FACT',
  'FAIL',
  'FIND',
  'FROM',
  'GAVE',
  'GIVE',
  'GOES',
  'GOOD',
  'HAVE',
  'HERE',
  'HIGH',
  'INTO',
  'JUST',
  'KEEP',
  'KNOW',
  'LAST',
  'LEFT',
  'LESS',
  'LIKE',
  'LINE',
  'LIST',
  'LONG',
  'LOOK',
  'MADE',
  'MAKE',
  'MANY',
  'MORE',
  'MOST',
  'MUCH',
  'MUST',
  'NAME',
  'NEED',
  'NEXT',
  'NONE',
  'NOTE',
  'NULL',
  'ONLY',
  'OPEN',
  'OVER',
  'PART',
  'PASS',
  'PAST',
  'READ',
  'REAL',
  'SAME',
  'SAID',
  'SHOW',
  'SIDE',
  'SOME',
  'SUCH',
  'SURE',
  'TAKE',
  'TELL',
  'THAN',
  'THAT',
  'THEM',
  'THEN',
  'THEY',
  'THIS',
  'TIME',
  'TRUE',
  'TURN',
  'UPON',
  'USED',
  'VERY',
  'WANT',
  'WELL',
  'WENT',
  'WERE',
  'WHAT',
  'WHEN',
  'WILL',
  'WITH',
  'WORD',
  'WORK',
  'YOUR',
  'FALSE',
  'ERROR',
  'CAUTION',
  'WARNING',
  'EXAMPLE',
  'IMPORTANT',
  'II',
  'III',
  'IV',
  'VI',
  'VII',
  'VIII',
  'IX',
  'XI',
  'XII',
]);

const CHINESE_SMALL_NUMERALS: Readonly<Record<number, readonly string[]>> = {
  1: ['一'],
  2: ['两', '二'],
  3: ['三'],
  4: ['四'],
  5: ['五'],
  6: ['六'],
  7: ['七'],
  8: ['八'],
  9: ['九'],
  10: ['十'],
};

const CHINESE_NEGATION_SCRUB_REGEX =
  /(?:非常|未来|特别|分别|区别|类别|级别|别人|个别|各别|辨别|识别|告别|临别|派别|性别|绝对|绝佳|绝妙|绝美|是非|未知|无条件|无限|无穷|无尽|无关|无意|无数|无非|免费)/g;

const SOURCE_LEXICAL_NEGATION_SCRUBS: ReadonlyArray<{
  sourcePattern: RegExp;
  zhScrubPattern: RegExp;
}> = [
  { sourcePattern: /\bunmasked\b/i, zhScrubPattern: /未脱敏(?:的)?/g },
  { sourcePattern: /\bunsigned\b/i, zhScrubPattern: /未签名(?:的)?/g },
  { sourcePattern: /\bunencrypted\b/i, zhScrubPattern: /未加密(?:的)?/g },
  { sourcePattern: /\bunauthenticated\b/i, zhScrubPattern: /(?:未认证|未经身份验证|未经认证)(?:的)?/g },
  { sourcePattern: /\bunauthorized\b/i, zhScrubPattern: /(?:未授权|未经授权)(?:的)?/g },
  { sourcePattern: /\bunverified\b/i, zhScrubPattern: /(?:未验证|未经验证|未核验)(?:的)?/g },
  { sourcePattern: /\bunpatched\b/i, zhScrubPattern: /(?:未打补丁|未修补|未修复)(?:的)?/g },
  { sourcePattern: /\buntrusted\b/i, zhScrubPattern: /(?:不可信|不受信任|非信任)(?:的)?/g },
  { sourcePattern: /\bnon-?compliant\b/i, zhScrubPattern: /(?:不合规|未达标)(?:的)?/g },
  { sourcePattern: /\bimmutable\b/i, zhScrubPattern: /不可变(?:的)?/g },
];

const CHINESE_NEGATION_REGEX =
  /(?:不|没|没有|无|未|非|别|勿|禁|绝|不得|不能|无法|无需|不再|切勿|禁止|拒绝|不可|失效|不予|防止|避免|免于|排除|零|否|并非|从未|毫不|均不|决不|绝不|无须|未能|不会|并不|切忌|杜绝|严禁|免除|以免)/;

const CHINESE_CONDITIONAL_SCRUB_REGEX =
  /(?:若干|刚才|人才|天才|口才|方才|才华|才干|无条件|毫无条件|不设条件|无论(?:在)?什么情况下|无论任何情况下)/g;

const CHINESE_STRICT_CONDITIONAL_REGEX =
  /(?:如果|假如|倘若|除非|只有|仅当|只要|一旦|当且仅当|前提|条件|否则|不然|要不然|反之|如非|唯独|仅在|必须先|才|万一|以防|如遇|若|除[^\n]{0,60}外|在[^\n]{0,60}情况下|当[^\n]{0,60}时)/;

const CHINESE_WEAK_CONDITIONAL_REGEX =
  /(?:如果|假如|倘若|除非|只有|仅当|只要|一旦|当且仅当|前提|条件|否则|不然|要不然|反之|如非|唯独|仅在|必须先|才|万一|以防|如遇|若|除[^\n]{0,60}外|在[^\n]{0,60}情况下|当[^\n]{0,60}时|即使|即便|就算|哪怕|如有|如需|如要|如无|必要时|需要时|的话)/;

const CJK_CHAR_REGEX = /[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff\uac00-\ud7af]/;

const NON_NEGATING_IDIOM_PATTERNS: readonly RegExp[] = [
  /\bnot\s+only\b/gi,
  /\bnot\s+just\b/gi,
  /\bno\s+wonder\b/gi,
  /\bno\s+sooner\b/gi,
  /\bno\s+doubt\b/gi,
  /\bno\s+matter\b/gi,
  /\bno\s+problem\b/gi,
  /\bno\s+worries\b/gi,
  /\bno\s+less\s+than\b/gi,
  /\bno\s+more\s+than\b/gi,
  /\bnot\s+to\s+mention\b/gi,
  /\bnone\s+other\s+than\b/gi,
  /\bnothing\s+short\s+of\b/gi,
  /\bnothing\s+but\b/gi,
  /\byes\s*(?:\/|\bor\b)\s*no\b/gi,
  /\bno\.\s*\d+\b/gi,
  /\bwhether\b[^.!?\n]{0,80}\bor\s+not\b/gi,
  /\bor\s+not(?=[.,;?!\s]|$)/gi,
  /(?:^|[.,;:(]\s*)if\s+not(?=\s*[,:])/gim,
];

const NEGATION_CUE_REGEX =
  /\b(?:cannot|never|neither|nor|none|nothing|nowhere|nobody|no-one|no\s+one|no\s+longer|not|no|forbids?|forbidden|prohibits?|prohibited|disallows?|disallowed|(?:can|wo|do|does|did|is|are|was|were|have|has|had|should|would|could|must|might|need|sha|ai)n['’]t)\b/gi;

const CONDITIONAL_IDIOM_EXCLUSIONS: readonly RegExp[] = [
  /\bas\s+if\b/gi,
  /\beven\s+if\b/gi,
  /\bwhat\s+if\b/gi,
  /\bif\s+any(?:thing)?\b/gi,
  /\botherwise\s+known\s+as\b/gi,
  /\bor\s+otherwise\b/gi,
  /\botherwise\s+occupied\b/gi,
  /\b(?:check|see|verify|test|know|ask|wonder|determine|find\s+out|tell|decide|decided|unsure|uncertain|doubt|care|matter)\s+if\b/gi,
];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function pushUnique(target: string[], value: string): void {
  if (value && !target.includes(value)) {
    target.push(value);
  }
}

function overlapsAny(spans: readonly TextSpan[], start: number, end: number): boolean {
  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i];
    if (start < span.end && end > span.start) {
      return true;
    }
  }
  return false;
}

function maskSpans(text: string, spans: readonly TextSpan[]): string {
  if (spans.length === 0 || text.length === 0) {
    return text;
  }
  const chars = text.split('');
  for (let i = 0; i < spans.length; i += 1) {
    const start = Math.max(0, spans[i].start);
    const end = Math.min(text.length, spans[i].end);
    for (let idx = start; idx < end; idx += 1) {
      if (chars[idx] !== '\n' && chars[idx] !== '\r') {
        chars[idx] = ' ';
      }
    }
  }
  return chars.join('');
}

function maskRegexMatches(text: string, patterns: readonly RegExp[]): string {
  let out = text;
  for (let i = 0; i < patterns.length; i += 1) {
    const pattern = new RegExp(patterns[i].source, patterns[i].flags);
    out = out.replace(pattern, (match) =>
      match.replace(/[^\r\n]/g, ' '),
    );
  }
  return out;
}

function extractBacktickCodeSpans(sourceText: string): {
  codeSpans: string[];
  spans: TextSpan[];
} {
  const codeSpans: string[] = [];
  const spans: TextSpan[] = [];
  let lineStart = 0;

  while (lineStart <= sourceText.length) {
    const newlineIdx = sourceText.indexOf('\n', lineStart);
    const lineEnd = newlineIdx === -1 ? sourceText.length : newlineIdx;
    let pos = lineStart;

    while (pos < lineEnd) {
      if (sourceText[pos] !== '`') {
        pos += 1;
        continue;
      }

      let tickLen = 1;
      while (pos + tickLen < lineEnd && sourceText[pos + tickLen] === '`') {
        tickLen += 1;
      }

      if (tickLen > 2) {
        pos += tickLen;
        continue;
      }

      let searchPos = pos + tickLen;
      let closePos = -1;
      while (searchPos < lineEnd) {
        if (sourceText[searchPos] !== '`') {
          searchPos += 1;
          continue;
        }
        let closeLen = 1;
        while (searchPos + closeLen < lineEnd && sourceText[searchPos + closeLen] === '`') {
          closeLen += 1;
        }
        if (closeLen === tickLen) {
          closePos = searchPos;
          break;
        }
        searchPos += closeLen;
      }

      if (closePos !== -1) {
        const inner = sourceText.slice(pos + tickLen, closePos).trim();
        if (inner.length > 0) {
          pushUnique(codeSpans, inner);
        }
        spans.push({ start: pos, end: closePos + tickLen });
        pos = closePos + tickLen;
      } else {
        pos += tickLen;
      }
    }

    if (newlineIdx === -1) break;
    lineStart = newlineIdx + 1;
  }

  return { codeSpans, spans };
}

function trimTrailingUrlPunctuation(raw: string): string {
  let out = raw;
  while (out.length > 0) {
    const last = out[out.length - 1];
    if ('.,;:!?\'"`*_。，；：！？、》」』】'.includes(last)) {
      out = out.slice(0, -1);
      continue;
    }
    if (last === ')') {
      const openCount = (out.match(/\(/g) ?? []).length;
      const closeCount = (out.match(/\)/g) ?? []).length;
      if (closeCount > openCount) {
        out = out.slice(0, -1);
        continue;
      }
    }
    if (last === ']') {
      const openCount = (out.match(/\[/g) ?? []).length;
      const closeCount = (out.match(/\]/g) ?? []).length;
      if (closeCount > openCount) {
        out = out.slice(0, -1);
        continue;
      }
    }
    if (last === '}') {
      const openCount = (out.match(/\{/g) ?? []).length;
      const closeCount = (out.match(/\}/g) ?? []).length;
      if (closeCount > openCount) {
        out = out.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return out;
}

function extractUrls(sourceText: string): { urls: string[]; spans: TextSpan[] } {
  const urls: string[] = [];
  const spans: TextSpan[] = [];
  const urlRegex = /https?:\/\/[^\s<>"{}|\\^`]+/gi;

  for (const match of sourceText.matchAll(urlRegex)) {
    const start = match.index ?? -1;
    if (start < 0) continue;
    const cleaned = trimTrailingUrlPunctuation(match[0]);
    if (!cleaned || cleaned.length <= 'http://'.length) continue;
    pushUnique(urls, cleaned);
    spans.push({ start, end: start + cleaned.length });
  }

  return { urls, spans };
}

function isStrictDecimalIpv4(candidate: string): boolean {
  const parts = candidate.split('.');
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return false;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return false;
  }
  return true;
}

function parseIpv6GroupSide(segment: string, allowTrailingIpv4: boolean): number[] | null {
  if (segment === '') return [];
  const tokens = segment.split(':');
  const groups: number[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) return null;
    if (token.includes('.')) {
      if (!allowTrailingIpv4 || i !== tokens.length - 1 || !isStrictDecimalIpv4(token)) {
        return null;
      }
      const octets = token.split('.').map((part) => Number(part));
      groups.push(((octets[0] << 8) | octets[1]) & 0xffff);
      groups.push(((octets[2] << 8) | octets[3]) & 0xffff);
      continue;
    }
    if (!/^[0-9a-fA-F]{1,4}$/.test(token)) return null;
    groups.push(Number.parseInt(token, 16));
  }

  return groups;
}

function parseCanonicalIpv6Hextets(
  raw: string,
): [number, number, number, number, number, number, number, number] | null {
  if (!raw || !raw.includes(':') || raw.includes(':::')) return null;
  if (!/\d/.test(raw)) return null;

  const doubleColonParts = raw.split('::');
  if (doubleColonParts.length > 2) return null;

  if (doubleColonParts.length === 1) {
    const groups = parseIpv6GroupSide(doubleColonParts[0], true);
    if (!groups || groups.length !== 8) return null;
    return [
      groups[0],
      groups[1],
      groups[2],
      groups[3],
      groups[4],
      groups[5],
      groups[6],
      groups[7],
    ];
  }

  const [leftStr, rightStr] = doubleColonParts;
  const left = parseIpv6GroupSide(leftStr, false);
  const right = parseIpv6GroupSide(rightStr, true);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;

  const full = [...left, ...new Array<number>(missing).fill(0), ...right];
  return [full[0], full[1], full[2], full[3], full[4], full[5], full[6], full[7]];
}

function extractIps(sourceText: string): {
  ips: string[];
  ipv6Spans: TextSpan[];
  allIpSpans: TextSpan[];
} {
  const ips: string[] = [];
  const ipv6Spans: TextSpan[] = [];
  const allIpSpans: TextSpan[] = [];

  const ipv6CandidateRegex =
    /(?<![A-Za-z0-9:])(?:[0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4}(?:\.\d{1,3}){0,3}(?![A-Za-z0-9:])/g;

  for (const match of sourceText.matchAll(ipv6CandidateRegex)) {
    const start = match.index ?? -1;
    if (start < 0) continue;
    const candidate = match[0];
    if (parseCanonicalIpv6Hextets(candidate) === null) continue;
    pushUnique(ips, candidate);
    const span = { start, end: start + candidate.length };
    ipv6Spans.push(span);
    allIpSpans.push(span);
  }

  const ipv4CandidateRegex =
    /(?<![A-Za-z0-9.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![A-Za-z0-9]|\.[A-Za-z0-9])/g;

  for (const match of sourceText.matchAll(ipv4CandidateRegex)) {
    const start = match.index ?? -1;
    if (start < 0) continue;
    const end = start + match[0].length;
    if (overlapsAny(ipv6Spans, start, end)) continue;
    if (!isStrictDecimalIpv4(match[0])) continue;
    pushUnique(ips, match[0]);
    allIpSpans.push({ start, end });
  }

  return { ips, ipv6Spans, allIpSpans };
}

function isValidPortNumber(num: number): boolean {
  return Number.isInteger(num) && num >= 1 && num <= 65535;
}

function extractPorts(
  sourceText: string,
  ipv6Spans: readonly TextSpan[],
): { ports: string[]; spans: TextSpan[] } {
  const ports: string[] = [];
  const spans: TextSpan[] = [];
  const masked = maskSpans(sourceText, ipv6Spans);

  // 1. Protocol slash ports: 22/tcp, 53/udp
  const protoPortRegex = /(?<![A-Za-z0-9./-])([1-9]\d{0,4})\/(tcp|udp)(?![A-Za-z0-9_])/gi;
  for (const match of masked.matchAll(protoPortRegex)) {
    const start = match.index ?? -1;
    if (start < 0) continue;
    const portNum = Number(match[1]);
    if (!isValidPortNumber(portNum)) continue;
    const raw = `${match[1]}/${match[2].toLowerCase()}`;
    pushUnique(ports, raw);
    spans.push({ start, end: start + match[0].length });
  }

  // 2. Host/IP/bracketed :port (e.g., localhost:8080, 127.0.0.1:3425, [::1]:8080, example.com:443)
  const hostPortRegex =
    /(?:(?:[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)|localhost|\[[^\]]*\])(:([1-9]\d{0,4}))(?![\d:]|\.\d)/gi;
  for (const match of masked.matchAll(hostPortRegex)) {
    const fullStart = match.index ?? -1;
    if (fullStart < 0) continue;
    const portStr = match[2];
    const portNum = Number(portStr);
    if (!isValidPortNumber(portNum)) continue;
    const colonOffset = match[0].lastIndexOf(match[1]);
    const spanStart = fullStart + colonOffset;
    const spanEnd = spanStart + match[1].length;
    if (overlapsAny(spans, spanStart, spanEnd)) continue;
    pushUnique(ports, match[1]);
    spans.push({ start: spanStart, end: spanEnd });
  }

  // 3. Standalone :port (e.g., :8080, :443, :22)
  const standaloneColonPortRegex = /(?:^|[\s(`'"/])(:([1-9]\d{1,4}))(?=$|[\s)`'",;.?!/])/gm;
  for (const match of masked.matchAll(standaloneColonPortRegex)) {
    const fullStart = match.index ?? -1;
    if (fullStart < 0) continue;
    const portNum = Number(match[2]);
    if (!isValidPortNumber(portNum)) continue;
    const colonOffset = match[0].lastIndexOf(match[1]);
    const spanStart = fullStart + colonOffset;
    const spanEnd = spanStart + match[1].length;
    if (overlapsAny(spans, spanStart, spanEnd)) continue;
    pushUnique(ports, match[1]);
    spans.push({ start: spanStart, end: spanEnd });
  }

  // 4. Keyword "port 443" / "ports 80, 443" / "ports 80 and 443"
  const keywordPortsRegex =
    /\bports?\s+(?:(?:is|are|number)\s+)?([1-9]\d{0,4}(?:\s*(?:,|and|or|&)\s*[1-9]\d{0,4})*)(?![\d./])/gi;
  for (const match of masked.matchAll(keywordPortsRegex)) {
    const fullStart = match.index ?? -1;
    if (fullStart < 0) continue;
    const listPart = match[1];
    const listOffset = match[0].indexOf(listPart);
    const numRegex = /[1-9]\d{0,4}/g;
    for (const numMatch of listPart.matchAll(numRegex)) {
      const nStart = numMatch.index ?? -1;
      if (nStart < 0) continue;
      const portNum = Number(numMatch[0]);
      if (!isValidPortNumber(portNum)) continue;
      const absStart = fullStart + listOffset + nStart;
      const absEnd = absStart + numMatch[0].length;
      if (overlapsAny(spans, absStart, absEnd)) continue;
      pushUnique(ports, `port ${numMatch[0]}`);
      spans.push({ start: absStart, end: absEnd });
    }
  }

  return { ports, spans };
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  if (month === 2) {
    const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return day <= (isLeap ? 29 : 28);
  }
  if (month === 4 || month === 6 || month === 9 || month === 11) {
    return day <= 30;
  }
  return true;
}

function extractDates(
  sourceText: string,
  urlSpans: readonly TextSpan[],
): {
  dates: Array<{ raw: string; year: number; month: number; day: number }>;
  spans: TextSpan[];
} {
  const dates: Array<{ raw: string; year: number; month: number; day: number }> = [];
  const spans: TextSpan[] = [];
  const seenKeys = new Set<string>();
  const masked = maskSpans(sourceText, urlSpans);

  const pushDate = (
    raw: string,
    year: number,
    month: number,
    day: number,
    start: number,
    end: number,
  ): void => {
    if (!isValidCalendarDate(year, month, day)) return;
    if (overlapsAny(spans, start, end)) return;
    spans.push({ start, end });
    const key = `${year}-${month}-${day}|${raw}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      dates.push({ raw, year, month, day });
    }
  };

  // ISO & slash dates: 2026-12-04, 2026/12/04
  const isoDateRegex =
    /(?<![A-Za-z0-9./-])((?:19|20)\d{2})[-/](0?[1-9]|1[0-2])[-/](0?[1-9]|[12]\d|3[01])(?![0-9.-])(?=T\d|(?![A-Za-z0-9]))/g;
  for (const match of masked.matchAll(isoDateRegex)) {
    const start = match.index ?? -1;
    if (start < 0) continue;
    pushDate(
      match[0],
      Number(match[1]),
      Number(match[2]),
      Number(match[3]),
      start,
      start + match[0].length,
    );
  }

  const monthPattern =
    '(?:January|Jan\\.?|February|Feb\\.?|March|Mar\\.?|April|Apr\\.?|May|June|Jun\\.?|July|Jul\\.?|August|Aug\\.?|September|Sept?\\.?|October|Oct\\.?|November|Nov\\.?|December|Dec\\.?)';

  // Month D, YYYY (e.g., December 4, 2026; Dec 4th, 2026)
  const monthDayYearRegex = new RegExp(
    `\\b(${monthPattern})\\s+([12]\\d|3[01]|0?[1-9])(?:st|nd|rd|th)?(?:\\s*,\\s*|\\s+)((?:19|20)\\d{2})\\b`,
    'gi',
  );
  for (const match of masked.matchAll(monthDayYearRegex)) {
    const start = match.index ?? -1;
    if (start < 0) continue;
    const monthNum = MONTH_NAME_TO_NUMBER[match[1].replace(/\.$/, '').toLowerCase()];
    if (!monthNum) continue;
    pushDate(
      match[0],
      Number(match[3]),
      monthNum,
      Number(match[2]),
      start,
      start + match[0].length,
    );
  }

  // D Month YYYY (e.g., 4 December 2026; 04 Dec. 2026)
  const dayMonthYearRegex = new RegExp(
    `\\b([12]\\d|3[01]|0?[1-9])(?:st|nd|rd|th)?\\s+(${monthPattern})(?:\\s*,\\s*|\\s+)((?:19|20)\\d{2})\\b`,
    'gi',
  );
  for (const match of masked.matchAll(dayMonthYearRegex)) {
    const start = match.index ?? -1;
    if (start < 0) continue;
    const monthNum = MONTH_NAME_TO_NUMBER[match[2].replace(/\.$/, '').toLowerCase()];
    if (!monthNum) continue;
    pushDate(
      match[0],
      Number(match[3]),
      monthNum,
      Number(match[1]),
      start,
      start + match[0].length,
    );
  }

  return { dates, spans };
}

function extractCliFlags(
  sourceText: string,
  excludeSpans: readonly TextSpan[],
): string[] {
  const cliFlags: string[] = [];
  const masked = maskSpans(sourceText, excludeSpans);

  const longFlagRegex = /(?<![A-Za-z0-9-])(--[A-Za-z][A-Za-z0-9_-]*)(?![A-Za-z0-9_-])/g;
  for (const match of masked.matchAll(longFlagRegex)) {
    pushUnique(cliFlags, match[1]);
  }

  // Short flags: -f, -v, -sV, -rf, -p (avoiding English suffixes like -ing/-ed in prose)
  const shortFlagRegex = /(?<![A-Za-z0-9_.-])(-([A-Za-z][A-Za-z0-9]{0,3}))(?![A-Za-z0-9_.-])/g;
  for (const match of masked.matchAll(shortFlagRegex)) {
    const start = match.index ?? -1;
    if (start < 0) continue;
    const flag = match[1];
    const body = match[2];

    if (body.length >= 2 && ENGLISH_SUFFIX_FRAGMENTS.has(body.toLowerCase())) {
      const before = masked.slice(Math.max(0, start - 32), start);
      const after = masked.slice(start + flag.length, start + flag.length + 24);
      const looksLikeCommand =
        /`[^`]*$/.test(before) ||
        /\b(?:flag|option|switch|param(?:eter)?)\b/i.test(after) ||
        /\b(?:git|curl|npm|pnpm|node|python|docker|kubectl|nmap|ssh|scp|grep|rg|ls|rm|cp|mv|mkdir|chmod|tar|find|sed|awk|ps|kill|ping|dig|nc|openssl|psql|mysql|gh|vercel|aws)\s+(?:[^\n]*\s)?$/i.test(
          before,
        );
      if (!looksLikeCommand) {
        continue;
      }
    }

    pushUnique(cliFlags, flag);
  }

  return cliFlags;
}

function extractVersions(
  sourceText: string,
  excludeSpans: readonly TextSpan[],
): { versions: string[]; spans: TextSpan[] } {
  const versions: string[] = [];
  const spans: TextSpan[] = [];
  const masked = maskSpans(sourceText, excludeSpans);

  const addVersion = (raw: string, start: number, end: number): void => {
    if (overlapsAny(spans, start, end)) return;
    pushUnique(versions, raw);
    spans.push({ start, end });
  };

  // 1. Protocol/software slash or inline v-prefixed versions: HTTP/2, HTTP/1.1, TLSv1.3, SSH-2
  const protoSlashRegex =
    /\b(?:HTTP|TLS|SSL|SSH|QUIC|SMB|NFS|FTP|SFTP|SIP|RTSP|gRPC)(?:[/-]v?|v)\d+(?:\.\d+)*(?![A-Za-z0-9]|\.[A-Za-z0-9])/gi;
  for (const match of masked.matchAll(protoSlashRegex)) {
    const start = match.index ?? -1;
    if (start < 0) continue;
    addVersion(match[0], start, start + match[0].length);
  }

  // 2. Named protocol/software space versions: TLS 1.3, OAuth 2.0, Python 3.12, version 2.1
  const namedVersionRegex =
    /\b(?:TLS|SSL|HTTP|OAuth|OpenID|SNMP|Wi-Fi|Bluetooth|USB|PCIe|NVMe|Node\.js|Node|Python|Go|Rust|Java|TypeScript|React|Chrome|Edge|Firefox|Android|iOS|macOS|Windows|Ubuntu|Debian|Linux|Docker|Kubernetes|Postgres|PostgreSQL|MySQL|Redis|SQLite|OpenSSL|Vite|Vitest|version|ver\.?)\s+v?\d+(?:\.\d+)+(?![A-Za-z0-9]|\.[A-Za-z0-9])/gi;
  for (const match of masked.matchAll(namedVersionRegex)) {
    const start = match.index ?? -1;
    if (start < 0) continue;
    addVersion(match[0], start, start + match[0].length);
  }

  // 3. Explicit v-prefixed versions: v1.2.3, v1.3, v2, v1.0.0-alpha.1
  const vPrefixRegex =
    /(?<![A-Za-z0-9_.-])v\d+(?:\.\d+)*(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?(?![A-Za-z0-9_]|\.[A-Za-z0-9_])/gi;
  for (const match of masked.matchAll(vPrefixRegex)) {
    const start = match.index ?? -1;
    if (start < 0) continue;
    addVersion(match[0], start, start + match[0].length);
  }

  // 4. Bare 3+ segment semver/dotted versions: 2.4.1, 1.0.0-beta.2
  const multiDotVersionRegex =
    /(?<![A-Za-z0-9_.])\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?(?![A-Za-z0-9_]|\.[A-Za-z0-9_])/g;
  for (const match of masked.matchAll(multiDotVersionRegex)) {
    const start = match.index ?? -1;
    if (start < 0) continue;
    addVersion(match[0], start, start + match[0].length);
  }

  return { versions, spans };
}

function extractBulletIndexSpans(sourceText: string): TextSpan[] {
  const spans: TextSpan[] = [];
  const bulletRegex = /^[ \t]*(\d+[.)])(?=\s+\S)/gm;
  for (const match of sourceText.matchAll(bulletRegex)) {
    const start = match.index ?? -1;
    if (start < 0) continue;
    const prefixOffset = match[0].indexOf(match[1]);
    spans.push({
      start: start + prefixOffset,
      end: start + prefixOffset + match[1].length,
    });
  }
  return spans;
}

function extractStepNumbers(
  sourceText: string,
  excludeSpans: readonly TextSpan[],
): string[] {
  const stepNumbers: string[] = [];
  const masked = maskSpans(sourceText, excludeSpans);
  const stepRegex = /\b(?:Step|Task|Phase|Stage|Part|Batch|Chapter|Section)\s+(\d+(?:\.\d+)*)\b/gi;
  for (const match of masked.matchAll(stepRegex)) {
    pushUnique(stepNumbers, match[0]);
  }
  return stepNumbers;
}

function normalizeDecimalString(rawNumeric: string): string {
  const noCommas = rawNumeric.replace(/,/g, '');
  if (!noCommas.includes('.')) {
    return noCommas.replace(/^(-?)0+(?=\d)/, '$1');
  }
  const [intPart, fracPart] = noCommas.split('.');
  const cleanInt = intPart.replace(/^(-?)0+(?=\d)/, '$1') || '0';
  const cleanFrac = fracPart.replace(/0+$/, '');
  return cleanFrac.length > 0 ? `${cleanInt}.${cleanFrac}` : cleanInt;
}

function extractNumbers(
  sourceText: string,
  excludeSpans: readonly TextSpan[],
): Array<{ raw: string; normalized: string; value: number; isPercent: boolean }> {
  const numbers: Array<{ raw: string; normalized: string; value: number; isPercent: boolean }> = [];
  const seen = new Set<string>();
  const masked = maskSpans(sourceText, excludeSpans);

  // Match numbers with optional attached minus sign, optional currency symbol, commas/decimals,
  // and optional % or unit/multiplier. Never allow whitespace between '-' and digits so ranges
  // like "10 - 20" parse as positive numbers.
  const tokenRegex =
    /(?<![A-Za-z0-9_.])(-)?(?:([$€£¥])\s*)?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(%)?(k|K|M|B|ms|s|m|h|d|KB|MB|GB|TB|KiB|MiB|GiB|px|em|rem|Hz|kHz|MHz|GHz|fps|x|st|nd|rd|th)?(?![A-Za-z0-9_])/g;

  for (const match of masked.matchAll(tokenRegex)) {
    const start = match.index ?? -1;
    if (start < 0) continue;

    // Skip hex literals like 0x7f
    const fullMatch = match[0];
    if (/^0[xX]/.test(fullMatch)) continue;

    // Skip digits attached to a letter-hyphen identifier prefix like "UTF-8" or "SHA-256"
    const prevChar = start > 0 ? masked[start - 1] : '';
    if (!match[1] && prevChar === '-' && start >= 2 && /[A-Za-z]/.test(masked[start - 2])) {
      continue;
    }

    const sign = match[1] ? '-' : '';
    const currency = match[2] ?? '';
    const intPart = match[3];
    const fracPart = match[4];
    const percentSign = match[5] ?? '';
    const suffix = match[6] ?? '';

    // Skip leading-zero multi-digit integer codes like 007
    if (!fracPart && intPart.length > 1 && intPart.startsWith('0')) {
      continue;
    }

    // If followed directly by '.' and another digit (e.g. partial dotted tuple), skip
    const endPos = start + fullMatch.length;
    if (endPos < masked.length && masked[endPos] === '.' && /\d/.test(masked[endPos + 1] ?? '')) {
      continue;
    }

    const numericText = `${sign}${intPart}${fracPart ? `.${fracPart}` : ''}`;
    let value = Number(numericText.replace(/,/g, ''));
    if (!Number.isFinite(value)) continue;

    const isPercent = percentSign === '%';
    let multiplier = 1;
    let keepSuffixInRaw = isPercent;

    if (!isPercent && suffix) {
      if (suffix === 'k' || suffix === 'K') {
        multiplier = 1_000;
        keepSuffixInRaw = true;
      } else if (suffix === 'M') {
        multiplier = 1_000_000;
        keepSuffixInRaw = true;
      } else if (suffix === 'B' && currency) {
        // Only treat bare "B" as billion when accompanied by a currency symbol; otherwise "5B" may mean 5 bytes.
        multiplier = 1_000_000_000;
        keepSuffixInRaw = true;
      }
    }

    value *= multiplier;
    const rawCore = `${sign}${intPart}${fracPart ? `.${fracPart}` : ''}`;
    const raw = keepSuffixInRaw ? `${rawCore}${percentSign || suffix}` : rawCore;
    const normalizedCore =
      multiplier > 1 ? String(value) : normalizeDecimalString(rawCore);
    const normalized = isPercent ? `${normalizedCore}%` : normalizedCore;

    const dedupeKey = `${normalized}|${raw}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    numbers.push({ raw, normalized, value, isPercent });
  }

  return numbers;
}

function extractAcronyms(
  sourceText: string,
  urlSpans: readonly TextSpan[],
): string[] {
  const acronyms: string[] = [];
  const masked = maskSpans(sourceText, urlSpans);
  const matches = Array.from(
    masked.matchAll(/(?<![A-Za-z0-9])([A-Z][A-Z0-9]{1,9})(?![A-Za-z0-9])/g),
  );

  // Detect runs of >= 3 consecutive uppercase prose words (shouting headings/notices)
  const shoutingIndices = new Set<number>();
  let runStart = -1;
  let runCount = 0;
  let prevEnd = -1;

  for (let i = 0; i < matches.length; i += 1) {
    const m = matches[i];
    const start = m.index ?? 0;
    const token = m[1];
    const isPureLetters = /^[A-Z]{2,}$/.test(token);
    const gap = prevEnd >= 0 ? masked.slice(prevEnd, start) : '';
    const isContiguousInRun = isPureLetters && prevEnd >= 0 && /^[\s:,-]+$/.test(gap);

    if (isPureLetters) {
      if (isContiguousInRun) {
        runCount += 1;
      } else {
        if (runCount >= 3) {
          for (let j = runStart; j < i; j += 1) shoutingIndices.add(j);
        }
        runStart = i;
        runCount = 1;
      }
      prevEnd = start + token.length;
    } else {
      if (runCount >= 3) {
        for (let j = runStart; j < i; j += 1) shoutingIndices.add(j);
      }
      runStart = -1;
      runCount = 0;
      prevEnd = -1;
    }
  }
  if (runCount >= 3) {
    for (let j = runStart; j < matches.length; j += 1) shoutingIndices.add(j);
  }

  for (let i = 0; i < matches.length; i += 1) {
    const token = matches[i][1];
    if (NON_ACRONYM_CAPS.has(token)) continue;
    if (shoutingIndices.has(i) && /^[A-Z]{4,}$/.test(token)) continue;
    pushUnique(acronyms, token);
  }

  return acronyms;
}

function countSourceListItems(sourceText: string): number {
  const lines = sourceText.split(/\r?\n/);
  let count = 0;
  for (const line of lines) {
    if (/^\s*(?:[-*•●◦▪]|\d+[.)]|\(\d+\))\s+\S/.test(line)) {
      count += 1;
    }
  }
  return count;
}

function extractNegationCues(
  sourceText: string,
  excludeSpans: readonly TextSpan[],
): string[] {
  const masked = maskRegexMatches(
    maskSpans(sourceText, excludeSpans),
    NON_NEGATING_IDIOM_PATTERNS,
  );
  const cues: string[] = [];
  for (const match of masked.matchAll(NEGATION_CUE_REGEX)) {
    pushUnique(cues, match[0].toLowerCase().replace(/\s+/g, ' '));
  }
  return cues;
}

function extractConditionalCues(
  sourceText: string,
  excludeSpans: readonly TextSpan[],
): ExtractedConditionalCue[] {
  let masked = maskRegexMatches(
    maskSpans(sourceText, excludeSpans),
    CONDITIONAL_IDIOM_EXCLUSIONS,
  );
  const cues: ExtractedConditionalCue[] = [];
  const seen = new Set<string>();

  const addCue = (cue: string, blocking: boolean): void => {
    const key = `${cue}|${blocking ? '1' : '0'}`;
    if (!seen.has(key)) {
      seen.add(key);
      cues.push({ cue, blocking });
    }
  };

  // Multi-word strong restrictive cues first (and blank them so inner "if" is not double-counted)
  const strongMultiWordSpecs: Array<{ regex: RegExp; label: string }> = [
    { regex: /\bif\s+and\s+only\s+if\b/gi, label: 'if and only if' },
    { regex: /\bonly\s+if\b/gi, label: 'only if' },
    { regex: /\bonly\s+when\b/gi, label: 'only when' },
    { regex: /\bexcept\s+when\b/gi, label: 'except when' },
    { regex: /\bexcept\s+if\b/gi, label: 'except if' },
    { regex: /\bprovided\s+that\b/gi, label: 'provided that' },
    { regex: /\bas\s+long\s+as\b/gi, label: 'as long as' },
    { regex: /\bunless\b/gi, label: 'unless' },
  ];

  for (const spec of strongMultiWordSpecs) {
    const regex = new RegExp(spec.regex.source, spec.regex.flags);
    masked = masked.replace(regex, (match) => {
      addCue(spec.label, true);
      return match.replace(/[^\r\n]/g, ' ');
    });
  }

  // Otherwise: blocking when clause-leading or preceded by sentence/clause punctuation
  const otherwiseRegex = /\botherwise\b/gi;
  for (const match of masked.matchAll(otherwiseRegex)) {
    const start = match.index ?? 0;
    const before = masked.slice(0, start).trimEnd();
    const after = masked.slice(start + match[0].length);
    const isClauseSeparator =
      before.length === 0 ||
      /[.;:!?(\n]$/.test(before) ||
      /,\s*$/.test(masked.slice(0, start)) ||
      /^\s*[,:]/.test(after);
    addCue('otherwise', isClauseSeparator);
  }

  // "in case"
  masked = masked.replace(/\bin\s+case\b/gi, (match) => {
    addCue('in case', false);
    return match.replace(/[^\r\n]/g, ' ');
  });

  // Remaining weak "if" clauses
  for (const match of masked.matchAll(/\bif\b/gi)) {
    const start = match.index ?? 0;
    if (start >= 0) {
      addCue('if', false);
    }
  }

  return cues;
}

function extractFactAnchorsWithMeta(sourceText: string): {
  anchors: TranslationFactAnchors;
  conditionalDetails: ExtractedConditionalCue[];
} {
  if (!sourceText) {
    return {
      anchors: {
        codeSpans: [],
        cliFlags: [],
        urls: [],
        ips: [],
        ports: [],
        dates: [],
        versions: [],
        numbers: [],
        acronyms: [],
        listItemCount: 0,
        stepNumbers: [],
        hasStrongNegation: false,
        negationCues: [],
        hasStrongConditional: false,
        conditionalCues: [],
      },
      conditionalDetails: [],
    };
  }

  const { codeSpans, spans: codeSpanRanges } = extractBacktickCodeSpans(sourceText);
  const { urls, spans: urlRanges } = extractUrls(sourceText);
  const { ips, ipv6Spans, allIpSpans } = extractIps(sourceText);
  const { ports, spans: portRanges } = extractPorts(sourceText, ipv6Spans);
  const { dates, spans: dateRanges } = extractDates(sourceText, urlRanges);
  const cliFlags = extractCliFlags(sourceText, [...urlRanges, ...dateRanges]);
  const { versions, spans: versionRanges } = extractVersions(sourceText, [
    ...urlRanges,
    ...allIpSpans,
    ...dateRanges,
    ...portRanges,
  ]);
  const bulletIndexSpans = extractBulletIndexSpans(sourceText);
  const numbers = extractNumbers(sourceText, [
    ...urlRanges,
    ...allIpSpans,
    ...portRanges,
    ...dateRanges,
    ...versionRanges,
    ...bulletIndexSpans,
  ]);
  const acronyms = extractAcronyms(sourceText, urlRanges);
  const listItemCount = countSourceListItems(sourceText);
  const stepNumbers = extractStepNumbers(sourceText, urlRanges);
  const negationCues = extractNegationCues(sourceText, [...codeSpanRanges, ...urlRanges]);
  const conditionalDetails = extractConditionalCues(sourceText, [...codeSpanRanges, ...urlRanges]);
  const conditionalCues: string[] = [];
  for (const entry of conditionalDetails) {
    pushUnique(conditionalCues, entry.cue);
  }

  return {
    anchors: {
      codeSpans,
      cliFlags,
      urls,
      ips,
      ports,
      dates,
      versions,
      numbers,
      acronyms,
      listItemCount,
      stepNumbers,
      hasStrongNegation: negationCues.length > 0,
      negationCues,
      hasStrongConditional: conditionalCues.length > 0,
      conditionalCues,
    },
    conditionalDetails,
  };
}

export function getAcceptancePermissions(tier: AcceptanceTier): SectionAcceptancePermissions {
  switch (tier) {
    case 'accepted':
      return {
        canFinalizeDom: true,
        canWriteMemoryCache: true,
        canWriteIdbCache: true,
        canSeedContext: true,
      };
    case 'legacy_revalidated_ok':
      return {
        canFinalizeDom: true,
        canWriteMemoryCache: true,
        canWriteIdbCache: false,
        canSeedContext: true,
      };
    case 'legacy_flagged':
      return {
        canFinalizeDom: true,
        canWriteMemoryCache: false,
        canWriteIdbCache: false,
        canSeedContext: false,
      };
    case 'provisional':
    case 'failed':
      return {
        canFinalizeDom: false,
        canWriteMemoryCache: false,
        canWriteIdbCache: false,
        canSeedContext: false,
      };
  }
}

export function extractFactAnchors(sourceText: string): TranslationFactAnchors {
  return extractFactAnchorsWithMeta(sourceText).anchors;
}

function hasUnbalancedHighlightMarkup(text: string): boolean {
  if (!text) return false;
  const lines = text.split('\n');

  for (const line of lines) {
    let i = 0;
    let inHighlight = false;

    while (i < line.length) {
      if (line[i] === '`') {
        const closeTick = line.indexOf('`', i + 1);
        if (closeTick > i) {
          i = closeTick + 1;
          continue;
        }
      }
      if (line.startsWith('\\\\[[hl]]', i) || line.startsWith('\\\\[[/hl]]', i)) {
        i += line.startsWith('\\\\[[hl]]', i) ? 8 : 9;
        continue;
      }
      if (line.startsWith('\\[[hl]]', i) || line.startsWith('\\[[/hl]]', i)) {
        i += line.startsWith('\\[[hl]]', i) ? 7 : 8;
        continue;
      }
      if (line.startsWith('[[hl]]', i)) {
        if (inHighlight) return true;
        inHighlight = true;
        i += 6;
        continue;
      }
      if (line.startsWith('[[/hl]]', i)) {
        if (!inHighlight) return true;
        inHighlight = false;
        i += 7;
        continue;
      }
      i += 1;
    }

    if (inHighlight) return true;
  }

  return false;
}

function matchCodeSpanInTranslation(translation: string, expectedSpan: string): boolean {
  const { codeSpans } = extractBacktickCodeSpans(translation);
  if (codeSpans.includes(expectedSpan)) {
    return true;
  }
  const startsWithIdent = /^[A-Za-z0-9_]/.test(expectedSpan);
  const endsWithIdent = /[A-Za-z0-9_]$/.test(expectedSpan);
  const prefix = startsWithIdent ? '(?<![A-Za-z0-9_])' : '';
  const suffix = endsWithIdent ? '(?![A-Za-z0-9_])' : '';
  const regex = new RegExp(`${prefix}${escapeRegExp(expectedSpan)}${suffix}`);
  return regex.test(translation);
}

function matchCliFlagInTranslation(translation: string, flag: string): boolean {
  const regex = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(flag)}(?![A-Za-z0-9_-])`);
  return regex.test(translation);
}

function matchUrlInTranslation(translation: string, url: string): boolean {
  const boundarySuffix = '(?:(?=[.,;:!?)\\]}\'"](?:\\s|$))|(?![A-Za-z0-9./?=&#%_~-]))';
  const exactRegex = new RegExp(`${escapeRegExp(url)}${boundarySuffix}`);
  if (exactRegex.test(translation)) {
    return true;
  }

  const schemeEnd = url.indexOf('://');
  if (schemeEnd > 0) {
    const afterScheme = url.slice(schemeEnd + 3);
    const pathSep = afterScheme.search(/[/?#]/);
    const hostPart = pathSep >= 0 ? afterScheme.slice(0, pathSep) : afterScheme;
    const restPart = pathSep >= 0 ? afterScheme.slice(pathSep) : '';
    const schemeHostPattern = `${escapeRegExp(url.slice(0, schemeEnd + 3) + hostPart)}`;
    const ciHostRegex = new RegExp(
      `${schemeHostPattern}${escapeRegExp(restPart)}${boundarySuffix}`,
      'i',
    );
    if (ciHostRegex.test(translation)) {
      // Ensure path/query case still matches verbatim when non-empty
      if (!restPart || translation.includes(restPart)) {
        return true;
      }
    }
  }
  return false;
}

function sameIpv6Hextets(
  a: readonly number[],
  b: readonly number[],
): boolean {
  if (a.length !== 8 || b.length !== 8) return false;
  for (let i = 0; i < 8; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function matchIpInTranslation(translation: string, ip: string): boolean {
  if (!ip.includes(':')) {
    const ipv4Regex = new RegExp(`(?<![0-9.])${escapeRegExp(ip)}(?![0-9]|\\.[0-9])`);
    return ipv4Regex.test(translation);
  }
  const ipv6Regex = new RegExp(`(?<![0-9a-fA-F:])${escapeRegExp(ip)}(?![0-9a-fA-F:])`, 'i');
  if (ipv6Regex.test(translation)) {
    return true;
  }
  const expectedHextets = parseCanonicalIpv6Hextets(ip);
  if (!expectedHextets) return false;
  const { ips } = extractIps(translation);
  for (const foundIp of ips) {
    if (!foundIp.includes(':')) continue;
    const foundHextets = parseCanonicalIpv6Hextets(foundIp);
    if (foundHextets && sameIpv6Hextets(expectedHextets, foundHextets)) {
      return true;
    }
  }
  return false;
}

function matchPortInTranslation(translation: string, portToken: string): boolean {
  const protoMatch = portToken.match(/^(\d+)\/(tcp|udp)$/i);
  const colonMatch = portToken.match(/^:(\d+)$/);
  const keywordMatch = portToken.match(/^port\s+(\d+)$/i);
  const portNum = protoMatch?.[1] ?? colonMatch?.[1] ?? keywordMatch?.[1] ?? '';
  const proto = protoMatch?.[2]?.toLowerCase() ?? null;
  if (!portNum) return translation.includes(portToken);

  const hasPortWord = /端口|\bports?\b/i.test(translation);
  const hasColonPort = new RegExp(`(?<![\\d:]):${escapeRegExp(portNum)}(?!\\d)`).test(translation);
  const hasBarePortNum = new RegExp(`(?<!\\d)${escapeRegExp(portNum)}(?!\\d)`).test(translation);

  if (proto) {
    const hasExactSlash = new RegExp(
      `(?<!\\d)${escapeRegExp(portNum)}\\s*/\\s*${proto}(?![A-Za-z0-9_])`,
      'i',
    ).test(translation);
    if (hasExactSlash) return true;
    const hasProtoWord = new RegExp(`\\b${proto}\\b|${proto}`, 'i').test(translation);
    return hasProtoWord && (hasColonPort || (hasBarePortNum && hasPortWord));
  }

  return hasColonPort || (hasBarePortNum && hasPortWord);
}

function matchDateInTranslation(
  translation: string,
  date: { raw: string; year: number; month: number; day: number },
): boolean {
  const { year, month, day } = date;
  const monthPat = month < 10 ? `0?${month}` : `${month}`;
  const dayPat = day < 10 ? `0?${day}` : `${day}`;

  const numericDateRegex = new RegExp(
    `(?<!\\d)${year}[-/.]${monthPat}[-/.]${dayPat}(?!\\d)`,
  );
  if (numericDateRegex.test(translation)) {
    return true;
  }

  const zhFullRegex = new RegExp(
    `(?<!\\d)${year}\\s*年\\s*(?<!\\d)${monthPat}\\s*月\\s*(?<!\\d)${dayPat}\\s*[日号]`,
  );
  if (zhFullRegex.test(translation)) {
    return true;
  }

  const hasYear = new RegExp(`(?<!\\d)${year}(?!\\d)`).test(translation);
  if (hasYear) {
    const zhShortRegex = new RegExp(
      `(?<!\\d)${monthPat}\\s*月\\s*(?<!\\d)${dayPat}\\s*[日号]`,
    );
    if (zhShortRegex.test(translation)) {
      return true;
    }
  }

  const monthNames = NUMBER_TO_MONTH_NAMES[month] ?? [];
  if (monthNames.length > 0) {
    const monthAlts = monthNames.map((name) => `${escapeRegExp(name)}\\.?`).join('|');
    const enMonthDayYear = new RegExp(
      `\\b(?:${monthAlts})\\s+${dayPat}(?:st|nd|rd|th)?(?:\\s*,\\s*|\\s+)${year}\\b`,
      'i',
    );
    const enDayMonthYear = new RegExp(
      `\\b${dayPat}(?:st|nd|rd|th)?\\s+(?:${monthAlts})(?:\\s*,\\s*|\\s+)${year}\\b`,
      'i',
    );
    if (enMonthDayYear.test(translation) || enDayMonthYear.test(translation)) {
      return true;
    }
  }

  return false;
}

function matchVersionInTranslation(translation: string, version: string): boolean {
  // Named protocol/software version like "TLS 1.3", "HTTP/2", "TLSv1.3", "version 2.1"
  const namedMatch = version.match(/^([A-Za-z.-]+)(?:([/\s-]+)|v)(\d+(?:\.\d+)*)$/);
  if (namedMatch) {
    const prefix = namedMatch[1];
    const sep = namedMatch[2] ?? '';
    const digits = namedMatch[3];
    const digitsPat = escapeRegExp(digits);

    if (/^(?:version|ver\.?)$/i.test(prefix)) {
      const verRegex = new RegExp(
        `(?:version\\s+|ver\\.?\\s+|版本\\s*|v)?(?<![0-9.])${digitsPat}(?![0-9]|\\.[0-9])`,
        'i',
      );
      return verRegex.test(translation);
    }

    const sepPat = sep ? '[\\s/-]*v?' : '(?:v|[\\s/-]+)';
    const namedRegex = new RegExp(
      `${escapeRegExp(prefix)}${sepPat}${digitsPat}(?![0-9]|\\.[0-9])`,
      'i',
    );
    return namedRegex.test(translation);
  }

  // v-prefixed version: v1.2.3 or v5
  const vMatch = version.match(/^v(\d+(?:\.\d+)*)(.*)$/i);
  if (vMatch) {
    const digits = vMatch[1];
    const rest = vMatch[2] ?? '';
    if (digits.includes('.') || rest.length > 0) {
      const regex = new RegExp(
        `(?<![0-9.])v?${escapeRegExp(digits)}${escapeRegExp(rest)}(?![0-9]|\\.[0-9])`,
        'i',
      );
      return regex.test(translation);
    }
    const n = escapeRegExp(digits);
    const numVal = Number(digits);
    const cnList = Number.isInteger(numVal) ? CHINESE_SMALL_NUMERALS[numVal] : undefined;
    const cnVerPart = cnList ? `|第\\s*(?:${cnList.join('|')})\\s*版` : '';
    const singleVRegex = new RegExp(
      `(?:(?<![A-Za-z0-9.])v${n}(?![A-Za-z0-9]|\\.[A-Za-z0-9])|第\\s*${n}\\s*版|(?<!\\d)${n}\\s*版${cnVerPart})`,
      'i',
    );
    return singleVRegex.test(translation);
  }

  const bareRegex = new RegExp(`(?<![0-9.])v?${escapeRegExp(version)}(?![0-9]|\\.[0-9])`, 'i');
  return bareRegex.test(translation);
}

function buildCommaPermittedIntRegex(absIntStr: string): string {
  if (absIntStr.length <= 3) {
    return escapeRegExp(absIntStr);
  }
  const groups: string[] = [];
  let cursor = absIntStr.length;
  while (cursor > 0) {
    const start = Math.max(0, cursor - 3);
    groups.unshift(absIntStr.slice(start, cursor));
    cursor = start;
  }
  const grouped = groups.join('[,\\s]?');
  return `(?:${escapeRegExp(absIntStr)}|${grouped})`;
}

function buildNumberPattern(absNumStr: string): string {
  const dotIdx = absNumStr.indexOf('.');
  if (dotIdx === -1) {
    return `${buildCommaPermittedIntRegex(absNumStr)}(?:\\.0+)?`;
  }
  const intPart = absNumStr.slice(0, dotIdx);
  const fracPart = absNumStr.slice(dotIdx + 1);
  return `${buildCommaPermittedIntRegex(intPart)}\\.${escapeRegExp(fracPart)}0*`;
}

function matchChineseMultiplier(
  translation: string,
  absValue: number,
  divisor: number,
  unitChar: string,
  allowSmallChineseWords: boolean,
): boolean {
  const scaled = Number((absValue / divisor).toPrecision(12));
  if (!Number.isFinite(scaled) || scaled <= 0) return false;
  const scaledStr = String(scaled);
  // Require clean representation (at most 2 decimal places)
  if ((scaledStr.split('.')[1]?.length ?? 0) > 2) return false;

  const numPattern = buildNumberPattern(scaledStr);
  const arabicRegex = new RegExp(`(?<![\\d.]|\\d,)${numPattern}\\s*${unitChar}`);
  if (arabicRegex.test(translation)) {
    return true;
  }

  if (allowSmallChineseWords && Number.isInteger(scaled)) {
    const cnDigits = CHINESE_SMALL_NUMERALS[scaled];
    if (cnDigits) {
      for (const cn of cnDigits) {
        if (translation.includes(`${cn}${unitChar}`)) {
          return true;
        }
      }
    }
  }
  return false;
}

function matchNumberInTranslation(
  translation: string,
  anchor: { raw: string; normalized: string; value: number; isPercent: boolean },
): boolean {
  const absValue = Math.abs(anchor.value);
  const absNorm = anchor.normalized.replace(/%$/, '').replace(/^-/, '');
  const isNegative = anchor.value < 0;
  const signPrefix = isNegative ? '(?:-|负\\s*)' : '';
  const numPreBoundary = '(?<![\\d.]|\\d,)';
  const numPostBoundary = '(?![\\d]|,\\d{3}|\\.\\d)';

  if (anchor.isPercent) {
    const pctNumPat = buildNumberPattern(absNorm);
    const pctRegex = new RegExp(`${numPreBoundary}${signPrefix}${pctNumPat}\\s*[%％]`);
    if (pctRegex.test(translation)) return true;
    const zhPctRegex = new RegExp(`百分之\\s*${signPrefix}${pctNumPat}${numPostBoundary}`);
    if (zhPctRegex.test(translation)) return true;
    if (anchor.value === 100 && translation.includes('百分之百')) return true;
    return false;
  }

  // Exact numeric token (with optional commas / trailing .0*)
  const absPat = buildNumberPattern(absNorm);
  const exactRegex = new RegExp(`${numPreBoundary}${signPrefix}${absPat}${numPostBoundary}`);
  if (exactRegex.test(translation)) {
    return true;
  }

  // Shorthand k/M/B raw literal (e.g. 10k, 2.5M, 1.2B)
  const shorthandMatch = anchor.raw.match(/^(-?\d+(?:\.\d+)?)([kKMB])$/);
  if (shorthandMatch) {
    const rawPrefix = shorthandMatch[1].replace(/^-/, '');
    const suffixChar = shorthandMatch[2];
    const shortRegex = new RegExp(
      `${numPreBoundary}${signPrefix}${buildNumberPattern(rawPrefix)}\\s*${suffixChar}(?![A-Za-z0-9_])`,
      suffixChar.toLowerCase() === 'k' ? 'i' : '',
    );
    if (shortRegex.test(translation)) return true;
  }

  // Decimal 0.xx -> percentage equivalent (e.g., 0.70 -> 70% / 百分之70)
  if (!isNegative && anchor.value > 0 && anchor.value <= 1 && anchor.raw.includes('.')) {
    const pctValue = Number((anchor.value * 100).toPrecision(12));
    const pctPat = buildNumberPattern(String(pctValue));
    const pctRegex = new RegExp(`${numPreBoundary}${pctPat}\\s*[%％]`);
    const zhPctRegex = new RegExp(`百分之\\s*${pctPat}${numPostBoundary}`);
    if (pctRegex.test(translation) || zhPctRegex.test(translation)) {
      return true;
    }
  }

  if (isNegative) return false;

  // Chinese large unit equivalents: 千 / 万 / 百万 / 千万 / 亿
  if (absValue >= 100_000_000) {
    if (matchChineseMultiplier(translation, absValue, 100_000_000, '亿', true)) {
      return true;
    }
  }
  if (absValue >= 10_000_000) {
    if (matchChineseMultiplier(translation, absValue, 10_000_000, '千万', true)) {
      return true;
    }
  }
  if (absValue >= 1_000_000) {
    if (matchChineseMultiplier(translation, absValue, 1_000_000, '百万', true)) {
      return true;
    }
  }
  if (absValue >= 10_000) {
    if (matchChineseMultiplier(translation, absValue, 10_000, '万', true)) {
      return true;
    }
  }
  if (absValue >= 1_000 && absValue < 10_000 && absValue % 1_000 === 0) {
    if (matchChineseMultiplier(translation, absValue, 1_000, '千', true)) {
      return true;
    }
  }

  if (absValue === 0 && translation.includes('零')) {
    return true;
  }

  if (Number.isInteger(absValue) && absValue >= 1 && absValue <= 10) {
    const cnDigits = CHINESE_SMALL_NUMERALS[absValue];
    if (cnDigits) {
      for (const cn of cnDigits) {
        const cnMeasureRegex = new RegExp(
          `(?:第\\s*${cn}|${cn}[个次项条种步倍台组位名家层段页行天年周月小时分秒毫秒万千百遍])`,
        );
        if (cnMeasureRegex.test(translation)) {
          return true;
        }
      }
    }
  }

  return false;
}

function countPreservedListItems(sourceText: string, cleanTranslation: string): number {
  const lines = cleanTranslation.split(/\r?\n/);
  let explicitListLines = 0;
  let nonEmptyLines = 0;

  for (const line of lines) {
    if (line.trim().length > 0) {
      nonEmptyLines += 1;
    }
    if (/^\s*(?:[-*•●◦▪·]|\d+[.)、]|[（(]\d+[）)]|[①②③④⑤⑥⑦⑧⑨⑩])\s*\S/.test(line)) {
      explicitListLines += 1;
    }
  }

  const inlineMarkers =
    cleanTranslation.match(
      /(?:[①②③④⑤⑥⑦⑧⑨⑩]|（(?:[1-9]|1\d|20)）|\((?:[1-9]|1\d|20)\)|(?:^|[\s；;，,])(?:[1-9]|1\d|20)[.)、])/g,
    )?.length ?? 0;

  const sourceLines = sourceText
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0).length;
  const sourceListCount = countSourceListItems(sourceText);
  const nonListSourceLines = Math.max(0, sourceLines - sourceListCount);

  const lineAdjustedCount =
    nonListSourceLines === 0
      ? nonEmptyLines
      : Math.max(0, nonEmptyLines - Math.min(nonListSourceLines, 1));

  return Math.max(explicitListLines, inlineMarkers, lineAdjustedCount);
}

function matchTerminologyInTranslation(
  cleanTranslation: string,
  term: ConfirmedTermExpectation,
): boolean {
  const candidates = [term.targetTranslation, ...(term.alternatives ?? [])]
    .map((candidate) => candidate.trim())
    .filter((candidate) => candidate.length > 0);
  if (candidates.length === 0) return true;

  for (const candidate of candidates) {
    if (CJK_CHAR_REGEX.test(candidate)) {
      if (cleanTranslation.toLowerCase().includes(candidate.toLowerCase())) {
        return true;
      }
    } else {
      const regex = new RegExp(
        `(?<![A-Za-z0-9_-])${escapeRegExp(candidate).replace(/\s+/g, '\\s+')}(?![A-Za-z0-9_-])`,
        'i',
      );
      if (regex.test(cleanTranslation)) {
        return true;
      }
    }
  }
  return false;
}

function isUntranslatedEcho(cleanSource: string, cleanTranslation: string): boolean {
  if (!cleanTranslation || CJK_CHAR_REGEX.test(cleanTranslation)) {
    return false;
  }
  const sourceWords = cleanSource.match(/[A-Za-z]+/g) ?? [];
  const latinChars = cleanSource.match(/[A-Za-z]/g) ?? [];
  if (sourceWords.length < 6 || latinChars.length < 35) {
    return false;
  }
  const normSource = cleanSource.replace(/\s+/g, ' ').trim();
  const normTrans = cleanTranslation.replace(/\s+/g, ' ').trim();
  return normSource.length > 0 && normSource === normTrans;
}

function hasExtractableFactAnchors(anchors: TranslationFactAnchors): boolean {
  return (
    anchors.numbers.length > 0 ||
    anchors.dates.length > 0 ||
    anchors.ips.length > 0 ||
    anchors.urls.length > 0 ||
    anchors.ports.length > 0 ||
    anchors.versions.length > 0 ||
    anchors.codeSpans.length > 0 ||
    anchors.cliFlags.length > 0 ||
    anchors.listItemCount > 0 ||
    anchors.hasStrongNegation ||
    anchors.hasStrongConditional
  );
}

function buildResult(params: {
  accepted: boolean;
  tier: AcceptanceTier;
  status: TranslationQualityStatus;
  issues: QualityIssue[];
  alignmentAuthoritative: boolean;
  style?: string;
  anchors: TranslationFactAnchors;
}): SectionAcceptanceResult {
  const { accepted, tier, status, issues, alignmentAuthoritative, style, anchors } = params;

  const hasBlockingCode = (set: ReadonlySet<QualityIssueCode>): boolean =>
    issues.some((issue) => issue.severity === 'blocking' && set.has(issue.code));

  const checks: QualityChecksSummary = {
    completeness: !hasBlockingCode(COMPLETENESS_BLOCKING_CODES),
    structure: !hasBlockingCode(STRUCTURE_BLOCKING_CODES),
    facts: !hasBlockingCode(FACTS_BLOCKING_CODES),
    terminology: !issues.some(
      (issue) => issue.severity === 'blocking' && issue.code === 'TERMINOLOGY_VIOLATION',
    ),
    alignmentAuthoritative,
    semanticVerified: false,
  };

  const conciseFallbackRecommended =
    (style === 'concise' || style === 'plain') &&
    issues.some(
      (issue) => issue.severity === 'blocking' && CONCISE_FALLBACK_ISSUE_CODES.has(issue.code),
    );

  return {
    accepted,
    tier,
    status,
    checks,
    permissions: getAcceptancePermissions(tier),
    issues,
    conciseFallbackRecommended,
    anchors,
  };
}

export function evaluateSectionAcceptance(
  input: EvaluateSectionAcceptanceInput,
): SectionAcceptanceResult {
  const {
    sourceText,
    translationText,
    expectedCount = 1,
    style,
    alignmentSource,
    isLegacyCacheRead = false,
    isTruncatedUnclosed = false,
    lateDuplicateConflict = false,
    confirmedTerms,
    isUserRevised = false,
  } = input;

  const { anchors, conditionalDetails } = extractFactAnchorsWithMeta(sourceText);
  const issues: QualityIssue[] = [];
  const cleanTranslation = stripSafeInlineMarkup(translationText, {
    enableHighlights: true,
  }).trim();
  const cleanSource = stripSafeInlineMarkup(sourceText, {
    enableHighlights: true,
  }).trim();

  const isUnverifiedPositional =
    expectedCount > 1 &&
    (alignmentSource === 'positional_json' || alignmentSource === 'line_split');
  const alignmentAuthoritative =
    !lateDuplicateConflict &&
    alignmentSource !== 'legacy_cache' &&
    !isUnverifiedPositional;

  if (hasUnbalancedHighlightMarkup(translationText)) {
    issues.push({
      code: 'UNBALANCED_HIGHLIGHT_MARKUP',
      severity: 'warning',
      message: 'Highlight markup [[hl]]...[[/hl]] is unbalanced outside backtick spans.',
    });
  }

  if (isUserRevised) {
    if (!cleanTranslation) {
      issues.push({
        code: 'EMPTY_TRANSLATION',
        severity: 'blocking',
        message: 'User-revised translation is empty.',
      });
      return buildResult({
        accepted: false,
        tier: 'failed',
        status: 'failed',
        issues,
        alignmentAuthoritative: true,
        style,
        anchors,
      });
    }
    return buildResult({
      accepted: true,
      tier: 'accepted',
      status: 'user_revised',
      issues,
      alignmentAuthoritative: true,
      style,
      anchors,
    });
  }

  if (isTruncatedUnclosed) {
    issues.push({
      code: 'TRUNCATED_UNCLOSED',
      severity: 'blocking',
      message: 'Section translation was truncated before closing marker or terminal stop.',
    });
  }

  if (!cleanTranslation) {
    issues.push({
      code: 'EMPTY_TRANSLATION',
      severity: 'blocking',
      message: 'Section translation is empty.',
    });
  }

  if (lateDuplicateConflict) {
    issues.push({
      code: 'LATE_DUPLICATE_CONFLICT',
      severity: 'blocking',
      message: 'Section encountered a late duplicate marker conflict.',
    });
  }

  if (isUnverifiedPositional) {
    issues.push({
      code: 'UNVERIFIED_POSITIONAL_ALIGNMENT',
      severity: 'blocking',
      message: `Multi-section alignment '${alignmentSource}' lacks explicit section IDs.`,
    });
  }

  let checkedConfirmedTermCount = 0;

  if (cleanTranslation && !isTruncatedUnclosed) {
    if (isUntranslatedEcho(cleanSource, cleanTranslation)) {
      issues.push({
        code: 'UNTRANSLATED_ECHO',
        severity: 'blocking',
        message: 'Translation echoed source English prose verbatim without translating.',
      });
    }

    for (const span of anchors.codeSpans) {
      if (!matchCodeSpanInTranslation(cleanTranslation, span)) {
        issues.push({
          code: 'CODE_SPAN_MUTATED',
          severity: 'blocking',
          message: `Inline code span '${span}' was mutated or dropped.`,
          expected: span,
        });
      }
    }

    for (const flag of anchors.cliFlags) {
      if (!matchCliFlagInTranslation(cleanTranslation, flag)) {
        issues.push({
          code: 'COMMAND_OR_FLAG_DROPPED',
          severity: 'blocking',
          message: `CLI flag '${flag}' was dropped or altered.`,
          expected: flag,
        });
      }
    }

    for (const url of anchors.urls) {
      if (!matchUrlInTranslation(cleanTranslation, url)) {
        issues.push({
          code: 'URL_DROPPED',
          severity: 'blocking',
          message: `URL '${url}' was dropped or altered.`,
          expected: url,
        });
      }
    }

    for (const ip of anchors.ips) {
      if (!matchIpInTranslation(cleanTranslation, ip)) {
        issues.push({
          code: 'IP_DROPPED',
          severity: 'blocking',
          message: `IP address '${ip}' was dropped or altered.`,
          expected: ip,
        });
      }
    }

    for (const port of anchors.ports) {
      if (!matchPortInTranslation(cleanTranslation, port)) {
        issues.push({
          code: 'PORT_DROPPED',
          severity: 'blocking',
          message: `Port '${port}' was dropped or altered.`,
          expected: port,
        });
      }
    }

    for (const date of anchors.dates) {
      if (!matchDateInTranslation(cleanTranslation, date)) {
        issues.push({
          code: 'DATE_DROPPED',
          severity: 'blocking',
          message: `Date '${date.raw}' was dropped or altered.`,
          expected: date.raw,
        });
      }
    }

    for (const version of anchors.versions) {
      if (!matchVersionInTranslation(cleanTranslation, version)) {
        issues.push({
          code: 'VERSION_DROPPED',
          severity: 'blocking',
          message: `Version '${version}' was dropped or altered.`,
          expected: version,
        });
      }
    }

    for (const num of anchors.numbers) {
      if (!matchNumberInTranslation(cleanTranslation, num)) {
        issues.push({
          code: 'NUMBER_DROPPED',
          severity: 'blocking',
          message: `Number '${num.raw}' was dropped or altered.`,
          expected: num.raw,
        });
      }
    }

    if (anchors.listItemCount >= 2) {
      const preservedCount = countPreservedListItems(sourceText, cleanTranslation);
      if (preservedCount < anchors.listItemCount) {
        issues.push({
          code: 'LIST_COUNT_MISMATCH',
          severity: style === 'quick_summary' ? 'warning' : 'blocking',
          message: `Expected at least ${anchors.listItemCount} list items, found ${preservedCount}.`,
          expected: String(anchors.listItemCount),
          found: String(preservedCount),
        });
      }
    }

    if (anchors.hasStrongNegation) {
      let scrubbedNeg = cleanTranslation.replace(CHINESE_NEGATION_SCRUB_REGEX, ' ');
      for (const entry of SOURCE_LEXICAL_NEGATION_SCRUBS) {
        if (entry.sourcePattern.test(cleanSource)) {
          scrubbedNeg = scrubbedNeg.replace(entry.zhScrubPattern, ' ');
        }
      }
      if (!CHINESE_NEGATION_REGEX.test(scrubbedNeg)) {
        issues.push({
          code: 'NEGATION_DROPPED',
          severity: 'blocking',
          message: `Source negation (${anchors.negationCues.join(', ')}) was omitted in translation.`,
          expected: anchors.negationCues.join(', '),
        });
      }
    }

    if (anchors.hasStrongConditional) {
      const hasBlockingConditional = conditionalDetails.some((entry) => entry.blocking);
      const scrubbedCond = cleanTranslation.replace(CHINESE_CONDITIONAL_SCRUB_REGEX, ' ');

      if (hasBlockingConditional) {
        if (!CHINESE_STRICT_CONDITIONAL_REGEX.test(scrubbedCond)) {
          issues.push({
            code: 'CONDITIONAL_DROPPED',
            severity: 'blocking',
            message: `Strong conditional cue (${anchors.conditionalCues.join(', ')}) was omitted in translation.`,
            expected: anchors.conditionalCues.join(', '),
          });
        }
      } else if (!CHINESE_WEAK_CONDITIONAL_REGEX.test(scrubbedCond)) {
        issues.push({
          code: 'CONDITIONAL_DROPPED',
          severity: 'warning',
          message: `Conditional cue (${anchors.conditionalCues.join(', ')}) may have been omitted in translation.`,
          expected: anchors.conditionalCues.join(', '),
        });
      }
    }

    if (confirmedTerms && confirmedTerms.length > 0) {
      for (const term of confirmedTerms) {
        const sourceTerm = term.sourceTerm.trim();
        if (!sourceTerm) continue;
        const sourceTermRegex = new RegExp(
          `(?<![A-Za-z0-9_-])${escapeRegExp(sourceTerm).replace(/\s+/g, '\\s+')}(?![A-Za-z0-9_-])`,
          'i',
        );
        if (!sourceTermRegex.test(sourceText)) continue;
        checkedConfirmedTermCount += 1;
        if (!matchTerminologyInTranslation(cleanTranslation, term)) {
          issues.push({
            code: 'TERMINOLOGY_VIOLATION',
            severity: 'blocking',
            message: `Confirmed term '${sourceTerm}' must be translated as '${term.targetTranslation}'.`,
            expected: term.targetTranslation,
          });
        }
      }
    }
  }

  const hasBlocking = issues.some((issue) => issue.severity === 'blocking');
  const hasWarning = issues.some((issue) => issue.severity === 'warning');

  if (isLegacyCacheRead) {
    if (hasBlocking) {
      return buildResult({
        accepted: false,
        tier: 'legacy_flagged',
        status: 'potential_ambiguity',
        issues,
        alignmentAuthoritative,
        style,
        anchors,
      });
    }
    return buildResult({
      accepted: true,
      tier: 'legacy_revalidated_ok',
      status: hasWarning ? 'potential_ambiguity' : 'semantic_unverified',
      issues,
      alignmentAuthoritative,
      style,
      anchors,
    });
  }

  if (hasBlocking) {
    const hasHardNonAlignmentFailure = issues.some(
      (issue) =>
        issue.severity === 'blocking' &&
        issue.code !== 'LATE_DUPLICATE_CONFLICT' &&
        issue.code !== 'UNVERIFIED_POSITIONAL_ALIGNMENT',
    );
    const tier: AcceptanceTier = hasHardNonAlignmentFailure ? 'failed' : 'provisional';
    const status: TranslationQualityStatus = hasHardNonAlignmentFailure
      ? 'failed'
      : 'potential_ambiguity';

    return buildResult({
      accepted: false,
      tier,
      status,
      issues,
      alignmentAuthoritative,
      style,
      anchors,
    });
  }

  let acceptedStatus: TranslationQualityStatus;
  if (hasWarning) {
    acceptedStatus = 'potential_ambiguity';
  } else if (checkedConfirmedTermCount > 0) {
    acceptedStatus = 'terminology_passed';
  } else if (hasExtractableFactAnchors(anchors)) {
    acceptedStatus = 'facts_passed';
  } else if (expectedCount > 1 && alignmentAuthoritative) {
    acceptedStatus = 'structure_passed';
  } else {
    acceptedStatus = 'completeness_passed';
  }

  return buildResult({
    accepted: true,
    tier: 'accepted',
    status: acceptedStatus,
    issues,
    alignmentAuthoritative,
    style,
    anchors,
  });
}

function normalizeComparisonText(text: string): string {
  return stripSafeInlineMarkup(text, { enableHighlights: true })
    .replace(/\s+/g, ' ')
    .trim();
}

function collectSectionAnchorTokens(
  anchors: TranslationFactAnchors,
): Array<{ kind: string; key: string; matches: (translation: string) => boolean }> {
  const tokens: Array<{
    kind: string;
    key: string;
    matches: (translation: string) => boolean;
  }> = [];

  for (const span of anchors.codeSpans) {
    tokens.push({
      kind: 'code',
      key: `code:${span}`,
      matches: (tr) => matchCodeSpanInTranslation(tr, span),
    });
  }
  for (const flag of anchors.cliFlags) {
    tokens.push({
      kind: 'flag',
      key: `flag:${flag}`,
      matches: (tr) => matchCliFlagInTranslation(tr, flag),
    });
  }
  for (const url of anchors.urls) {
    tokens.push({
      kind: 'url',
      key: `url:${url}`,
      matches: (tr) => matchUrlInTranslation(tr, url),
    });
  }
  for (const ip of anchors.ips) {
    tokens.push({
      kind: 'ip',
      key: `ip:${ip}`,
      matches: (tr) => matchIpInTranslation(tr, ip),
    });
  }
  for (const port of anchors.ports) {
    tokens.push({
      kind: 'port',
      key: `port:${port}`,
      matches: (tr) => matchPortInTranslation(tr, port),
    });
  }
  for (const date of anchors.dates) {
    tokens.push({
      kind: 'date',
      key: `date:${date.year}-${date.month}-${date.day}`,
      matches: (tr) => matchDateInTranslation(tr, date),
    });
  }
  for (const version of anchors.versions) {
    tokens.push({
      kind: 'version',
      key: `ver:${version}`,
      matches: (tr) => matchVersionInTranslation(tr, version),
    });
  }
  for (const num of anchors.numbers) {
    tokens.push({
      kind: 'number',
      key: `num:${num.normalized}`,
      matches: (tr) => matchNumberInTranslation(tr, num),
    });
  }

  return tokens;
}

export function detectBatchStructuralIssues(params: {
  sources: readonly string[];
  translations: ReadonlyArray<string | undefined>;
  alignmentSource: SectionAlignmentSource;
  lateDuplicateIndices?: ReadonlySet<number>;
  duplicateRawIndices?: ReadonlySet<number>;
}): {
  hasBlockingMismatch: boolean;
  missingIndices: number[];
  duplicateConflictedIndices: number[];
  suspectedSwapOrDuplicateIndices: number[];
} {
  const {
    sources,
    translations,
    alignmentSource,
    lateDuplicateIndices,
    duplicateRawIndices,
  } = params;

  const missingIndices: number[] = [];
  const cleanTranslations: string[] = [];
  const normSources: string[] = [];
  const normTranslations: string[] = [];

  for (let i = 0; i < sources.length; i += 1) {
    const rawTr = translations[i] ?? '';
    const cleanTr = normalizeComparisonText(rawTr);
    cleanTranslations.push(cleanTr);
    normSources.push(normalizeComparisonText(sources[i]));
    normTranslations.push(cleanTr);
    if (!cleanTr) {
      missingIndices.push(i);
    }
  }

  const duplicateConflictedSet = new Set<number>();
  if (lateDuplicateIndices) {
    for (const idx of lateDuplicateIndices) {
      if (Number.isInteger(idx) && idx >= 0 && idx < sources.length) {
        duplicateConflictedSet.add(idx);
      }
    }
  }
  if (duplicateRawIndices) {
    for (const idx of duplicateRawIndices) {
      if (Number.isInteger(idx) && idx >= 0 && idx < sources.length) {
        duplicateConflictedSet.add(idx);
      }
    }
  }
  const duplicateConflictedIndices = Array.from(duplicateConflictedSet).sort((a, b) => a - b);

  const suspectedSet = new Set<number>();

  // 1. Equal-count identical translations across distinct non-trivial sources
  const byNormTranslation = new Map<string, number[]>();
  for (let i = 0; i < normTranslations.length; i += 1) {
    const nt = normTranslations[i];
    if (!nt) continue;
    if (nt.length < 4 && !CJK_CHAR_REGEX.test(nt)) continue;
    const list = byNormTranslation.get(nt) ?? [];
    list.push(i);
    byNormTranslation.set(nt, list);
  }
  for (const indices of byNormTranslation.values()) {
    if (indices.length < 2) continue;
    for (let a = 0; a < indices.length; a += 1) {
      for (let b = a + 1; b < indices.length; b += 1) {
        const idxA = indices[a];
        const idxB = indices[b];
        if (normSources[idxA] !== normSources[idxB]) {
          suspectedSet.add(idxA);
          suspectedSet.add(idxB);
        }
      }
    }
  }

  // 2. Cross-section anchor swap/merge detection
  if (sources.length > 1) {
    const sourceAnchors = sources.map((src) => extractFactAnchors(src));
    const sourceAnchorTokens = sourceAnchors.map((anc) => collectSectionAnchorTokens(anc));
    const sourceTokenKeySets = sourceAnchorTokens.map(
      (tokens) => new Set(tokens.map((token) => token.key)),
    );

    for (let i = 0; i < sources.length; i += 1) {
      const trI = cleanTranslations[i];
      if (!trI) continue;

      const missingFromI = sourceAnchorTokens[i].filter((token) => !token.matches(trI));
      const listMismatchOnI =
        sourceAnchors[i].listItemCount >= 2 &&
        countPreservedListItems(sources[i], trI) < sourceAnchors[i].listItemCount;

      if (missingFromI.length === 0 && !listMismatchOnI) {
        continue;
      }

      for (let j = 0; j < sources.length; j += 1) {
        if (i === j) continue;
        const trJ = cleanTranslations[j];
        if (!trJ) continue;

        const unmatchedForeignAnchorFoundInJ = missingFromI.some(
          (token) => !sourceTokenKeySets[j].has(token.key) && token.matches(trJ),
        );
        const listMovedToJ =
          listMismatchOnI &&
          sourceAnchors[j].listItemCount < sourceAnchors[i].listItemCount &&
          countPreservedListItems(sources[j], trJ) >= sourceAnchors[i].listItemCount;

        if (unmatchedForeignAnchorFoundInJ || listMovedToJ) {
          suspectedSet.add(i);
          suspectedSet.add(j);
        }
      }
    }
  }

  const suspectedSwapOrDuplicateIndices = Array.from(suspectedSet).sort((a, b) => a - b);

  const isUnverifiedMultiPositional =
    sources.length > 1 &&
    (alignmentSource === 'positional_json' || alignmentSource === 'line_split');
  const hasExtraTranslations = translations.length > sources.length;

  const hasBlockingMismatch =
    missingIndices.length > 0 ||
    duplicateConflictedIndices.length > 0 ||
    suspectedSwapOrDuplicateIndices.length > 0 ||
    isUnverifiedMultiPositional ||
    hasExtraTranslations;

  return {
    hasBlockingMismatch,
    missingIndices,
    duplicateConflictedIndices,
    suspectedSwapOrDuplicateIndices,
  };
}
