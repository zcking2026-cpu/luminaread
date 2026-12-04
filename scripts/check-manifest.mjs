import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ALLOWED_PERMISSIONS = new Set([
  'storage',
  'activeTab',
  'scripting',
  'declarativeNetRequestWithHostAccess',
]);

const ALLOWED_OPTIONAL_HOST_PERMISSIONS = new Set([
  'http://*/*',
  'https://*/*',
]);

const REQUIRED_COMMANDS = ['open-dialog-bubble', 'toggle-bilingual'];
const ALLOWED_CSP_TOKENS = new Set(["'self'", "'none'"]);
const WASM_CSP_DIRECTIVES = new Set(['script-src', 'script-src-elem']);

function validateExtensionPagesCsp(policy, label, errors) {
  if (typeof policy !== 'string' || !policy.trim()) {
    errors.push(
      `${label}: content_security_policy.extension_pages must be a non-empty CSP string`,
    );
    return;
  }

  const rawDirectives = policy.split(';');
  const seenDirectives = new Set();
  let parsedCount = 0;

  for (let i = 0; i < rawDirectives.length; i++) {
    const trimmed = rawDirectives[i].trim();
    if (!trimmed) {
      if (i === rawDirectives.length - 1 && parsedCount > 0) {
        continue;
      }
      errors.push(
        `${label}: content_security_policy.extension_pages contains an empty or malformed directive`,
      );
      continue;
    }

    const tokens = trimmed.split(/\s+/);
    const rawDirective = tokens[0];
    const directive = rawDirective.toLowerCase();
    const sources = tokens.slice(1);

    if (!/^[a-z][a-z0-9-]*$/i.test(rawDirective)) {
      errors.push(
        `${label}: content_security_policy.extension_pages has malformed directive "${rawDirective}"`,
      );
      continue;
    }

    if (seenDirectives.has(directive)) {
      errors.push(
        `${label}: content_security_policy.extension_pages contains duplicate directive "${directive}"`,
      );
      continue;
    }
    seenDirectives.add(directive);
    parsedCount += 1;

    if (sources.length === 0) {
      errors.push(
        `${label}: content_security_policy.extension_pages directive "${directive}" must specify at least one source`,
      );
      continue;
    }

    for (const rawSource of sources) {
      const source = rawSource.toLowerCase();
      const isAllowed =
        ALLOWED_CSP_TOKENS.has(source) ||
        (source === "'wasm-unsafe-eval'" && WASM_CSP_DIRECTIVES.has(directive));

      if (!isAllowed) {
        errors.push(
          `${label}: content_security_policy.extension_pages directive "${directive}" disallows source "${rawSource}"`,
        );
      }
    }
  }

  if (parsedCount === 0) {
    errors.push(
      `${label}: content_security_policy.extension_pages must declare at least one directive`,
    );
  }
}

function validateContentSecurityPolicy(csp, label, errors) {
  if (!csp || typeof csp !== 'object' || Array.isArray(csp)) {
    errors.push(`${label}: content_security_policy must be a JSON object`);
    return;
  }

  if (csp.sandbox !== undefined) {
    errors.push(
      `${label}: content_security_policy.sandbox is not permitted (not needed in LuminaRead)`,
    );
  }

  for (const key of Object.keys(csp)) {
    if (key !== 'extension_pages' && key !== 'sandbox') {
      errors.push(`${label}: content_security_policy contains unsupported key "${key}"`);
    }
  }

  if (csp.extension_pages !== undefined || Object.keys(csp).length === 0) {
    validateExtensionPagesCsp(csp.extension_pages, label, errors);
  }
}

export function validateManifestObject(manifest, options = {}) {
  const errors = [];
  const label = options.label ?? 'manifest.json';

  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return [`${label}: root must be a JSON object`];
  }

  if (manifest.manifest_version !== 3) {
    errors.push(`${label}: manifest_version must be 3 (got ${String(manifest.manifest_version)})`);
  }

  const minChrome = Number.parseInt(String(manifest.minimum_chrome_version ?? ''), 10);
  if (!Number.isFinite(minChrome) || minChrome < 106) {
    errors.push(`${label}: minimum_chrome_version must be >= 106 (documentId support)`);
  }

  if (!Array.isArray(manifest.permissions)) {
    errors.push(`${label}: permissions must be an array`);
  } else {
    for (const perm of manifest.permissions) {
      if (typeof perm !== 'string' || !ALLOWED_PERMISSIONS.has(perm)) {
        errors.push(`${label}: disallowed permission "${String(perm)}"`);
      }
    }
    for (const required of ALLOWED_PERMISSIONS) {
      if (!manifest.permissions.includes(required)) {
        errors.push(`${label}: missing required permission "${required}"`);
      }
    }
  }

  if (manifest.host_permissions !== undefined) {
    if (!Array.isArray(manifest.host_permissions) || manifest.host_permissions.length > 0) {
      errors.push(
        `${label}: static host_permissions must be empty/omitted (Option A least-privilege model)`,
      );
    }
  }

  if (manifest.content_scripts !== undefined) {
    if (!Array.isArray(manifest.content_scripts) || manifest.content_scripts.length > 0) {
      errors.push(
        `${label}: static content_scripts must be empty/omitted (use dynamic scripting registration)`,
      );
    }
  }

  if (manifest.optional_permissions !== undefined) {
    if (!Array.isArray(manifest.optional_permissions) || manifest.optional_permissions.length > 0) {
      errors.push(
        `${label}: optional_permissions must be empty/omitted under Option A least-privilege model`,
      );
    }
  }

  if (
    !Array.isArray(manifest.optional_host_permissions) ||
    manifest.optional_host_permissions.length === 0
  ) {
    errors.push(`${label}: optional_host_permissions must declare http(s) on-demand origins`);
  } else {
    for (const pattern of manifest.optional_host_permissions) {
      if (typeof pattern !== 'string' || !ALLOWED_OPTIONAL_HOST_PERMISSIONS.has(pattern)) {
        errors.push(`${label}: disallowed optional_host_permission "${String(pattern)}"`);
      }
    }
  }

  if (manifest.externally_connectable !== undefined) {
    errors.push(`${label}: externally_connectable must not be declared`);
  }

  if (manifest.web_accessible_resources !== undefined) {
    if (
      !Array.isArray(manifest.web_accessible_resources) ||
      manifest.web_accessible_resources.length > 0
    ) {
      errors.push(`${label}: web_accessible_resources must be empty/omitted`);
    }
  }

  if (manifest.sandbox !== undefined) {
    errors.push(
      `${label}: sandbox pages must not be declared (separate CSP policy is disallowed under Option A)`,
    );
  }

  if (manifest.content_security_policy !== undefined) {
    validateContentSecurityPolicy(manifest.content_security_policy, label, errors);
  }

  const bg = manifest.background;
  if (!bg || typeof bg !== 'object' || typeof bg.service_worker !== 'string' || !bg.service_worker.trim()) {
    errors.push(`${label}: background.service_worker must be declared`);
  }

  const action = manifest.action;
  if (
    !action ||
    typeof action !== 'object' ||
    typeof action.default_popup !== 'string' ||
    !action.default_popup.trim()
  ) {
    errors.push(`${label}: action.default_popup must be declared`);
  }

  const commands = manifest.commands;
  if (!commands || typeof commands !== 'object' || Array.isArray(commands)) {
    errors.push(`${label}: commands must be declared`);
  } else {
    for (const cmd of REQUIRED_COMMANDS) {
      if (!(cmd in commands)) {
        errors.push(`${label}: missing required command "${cmd}"`);
      }
    }
  }

  const distRoot = options.distDir ? path.resolve(options.distDir) : null;
  let distRootReal = distRoot;
  if (distRoot) {
    try {
      if (fs.existsSync(distRoot)) {
        distRootReal = fs.realpathSync(distRoot);
      }
    } catch {
      // fall back to resolved path
    }
  }

  const checkAsset = (relPath, field) => {
    if (!distRoot) return;
    if (typeof relPath !== 'string' || !relPath.trim()) return;
    if (path.isAbsolute(relPath)) {
      errors.push(`${label}: dist asset path for ${field} must be relative: ${relPath}`);
      return;
    }
    const abs = path.resolve(distRoot, relPath);
    const rel = path.relative(distRoot, abs);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
      errors.push(`${label}: dist asset path escapes distDir for ${field}: ${relPath}`);
      return;
    }
    if (!fs.existsSync(abs)) {
      errors.push(`${label}: dist asset missing for ${field}: ${relPath}`);
      return;
    }
    let stat;
    try {
      stat = fs.statSync(abs);
    } catch {
      errors.push(`${label}: dist asset unreadable for ${field}: ${relPath}`);
      return;
    }
    if (!stat.isFile()) {
      errors.push(`${label}: dist asset is not a file for ${field}: ${relPath}`);
      return;
    }
    try {
      const realAbs = fs.realpathSync(abs);
      const realRel = path.relative(distRootReal, realAbs);
      if (realRel === '' || realRel.startsWith('..') || path.isAbsolute(realRel)) {
        errors.push(`${label}: dist asset symlink escapes distDir for ${field}: ${relPath}`);
      }
    } catch {
      errors.push(`${label}: dist asset realpath check failed for ${field}: ${relPath}`);
    }
  };

  if (distRoot) {
    checkAsset(bg?.service_worker, 'background.service_worker');
    checkAsset(action?.default_popup, 'action.default_popup');
    if (manifest.icons && typeof manifest.icons === 'object' && !Array.isArray(manifest.icons)) {
      for (const [size, iconPath] of Object.entries(manifest.icons)) {
        if (typeof iconPath !== 'string' || !iconPath.trim()) {
          errors.push(`${label}: icons.${size} must be a non-empty string path`);
        } else {
          checkAsset(iconPath, `icons.${size}`);
        }
      }
    }
  }

  if (action && typeof action === 'object' && action.default_icon !== undefined) {
    if (typeof action.default_icon === 'string') {
      if (!action.default_icon.trim()) {
        errors.push(`${label}: action.default_icon must not be empty`);
      } else {
        checkAsset(action.default_icon, 'action.default_icon');
      }
    } else if (
      action.default_icon &&
      typeof action.default_icon === 'object' &&
      !Array.isArray(action.default_icon)
    ) {
      for (const [size, iconPath] of Object.entries(action.default_icon)) {
        if (typeof iconPath !== 'string' || !iconPath.trim()) {
          errors.push(`${label}: action.default_icon.${size} must be a non-empty string path`);
        } else {
          checkAsset(iconPath, `action.default_icon.${size}`);
        }
      }
    } else {
      errors.push(`${label}: action.default_icon must be a string path or size-to-path object`);
    }
  }

  return errors;
}

export function checkManifestFiles(options = {}) {
  const rootDir = options.rootDir ?? process.cwd();
  const publicManifestPath = path.join(rootDir, 'public', 'manifest.json');
  const distDir = path.join(rootDir, 'dist');
  const distManifestPath = path.join(distDir, 'manifest.json');
  const errors = [];

  if (!fs.existsSync(publicManifestPath)) {
    errors.push(`public/manifest.json not found at ${publicManifestPath}`);
  } else {
    try {
      const parsed = JSON.parse(fs.readFileSync(publicManifestPath, 'utf8'));
      errors.push(...validateManifestObject(parsed, { label: 'public/manifest.json' }));
    } catch (err) {
      errors.push(`public/manifest.json parse error: ${String(err)}`);
    }
  }

  if (options.checkDist) {
    if (!fs.existsSync(distManifestPath)) {
      errors.push(`dist/manifest.json not found at ${distManifestPath} (run pnpm run build first)`);
    } else {
      try {
        const parsed = JSON.parse(fs.readFileSync(distManifestPath, 'utf8'));
        errors.push(...validateManifestObject(parsed, { distDir, label: 'dist/manifest.json' }));
      } catch (err) {
        errors.push(`dist/manifest.json parse error: ${String(err)}`);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

const isCli =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isCli) {
  const checkDist = process.argv.includes('--check-dist');
  const result = checkManifestFiles({ checkDist });
  if (!result.ok) {
    console.error('[check-manifest] FAIL:');
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }
  console.log(
    `[check-manifest] PASS (MV3 Option A least-privilege permissions verified${checkDist ? ' + dist assets verified' : ''})`,
  );
}
