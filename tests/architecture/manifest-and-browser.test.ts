import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkManifestFiles, validateManifestObject } from '../../scripts/check-manifest.mjs';
import {
  getExtensionsShortcutsUrl,
  isEdgeBrowser,
  isRestrictedExtensionPageUrl,
} from '../../src/shared/utils/browser';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LIVE_PUBLIC_MANIFEST_PATH = path.join(REPO_ROOT, 'public', 'manifest.json');

type ManifestLike = Record<string, unknown>;

function loadValidManifestFixture(): ManifestLike {
  const raw = fs.readFileSync(LIVE_PUBLIC_MANIFEST_PATH, 'utf8');
  return JSON.parse(raw) as ManifestLike;
}

describe('MV3 manifest permission & security gate (scripts/check-manifest.mjs)', () => {
  it('passes checkManifestFiles({ checkDist: false }) on live public/manifest.json', () => {
    const result = checkManifestFiles({ rootDir: REPO_ROOT, checkDist: false });
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);

    const defaultCwdResult = checkManifestFiles({ checkDist: false });
    expect(defaultCwdResult.ok).toBe(true);
    expect(defaultCwdResult.errors).toEqual([]);
  });

  it('rejects manifest_version !== 3 and minimum_chrome_version < 106', () => {
    const mv2 = loadValidManifestFixture();
    mv2.manifest_version = 2;
    const mv2Errors = validateManifestObject(mv2);
    expect(mv2Errors.some((err) => err.includes('manifest_version'))).toBe(true);

    const oldChrome = loadValidManifestFixture();
    oldChrome.minimum_chrome_version = '100';
    const oldChromeErrors = validateManifestObject(oldChrome);
    expect(oldChromeErrors.some((err) => err.includes('minimum_chrome_version'))).toBe(true);

    const missingMinChrome = loadValidManifestFixture();
    delete missingMinChrome.minimum_chrome_version;
    expect(
      validateManifestObject(missingMinChrome).some((err) =>
        err.includes('minimum_chrome_version'),
      ),
    ).toBe(true);
  });

  it('rejects disallowed permissions (tabs, cookies, webRequest, <all_urls>) and missing required permissions', () => {
    for (const forbidden of ['tabs', 'cookies', 'webRequest', '<all_urls>']) {
      const manifest = loadValidManifestFixture();
      const basePerms = manifest.permissions as string[];
      manifest.permissions = [...basePerms, forbidden];

      const errors = validateManifestObject(manifest);
      expect(
        errors.some((err) => err.includes('disallowed permission') && err.includes(forbidden)),
      ).toBe(true);
    }

    const missingPermManifest = loadValidManifestFixture();
    missingPermManifest.permissions = ['storage', 'activeTab', 'scripting'];
    expect(
      validateManifestObject(missingPermManifest).some((err) =>
        err.includes('missing required permission "declarativeNetRequestWithHostAccess"'),
      ),
    ).toBe(true);
  });

  it('rejects non-empty static host_permissions, content_scripts, externally_connectable, and web_accessible_resources', () => {
    const withHostPermissions = loadValidManifestFixture();
    withHostPermissions.host_permissions = ['https://*/*'];
    expect(
      validateManifestObject(withHostPermissions).some((err) =>
        err.includes('static host_permissions must be empty/omitted'),
      ),
    ).toBe(true);

    const withContentScripts = loadValidManifestFixture();
    withContentScripts.content_scripts = [
      { matches: ['https://*/*'], js: ['content.js'] },
    ];
    expect(
      validateManifestObject(withContentScripts).some((err) =>
        err.includes('static content_scripts must be empty/omitted'),
      ),
    ).toBe(true);

    const withExternallyConnectable = loadValidManifestFixture();
    withExternallyConnectable.externally_connectable = {
      matches: ['https://example.com/*'],
    };
    expect(
      validateManifestObject(withExternallyConnectable).some((err) =>
        err.includes('externally_connectable must not be declared'),
      ),
    ).toBe(true);

    const withWebAccessible = loadValidManifestFixture();
    withWebAccessible.web_accessible_resources = [
      { resources: ['icons/icon-16.png'], matches: ['<all_urls>'] },
    ];
    expect(
      validateManifestObject(withWebAccessible).some((err) =>
        err.includes('web_accessible_resources must be empty/omitted'),
      ),
    ).toBe(true);
  });

  it('rejects any top-level manifest.sandbox declaration under Option A least-privilege policy', () => {
    const withSandboxPages = loadValidManifestFixture();
    withSandboxPages.sandbox = { pages: ['sandbox.html'] };
    expect(
      validateManifestObject(withSandboxPages).some((err) =>
        err.includes('sandbox pages must not be declared'),
      ),
    ).toBe(true);

    const withEmptySandboxObject = loadValidManifestFixture();
    withEmptySandboxObject.sandbox = {};
    expect(
      validateManifestObject(withEmptySandboxObject).some((err) =>
        err.includes('sandbox pages must not be declared'),
      ),
    ).toBe(true);

    const withEmptySandboxPages = loadValidManifestFixture();
    withEmptySandboxPages.sandbox = { pages: [] };
    expect(
      validateManifestObject(withEmptySandboxPages).some((err) =>
        err.includes('sandbox pages must not be declared'),
      ),
    ).toBe(true);
  });

  it('rejects unsafe content_security_policy directives (unsafe-eval, unsafe-inline, remote hosts)', () => {
    const unsafeEval = loadValidManifestFixture();
    unsafeEval.content_security_policy = {
      extension_pages: "script-src 'self' 'unsafe-eval'; object-src 'self'",
    };
    expect(
      validateManifestObject(unsafeEval).some((err) => err.includes('content_security_policy')),
    ).toBe(true);

    const unsafeInline = loadValidManifestFixture();
    unsafeInline.content_security_policy = {
      extension_pages: "script-src 'self' 'unsafe-inline'; object-src 'self'",
    };
    expect(
      validateManifestObject(unsafeInline).some((err) => err.includes('content_security_policy')),
    ).toBe(true);

    const remoteHostCsp = loadValidManifestFixture();
    remoteHostCsp.content_security_policy = {
      extension_pages: "script-src 'self' https://cdn.example.com; object-src 'self'",
    };
    expect(
      validateManifestObject(remoteHostCsp).some((err) => err.includes('content_security_policy')),
    ).toBe(true);

    const strictSelfCsp = loadValidManifestFixture();
    strictSelfCsp.content_security_policy = {
      extension_pages: "script-src 'self'; object-src 'self'",
    };
    expect(validateManifestObject(strictSelfCsp)).toEqual([]);
  });

  it('rejects manifests missing required commands (open-dialog-bubble / toggle-bilingual)', () => {
    const missingDialog = loadValidManifestFixture();
    const commands1 = { ...(missingDialog.commands as Record<string, unknown>) };
    delete commands1['open-dialog-bubble'];
    missingDialog.commands = commands1;
    expect(
      validateManifestObject(missingDialog).some((err) =>
        err.includes('missing required command "open-dialog-bubble"'),
      ),
    ).toBe(true);

    const missingToggle = loadValidManifestFixture();
    const commands2 = { ...(missingToggle.commands as Record<string, unknown>) };
    delete commands2['toggle-bilingual'];
    missingToggle.commands = commands2;
    expect(
      validateManifestObject(missingToggle).some((err) =>
        err.includes('missing required command "toggle-bilingual"'),
      ),
    ).toBe(true);

    const noCommands = loadValidManifestFixture();
    delete noCommands.commands;
    expect(
      validateManifestObject(noCommands).some((err) => err.includes('commands must be declared')),
    ).toBe(true);
  });

  it('rejects non-empty/non-array optional_permissions and accepts empty optional_permissions: []', () => {
    const withOptionalTabs = loadValidManifestFixture();
    withOptionalTabs.optional_permissions = ['tabs'];
    expect(
      validateManifestObject(withOptionalTabs).some((err) =>
        err.includes('optional_permissions must be empty/omitted under Option A least-privilege model'),
      ),
    ).toBe(true);

    const withNonArrayOptional = loadValidManifestFixture();
    withNonArrayOptional.optional_permissions = 'tabs';
    expect(
      validateManifestObject(withNonArrayOptional).some((err) =>
        err.includes('optional_permissions must be empty/omitted'),
      ),
    ).toBe(true);

    const withEmptyOptional = loadValidManifestFixture();
    withEmptyOptional.optional_permissions = [];
    expect(validateManifestObject(withEmptyOptional)).toEqual([]);
  });

  it('enforces directive-by-directive MV3 CSP allowlist and rejects unsafe/remote/malformed policies', () => {
    const disallowedPolicies = [
      "default-src *",
      "script-src 'self' example.com; object-src 'self'",
      "script-src 'self' *.example.com; object-src 'self'",
      "connect-src https:",
      "img-src data:",
      "script-src //cdn.example.com",
      "script-src https://cdn.example.com; object-src 'self'",
      "script-src 'self' 'unsafe-eval'; object-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "script-src 'self' 'unsafe-hashes'",
      "object-src 'wasm-unsafe-eval'",
      "script-src 'self'; script-src 'none'",
      "script-src",
      "",
      ";;",
    ];

    for (const policy of disallowedPolicies) {
      const manifest = loadValidManifestFixture();
      manifest.content_security_policy = { extension_pages: policy };
      const errors = validateManifestObject(manifest);
      expect(
        errors.some((err) => err.includes('content_security_policy')),
        `Expected CSP rejection for "${policy}", got ${JSON.stringify(errors)}`,
      ).toBe(true);
    }

    const withSandbox = loadValidManifestFixture();
    withSandbox.content_security_policy = {
      extension_pages: "script-src 'self'; object-src 'self'",
      sandbox: 'sandbox allow-scripts',
    };
    expect(
      validateManifestObject(withSandbox).some((err) =>
        err.includes('content_security_policy.sandbox'),
      ),
    ).toBe(true);

    const withNonObjectCsp = loadValidManifestFixture();
    withNonObjectCsp.content_security_policy = "script-src 'self'";
    expect(
      validateManifestObject(withNonObjectCsp).some((err) =>
        err.includes('content_security_policy must be a JSON object'),
      ),
    ).toBe(true);

    const omittedCsp = loadValidManifestFixture();
    delete omittedCsp.content_security_policy;
    expect(validateManifestObject(omittedCsp)).toEqual([]);

    const strictWasmCsp = loadValidManifestFixture();
    strictWasmCsp.content_security_policy = {
      extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'none'",
    };
    expect(validateManifestObject(strictWasmCsp)).toEqual([]);
  });

  it('validates distDir assets strictly (containment, regular file check, and action.default_icon)', () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lr-manifest-dist-'));
    const tempDist = path.join(tempRoot, 'dist');
    try {
      fs.mkdirSync(path.join(tempDist, 'icons'), { recursive: true });
      fs.mkdirSync(path.join(tempDist, 'subdir'), { recursive: true });
      fs.writeFileSync(path.join(tempDist, 'background.js'), '// bg');
      fs.writeFileSync(path.join(tempDist, 'popup.html'), '<!doctype html>');
      for (const size of ['16', '32', '48', '128']) {
        fs.writeFileSync(path.join(tempDist, 'icons', `icon-${size}.png`), 'png');
      }
      fs.writeFileSync(path.join(tempRoot, 'outside.js'), '// outside');

      const validManifest = loadValidManifestFixture();
      expect(validateManifestObject(validManifest, { distDir: tempDist })).toEqual([]);

      const stringIconManifest = loadValidManifestFixture();
      (stringIconManifest.action as Record<string, unknown>).default_icon = 'icons/icon-32.png';
      expect(validateManifestObject(stringIconManifest, { distDir: tempDist })).toEqual([]);

      const missingFileManifest = loadValidManifestFixture();
      (missingFileManifest.background as Record<string, unknown>).service_worker = 'missing-bg.js';
      expect(
        validateManifestObject(missingFileManifest, { distDir: tempDist }).some((err) =>
          err.includes('dist asset missing for background.service_worker'),
        ),
      ).toBe(true);

      const dirPopupManifest = loadValidManifestFixture();
      (dirPopupManifest.action as Record<string, unknown>).default_popup = 'subdir';
      expect(
        validateManifestObject(dirPopupManifest, { distDir: tempDist }).some((err) =>
          err.includes('dist asset is not a file for action.default_popup'),
        ),
      ).toBe(true);

      const traversalManifest = loadValidManifestFixture();
      (traversalManifest.background as Record<string, unknown>).service_worker = '../outside.js';
      expect(
        validateManifestObject(traversalManifest, { distDir: tempDist }).some((err) =>
          err.includes('escapes distDir for background.service_worker'),
        ),
      ).toBe(true);

      const missingDefaultIconObjManifest = loadValidManifestFixture();
      (missingDefaultIconObjManifest.action as Record<string, unknown>).default_icon = {
        '16': 'icons/icon-16.png',
        '32': 'icons/missing-32.png',
      };
      expect(
        validateManifestObject(missingDefaultIconObjManifest, { distDir: tempDist }).some((err) =>
          err.includes('dist asset missing for action.default_icon.32'),
        ),
      ).toBe(true);

      const missingDefaultIconStrManifest = loadValidManifestFixture();
      (missingDefaultIconStrManifest.action as Record<string, unknown>).default_icon =
        'icons/missing.png';
      expect(
        validateManifestObject(missingDefaultIconStrManifest, { distDir: tempDist }).some((err) =>
          err.includes('dist asset missing for action.default_icon'),
        ),
      ).toBe(true);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

describe('Edge & Chrome browser utilities (src/shared/utils/browser.ts)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('detects Edge desktop/mobile UAs vs Chrome/Chromium UAs and returns matching shortcuts URLs', () => {
    const edgeDesktopUa =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0';
    const edgeAndroidUa =
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 EdgA/131.0';
    const chromeUa =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    const chromiumUa =
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chromium/131.0.0.0 Safari/537.36';

    expect(isEdgeBrowser(edgeDesktopUa)).toBe(true);
    expect(getExtensionsShortcutsUrl(edgeDesktopUa)).toBe('edge://extensions/shortcuts');

    expect(isEdgeBrowser(edgeAndroidUa)).toBe(true);
    expect(getExtensionsShortcutsUrl(edgeAndroidUa)).toBe('edge://extensions/shortcuts');

    expect(isEdgeBrowser(chromeUa)).toBe(false);
    expect(getExtensionsShortcutsUrl(chromeUa)).toBe('chrome://extensions/shortcuts');

    expect(isEdgeBrowser(chromiumUa)).toBe(false);
    expect(getExtensionsShortcutsUrl(chromiumUa)).toBe('chrome://extensions/shortcuts');

    // Falls back to navigator.userAgent when userAgent argument is omitted
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(edgeDesktopUa);
    expect(isEdgeBrowser()).toBe(true);
    expect(getExtensionsShortcutsUrl()).toBe('edge://extensions/shortcuts');
  });

  it('identifies restricted browser/store/local-file URLs while permitting normal http(s) pages', () => {
    const restrictedUrls = [
      'chrome://settings',
      'edge://extensions',
      'about:blank',
      'file:///C:/a.html',
      'https://chromewebstore.google.com/detail/foo',
      'https://chrome.google.com/webstore/detail/foo',
      'https://microsoftedge.microsoft.com/addons/detail/foo',
      'https://microsoftedge.microsoft.com/zh-cn/addons/detail/foo',
      'https://addons.mozilla.org/en-US/firefox/',
      '',
      undefined,
    ];

    for (const url of restrictedUrls) {
      expect(isRestrictedExtensionPageUrl(url)).toBe(true);
    }

    const allowedUrls = [
      'https://example.com/article',
      'http://127.0.0.1:8000/docs',
    ];

    for (const url of allowedUrls) {
      expect(isRestrictedExtensionPageUrl(url)).toBe(false);
    }
  });
});

interface PipeCdpClient {
  send: (
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs?: number,
  ) => Promise<unknown>;
  onEvent: (
    listener: (msg: { method: string; sessionId?: string; params?: unknown }) => void,
  ) => () => void;
  close: () => void;
}

interface VerifyReleaseBrowsersModule {
  createPipeCdpClient: (writeStream: PassThrough, readStream: PassThrough) => PipeCdpClient;
  resolveCdpTransport: (env?: Record<string, string | undefined>) => 'pipe' | 'port';
  validateBrowserIdentity: (
    requestedBrowserId: 'chrome' | 'edge',
    versionInfo: { product?: string; userAgent?: string },
  ) => 'chrome' | 'edge';
  validateSelectedBrowserFamilies: (results: unknown[]) => Array<'chrome' | 'edge'>;
}

async function loadVerifyReleaseBrowsersModule(): Promise<VerifyReleaseBrowsersModule> {
  const moduleUrl = pathToFileURL(
    path.join(REPO_ROOT, 'scripts', 'verify-release-browsers.mjs'),
  ).href;
  return (await import(/* @vite-ignore */ moduleUrl)) as VerifyReleaseBrowsersModule;
}

describe('CDP pipe client framing (scripts/verify-release-browsers.mjs)', () => {
  it('resolves CDP transport mode from environment and rejects invalid values', async () => {
    const { resolveCdpTransport } = await loadVerifyReleaseBrowsersModule();
    expect(resolveCdpTransport({})).toBe('pipe');
    expect(resolveCdpTransport({ LUMINAREAD_CDP_TRANSPORT: 'pipe' })).toBe('pipe');
    expect(resolveCdpTransport({ LUMINAREAD_CDP_TRANSPORT: 'PORT' })).toBe('port');
    expect(() => resolveCdpTransport({ LUMINAREAD_CDP_TRANSPORT: 'ws' })).toThrow(
      /Invalid LUMINAREAD_CDP_TRANSPORT/,
    );
  });

  it('handles split multi-byte UTF-8 frames, multi-frame chunks, sessionId forwarding, and errors', async () => {
    const { createPipeCdpClient } = await loadVerifyReleaseBrowsersModule();
    const toBrowser = new PassThrough();
    const fromBrowser = new PassThrough();
    const writtenFrames: Record<string, unknown>[] = [];
    let writeBuf = Buffer.alloc(0);

    toBrowser.on('data', (chunk: Buffer) => {
      writeBuf = Buffer.concat([writeBuf, chunk]);
      while (true) {
        const nul = writeBuf.indexOf(0);
        if (nul === -1) break;
        const jsonText = writeBuf.subarray(0, nul).toString('utf8');
        writeBuf = writeBuf.subarray(nul + 1);
        writtenFrames.push(JSON.parse(jsonText) as Record<string, unknown>);
      }
    });

    const client = createPipeCdpClient(toBrowser, fromBrowser);
    const events: Array<{ method: string; sessionId?: string; params?: unknown }> = [];
    const unsubscribe = client.onEvent((msg: { method: string; sessionId?: string; params?: unknown }) => {
      events.push(msg);
    });

    // 1. Split multi-byte UTF-8 response across two chunks right inside Chinese text
    const p1 = client.send('Runtime.evaluate', { expression: '1+1' }, 'session-abc');
    await new Promise((r) => setTimeout(r, 10));
    expect(writtenFrames[0]).toEqual({
      id: 1,
      method: 'Runtime.evaluate',
      params: { expression: '1+1' },
      sessionId: 'session-abc',
    });

    const fullUtf8Frame = Buffer.from(
      `${JSON.stringify({ id: 1, result: { value: '你好世界UTF8' } })}\0`,
      'utf8',
    );
    const splitPoint = fullUtf8Frame.indexOf(Buffer.from('世界', 'utf8')) + 1;
    fromBrowser.write(fullUtf8Frame.subarray(0, splitPoint));
    fromBrowser.write(fullUtf8Frame.subarray(splitPoint));
    await expect(p1).resolves.toEqual({ value: '你好世界UTF8' });

    // 2. Multiple NUL-delimited frames (event + response) in one chunk
    const p2 = client.send('Target.getTargets');
    await new Promise((r) => setTimeout(r, 10));
    expect(writtenFrames[1]).toEqual({
      id: 2,
      method: 'Target.getTargets',
      params: {},
    });

    const eventAndResponse = Buffer.concat([
      Buffer.from(
        `${JSON.stringify({ method: 'Page.loadEventFired', sessionId: 'session-abc', params: { timestamp: 42 } })}\0`,
        'utf8',
      ),
      Buffer.from(`${JSON.stringify({ id: 2, result: { targetInfos: [] } })}\0`, 'utf8'),
    ]);
    fromBrowser.write(eventAndResponse);

    await expect(p2).resolves.toEqual({ targetInfos: [] });
    expect(events).toEqual([
      { method: 'Page.loadEventFired', sessionId: 'session-abc', params: { timestamp: 42 } },
    ]);

    // 3. CDP protocol error response rejects pending call
    unsubscribe();
    const p3 = client.send('Browser.unknownMethod');
    await new Promise((r) => setTimeout(r, 10));
    fromBrowser.write(
      Buffer.from(
        `${JSON.stringify({ id: 3, error: { code: -32601, message: 'Method not found' } })}\0`,
        'utf8',
      ),
    );
    await expect(p3).rejects.toThrow(/CDP error \(Browser\.unknownMethod\)/);

    // 4. Stream close rejects pending calls and close() rejects subsequent sends
    const p4 = client.send('Browser.getVersion');
    fromBrowser.destroy();
    await expect(p4).rejects.toThrow(/CDP pipe read stream closed/);

    client.close();
    await expect(client.send('Browser.getVersion')).rejects.toThrow(/CDP transport closed/);
  });

  it('validates runtime Browser.getVersion identity and rejects mismatched or duplicate browser families', async () => {
    const { validateBrowserIdentity, validateSelectedBrowserFamilies } =
      await loadVerifyReleaseBrowsersModule();

    const chromeUa =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
    const headlessChromeUa =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/158.0.0.0 Safari/537.36';
    const edgeUa =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0';

    expect(
      validateBrowserIdentity('chrome', {
        product: 'Chrome/158.0.0.0',
        userAgent: chromeUa,
      }),
    ).toBe('chrome');

    expect(
      validateBrowserIdentity('chrome', {
        product: 'HeadlessChrome/158.0.0.0',
        userAgent: headlessChromeUa,
      }),
    ).toBe('chrome');

    expect(
      validateBrowserIdentity('edge', {
        product: 'Edg/158.0.0.0',
        userAgent: edgeUa,
      }),
    ).toBe('edge');

    expect(
      validateBrowserIdentity('edge', {
        product: 'HeadlessChrome/158.0.0.0',
        userAgent: edgeUa,
      }),
    ).toBe('edge');

    expect(() =>
      validateBrowserIdentity('edge', {
        product: 'Chrome/158.0.0.0',
        userAgent: chromeUa,
      }),
    ).toThrow(/Browser identity mismatch: requested "edge", but runtime Browser\.getVersion reported "chrome"/);

    expect(() =>
      validateBrowserIdentity('chrome', {
        product: 'Edg/158.0.0.0',
        userAgent: edgeUa,
      }),
    ).toThrow(/Browser identity mismatch: requested "chrome", but runtime Browser\.getVersion reported "edge"/);

    expect(() =>
      validateBrowserIdentity('chrome', {
        product: 'UnknownBrowser/1.0',
        userAgent: 'CustomAgent/1.0',
      }),
    ).toThrow(/Browser identity mismatch: requested "chrome", but runtime Browser\.getVersion reported "unknown"/);

    expect(
      validateSelectedBrowserFamilies([
        { id: 'chrome', browserFamily: 'chrome', browserVersion: 'Chrome/158.0.0.0' },
        { id: 'edge', browserFamily: 'edge', browserVersion: 'Edg/158.0.0.0' },
      ]),
    ).toEqual(['chrome', 'edge']);

    expect(() =>
      validateSelectedBrowserFamilies([
        { id: 'chrome', browserFamily: 'chrome' },
        { id: 'edge', browserFamily: 'chrome' },
      ]),
    ).toThrow(/Duplicate runtime browser families detected \(chrome, chrome\)/);

    expect(() =>
      validateSelectedBrowserFamilies(['edge', 'edge']),
    ).toThrow(/Duplicate runtime browser families detected \(edge, edge\)/);

    expect(() =>
      validateSelectedBrowserFamilies([{ browserFamily: 'unknown' }]),
    ).toThrow(/unsupported\/unknown family/);
  });
});
