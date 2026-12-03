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

  if (manifest.content_security_policy !== undefined) {
    const serialized = JSON.stringify(manifest.content_security_policy);
    if (/unsafe-eval|unsafe-inline|https?:\/\//i.test(serialized)) {
      errors.push(
        `${label}: content_security_policy must not permit unsafe-eval, unsafe-inline, or remote hosts`,
      );
    }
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

  if (options.distDir) {
    const checkAsset = (relPath, field) => {
      if (typeof relPath !== 'string' || !relPath.trim()) return;
      const abs = path.resolve(options.distDir, relPath);
      if (!fs.existsSync(abs)) {
        errors.push(`${label}: dist asset missing for ${field}: ${relPath}`);
      }
    };
    checkAsset(bg?.service_worker, 'background.service_worker');
    checkAsset(action?.default_popup, 'action.default_popup');
    if (manifest.icons && typeof manifest.icons === 'object' && !Array.isArray(manifest.icons)) {
      for (const [size, iconPath] of Object.entries(manifest.icons)) {
        checkAsset(iconPath, `icons.${size}`);
      }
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
