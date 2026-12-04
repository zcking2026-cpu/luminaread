import dynamicSpaJson from './dynamic-spa.json';
import gitbookJson from './gitbook.json';
import githubJson from './github.json';
import mdnJson from './mdn.json';
import mediumJson from './medium.json';
import multicolumnNewsJson from './multicolumn-news.json';
import redditJson from './reddit.json';
import tryhackmeJson from './tryhackme.json';
import virtualAriaGridJson from './virtual-aria-grid.json';
import wikipediaJson from './wikipedia.json';

export interface SiteShadowHostDescriptor {
  readonly hostId: string;
  readonly mode: 'open';
  readonly innerHtml: string;
}

export interface SiteMutationAppendDescriptor {
  readonly parentId: string;
  readonly html: string;
  readonly addedEligibleIds: readonly string[];
}

export interface SitePostInitialMutationDescriptor {
  readonly removeElementIds: readonly string[];
  readonly removedEligibleIds: readonly string[];
  readonly appendItems: readonly SiteMutationAppendDescriptor[];
}

export interface SiteGroundTruthManifest {
  readonly expectedEligibleIds: readonly string[];
  readonly restorableEligibleIds: readonly string[];
  readonly protectedIds: readonly string[];
  readonly protectedSentinels: readonly string[];
  readonly inlinePreservedIds?: readonly string[];
  readonly namedSlotEligibleIds?: readonly string[];
}

export type SiteFixtureClass =
  | 'documented_site_reconstruction'
  | 'synthetic_stress_fixture';

export interface SiteSnapshotFixture {
  readonly schemaVersion: string;
  readonly siteId: string;
  readonly siteName: string;
  readonly fixtureClass: SiteFixtureClass;
  readonly referenceSource: string;
  readonly observedUrlPattern: string;
  readonly layoutSignature: string;
  readonly observedStructuralTraits: readonly string[];
  readonly sanitizationMethod: string;
  readonly frozenAt: string;
  readonly bodyHtml: string;
  readonly shadowHosts: readonly SiteShadowHostDescriptor[];
  readonly groundTruth: SiteGroundTruthManifest;
  readonly postInitialMutation?: SitePostInitialMutationDescriptor;
}

export const DOCUMENTED_SITE_RECONSTRUCTION_IDS = [
  'github',
  'wikipedia',
  'mdn',
  'medium',
  'reddit',
  'gitbook',
  'tryhackme',
] as const;

export const SYNTHETIC_STRESS_FIXTURE_IDS = [
  'multicolumn-news',
  'dynamic-spa',
  'virtual-aria-grid',
] as const;

export const REQUIRED_SITE_IDS = [
  ...DOCUMENTED_SITE_RECONSTRUCTION_IDS,
  ...SYNTHETIC_STRESS_FIXTURE_IDS,
] as const;

export const SITE_SNAPSHOT_FIXTURES: readonly SiteSnapshotFixture[] = [
  githubJson as SiteSnapshotFixture,
  wikipediaJson as SiteSnapshotFixture,
  mdnJson as SiteSnapshotFixture,
  mediumJson as SiteSnapshotFixture,
  redditJson as SiteSnapshotFixture,
  gitbookJson as SiteSnapshotFixture,
  tryhackmeJson as SiteSnapshotFixture,
  multicolumnNewsJson as SiteSnapshotFixture,
  dynamicSpaJson as SiteSnapshotFixture,
  virtualAriaGridJson as SiteSnapshotFixture,
];
