import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { checkArchitecture } from '../../scripts/check-architecture.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function writeFixtureFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

describe('architecture DAG & boundary checker', () => {
  it('passes cleanly on the live LuminaRead src/ tree with 0 cycles, 0 layer violations, and 0 hygiene issues', () => {
    const result = checkArchitecture({
      rootDir: REPO_ROOT,
      checkDist: false,
      enforceLineLimits: true,
    });

    expect(result.layerViolations).toEqual([]);
    expect(result.packageViolations).toEqual([]);
    expect(result.cycles).toEqual([]);
    expect(result.hygieneViolations).toEqual([]);
    expect(result.lineLimitViolations).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.fileCount).toBeGreaterThanOrEqual(50);
  }, 15_000);

  it('catches cross-layer violations, banned frontend packages, circular dependencies, and unsafe patterns', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luminaread-arch-test-'));
    try {
      writeFixtureFiles(tmpRoot, {
        'src/shared/a.ts': `
          import type { B } from './b';
          import { secret } from '../storage/db';
          export type A = { b: B; s: typeof secret };
        `,
        'src/shared/b.ts': `
          import type { A } from './a';
          export type B = { a?: A };
        `,
        'src/storage/db.ts': `export const secret = 1;\n`,
        'src/content/bad.ts': `
          import { openDB } from 'idb';
          import { secret } from '../storage/db';
          export const x: any = { openDB, secret };
        `,
        'src/study/dyn.ts': `
          export async function loadBad() {
            return import('../background/router');
          }
        `,
        'src/background/router.ts': `export const ok = true;\n`,
      });

      const result = checkArchitecture({
        rootDir: tmpRoot,
        checkDist: false,
        enforceLineLimits: false,
      });

      expect(result.ok).toBe(false);
      expect(result.layerViolations.some((v: string) => v.includes('[shared -> storage]'))).toBe(
        true,
      );
      expect(result.layerViolations.some((v: string) => v.includes('[content -> storage]'))).toBe(
        true,
      );
      expect(result.layerViolations.some((v: string) => v.includes('[study -> background]'))).toBe(
        true,
      );
      expect(result.packageViolations.some((v: string) => v.includes("'idb'"))).toBe(true);
      expect(result.cycles.length).toBeGreaterThanOrEqual(1);
      expect(result.hygieneViolations.some((v: string) => v.includes("explicit 'any'"))).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('catches aliased cross-layer imports (with tsconfig fallback and custom paths) and cycles containing aliased imports', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luminaread-arch-alias-test-'));
    try {
      // No tsconfig.json present: must fall back to { "@/*": ["src/*"] }
      writeFixtureFiles(tmpRoot, {
        'src/storage/db.ts': `export const secret = 1;\n`,
        'src/shared/a.ts': `
          import { bVal } from '@/shared/b';
          import { secret } from '@/storage/db';
          export const aVal = bVal + secret;
        `,
        'src/shared/b.ts': `
          import { aVal } from './a';
          export const bVal = aVal + 1;
        `,
        'src/content/bad-alias.ts': `
          import { secret } from '@/storage/db';
          export const leaked = secret;
        `,
      });

      const result = checkArchitecture({
        rootDir: tmpRoot,
        checkDist: false,
        enforceLineLimits: false,
      });

      expect(result.ok).toBe(false);
      expect(
        result.layerViolations.some(
          (v: string) =>
            v.includes('[shared -> storage]') &&
            v.includes('src/shared/a.ts') &&
            v.includes('src/storage/db.ts'),
        ),
      ).toBe(true);
      expect(
        result.layerViolations.some(
          (v: string) =>
            v.includes('[content -> storage]') &&
            v.includes('src/content/bad-alias.ts') &&
            v.includes('src/storage/db.ts'),
        ),
      ).toBe(true);
      expect(
        result.cycles.some(
          (cycle: string[]) =>
            cycle.includes('src/shared/a.ts') && cycle.includes('src/shared/b.ts'),
        ),
      ).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }

    // Explicit tsconfig.json with custom compilerOptions.paths alias
    const customTsconfigRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'luminaread-arch-tsconfig-paths-test-'),
    );
    try {
      writeFixtureFiles(customTsconfigRoot, {
        'tsconfig.json': JSON.stringify({
          compilerOptions: {
            baseUrl: '.',
            paths: {
              '~/*': ['src/*'],
            },
          },
        }),
        'src/storage/db.ts': `export const secret = 1;\n`,
        'src/popup/view.ts': `
          import { secret } from '~/storage/db';
          export const leaked = secret;
        `,
      });

      const customRes = checkArchitecture({
        rootDir: customTsconfigRoot,
        checkDist: false,
        enforceLineLimits: false,
      });

      expect(customRes.ok).toBe(false);
      expect(
        customRes.layerViolations.some(
          (v: string) =>
            v.includes('[popup -> storage]') &&
            v.includes('src/popup/view.ts') &&
            v.includes('src/storage/db.ts'),
        ),
      ).toBe(true);
    } finally {
      fs.rmSync(customTsconfigRoot, { recursive: true, force: true });
    }
  });

  it('catches bracket element-access DOM sinks for innerHTML and dangerouslySetInnerHTML', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luminaread-arch-dom-sink-test-'));
    try {
      writeFixtureFiles(tmpRoot, {
        'src/content/sink.ts': `
          export function unsafeWrite(el: Record<string, unknown>) {
            el['innerHTML'] = 'x';
            return el[\`dangerouslySetInnerHTML\`];
          }
        `,
      });

      const result = checkArchitecture({
        rootDir: tmpRoot,
        checkDist: false,
        enforceLineLimits: false,
      });

      expect(result.ok).toBe(false);
      expect(
        result.hygieneViolations.some((v: string) => v.includes("forbidden DOM sink 'innerHTML'")),
      ).toBe(true);
      expect(
        result.hygieneViolations.some((v: string) =>
          v.includes("forbidden DOM sink 'dangerouslySetInnerHTML'"),
        ),
      ).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('enforces dist frontend bundle presence and native indexedDB isolation under checkDist: true', () => {
    // (a) Missing Popup/Study entry bundles -> fails in distViolations
    const missingBundleRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luminaread-arch-dist-a-'));
    try {
      writeFixtureFiles(missingBundleRoot, {
        'src/shared/ok.ts': `export const ok = true;\n`,
        'dist/content.js': `console.log('content');\n`,
        'dist/popup.html': `<!doctype html><html><head><script type="module" src="/assets/popup-abc.js"></script></head></html>`,
        'dist/study.html': `<!doctype html><html><head><script type="module" src="/assets/study-missing.js"></script></head></html>`,
        'dist/assets/popup-abc.js': `console.log('popup');\n`,
      });

      const missingRes = checkArchitecture({
        rootDir: missingBundleRoot,
        checkDist: true,
        enforceLineLimits: false,
      });
      expect(missingRes.ok).toBe(false);
      expect(
        missingRes.distViolations.some((v: string) => v.includes('assets/study-missing.js')),
      ).toBe(true);
    } finally {
      fs.rmSync(missingBundleRoot, { recursive: true, force: true });
    }

    // (b) Study bundle calling native indexedDB.open('other-db') -> fails in distViolations
    const leakyDistRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luminaread-arch-dist-b-'));
    try {
      writeFixtureFiles(leakyDistRoot, {
        'src/shared/ok.ts': `export const ok = true;\n`,
        'dist/content.js': `console.log('content');\n`,
        'dist/popup.html': `<!doctype html><html><head><script type="module" src="/assets/popup-abc.js"></script></head></html>`,
        'dist/study.html': `<!doctype html><html><head><script type="module" src="/assets/study-def.js"></script></head></html>`,
        'dist/assets/popup-abc.js': `console.log('popup');\n`,
        'dist/assets/study-def.js': `indexedDB.open('other-db');\n`,
      });

      const leakyRes = checkArchitecture({
        rootDir: leakyDistRoot,
        checkDist: true,
        enforceLineLimits: false,
      });
      expect(leakyRes.ok).toBe(false);
      expect(
        leakyRes.distViolations.some(
          (v: string) => v.includes('dist/assets/study-def.js') && v.includes('indexedDB'),
        ),
      ).toBe(true);
    } finally {
      fs.rmSync(leakyDistRoot, { recursive: true, force: true });
    }

    // (c) Valid minimal dist with content.js, popup.html, study.html, assets/popup-abc.js, assets/study-def.js -> passes
    const validDistRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luminaread-arch-dist-c-'));
    try {
      writeFixtureFiles(validDistRoot, {
        'src/shared/ok.ts': `export const ok = true;\n`,
        'dist/content.js': `console.log('content clean');\n`,
        'dist/popup.html': `<!doctype html><html><head><script type="module" crossorigin src="/assets/popup-abc.js"></script></head></html>`,
        'dist/study.html': `<!doctype html><html><head><script type="module" crossorigin src="/assets/study-def.js"></script></head></html>`,
        'dist/assets/popup-abc.js': `console.log('popup clean');\n`,
        'dist/assets/study-def.js': `console.log('study clean');\n`,
      });

      const validRes = checkArchitecture({
        rootDir: validDistRoot,
        checkDist: true,
        enforceLineLimits: false,
      });
      expect(validRes.distViolations).toEqual([]);
      expect(validRes.ok).toBe(true);
    } finally {
      fs.rmSync(validDistRoot, { recursive: true, force: true });
    }

    // (d) Popup and Study pointing to the same single entry JS asset -> fails
    const sharedEntryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luminaread-arch-dist-d-'));
    try {
      writeFixtureFiles(sharedEntryRoot, {
        'src/shared/ok.ts': `export const ok = true;\n`,
        'dist/content.js': `console.log('content clean');\n`,
        'dist/popup.html': `<!doctype html><html><head><script type="module" src="/assets/shared-entry.js"></script></head></html>`,
        'dist/study.html': `<!doctype html><html><head><script type="module" src="/assets/shared-entry.js"></script></head></html>`,
        'dist/assets/shared-entry.js': `console.log('same bundle');\n`,
      });

      const sharedRes = checkArchitecture({
        rootDir: sharedEntryRoot,
        checkDist: true,
        enforceLineLimits: false,
      });
      expect(sharedRes.ok).toBe(false);
      expect(
        sharedRes.distViolations.some((v: string) => v.includes('distinct entry JS assets')),
      ).toBe(true);
    } finally {
      fs.rmSync(sharedEntryRoot, { recursive: true, force: true });
    }

    // (e) Shared active entry masked by commented-out, noscript/template/textarea, or non-JS script tags -> still fails
    const decoyEntryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luminaread-arch-dist-e-'));
    try {
      writeFixtureFiles(decoyEntryRoot, {
        'src/shared/ok.ts': `export const ok = true;\n`,
        'dist/content.js': `console.log('content clean');\n`,
        'dist/popup.html': `<!doctype html><html><head><script type="module" src="/assets/shared-entry.js"></script></head></html>`,
        'dist/study.html': [
          '<!doctype html><html><head>',
          '<!-- <script type="module" src="./assets/fake-study.js"></script> -->',
          '<script type="application/json" src="./assets/fake-data.js"></script>',
          '<noscript><script src="./assets/fake-noscript.js"></script></noscript>',
          '<template><script type="module" src="./assets/fake-template.js"></script></template>',
          '<textarea><script src="./assets/fake-textarea.js"></script></textarea>',
          '<script type="module" src="/assets/shared-entry.js"></script>',
          '</head></html>',
        ].join(''),
        'dist/assets/shared-entry.js': `console.log('same bundle');\n`,
        'dist/assets/fake-study.js': `console.log('fake study');\n`,
        'dist/assets/fake-data.js': `console.log('fake data');\n`,
        'dist/assets/fake-noscript.js': `console.log('fake noscript');\n`,
        'dist/assets/fake-template.js': `console.log('fake template');\n`,
        'dist/assets/fake-textarea.js': `console.log('fake textarea');\n`,
      });

      const decoyRes = checkArchitecture({
        rootDir: decoyEntryRoot,
        checkDist: true,
        enforceLineLimits: false,
      });
      expect(decoyRes.ok).toBe(false);
      expect(
        decoyRes.distViolations.some((v: string) => v.includes('distinct entry JS assets')),
      ).toBe(true);
    } finally {
      fs.rmSync(decoyEntryRoot, { recursive: true, force: true });
    }
  });
});
