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

const DIST_FORBIDDEN_IDB_PATTERN =
  /\bindexedDB\b|\bIDBDatabase\b|luminaread-db|luminaread-secrets-db/;

const DEFAULT_TS_PATHS = Object.freeze({
  '@/*': ['src/*'],
});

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

function walkJsFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkJsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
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

function loadTsPathAliases(rootDir) {
  let baseUrl = rootDir;
  let hasExplicitBaseUrl = false;
  let rawPaths = DEFAULT_TS_PATHS;

  const tsconfigPath = path.join(rootDir, 'tsconfig.json');
  if (fs.existsSync(tsconfigPath)) {
    const parsed = ts.readConfigFile(tsconfigPath, (p) => fs.readFileSync(p, 'utf8'));
    if (!parsed.error && parsed.config && typeof parsed.config === 'object') {
      const compilerOptions = parsed.config.compilerOptions;
      if (compilerOptions && typeof compilerOptions === 'object') {
        if (typeof compilerOptions.baseUrl === 'string' && compilerOptions.baseUrl.trim()) {
          baseUrl = path.resolve(rootDir, compilerOptions.baseUrl);
          hasExplicitBaseUrl = true;
        }
        if (
          compilerOptions.paths &&
          typeof compilerOptions.paths === 'object' &&
          Object.keys(compilerOptions.paths).length > 0
        ) {
          rawPaths = compilerOptions.paths;
        }
      }
    }
  }

  const rules = [];
  for (const [pattern, targets] of Object.entries(rawPaths)) {
    if (!Array.isArray(targets) || targets.length === 0) continue;
    const validTargets = targets.filter((t) => typeof t === 'string' && t.length > 0);
    if (validTargets.length === 0) continue;

    const starIdx = pattern.indexOf('*');
    if (starIdx === -1) {
      rules.push({
        hasWildcard: false,
        prefix: pattern,
        suffix: '',
        targets: validTargets,
      });
    } else if (pattern.indexOf('*', starIdx + 1) === -1) {
      rules.push({
        hasWildcard: true,
        prefix: pattern.slice(0, starIdx),
        suffix: pattern.slice(starIdx + 1),
        targets: validTargets,
      });
    }
  }

  rules.sort((a, b) => {
    if (a.hasWildcard !== b.hasWildcard) return a.hasWildcard ? 1 : -1;
    return b.prefix.length - a.prefix.length;
  });

  return { baseUrl, hasExplicitBaseUrl, rules };
}

function resolveCandidateInSet(base, existingSet) {
  const bases = [base];
  if (/\.(m?js|jsx)$/.test(base)) {
    bases.push(base.replace(/\.(m?js|jsx)$/, ''));
  }
  for (const b of bases) {
    const candidates = [
      b,
      `${b}.ts`,
      `${b}.tsx`,
      path.join(b, 'index.ts'),
      path.join(b, 'index.tsx'),
    ];
    for (const candidate of candidates) {
      const normalized = path.normalize(candidate);
      if (existingSet.has(normalized)) {
        return normalized;
      }
    }
  }
  return null;
}

function resolveLocalModule(fromAbsPath, specifier, existingSet, aliasConfig) {
  if (specifier.startsWith('.')) {
    const base = path.resolve(path.dirname(fromAbsPath), specifier);
    return resolveCandidateInSet(base, existingSet);
  }

  for (const rule of aliasConfig.rules) {
    let matched = null;
    if (rule.hasWildcard) {
      if (
        specifier.startsWith(rule.prefix) &&
        specifier.endsWith(rule.suffix) &&
        specifier.length >= rule.prefix.length + rule.suffix.length
      ) {
        matched = specifier.slice(rule.prefix.length, specifier.length - rule.suffix.length);
      }
    } else if (specifier === rule.prefix) {
      matched = '';
    }
    if (matched === null) continue;

    for (const target of rule.targets) {
      const substituted = rule.hasWildcard ? target.replace('*', matched) : target;
      const base = path.resolve(aliasConfig.baseUrl, substituted);
      const resolved = resolveCandidateInSet(base, existingSet);
      if (resolved) return resolved;
    }
  }

  if (aliasConfig.hasExplicitBaseUrl) {
    const base = path.resolve(aliasConfig.baseUrl, specifier);
    return resolveCandidateInSet(base, existingSet);
  }

  return null;
}

const EXECUTABLE_HTML_SCRIPT_TYPES = new Set([
  '',
  'module',
  'text/javascript',
  'application/javascript',
]);

function stripInactiveHtmlBlocks(htmlContent) {
  let sanitized = htmlContent.replace(/<!--[\s\S]*?(?:-->|$)/g, '');
  let prev;
  do {
    prev = sanitized;
    sanitized = sanitized.replace(
      /<(noscript|template|textarea)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
      '',
    );
  } while (sanitized !== prev);
  return sanitized;
}

function parseScriptTagAttributes(attrSource) {
  let src = null;
  let type = null;
  const attrRegex = /([^\s"'=<>`/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let attrMatch;
  while ((attrMatch = attrRegex.exec(attrSource)) !== null) {
    const name = attrMatch[1].toLowerCase();
    const value = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? '';
    if (name === 'src' && src === null) {
      src = value;
    } else if (name === 'type' && type === null) {
      type = value;
    }
  }
  return { src, type };
}

function extractHtmlLocalScriptRefs(htmlContent) {
  const refs = [];
  const seen = new Set();
  const activeHtml = stripInactiveHtmlBlocks(htmlContent);
  const scriptTagRegex = /<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
  let match;
  while ((match = scriptTagRegex.exec(activeHtml)) !== null) {
    const { src, type } = parseScriptTagAttributes(match[1]);
    if (type !== null) {
      const normalizedType = type.split(';')[0].trim().toLowerCase();
      if (!EXECUTABLE_HTML_SCRIPT_TYPES.has(normalizedType)) {
        continue;
      }
    }
    const rawSrc = (src ?? '').trim();
    if (!rawSrc || rawSrc.startsWith('//') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawSrc)) {
      continue;
    }
    const noQuery = rawSrc.split(/[?#]/)[0];
    const normalizedRel = toPosix(noQuery).replace(/^(?:\.\/|\/)+/, '');
    if (normalizedRel.endsWith('.js') && !seen.has(normalizedRel)) {
      seen.add(normalizedRel);
      refs.push(normalizedRel);
    }
  }
  return refs;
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

    if (ts.isElementAccessExpression(node) && node.argumentExpression) {
      let argExpr = node.argumentExpression;
      while (ts.isParenthesizedExpression(argExpr)) {
        argExpr = argExpr.expression;
      }
      if (
        (ts.isStringLiteral(argExpr) || ts.isNoSubstitutionTemplateLiteral(argExpr)) &&
        (argExpr.text === 'innerHTML' || argExpr.text === 'dangerouslySetInnerHTML')
      ) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        hygieneViolations.push(`line ${line + 1}: forbidden DOM sink '${argExpr.text}'`);
      }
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
  const aliasConfig = loadTsPathAliases(rootDir);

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
      const resolvedAbs = resolveLocalModule(absFile, specifier, existingSet, aliasConfig);
      if (resolvedAbs) {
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
      } else if (!specifier.startsWith('.')) {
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
      const scannedFiles = new Set();
      const checkFile = (absPath, label) => {
        const normalized = path.normalize(absPath);
        if (scannedFiles.has(normalized)) return;
        scannedFiles.add(normalized);
        const content = fs.readFileSync(absPath, 'utf8');
        const match = content.match(DIST_FORBIDDEN_IDB_PATTERN);
        if (match) {
          distViolations.push(
            `${label} contains forbidden IndexedDB / storage marker '${match[0]}'`,
          );
        }
      };

      const contentJs = path.join(distDir, 'content.js');
      if (fs.existsSync(contentJs) && fs.statSync(contentJs).isFile()) {
        checkFile(contentJs, 'dist/content.js');
      } else {
        distViolations.push('dist/content.js not found');
      }

      const assetsDir = path.join(distDir, 'assets');
      const hasAssetsDir = fs.existsSync(assetsDir) && fs.statSync(assetsDir).isDirectory();
      if (!hasAssetsDir) {
        distViolations.push('dist/assets/ directory not found');
      } else {
        for (const assetJs of walkJsFiles(assetsDir)) {
          const relAsset = toPosix(path.relative(distDir, assetJs));
          checkFile(assetJs, `dist/${relAsset}`);
        }
      }

      const surfaceEntryAssets = new Map();
      for (const surface of [
        { name: 'Popup', htmlFile: 'popup.html' },
        { name: 'Study', htmlFile: 'study.html' },
      ]) {
        const htmlPath = path.join(distDir, surface.htmlFile);
        if (!fs.existsSync(htmlPath) || !fs.statSync(htmlPath).isFile()) {
          distViolations.push(`dist/${surface.htmlFile} not found`);
          continue;
        }

        const htmlContent = fs.readFileSync(htmlPath, 'utf8');
        const scriptRefs = extractHtmlLocalScriptRefs(htmlContent);
        const assetScriptRefs = scriptRefs.filter((ref) => ref.startsWith('assets/'));
        const resolvedEntryAssets = new Set();

        if (assetScriptRefs.length === 0) {
          distViolations.push(
            `dist/${surface.htmlFile} is missing a <script src="...assets/..."> ${surface.name} entry JS reference`,
          );
        }

        for (const ref of scriptRefs) {
          const absRef = path.resolve(distDir, ref);
          const relFromDist = toPosix(path.relative(distDir, absRef));
          const isInsideDist = !relFromDist.startsWith('..') && !path.isAbsolute(relFromDist);
          const isAssetRef = ref.startsWith('assets/');
          const relFromAssets = toPosix(path.relative(assetsDir, absRef));
          const isInsideAssets =
            !relFromAssets.startsWith('..') && !path.isAbsolute(relFromAssets);

          if (
            !isInsideDist ||
            (isAssetRef && !isInsideAssets) ||
            !fs.existsSync(absRef) ||
            !fs.statSync(absRef).isFile()
          ) {
            distViolations.push(
              `dist/${surface.htmlFile} references missing ${surface.name} entry JS asset 'dist/${ref}'`,
            );
          } else {
            if (isAssetRef) {
              resolvedEntryAssets.add(relFromDist);
            }
            checkFile(absRef, `dist/${relFromDist}`);
          }
        }
        surfaceEntryAssets.set(surface.name, resolvedEntryAssets);
      }

      const popupEntries = surfaceEntryAssets.get('Popup');
      const studyEntries = surfaceEntryAssets.get('Study');
      if (popupEntries && studyEntries && popupEntries.size > 0 && studyEntries.size > 0) {
        const popupHasDistinct = Array.from(popupEntries).some((a) => !studyEntries.has(a));
        const studyHasDistinct = Array.from(studyEntries).some((a) => !popupEntries.has(a));
        if (!popupHasDistinct || !studyHasDistinct) {
          distViolations.push(
            'dist/popup.html and dist/study.html must reference distinct entry JS assets in dist/assets/',
          );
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
