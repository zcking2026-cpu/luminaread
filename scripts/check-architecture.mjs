import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export const ALLOWED_LAYER_DEPS = Object.freeze({
  shared: new Set(['shared']),
  storage: new Set(['storage', 'shared']),
  llm: new Set(['llm', 'shared']),
  background: new Set(['background', 'storage', 'llm', 'shared']),
  content: new Set(['content', 'shared']),
  popup: new Set(['popup', 'shared']),
  study: new Set(['study', 'shared']),
});

export const BANNED_FRONTEND_PACKAGES = new Set(['idb']);
export const FRONTEND_LAYERS = new Set(['content', 'popup', 'study']);

export const ENTRYPOINT_LINE_LIMITS = Object.freeze({
  'src/background/router.ts': 160,
  'src/background/stream-handler.ts': 150,
  'src/content/bilingual-translator.ts': 450,
  'src/content/components/ContentApp.tsx': 400,
  'src/study/components/SettingsView.tsx': 320,
});

const DIST_FORBIDDEN_IDB_PATTERN = /luminaread-db|luminaread-secrets-db|IDBDatabase/;

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function walkSourceFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkSourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      results.push(full);
    }
  }
  return results.sort();
}

export function getLayerForRelPath(relPosixPath) {
  const parts = relPosixPath.split('/');
  if (parts[0] !== 'src' || parts.length < 3) return null;
  const candidate = parts[1];
  return Object.prototype.hasOwnProperty.call(ALLOWED_LAYER_DEPS, candidate) ? candidate : null;
}

function resolveRelativeModule(fromAbsPath, specifier, existingSet) {
  const base = path.resolve(path.dirname(fromAbsPath), specifier);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx'),
  ];
  for (const candidate of candidates) {
    const normalized = path.normalize(candidate);
    if (existingSet.has(normalized)) {
      return normalized;
    }
  }
  return null;
}

export function extractSpecifiersFromSource(sourceText, fileName = 'file.tsx') {
  const kind = fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, kind);
  const specifiers = [];
  const hygieneViolations = [];

  // Check comments for @ts-ignore / @ts-expect-error
  const commentDirectiveRegex = /@ts-(?:ignore|expect-error)\b/;
  const lines = sourceText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (commentDirectiveRegex.test(lines[i])) {
      hygieneViolations.push(`line ${i + 1}: forbidden TypeScript suppression directive`);
    }
  }

  function visit(node) {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.push({
        specifier: node.moduleSpecifier.text,
        isTypeOnly: Boolean(
          (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly) ||
            (ts.isExportDeclaration(node) && node.isTypeOnly),
        ),
      });
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length >= 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      specifiers.push({
        specifier: node.arguments[0].text,
        isTypeOnly: false,
      });
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      specifiers.push({
        specifier: node.argument.literal.text,
        isTypeOnly: true,
      });
    }

    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      hygieneViolations.push(`line ${line + 1}: explicit 'any' keyword is forbidden`);
    }

    if (
      ts.isPropertyAccessExpression(node) &&
      (node.name.text === 'innerHTML' || node.name.text === 'dangerouslySetInnerHTML')
    ) {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      hygieneViolations.push(`line ${line + 1}: forbidden DOM sink '${node.name.text}'`);
    }

    if (
      ts.isJsxAttribute(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'dangerouslySetInnerHTML'
    ) {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      hygieneViolations.push(`line ${line + 1}: forbidden JSX attribute 'dangerouslySetInnerHTML'`);
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
  return { specifiers, hygieneViolations, lineCount: lines.length };
}

export function findCycles(adjacencyMap) {
  const state = new Map(); // 0/undefined = unvisited, 1 = visiting, 2 = visited
  const stack = [];
  const cycles = [];
  const seenSignatures = new Set();

  function dfs(node) {
    state.set(node, 1);
    stack.push(node);

    const neighbors = adjacencyMap.get(node) ?? [];
    for (const next of neighbors) {
      const nextState = state.get(next) ?? 0;
      if (nextState === 1) {
        const idx = stack.indexOf(next);
        const cyclePath = [...stack.slice(idx), next];
        const canonicalLoop = cyclePath.slice(0, -1);
        let minIdx = 0;
        for (let i = 1; i < canonicalLoop.length; i += 1) {
          if (canonicalLoop[i] < canonicalLoop[minIdx]) minIdx = i;
        }
        const rotated = [
          ...canonicalLoop.slice(minIdx),
          ...canonicalLoop.slice(0, minIdx),
        ];
        const signature = rotated.join(' -> ');
        if (!seenSignatures.has(signature)) {
          seenSignatures.add(signature);
          cycles.push([...rotated, rotated[0]]);
        }
      } else if (nextState === 0) {
        dfs(next);
      }
    }

    stack.pop();
    state.set(node, 2);
  }

  for (const node of Array.from(adjacencyMap.keys()).sort()) {
    if ((state.get(node) ?? 0) === 0) {
      dfs(node);
    }
  }

  return cycles;
}

export function checkArchitecture({
  rootDir,
  checkDist = false,
  enforceLineLimits = true,
}) {
  const srcDir = path.join(rootDir, 'src');
  const absFiles = walkSourceFiles(srcDir);
  const existingSet = new Set(absFiles.map((f) => path.normalize(f)));

  const adjacency = new Map();
  const layerViolations = [];
  const packageViolations = [];
  const hygieneViolations = [];
  const lineLimitViolations = [];
  const distViolations = [];

  for (const absFile of absFiles) {
    const rel = toPosix(path.relative(rootDir, absFile));
    const srcLayer = getLayerForRelPath(rel);
    const sourceText = fs.readFileSync(absFile, 'utf8');
    const { specifiers, hygieneViolations: fileHygiene, lineCount } = extractSpecifiersFromSource(
      sourceText,
      absFile,
    );

    if (!adjacency.has(rel)) {
      adjacency.set(rel, []);
    }

    for (const msg of fileHygiene) {
      hygieneViolations.push(`${rel}: ${msg}`);
    }

    if (
      enforceLineLimits &&
      Object.prototype.hasOwnProperty.call(ENTRYPOINT_LINE_LIMITS, rel) &&
      lineCount > ENTRYPOINT_LINE_LIMITS[rel]
    ) {
      lineLimitViolations.push(
        `${rel}: ${lineCount} lines exceeds limit of ${ENTRYPOINT_LINE_LIMITS[rel]} lines`,
      );
    }

    for (const { specifier } of specifiers) {
      if (specifier.startsWith('.')) {
        const resolvedAbs = resolveRelativeModule(absFile, specifier, existingSet);
        if (!resolvedAbs) continue;
        const targetRel = toPosix(path.relative(rootDir, resolvedAbs));
        adjacency.get(rel).push(targetRel);

        const dstLayer = getLayerForRelPath(targetRel);
        if (srcLayer && dstLayer) {
          const allowed = ALLOWED_LAYER_DEPS[srcLayer];
          if (!allowed.has(dstLayer)) {
            layerViolations.push(
              `[${srcLayer} -> ${dstLayer}] ${rel} must not import ${targetRel}`,
            );
          }
        }
      } else {
        const pkgName = specifier.startsWith('@')
          ? specifier.split('/').slice(0, 2).join('/')
          : specifier.split('/')[0];
        if (srcLayer && FRONTEND_LAYERS.has(srcLayer) && BANNED_FRONTEND_PACKAGES.has(pkgName)) {
          packageViolations.push(
            `[${srcLayer}] ${rel} must not import forbidden package '${pkgName}'`,
          );
        }
      }
    }
  }

  const cycles = findCycles(adjacency);

  if (checkDist) {
    const distDir = path.join(rootDir, 'dist');
    if (!fs.existsSync(distDir)) {
      distViolations.push('dist/ directory not found; run `pnpm run build` first');
    } else {
      const checkFile = (absPath, label) => {
        const content = fs.readFileSync(absPath, 'utf8');
        if (DIST_FORBIDDEN_IDB_PATTERN.test(content)) {
          distViolations.push(`${label} contains forbidden IndexedDB / storage markers`);
        }
      };

      const contentJs = path.join(distDir, 'content.js');
      if (fs.existsSync(contentJs)) {
        checkFile(contentJs, 'dist/content.js');
      } else {
        distViolations.push('dist/content.js not found');
      }

      const assetsDir = path.join(distDir, 'assets');
      if (fs.existsSync(assetsDir)) {
        for (const entry of fs.readdirSync(assetsDir, { withFileTypes: true })) {
          if (entry.isFile() && entry.name.endsWith('.js')) {
            checkFile(path.join(assetsDir, entry.name), `dist/assets/${entry.name}`);
          }
        }
      }
    }
  }

  const ok =
    layerViolations.length === 0 &&
    packageViolations.length === 0 &&
    cycles.length === 0 &&
    hygieneViolations.length === 0 &&
    lineLimitViolations.length === 0 &&
    distViolations.length === 0;

  return {
    ok,
    fileCount: absFiles.length,
    layerViolations,
    packageViolations,
    cycles,
    hygieneViolations,
    lineLimitViolations,
    distViolations,
  };
}

function main() {
  const args = new Set(process.argv.slice(2));
  const checkDist = args.has('--check-dist');
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const rootDir = path.resolve(scriptDir, '..');

  const result = checkArchitecture({ rootDir, checkDist, enforceLineLimits: true });

  if (!result.ok) {
    console.error('[check-architecture] FAILED');
    for (const v of result.layerViolations) console.error(`  LAYER: ${v}`);
    for (const v of result.packageViolations) console.error(`  PACKAGE: ${v}`);
    for (const c of result.cycles) console.error(`  CYCLE: ${c.join(' -> ')}`);
    for (const v of result.hygieneViolations) console.error(`  HYGIENE: ${v}`);
    for (const v of result.lineLimitViolations) console.error(`  SIZE: ${v}`);
    for (const v of result.distViolations) console.error(`  DIST: ${v}`);
    process.exit(1);
  }

  console.log(
    `[check-architecture] PASS (${result.fileCount} source files, 0 layer violations, 0 cycles, 0 hygiene issues${checkDist ? ', dist frontend IDB isolation verified' : ''})`,
  );
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  main();
}
