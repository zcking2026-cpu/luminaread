export interface ArchitectureCheckOptions {
  rootDir: string;
  checkDist?: boolean;
  enforceLineLimits?: boolean;
}

export interface ArchitectureCheckResult {
  ok: boolean;
  fileCount: number;
  layerViolations: string[];
  packageViolations: string[];
  cycles: string[][];
  hygieneViolations: string[];
  lineLimitViolations: string[];
  distViolations: string[];
}

export function checkArchitecture(options: ArchitectureCheckOptions): ArchitectureCheckResult;
