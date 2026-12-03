import { describe, it, expect } from 'vitest';
import * as limits from '../../src/shared/validation/limits';
import {
  isBlockedMetadataOrUnspecifiedHost,
  isLocalOrPrivateHostname,
  normalizeOriginPattern,
  resolveAndValidateLlmEndpoint,
  sanitizeHttpUrl,
  validateLlmBaseUrl,
} from '../../src/shared/validation/url-security';

describe('validation limits', () => {
  it('exports all required Phase 1 security and resource limit constants with exact values', () => {
    expect(limits).toMatchObject({
      MAX_BATCH_TEXTS: 24,
      MAX_BATCH_ITEM_CHARS: 4000,
      MAX_CACHE_LOOKUP_ITEM_CHARS: 24000,
      MAX_BATCH_TOTAL_CHARS: 16000,
      MAX_CONTEXT_BEFORE_CHARS: 2000,
      MAX_PAGE_TITLE_CHARS: 200,
      MAX_WORD_CHARS: 120,
      MAX_SENTENCE_CHARS: 2000,
      MAX_PARAGRAPH_CHARS: 3000,
      MAX_QUICK_TEXT_CHARS: 4000,
      MAX_QUESTION_CHARS: 1500,
      MAX_USER_IMITATION_CHARS: 3000,
      MAX_USER_NOTE_CHARS: 2000,
      MAX_FOLLOWUP_HISTORY_TURNS: 12,
      MAX_FOLLOWUP_TURN_CHARS: 3000,
      MAX_PERSISTED_FOLLOWUP_TURNS: 40,
      MAX_MUTED_DOMAINS: 200,
      MAX_HIDDEN_DOCK_DOMAINS: 200,
      MAX_CUSTOM_MODEL_PRICING: 100,
      MAX_SITE_AUTO_ATTACH_ORIGINS: 200,
      MAX_CONCURRENT_STREAMS_PER_TAB: 3,
      MAX_CONCURRENT_LLM_TASKS_GLOBAL: 6,
      MAX_CONCURRENT_DIAGNOSTIC_TASKS: 1,
      LLM_STREAM_TIMEOUT_MS: 90_000,
      LLM_DIAGNOSTIC_TIMEOUT_MS: 20_000,
      MAX_STREAM_RESPONSE_BYTES: 2 * 1024 * 1024,
      MAX_JSON_RESPONSE_BYTES: 512 * 1024,
      MAX_ERROR_BODY_BYTES: 32 * 1024,
      MAX_EXPORT_BUNDLE_BYTES: 10 * 1024 * 1024,
      MAX_IMPORT_WORDS: 10_000,
      MAX_IMPORT_SENTENCES: 10_000,
    });

    for (const [key, value] of Object.entries(limits)) {
      expect(typeof value, `${key} should be a number`).toBe('number');
      expect(Number.isInteger(value) && value > 0, `${key} should be a positive integer`).toBe(
        true,
      );
    }
  });
});

describe('hostname classification', () => {
  it('blocks cloud metadata, link-local, unspecified, and obfuscated/mapped variants', () => {
    const blockedHosts = [
      '0.0.0.0',
      '0',
      '0x0',
      '0000',
      '0.1.2.3',
      '::',
      '[::]',
      '0:0:0:0:0:0:0:0',
      '169.254.169.254',
      '169.254.0.1',
      '169.254.255.254',
      '169.254.169.254.',
      '0xa9fea9fe',
      '2852039166',
      '0251.0376.0251.0376',
      '169.254.43518',
      'fe80::1',
      '[fe80::1]',
      'FE80::1',
      'febf:ffff::1',
      'fe80::1%eth0',
      'fd00:ec2::254',
      '[fd00:ec2::254]',
      'FD00:EC2::254',
      'fd00:0ec2:0:0:0:0:0:254',
      'fd00:ec2::1',
      '::ffff:169.254.169.254',
      '[::ffff:169.254.169.254]',
      '::ffff:a9fe:a9fe',
      '[::ffff:a9fe:a9fe]',
      '0:0:0:0:0:ffff:a9fe:a9fe',
      '::ffff:0.0.0.0',
      '::ffff:0:0',
      '[::ffff:0:0]',
      '::ffff:127.0.0.1',
      '[::ffff:127.0.0.1]',
      '::ffff:7f00:1',
      '::ffff:10.0.0.1',
      '::ffff:0a00:0001',
      '::ffff:172.16.0.1',
      '::ffff:ac10:0001',
      '::ffff:ac1f:ffff',
      '::ffff:192.168.1.5',
      '::ffff:c0a8:0105',
      '::ffff:8.8.8.8',
      '::ffff:ac20:0001',
    ];

    for (const host of blockedHosts) {
      expect(isBlockedMetadataOrUnspecifiedHost(host), `should block ${host}`).toBe(true);
      expect(isLocalOrPrivateHostname(host), `blocked ${host} must not be local/private`).toBe(
        false,
      );
    }
  });

  it('recognizes canonical loopback, RFC 1918, non-metadata ULA, .localhost, and .local hosts', () => {
    const localHosts = [
      'localhost',
      'LOCALHOST',
      'localhost.',
      'ollama.localhost',
      'sub.api.localhost',
      '127.0.0.1',
      '127.0.1.1',
      '127.255.255.254',
      '::1',
      '[::1]',
      '10.0.0.1',
      '10.255.255.254',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.0.1',
      '192.168.1.5',
      'fc00::1',
      '[fc00::1]',
      'fd12:3456:789a::1',
      'macbook.local',
      'macbook.local.',
    ];

    for (const host of localHosts) {
      expect(isBlockedMetadataOrUnspecifiedHost(host), `should not block ${host}`).toBe(false);
      expect(isLocalOrPrivateHostname(host), `should classify ${host} as local/private`).toBe(true);
    }
  });

  it('does not misclassify public hosts or malformed suffixes as local/private', () => {
    const publicHosts = [
      'api.openai.com',
      'notlocalhost',
      '.localhost',
      '.local',
      '172.15.255.255',
      '172.32.0.1',
      '192.167.1.5',
      '8.8.8.8',
      '169.253.169.254',
      '169.255.0.1',
      'fec0::1',
      '2001:db8::1',
    ];

    for (const host of publicHosts) {
      expect(isBlockedMetadataOrUnspecifiedHost(host), `should not block ${host}`).toBe(false);
      expect(isLocalOrPrivateHostname(host), `should not classify ${host} as local`).toBe(false);
    }
  });
});

describe('validateLlmBaseUrl', () => {
  it('accepts valid public HTTPS URLs and preserves exact pathname case', () => {
    const openai = validateLlmBaseUrl('https://api.openai.com/v1/');
    expect(openai.ok).toBe(true);
    if (openai.ok) {
      expect(openai.origin).toBe('https://api.openai.com');
      expect(openai.originPattern).toBe('https://api.openai.com/*');
      expect(openai.normalizedBaseUrl).toBe('https://api.openai.com/v1');
      expect(openai.isLocalOrLan).toBe(false);
    }

    const mixedCase = validateLlmBaseUrl('  https://Gateway.Example.COM/CustomTenant/V1Beta/  ');
    expect(mixedCase.ok).toBe(true);
    if (mixedCase.ok) {
      expect(mixedCase.origin).toBe('https://gateway.example.com');
      expect(mixedCase.normalizedBaseUrl).toBe('https://gateway.example.com/CustomTenant/V1Beta');
      expect(mixedCase.isLocalOrLan).toBe(false);
    }
  });

  it('accepts canonical local and LAN HTTP/HTTPS URLs', () => {
    const localUrls = [
      'http://127.0.0.1:3425/v1',
      'http://127.0.0.1:11434/v1',
      'http://localhost:11434/v1',
      'http://ollama.localhost:11434/v1',
      'http://192.168.1.10:8080/v1',
      'http://10.0.0.2:8000/v1',
      'http://172.16.4.2:8000/v1',
      'http://[::1]:8080/v1',
      'http://[fd12:3456:789a::1]:8080/v1',
      'http://llm-box.local:11434/v1',
      'https://192.168.1.5/v1',
    ];

    for (const url of localUrls) {
      const result = validateLlmBaseUrl(url);
      expect(result.ok, `expected ${url} to pass`).toBe(true);
      if (result.ok) {
        expect(result.isLocalOrLan).toBe(true);
      }
    }
  });

  it('rejects cleartext public HTTP URLs', () => {
    const cleartextPublic = [
      'http://api.openai.com/v1',
      'http://8.8.8.8/v1',
      'http://172.32.0.1/v1',
      'http://[::ffff:8.8.8.8]/v1',
    ];

    for (const url of cleartextPublic) {
      const result = validateLlmBaseUrl(url);
      expect(result.ok, `expected ${url} to fail`).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe('INVALID_URL');
      }
    }
  });

  it('rejects metadata, unspecified, credentials, query/hash, path traversal, and malformed URLs', () => {
    const rejectedUrls = [
      '',
      '   ',
      'https://api.openai.com/' + 'a'.repeat(2050),
      'https://api.openai.com/v1\n',
      'https://api.openai.com/v1\r\n',
      'https://api.openai.com/v 1',
      'ftp://api.openai.com/v1',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'https:api.openai.com/v1',
      'https://user:pass@api.openai.com/v1',
      'https://user@api.openai.com/v1',
      'https://@api.openai.com/v1',
      'https://api.openai.com/v1?key=secret',
      'https://api.openai.com/v1?',
      'https://api.openai.com/v1#section',
      'https://api.openai.com/v1#',
      'https://api.openai.com/v1/../v2',
      'https://api.openai.com/v1/%2e%2e/admin',
      'https://api.openai.com/v1/%252e%252e/admin',
      'https://api.openai.com/v1\\chat',
      'https://api.openai.com/v1/%5cchat',
      'http://169.254.169.254/latest/meta-data',
      'https://169.254.169.254/v1',
      'http://0xa9fea9fe/latest/meta-data',
      'http://2852039166/latest/meta-data',
      'http://0251.0376.0251.0376/latest/meta-data',
      'http://[::ffff:169.254.169.254]/latest/meta-data',
      'http://[::ffff:a9fe:a9fe]/latest/meta-data',
      'http://0.0.0.0:11434/v1',
      'http://0/v1',
      'http://[::]:11434/v1',
      'http://[fe80::1]:11434/v1',
      'http://[fd00:ec2::254]/v1',
      'https://[fd00:ec2::254]/v1',
      'http://[fd00:ec2::1]:8080/v1',
      'http://[::ffff:127.0.0.1]:8080/v1',
      'http://[::ffff:7f00:1]:8080/v1',
      'https://[::ffff:8.8.8.8]/v1',
      'http://127.1:8080/v1',
      'http://10.1:8080/v1',
      'http://0177.0.0.1:8080/v1',
      'http://0x7f.0.0.1:8080/v1',
      'http://2130706433:8080/v1',
      'http://127.0.0.1.:8080/v1',
      'https://134744072/v1',
    ];

    for (const url of rejectedUrls) {
      const result = validateLlmBaseUrl(url);
      expect(result.ok, `expected ${JSON.stringify(url)} to be rejected`).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe('INVALID_URL');
      }
    }
  });

  it('rejects Chrome DNR urlFilter metacharacters (*, |, ^) in raw or decoded model API paths (B1-F-003)', () => {
    const dnrMetaUrls = [
      'https://api.example.com/v1/*/chat',
      'http://127.0.0.1:8080/v1^/chat',
      'https://api.example.com/v1|foo',
      'https://api.example.com/v1/%2a/chat',
      'https://api.example.com/v1/%7Cfoo',
      'http://127.0.0.1:8080/v1/%5E/chat',
      'https://api.example.com/v1/%252a/chat',
    ];

    for (const url of dnrMetaUrls) {
      const result = validateLlmBaseUrl(url);
      expect(result.ok, `expected ${url} to be rejected`).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe('INVALID_URL');
        expect(result.error).toBe('模型 API 路径不能包含通配或保留字符（*、|、^）。');
      }
    }
  });
});

describe('resolveAndValidateLlmEndpoint', () => {
  it('resolves valid endpoints while preserving exact pathname case and permitting ?alt=sse', () => {
    const openai = resolveAndValidateLlmEndpoint('https://api.openai.com/v1/', '/chat/completions');
    expect(openai.ok).toBe(true);
    if (openai.ok) {
      expect(openai.endpointUrl).toBe('https://api.openai.com/v1/chat/completions');
      expect(openai.pathname).toBe('/v1/chat/completions');
      expect(openai.origin).toBe('https://api.openai.com');
      expect(openai.originPattern).toBe('https://api.openai.com/*');
    }

    const gemini = resolveAndValidateLlmEndpoint(
      'https://generativelanguage.googleapis.com/v1beta',
      '/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
    );
    expect(gemini.ok).toBe(true);
    if (gemini.ok) {
      expect(gemini.endpointUrl).toBe(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
      );
      expect(gemini.pathname).toBe('/v1beta/models/gemini-2.5-flash:streamGenerateContent');
    }

    const mixedCase = resolveAndValidateLlmEndpoint(
      'https://Gateway.Example.com/TenantA/V1Beta/',
      '/Models/MyModel:GenerateContent',
    );
    expect(mixedCase.ok).toBe(true);
    if (mixedCase.ok) {
      expect(mixedCase.endpointUrl).toBe(
        'https://gateway.example.com/TenantA/V1Beta/Models/MyModel:GenerateContent',
      );
      expect(mixedCase.pathname).toBe('/TenantA/V1Beta/Models/MyModel:GenerateContent');
    }

    const emptySuffix = resolveAndValidateLlmEndpoint('https://api.openai.com/v1/', '');
    expect(emptySuffix.ok).toBe(true);
    if (emptySuffix.ok) {
      expect(emptySuffix.endpointUrl).toBe('https://api.openai.com/v1');
    }
  });

  it('rejects disallowed suffix queries, hashes, traversal, backslashes, and origin overrides', () => {
    const badSuffixes = [
      'chat/completions',
      '//evil.com/chat/completions',
      '/../admin',
      '/chat/%2e%2e/admin',
      '/chat\\completions',
      '/chat/%5ccompletions',
      '/chat/completions#frag',
      '/models/gemini:generateContent?key=secret',
      '/models/gemini:streamGenerateContent?alt=sse&key=secret',
      '/models/gemini:streamGenerateContent?foo=bar',
      '/chat/completions\n',
    ];

    for (const suffix of badSuffixes) {
      const result = resolveAndValidateLlmEndpoint('https://api.openai.com/v1', suffix);
      expect(result.ok, `expected suffix ${JSON.stringify(suffix)} to be rejected`).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe('INVALID_URL');
      }
    }
  });
});

describe('sanitizeHttpUrl and normalizeOriginPattern', () => {
  it('accepts valid http/https URLs and rejects unsafe schemes or control characters', () => {
    expect(sanitizeHttpUrl('https://example.com/article?id=42#top')).toBe(
      'https://example.com/article?id=42#top',
    );
    expect(sanitizeHttpUrl('  http://localhost:3000/page  ')).toBe('http://localhost:3000/page');

    const unsafeUrls: Array<string | null | undefined> = [
      undefined,
      null,
      '',
      '   ',
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'java\nscript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'vbscript:msgbox(1)',
      'blob:https://example.com/1234',
      'chrome://settings',
      'chrome-extension://abcdef/study.html',
      'http:example.com/path',
      'https://example.com/path\r\nX-Injected: 1',
    ];

    for (const raw of unsafeUrls) {
      expect(sanitizeHttpUrl(raw), `expected ${String(raw)} to be rejected`).toBeNull();
    }
  });

  it('normalizes origin patterns cleanly and rejects wildcard or metacharacter hostnames', () => {
    expect(normalizeOriginPattern('https://Example.COM/docs/page?a=1')).toBe(
      'https://example.com/*',
    );
    expect(normalizeOriginPattern('http://127.0.0.1:11434/v1/chat')).toBe(
      'http://127.0.0.1:11434/*',
    );
    expect(normalizeOriginPattern('javascript:alert(1)')).toBeNull();
    expect(normalizeOriginPattern('file:///tmp/test.html')).toBeNull();

    const badWildcardHosts = [
      'https://*.example.com/v1',
      'https://api*.example.com/v1',
      'https://a|b.example.com/v1',
      'https://a^b.example.com/v1',
      'https://%2a.example.com/v1',
    ];
    for (const raw of badWildcardHosts) {
      const checked = validateLlmBaseUrl(raw);
      expect(checked.ok, `expected wildcard host ${raw} to fail validateLlmBaseUrl`).toBe(false);
      if (!checked.ok) {
        expect(checked.code).toBe('INVALID_URL');
      }
      expect(normalizeOriginPattern(raw), `expected ${raw} to fail normalizeOriginPattern`).toBeNull();
    }
  });
});
