export interface ManifestCheckResult {
  ok: boolean;
  errors: string[];
}

export function validateManifestObject(
  manifest: unknown,
  options?: { distDir?: string; label?: string },
): string[];

export function checkManifestFiles(options?: {
  rootDir?: string;
  checkDist?: boolean;
}): ManifestCheckResult;
