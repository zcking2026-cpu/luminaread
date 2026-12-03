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
  });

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
});
