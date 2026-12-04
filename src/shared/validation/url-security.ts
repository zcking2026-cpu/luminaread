const MAX_LLM_URL_LENGTH = 2048;

// ASCII C0 control chars (0x00-0x1F) and DEL (0x7F)
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/;
const WHITESPACE_REGEX = /\s/;
const STRICT_DECIMAL_OCTET_REGEX = /^(?:0|[1-9]\d{0,2})$/;
const CANONICAL_DOTTED_IPV4_REGEX = /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/;
const HEX_HXTET_REGEX = /^[0-9a-f]{1,4}$/;
const PERMITTED_ENDPOINT_QUERY = '?alt=sse';
const DNR_FILTER_META_CHAR_REGEX = /[*|^]/;

export type ValidateLlmBaseUrlResult =
  | {
      ok: true;
      url: URL;
      origin: string;
      originPattern: string;
      normalizedBaseUrl: string;
      isLocalOrLan: boolean;
    }
  | {
      ok: false;
      code: 'INVALID_URL';
      error: string;
    };

export type ResolveAndValidateLlmEndpointResult =
  | {
      ok: true;
      endpointUrl: string;
      url: URL;
      origin: string;
      originPattern: string;
      pathname: string;
      isLocalOrLan: boolean;
    }
  | {
      ok: false;
      code: 'INVALID_URL';
      error: string;
    };

function normalizeHostnameInput(hostname: string): string {
  let host = hostname.trim().toLowerCase();
  if (!host) return '';
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  if (host.includes(':')) {
    const zoneIdx = host.indexOf('%');
    if (zoneIdx >= 0) {
      host = host.slice(0, zoneIdx);
    }
  } else if (host.endsWith('.') && !host.endsWith('..')) {
    host = host.slice(0, -1);
  }
  return host;
}

function parseStrictDottedIpv4(input: string): [number, number, number, number] | null {
  const parts = input.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!STRICT_DECIMAL_OCTET_REGEX.test(part)) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    octets.push(value);
  }
  return [octets[0], octets[1], octets[2], octets[3]];
}

/**
 * Parses WHATWG-compatible IPv4 numeric literals including decimal, octal, hex,
 * and 1/2/3/4-part shorthand (e.g., `0`, `0xa9fea9fe`, `2852039166`,
 * `0251.0376.0251.0376`, `169.254.43518`, `127.1`).
 */
function parseWhatwgIpv4Number(part: string): number | null {
  if (!part) return null;
  if (part.startsWith('0x')) {
    const hexBody = part.slice(2);
    if (hexBody.length === 0) return 0;
    if (!/^[0-9a-f]+$/.test(hexBody)) return null;
    const value = Number.parseInt(hexBody, 16);
    return Number.isSafeInteger(value) ? value : null;
  }
  if (part.startsWith('0') && part.length > 1) {
    if (!/^[0-7]+$/.test(part)) return null;
    const value = Number.parseInt(part, 8);
    return Number.isSafeInteger(value) ? value : null;
  }
  if (!/^[0-9]+$/.test(part)) return null;
  const value = Number.parseInt(part, 10);
  return Number.isSafeInteger(value) ? value : null;
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  if (!host || host.includes(':')) return null;
  const parts = host.split('.');
  if (parts.length < 1 || parts.length > 4) return null;

  const numbers: number[] = [];
  for (const part of parts) {
    const parsed = parseWhatwgIpv4Number(part);
    if (parsed === null || parsed < 0) return null;
    numbers.push(parsed);
  }

  for (let i = 0; i < numbers.length - 1; i += 1) {
    if (numbers[i] > 255) return null;
  }

  const last = numbers[numbers.length - 1];
  const maxLast = 256 ** (5 - numbers.length);
  if (last >= maxLast) return null;

  let ipv4 = last;
  for (let i = 0; i < numbers.length - 1; i += 1) {
    ipv4 += numbers[i] * 256 ** (3 - i);
  }

  const unsigned = ipv4 >>> 0;
  return [
    (unsigned >>> 24) & 0xff,
    (unsigned >>> 16) & 0xff,
    (unsigned >>> 8) & 0xff,
    unsigned & 0xff,
  ];
}

function parseIpv6GroupSide(
  segmentStr: string,
  allowTrailingIpv4: boolean,
): number[] | null {
  if (segmentStr === '') return [];
  const tokens = segmentStr.split(':');
  const groups: number[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) return null;

    if (token.includes('.')) {
      if (!allowTrailingIpv4 || i !== tokens.length - 1) return null;
      const ipv4 = parseStrictDottedIpv4(token);
      if (!ipv4) return null;
      groups.push(((ipv4[0] << 8) | ipv4[1]) & 0xffff);
      groups.push(((ipv4[2] << 8) | ipv4[3]) & 0xffff);
      continue;
    }

    if (!HEX_HXTET_REGEX.test(token)) return null;
    groups.push(Number.parseInt(token, 16));
  }

  return groups;
}

function parseIpv6Hextets(
  host: string,
): [number, number, number, number, number, number, number, number] | null {
  if (!host || !host.includes(':')) return null;
  if (host.includes(':::')) return null;

  const doubleColonParts = host.split('::');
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

function extractIpv4MappedOctets(
  hextets: [number, number, number, number, number, number, number, number],
): [number, number, number, number] | null {
  if (
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff
  ) {
    return [
      (hextets[6] >>> 8) & 0xff,
      hextets[6] & 0xff,
      (hextets[7] >>> 8) & 0xff,
      hextets[7] & 0xff,
    ];
  }
  return null;
}

function isBlockedIpv4Octets(octets: [number, number, number, number]): boolean {
  const [a, b] = octets;
  // 0.0.0.0/8 (unspecified / "this host on this network")
  if (a === 0) return true;
  // 169.254.0.0/16 (cloud metadata / IPv4 link-local)
  if (a === 169 && b === 254) return true;
  return false;
}

function isLocalOrPrivateIpv4Octets(octets: [number, number, number, number]): boolean {
  const [a, b] = octets;
  // 127.0.0.0/8 (loopback)
  if (a === 127) return true;
  // 10.0.0.0/8 (RFC 1918)
  if (a === 10) return true;
  // 172.16.0.0/12 (RFC 1918)
  if (a === 172 && b >= 16 && b <= 31) return true;
  // 192.168.0.0/16 (RFC 1918)
  if (a === 192 && b === 168) return true;
  return false;
}

export function isBlockedMetadataOrUnspecifiedHost(hostname: string): boolean {
  const host = normalizeHostnameInput(hostname);
  if (!host) return false;

  const ipv4 = parseIpv4Octets(host);
  if (ipv4) {
    return isBlockedIpv4Octets(ipv4);
  }

  const ipv6 = parseIpv6Hextets(host);
  if (ipv6) {
    // :: (unspecified IPv6)
    if (ipv6.every((group) => group === 0)) {
      return true;
    }

    // fe80::/10 (IPv6 link-local: fe80..febf)
    if ((ipv6[0] & 0xffc0) === 0xfe80) {
      return true;
    }

    // fd00:ec2::/112 (AWS EC2 IPv6 IMDS endpoint fd00:ec2::254 & metadata prefix)
    // Checked BEFORE any ULA (fc00::/7) LAN allowance.
    if (
      ipv6[0] === 0xfd00 &&
      ipv6[1] === 0x0ec2 &&
      ipv6[2] === 0 &&
      ipv6[3] === 0 &&
      ipv6[4] === 0 &&
      ipv6[5] === 0 &&
      ipv6[6] === 0
    ) {
      return true;
    }

    // Reject ALL IPv4-mapped IPv6 addresses (::ffff:a.b.c.d / ::ffff:xxxx:yyyy),
    // including loopback/private/public mapped spellings.
    const mappedIpv4 = extractIpv4MappedOctets(ipv6);
    if (mappedIpv4) {
      return true;
    }

    // Deprecated IPv4-compatible IPv6 targeting link-local/metadata (::169.254.x.x)
    if (
      ipv6[0] === 0 &&
      ipv6[1] === 0 &&
      ipv6[2] === 0 &&
      ipv6[3] === 0 &&
      ipv6[4] === 0 &&
      ipv6[5] === 0 &&
      ipv6[6] === 0xa9fe
    ) {
      return true;
    }
  }

  return false;
}

export function isLocalOrPrivateHostname(hostname: string): boolean {
  if (isBlockedMetadataOrUnspecifiedHost(hostname)) {
    return false;
  }

  const host = normalizeHostnameInput(hostname);
  if (!host) return false;

  if (
    host === 'localhost' ||
    (host.endsWith('.localhost') &&
      host.length > '.localhost'.length &&
      !host.startsWith('.') &&
      !host.includes('..'))
  ) {
    return true;
  }

  if (
    host.endsWith('.local') &&
    host.length > '.local'.length &&
    !host.startsWith('.') &&
    !host.includes('..')
  ) {
    return true;
  }

  const ipv4 = parseIpv4Octets(host);
  if (ipv4) {
    return isLocalOrPrivateIpv4Octets(ipv4);
  }

  const ipv6 = parseIpv6Hextets(host);
  if (ipv6) {
    // ::1 (IPv6 loopback)
    if (
      ipv6[0] === 0 &&
      ipv6[1] === 0 &&
      ipv6[2] === 0 &&
      ipv6[3] === 0 &&
      ipv6[4] === 0 &&
      ipv6[5] === 0 &&
      ipv6[6] === 0 &&
      ipv6[7] === 1
    ) {
      return true;
    }

    // fc00::/7 (IPv6 unique local addresses: fc00..fdff, excluding blocked prefixes above)
    if ((ipv6[0] & 0xfe00) === 0xfc00) {
      return true;
    }
  }

  return false;
}

const PRIVATE_EXPORT_DNS_LABELS = [
  'home.arpa',
  'local',
  'localhost',
  'internal',
  'lan',
  'home',
  'corp',
  'intranet',
  'localdomain',
  'private',
] as const;

/**
 * Classifies single-label intranet hostnames (e.g. `intranet`, `wiki`) and
 * local-only/private DNS suffixes (e.g. `home.arpa`, `.local`, `.internal`)
 * for export redaction without changing transport SSRF/cleartext rules.
 */
export function isPrivateOrIntranetDnsHostname(hostname: string): boolean {
  const host = normalizeHostnameInput(hostname);
  if (!host) return true;
  if (isLocalOrPrivateHostname(host) || isBlockedMetadataOrUnspecifiedHost(host)) {
    return true;
  }
  if (!host.includes(':') && !host.includes('.')) {
    return true;
  }
  return PRIVATE_EXPORT_DNS_LABELS.some(
    (label) => host === label || host.endsWith(`.${label}`),
  );
}

function hasDecodedPathTraversalOrBackslash(pathname: string): boolean {
  if (pathname.includes('\\') || pathname.includes('..')) {
    return true;
  }

  let current = pathname;
  for (let pass = 0; pass < 2; pass += 1) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      return true;
    }

    if (
      decoded.includes('\\') ||
      CONTROL_CHAR_REGEX.test(decoded) ||
      decoded.split('/').some((segment) => segment === '..')
    ) {
      return true;
    }

    if (decoded === current) {
      break;
    }
    current = decoded;
  }

  return false;
}

/**
 * Returns true when a pathname (raw or percent-decoded) contains Chrome DNR
 * `urlFilter` metacharacters (`*`, `|`, `^`) or malformed percent-encoding.
 */
export function hasDnrFilterMetaChars(pathname: string): boolean {
  if (DNR_FILTER_META_CHAR_REGEX.test(pathname)) {
    return true;
  }

  let current = pathname;
  for (let pass = 0; pass < 2; pass += 1) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      return true;
    }

    if (DNR_FILTER_META_CHAR_REGEX.test(decoded)) {
      return true;
    }

    if (decoded === current) {
      break;
    }
    current = decoded;
  }

  return false;
}

function extractRawPath(rawUrl: string): string {
  const schemeEnd = rawUrl.indexOf('://');
  if (schemeEnd < 0) return '';
  const afterScheme = rawUrl.slice(schemeEnd + 3);
  const pathStart = afterScheme.indexOf('/');
  return pathStart >= 0 ? afterScheme.slice(pathStart) : '';
}

function extractRawAuthorityHost(rawUrl: string): string {
  const schemeEnd = rawUrl.indexOf('://');
  if (schemeEnd < 0) return '';
  const afterScheme = rawUrl.slice(schemeEnd + 3);
  const pathStart = afterScheme.search(/[/?#]/);
  const authority = pathStart >= 0 ? afterScheme.slice(0, pathStart) : afterScheme;
  if (!authority) return '';
  if (authority.startsWith('[')) {
    const closingBracket = authority.indexOf(']');
    return closingBracket >= 0 ? authority.slice(0, closingBracket + 1) : authority;
  }
  const colonIndex = authority.indexOf(':');
  return colonIndex >= 0 ? authority.slice(0, colonIndex) : authority;
}

function hasAuthorityAtSign(rawUrl: string): boolean {
  const schemeEnd = rawUrl.indexOf('://');
  if (schemeEnd < 0) return false;
  const afterScheme = rawUrl.slice(schemeEnd + 3);
  const pathStart = afterScheme.search(/[/?#]/);
  const authority = pathStart >= 0 ? afterScheme.slice(0, pathStart) : afterScheme;
  return authority.includes('@');
}

function invalidUrl(error: string): { ok: false; code: 'INVALID_URL'; error: string } {
  return { ok: false, code: 'INVALID_URL', error };
}

export function validateLlmBaseUrl(rawUrl: string): ValidateLlmBaseUrlResult {
  if (typeof rawUrl !== 'string') {
    return invalidUrl('API Base URL 必须是字符串。');
  }

  if (CONTROL_CHAR_REGEX.test(rawUrl)) {
    return invalidUrl('API Base URL 包含非法控制字符。');
  }

  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return invalidUrl('API Base URL 不能为空。');
  }

  if (trimmed.length > MAX_LLM_URL_LENGTH || rawUrl.length > MAX_LLM_URL_LENGTH) {
    return invalidUrl(`API Base URL 长度不能超过 ${MAX_LLM_URL_LENGTH} 个字符。`);
  }

  if (WHITESPACE_REGEX.test(trimmed)) {
    return invalidUrl('API Base URL 不能包含空白字符。');
  }

  if (!/^https?:\/\//i.test(trimmed)) {
    return invalidUrl('API Base URL 仅允许 http:// 或 https:// 协议。');
  }

  if (trimmed.includes('?') || trimmed.includes('#')) {
    return invalidUrl('API Base URL 不能包含查询参数（?）或锚点（#）。');
  }

  if (trimmed.includes('\\') || trimmed.includes('..')) {
    return invalidUrl('API Base URL 不能包含路径穿越（..）或反斜杠（\\）。');
  }

  if (hasAuthorityAtSign(trimmed)) {
    return invalidUrl('API Base URL 不能包含内嵌认证信息（user:pass@）。');
  }

  const rawPath = extractRawPath(trimmed);
  if (rawPath && hasDecodedPathTraversalOrBackslash(rawPath)) {
    return invalidUrl('API Base URL 包含非法路径编码或路径穿越。');
  }
  if (rawPath && hasDnrFilterMetaChars(rawPath)) {
    return invalidUrl('模型 API 路径不能包含通配或保留字符（*、|、^）。');
  }

  const rawAuthorityHost = extractRawAuthorityHost(trimmed);

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return invalidUrl('API Base URL 格式无效。');
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return invalidUrl('API Base URL 仅允许 http:// 或 https:// 协议。');
  }

  if (!url.hostname || url.origin === 'null') {
    return invalidUrl('API Base URL 缺少有效主机名。');
  }

  if (hasDnrFilterMetaChars(rawAuthorityHost) || hasDnrFilterMetaChars(url.hostname)) {
    return invalidUrl('模型 API 主机名不能包含通配或保留字符（*、|、^）。');
  }

  if (
    parseStrictDottedIpv4(url.hostname) !== null &&
    (!CANONICAL_DOTTED_IPV4_REGEX.test(rawAuthorityHost) || rawAuthorityHost !== url.hostname)
  ) {
    return invalidUrl('IPv4 地址必须使用标准十进制点分四段格式（如 127.0.0.1）。');
  }

  if (url.username !== '' || url.password !== '') {
    return invalidUrl('API Base URL 不能包含内嵌认证信息（user:pass@）。');
  }

  if (url.search !== '' || url.hash !== '') {
    return invalidUrl('API Base URL 不能包含查询参数或锚点。');
  }

  if (hasDecodedPathTraversalOrBackslash(url.pathname)) {
    return invalidUrl('API Base URL 包含非法路径编码或路径穿越。');
  }
  if (hasDnrFilterMetaChars(url.pathname)) {
    return invalidUrl('模型 API 路径不能包含通配或保留字符（*、|、^）。');
  }

  if (isBlockedMetadataOrUnspecifiedHost(url.hostname)) {
    return invalidUrl(
      '禁止访问云元数据、链路本地、未指定或 IPv4 映射 IPv6 地址（如 169.254.x.x、fd00:ec2::254、0.0.0.0、::、::ffff:...）。',
    );
  }

  const isLocalOrLan = isLocalOrPrivateHostname(url.hostname);
  if (!isLocalOrLan && url.protocol !== 'https:') {
    return invalidUrl('公网 API Base URL 必须使用 https:// 协议。');
  }

  const normalizedPath = url.pathname.replace(/\/+$/, '');
  const origin = url.origin;
  const originPattern = `${origin}/*`;
  const normalizedBaseUrl = `${origin}${normalizedPath}`;

  return {
    ok: true,
    url,
    origin,
    originPattern,
    normalizedBaseUrl,
    isLocalOrLan,
  };
}

export function resolveAndValidateLlmEndpoint(
  baseUrl: string,
  endpointSuffix: string,
): ResolveAndValidateLlmEndpointResult {
  const base = validateLlmBaseUrl(baseUrl);
  if (!base.ok) {
    return base;
  }

  if (typeof endpointSuffix !== 'string') {
    return invalidUrl('API endpoint 后缀必须是字符串。');
  }

  if (CONTROL_CHAR_REGEX.test(endpointSuffix) || WHITESPACE_REGEX.test(endpointSuffix)) {
    return invalidUrl('API endpoint 后缀包含非法空白或控制字符。');
  }

  if (endpointSuffix.length > 0) {
    if (!endpointSuffix.startsWith('/') || endpointSuffix.startsWith('//')) {
      return invalidUrl('API endpoint 后缀必须以单个 "/" 开头。');
    }

    if (
      endpointSuffix.includes('..') ||
      endpointSuffix.includes('\\') ||
      endpointSuffix.includes('#')
    ) {
      return invalidUrl('API endpoint 后缀包含非法字符（..、\\ 或 #）。');
    }

    const queryIndex = endpointSuffix.indexOf('?');
    const suffixPath = queryIndex >= 0 ? endpointSuffix.slice(0, queryIndex) : endpointSuffix;
    const suffixQuery = queryIndex >= 0 ? endpointSuffix.slice(queryIndex) : '';

    if (suffixQuery !== '' && suffixQuery !== PERMITTED_ENDPOINT_QUERY) {
      return invalidUrl('API endpoint 后缀不允许携带非白名单查询参数。');
    }

    if (hasDecodedPathTraversalOrBackslash(suffixPath)) {
      return invalidUrl('API endpoint 后缀包含非法路径编码或路径穿越。');
    }
  }

  const candidate = `${base.normalizedBaseUrl}${endpointSuffix}`;
  if (candidate.length > MAX_LLM_URL_LENGTH) {
    return invalidUrl(`完整 API URL 长度不能超过 ${MAX_LLM_URL_LENGTH} 个字符。`);
  }

  let resolved: URL;
  try {
    resolved = new URL(candidate);
  } catch {
    return invalidUrl('解析 API endpoint 失败。');
  }

  if (
    resolved.protocol !== base.url.protocol ||
    resolved.origin !== base.origin ||
    resolved.username !== '' ||
    resolved.password !== '' ||
    resolved.hash !== ''
  ) {
    return invalidUrl('API endpoint 解析结果与 Base URL 的安全边界不一致。');
  }

  if (resolved.search !== '' && resolved.search !== PERMITTED_ENDPOINT_QUERY) {
    return invalidUrl('API endpoint 查询参数超出允许范围。');
  }

  if (hasDecodedPathTraversalOrBackslash(resolved.pathname)) {
    return invalidUrl('API endpoint 路径包含非法编码或穿越片段。');
  }

  const baseNormalizedPath = base.url.pathname.replace(/\/+$/, '');
  if (
    baseNormalizedPath !== '' &&
    resolved.pathname !== baseNormalizedPath &&
    !resolved.pathname.startsWith(`${baseNormalizedPath}/`)
  ) {
    return invalidUrl('API endpoint 路径逃逸出 Base URL 前缀。');
  }

  return {
    ok: true,
    endpointUrl: resolved.toString(),
    url: resolved,
    origin: base.origin,
    originPattern: base.originPattern,
    pathname: resolved.pathname,
    isLocalOrLan: base.isLocalOrLan,
  };
}

export function sanitizeHttpUrl(rawUrl: string | undefined | null): string | null {
  if (typeof rawUrl !== 'string') return null;
  if (CONTROL_CHAR_REGEX.test(rawUrl)) return null;

  const trimmed = rawUrl.trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (!parsed.hostname || parsed.origin === 'null') {
      return null;
    }
    return trimmed;
  } catch {
    return null;
  }
}

export function normalizeOriginPattern(rawUrl: string): string | null {
  const sanitized = sanitizeHttpUrl(rawUrl);
  if (!sanitized) return null;

  try {
    const parsed = new URL(sanitized);
    if (!parsed.hostname || parsed.origin === 'null' || hasDnrFilterMetaChars(parsed.hostname)) {
      return null;
    }
    return `${parsed.origin}/*`;
  } catch {
    return null;
  }
}
