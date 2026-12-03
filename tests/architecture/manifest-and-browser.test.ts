import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
