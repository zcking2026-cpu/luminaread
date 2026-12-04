import type {
  ArticleBlockMeta,
  ArticleBlockRole,
  ArticleOutlineHeading,
  ArticleStructureSnapshot,
  ArticleSummaryInput,
  GlossaryDomain,
} from '../../shared/types/context';
import type { ArticleExcerptManifestItem } from '../../shared/types/messages';
import {
  MAX_ARTICLE_SUMMARY_CHARS,
  MAX_ARTICLE_SUMMARY_EXCERPTS,
  MAX_ARTICLE_SUMMARY_HEADING_CHARS,
  MAX_ARTICLE_SUMMARY_OUTLINE_HEADINGS,
  MAX_EXCERPT_BLOCK_ID_CHARS,
  MAX_PAGE_TITLE_CHARS,
} from '../../shared/validation/limits';
import {
  collectReadableBlocks,
  extractSourceText,
  isEligibleReadableElement,
} from './dom-eligibility';

export interface ArticleSummaryCollection {
  input: ArticleSummaryInput;
  elementsByExcerptId: Map<string, HTMLElement>;
}

export interface BuildArticleSummaryOptions {
  pageUrl?: string;
  navigationGeneration?: number;
  maxChars?: number;
  maxExcerpts?: number;
  maxOutlineHeadings?: number;
}

const HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
const MAX_SUMMARY_EXCERPT_CLIP_CHARS = 1_000;
const MAX_BOUNDED_URL_CHARS = 2_048;

const elementBlockIds = new WeakMap<HTMLElement, string>();

function normalizeExcerptText(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

function computeSourceRevision(normalizedText: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < normalizedText.length; i += 1) {
    hash ^= normalizedText.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function getStableBlockId(el: HTMLElement, docIndex: number, normalizedText: string): string {
  const attrId = el.getAttribute('data-lr-block-id')?.trim();
  if (attrId && attrId.length <= MAX_EXCERPT_BLOCK_ID_CHARS) {
    return attrId;
  }
  const existing = elementBlockIds.get(el);
  if (existing) {
    return existing;
  }
  const hashHex = computeSourceRevision(`${el.tagName}:${normalizedText}`).toString(16);
  const generated = `blk_${docIndex}_${hashHex}`.slice(0, MAX_EXCERPT_BLOCK_ID_CHARS);
  elementBlockIds.set(el, generated);
  return generated;
}

function clipTextSafely(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  let end = maxChars;
  if (end > 1) {
    const prevCode = text.charCodeAt(end - 1);
    const nextCode = text.charCodeAt(end);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) {
      end -= 1;
    }
  }
  return text.slice(0, end).trimEnd();
}

function resolveBlockRole(el: HTMLElement): ArticleBlockRole {
  const tag = el.tagName.toUpperCase();
  if (HEADING_TAGS.has(tag)) return 'heading';
  if (tag === 'LI' || tag === 'DD') return 'list_item';
  if (tag === 'TD' || tag === 'TH' || (tag === 'P' && el.closest('td, th') !== null)) {
    return 'table_cell';
  }
  if (tag === 'BLOCKQUOTE') return 'quote';
  if (tag === 'FIGCAPTION') return 'caption';
  return 'paragraph';
}

function detectDocumentLanguage(texts: readonly string[]): 'en' | 'zh' | 'mixed' {
  let cjkCount = 0;
  let latinCount = 0;
  let scanned = 0;

  for (const t of texts) {
    for (let i = 0; i < t.length && scanned < 12_000; i += 1) {
      const code = t.charCodeAt(i);
      scanned += 1;
      if (code >= 0x4e00 && code <= 0x9fff) {
        cjkCount += 1;
      } else if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) {
        latinCount += 1;
      }
    }
    if (scanned >= 12_000) break;
  }

  const total = cjkCount + latinCount;
  if (total === 0) return 'en';
  const cjkRatio = cjkCount / total;
  if (cjkRatio >= 0.6) return 'zh';
  if (cjkRatio <= 0.15) return 'en';
  return 'mixed';
}

const DOMAIN_KEYWORD_PATTERNS: ReadonlyArray<{
  domain: Exclude<GlossaryDomain, 'general'>;
  patterns: readonly RegExp[];
}> = [
  {
    domain: 'cybersecurity',
    patterns: [
      /\bvulnerability\b/i,
      /\bcve-\d{4}/i,
      /\bexploit(?:ation)?\b/i,
      /\bmalware\b/i,
      /\bransomware\b/i,
      /\bphishing\b/i,
      /\bmitre\b/i,
      /\batt&ck\b/i,
      /\bfirewall\b/i,
      /\bzero-day\b/i,
      /\bprivilege escalation\b/i,
      /\bauthentication\b/i,
      /\bencryption\b/i,
      /\b(?:tls|ssh|oauth|xss|csrf)\b/i,
      /\bsql injection\b/i,
      /\bthreat (?:actor|model|intel)\b/i,
      /\bsandbox(?:ing)?\b/i,
    ],
  },
  {
    domain: 'ai_ml',
    patterns: [
      /\b(?:llm|llms)\b/i,
      /\btransformer(?:s)?\b/i,
      /\bneural network(?:s)?\b/i,
      /\bmachine learning\b/i,
      /\bdeep learning\b/i,
      /\breinforcement learning\b/i,
      /\battention mechanism\b/i,
      /\bfine-tun(?:e|ing)\b/i,
      /\bretrieval-augmented\b/i,
      /\b(?:rag|rlhf)\b/i,
      /\bembedding(?:s)?\b/i,
      /\bhallucination(?:s)?\b/i,
      /\bchain-of-thought\b/i,
      /\b(?:zero-shot|few-shot|one-shot)\b/i,
      /\btokenization\b/i,
      /\bprompt(?:ing|s)?\b/i,
      /\binference\b/i,
    ],
  },
  {
    domain: 'systems_engineering',
    patterns: [
      /\bkubernetes\b/i,
      /\bdocker\b/i,
      /\bmicroservice(?:s)?\b/i,
      /\bdistributed system(?:s)?\b/i,
      /\b(?:raft|paxos|consensus)\b/i,
      /\bbackpressure\b/i,
      /\bcircuit breaker(?:s)?\b/i,
      /\bsharding\b/i,
      /\breplication\b/i,
      /\bconcurrency\b/i,
      /\b(?:mutex|deadlock|syscall|grpc)\b/i,
      /\bload balancer\b/i,
      /\bcache invalidation\b/i,
      /\blatency\b/i,
      /\bthroughput\b/i,
    ],
  },
  {
    domain: 'academic',
    patterns: [
      /\babstract\b/i,
      /\bmethodology\b/i,
      /\bhypothesis\b/i,
      /\bempirical\b/i,
      /\bstatistically significant\b/i,
      /\bp-value\b/i,
      /\bpeer-reviewed\b/i,
      /\bliterature review\b/i,
      /\bet al\./i,
      /\bablation\b/i,
      /\btheorem\b/i,
      /\bcorollary\b/i,
    ],
  },
  {
    domain: 'legal_policy',
    patterns: [
      /\bpursuant to\b/i,
      /\bhereinafter\b/i,
      /\bjurisdiction\b/i,
      /\bindemnif(?:y|ication)\b/i,
      /\bliability\b/i,
      /\bcompliance\b/i,
      /\bgdpr\b/i,
      /\bterms of service\b/i,
      /\bprivacy policy\b/i,
      /\barbitration\b/i,
      /\bstatute\b/i,
      /\bnotwithstanding\b/i,
    ],
  },
];

function classifyArticleDomain(
  pageTitle: string,
  headings: readonly ArticleOutlineHeading[],
  blocks: readonly ArticleBlockMeta[],
): GlossaryDomain {
  const sampleParts = [pageTitle, ...headings.slice(0, 12).map((h) => h.text)];
  let chars = 0;
  for (const b of blocks) {
    if (chars >= 8_000) break;
    sampleParts.push(b.text);
    chars += b.text.length;
  }
  const sample = sampleParts.join('\n');

  let bestDomain: GlossaryDomain = 'general';
  let bestScore = 0;
  for (const entry of DOMAIN_KEYWORD_PATTERNS) {
    let score = 0;
    for (const pattern of entry.patterns) {
      if (pattern.test(sample)) {
        score += 1;
      }
    }
    if (score >= 2 && score > bestScore) {
      bestScore = score;
      bestDomain = entry.domain;
    }
  }
  return bestDomain;
}

interface InternalCollectedBlock {
  el: HTMLElement;
  meta: ArticleBlockMeta;
}

function collectArticleStructureInternal(
  doc: Document,
  pageUrl?: string,
): { snapshot: ArticleStructureSnapshot; entries: InternalCollectedBlock[] } {
  const resolvedPageUrl =
    pageUrl ??
    doc.location?.href ??
    (typeof window !== 'undefined' ? window.location.href : '');
  const rawTitle =
    doc.title ||
    (typeof window !== 'undefined' ? window.location?.hostname : '') ||
    '';
  const pageTitle = normalizeExcerptText(rawTitle).slice(0, MAX_PAGE_TITLE_CHARS);

  const headings: ArticleOutlineHeading[] = [];
  const blocks: ArticleBlockMeta[] = [];
  const entries: InternalCollectedBlock[] = [];

  if (doc.body) {
    const eligible = collectReadableBlocks(doc.body);
    let rootHeadingCount = 0;
    const headingStack: Array<{
      level: number;
      path: string;
      text: string;
      childCount: number;
    }> = [];

    for (let i = 0; i < eligible.length; i += 1) {
      const el = eligible[i];
      if (!el.isConnected || !isEligibleReadableElement(el)) continue;
      const text = normalizeExcerptText(extractSourceText(el));
      if (!text) continue;

      const orderIndex = blocks.length;
      const blockId = getStableBlockId(el, i, text);
      const sourceRevision = computeSourceRevision(text);
      const role = resolveBlockRole(el);
      const tag = el.tagName.toUpperCase();

      let sectionPath =
        headingStack.length > 0 ? headingStack[headingStack.length - 1].path : '0';
      let headingText =
        headingStack.length > 0 ? headingStack[headingStack.length - 1].text : '';

      if (HEADING_TAGS.has(tag)) {
        const level = Number(tag[1]) as 1 | 2 | 3 | 4 | 5 | 6;
        while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
          headingStack.pop();
        }
        if (headingStack.length === 0) {
          rootHeadingCount += 1;
          sectionPath = String(rootHeadingCount);
        } else {
          const parent = headingStack[headingStack.length - 1];
          parent.childCount += 1;
          sectionPath = `${parent.path}.${parent.childCount}`;
        }
        headingText = text;
        headingStack.push({ level, path: sectionPath, text, childCount: 0 });
        headings.push({ blockId, level, text, sectionPath });
      }

      const meta: ArticleBlockMeta = {
        blockId,
        role,
        tagName: tag,
        sectionPath,
        headingText,
        orderIndex,
        text,
        sourceRevision,
      };
      blocks.push(meta);
      entries.push({ el, meta });
    }
  }

  const language = detectDocumentLanguage(blocks.map((b) => b.text));
  const domain = classifyArticleDomain(pageTitle, headings, blocks);

  return {
    snapshot: {
      pageUrl: resolvedPageUrl,
      pageTitle,
      language,
      domain,
      headings,
      blocks,
      totalEligibleBlockCount: blocks.length,
      generatedAt: Date.now(),
    },
    entries,
  };
}

export function buildArticleStructureSnapshot(
  doc: Document = document,
  pageUrl?: string,
): ArticleStructureSnapshot {
  return collectArticleStructureInternal(doc, pageUrl).snapshot;
}

function distributeLargestRemainder(
  total: number,
  weights: readonly number[],
  caps?: readonly number[],
): number[] {
  const n = weights.length;
  const allocations = new Array<number>(n).fill(0);
  if (total <= 0 || n === 0) return allocations;

  let remaining = total;
  const active = new Array<boolean>(n).fill(true);

  // Iteratively allocate proportional shares while respecting optional per-bucket caps
  while (remaining > 0) {
    let weightSum = 0;
    for (let i = 0; i < n; i += 1) {
      if (!active[i]) continue;
      if (caps && allocations[i] >= caps[i]) {
        active[i] = false;
        continue;
      }
      weightSum += Math.max(0, weights[i]);
    }
    if (weightSum <= 0) {
      let progressed = false;
      for (let i = 0; i < n && remaining > 0; i += 1) {
        if (caps && allocations[i] >= caps[i]) continue;
        allocations[i] += 1;
        remaining -= 1;
        progressed = true;
      }
      if (!progressed) break;
      continue;
    }

    const remainders: Array<{ idx: number; frac: number }> = [];
    let addedThisPass = 0;

    for (let i = 0; i < n; i += 1) {
      if (!active[i]) continue;
      const exact = (remaining * Math.max(0, weights[i])) / weightSum;
      const base = Math.floor(exact);
      const room = caps ? Math.max(0, caps[i] - allocations[i]) : remaining;
      const grant = Math.min(base, room);
      allocations[i] += grant;
      addedThisPass += grant;
      if (!caps || allocations[i] < caps[i]) {
        remainders.push({ idx: i, frac: exact - base });
      }
    }

    remaining -= addedThisPass;
    if (remaining <= 0) break;

    remainders.sort((a, b) => b.frac - a.frac || a.idx - b.idx);
    let distributed = false;
    for (const r of remainders) {
      if (remaining <= 0) break;
      if (caps && allocations[r.idx] >= caps[r.idx]) continue;
      allocations[r.idx] += 1;
      remaining -= 1;
      distributed = true;
    }
    if (!distributed) break;
  }

  return allocations;
}

function sampleEvenly<T>(items: readonly T[], count: number): T[] {
  if (count <= 0 || items.length === 0) return [];
  if (count >= items.length) return [...items];
  if (count === 1) return [items[0]];
  const out: T[] = [];
  const used = new Set<number>();
  for (let i = 0; i < count; i += 1) {
    const idx = Math.round((i * (items.length - 1)) / (count - 1));
    if (!used.has(idx)) {
      used.add(idx);
      out.push(items[idx]);
    }
  }
  for (let i = 0; i < items.length && out.length < count; i += 1) {
    if (!used.has(i)) {
      used.add(i);
      out.push(items[i]);
    }
  }
  return out;
}

function partitionEntriesIntoBuckets(
  entries: readonly InternalCollectedBlock[],
  maxExcerpts: number,
): InternalCollectedBlock[][] {
  if (entries.length === 0) return [];

  const sectionBuckets: InternalCollectedBlock[][] = [];
  let currentKey: string | null = null;
  for (const item of entries) {
    const topSection = item.meta.sectionPath.split('.')[0] || '0';
    if (topSection !== currentKey) {
      currentKey = topSection;
      sectionBuckets.push([item]);
    } else {
      sectionBuckets[sectionBuckets.length - 1].push(item);
    }
  }

  if (sectionBuckets.length >= 3 && sectionBuckets.length <= maxExcerpts) {
    return sectionBuckets;
  }

  // Headings are sparse (< 3) or overly fragmented (> maxExcerpts): use 3 positional buckets
  const n = entries.length;
  if (n < 3) {
    return entries.map((item) => [item]);
  }
  const n1 = Math.floor(n / 3);
  const n2 = Math.floor((2 * n) / 3);
  return [entries.slice(0, n1), entries.slice(n1, n2), entries.slice(n2)].filter(
    (b) => b.length > 0,
  );
}

function selectRepresentativeBlocks(
  bucket: readonly InternalCollectedBlock[],
  quota: number,
): InternalCollectedBlock[] {
  if (quota <= 0 || bucket.length === 0) return [];
  if (quota >= bucket.length) return [...bucket];

  const substantive = bucket.filter((item) => item.meta.role !== 'heading');
  if (substantive.length >= quota) {
    return sampleEvenly(substantive, quota);
  }
  if (substantive.length > 0) {
    const picked = new Set<InternalCollectedBlock>(substantive);
    const headings = bucket.filter((item) => item.meta.role === 'heading');
    for (const h of sampleEvenly(headings, quota - substantive.length)) {
      picked.add(h);
    }
    return bucket.filter((item) => picked.has(item));
  }
  return sampleEvenly(bucket, quota);
}

function buildSampledExcerpts(
  entries: readonly InternalCollectedBlock[],
  maxChars: number,
  maxExcerpts: number,
): Array<{ entry: InternalCollectedBlock; clippedText: string }> {
  if (entries.length === 0 || maxChars <= 0 || maxExcerpts <= 0) return [];

  const initialBuckets = partitionEntriesIntoBuckets(entries, maxExcerpts);
  const targetExcerpts = Math.min(maxExcerpts, entries.length);
  const activeBuckets =
    initialBuckets.length <= targetExcerpts
      ? initialBuckets
      : sampleEvenly(initialBuckets, targetExcerpts);

  // Reserve 1 excerpt slot per bucket so later sections at the end are always represented
  const extraSlots = Math.max(0, targetExcerpts - activeBuckets.length);
  const extraCaps = activeBuckets.map((b) => Math.max(0, b.length - 1));
  const extraWeights = activeBuckets.map((b) => Math.max(0, b.length - 1));
  const extraAlloc = distributeLargestRemainder(extraSlots, extraWeights, extraCaps);

  const selectedPerBucket = activeBuckets.map((b, idx) =>
    selectRepresentativeBlocks(b, 1 + (extraAlloc[idx] ?? 0)),
  );

  // Allocate character budget proportionally across buckets with a guaranteed floor per bucket
  const perBucketFloor = Math.min(40, Math.floor(maxChars / activeBuckets.length));
  const remainingChars = Math.max(0, maxChars - perBucketFloor * activeBuckets.length);
  const bucketCharWeights = selectedPerBucket.map((items) =>
    items.reduce((sum, item) => sum + Math.min(item.meta.text.length, MAX_SUMMARY_EXCERPT_CLIP_CHARS), 0),
  );
  const bucketMaxUseful = bucketCharWeights.map((w) => Math.max(0, w - perBucketFloor));
  const extraCharAlloc = distributeLargestRemainder(
    remainingChars,
    bucketCharWeights,
    bucketMaxUseful,
  );

  const selectedWithText: Array<{ entry: InternalCollectedBlock; clippedText: string }> = [];
  let usedChars = 0;

  for (let bIdx = 0; bIdx < selectedPerBucket.length; bIdx += 1) {
    const items = selectedPerBucket[bIdx];
    const bucketBudget = Math.min(
      maxChars - usedChars,
      perBucketFloor + (extraCharAlloc[bIdx] ?? 0),
    );
    if (bucketBudget <= 0 || items.length === 0) continue;

    const itemCaps = items.map((item) =>
      Math.min(item.meta.text.length, MAX_SUMMARY_EXCERPT_CLIP_CHARS),
    );
    const itemBudgets = distributeLargestRemainder(bucketBudget, itemCaps, itemCaps);

    for (let j = 0; j < items.length; j += 1) {
      const budget = Math.min(itemBudgets[j] ?? 0, maxChars - usedChars);
      if (budget <= 0) continue;
      const clippedText = clipTextSafely(items[j].meta.text, budget);
      if (!clippedText) continue;
      selectedWithText.push({ entry: items[j], clippedText });
      usedChars += clippedText.length;
    }
  }

  return selectedWithText;
}

export function buildArticleSummaryInput(
  doc: Document = document,
  options?: BuildArticleSummaryOptions,
): ArticleSummaryCollection {
  const maxChars = Math.max(0, Math.floor(options?.maxChars ?? MAX_ARTICLE_SUMMARY_CHARS));
  const maxExcerpts = Math.max(0, Math.floor(options?.maxExcerpts ?? MAX_ARTICLE_SUMMARY_EXCERPTS));
  const maxOutlineHeadings = Math.max(
    0,
    Math.floor(options?.maxOutlineHeadings ?? MAX_ARTICLE_SUMMARY_OUTLINE_HEADINGS),
  );

  const { snapshot, entries } = collectArticleStructureInternal(doc, options?.pageUrl);
  const elementsByExcerptId = new Map<string, HTMLElement>();

  const formattedOutlineHeadings = sampleEvenly(snapshot.headings, maxOutlineHeadings)
    .map((h) =>
      clipTextSafely(
        h.sectionPath ? `${h.sectionPath} ${h.text}` : h.text,
        MAX_ARTICLE_SUMMARY_HEADING_CHARS,
      ),
    )
    .filter(Boolean);

  const totalEligibleBlockCount = snapshot.totalEligibleBlockCount;
  const totalRawChars = entries.reduce((sum, item) => sum + item.meta.text.length, 0);
  const fitsAllFull =
    entries.length <= maxExcerpts &&
    totalRawChars <= maxChars &&
    entries.every((item) => item.meta.text.length <= MAX_SUMMARY_EXCERPT_CLIP_CHARS);

  const chosen = fitsAllFull
    ? entries.map((entry) => ({ entry, clippedText: entry.meta.text }))
    : buildSampledExcerpts(entries, maxChars, maxExcerpts);

  const excerpts: ArticleExcerptManifestItem[] = [];
  for (const { entry, clippedText } of chosen) {
    if (!clippedText) continue;
    const excerptId = `P${excerpts.length + 1}`;
    excerpts.push({
      excerptId,
      blockId: entry.meta.blockId,
      text: clippedText,
      sourceRevision: entry.meta.sourceRevision,
    });
    elementsByExcerptId.set(excerptId, entry.el);
  }

  const coverageMode: 'full' | 'sampled_partial' =
    fitsAllFull || (totalEligibleBlockCount === 0 && excerpts.length === 0)
      ? 'full'
      : 'sampled_partial';

  const boundedUrl =
    snapshot.pageUrl && snapshot.pageUrl.length <= MAX_BOUNDED_URL_CHARS
      ? snapshot.pageUrl
      : undefined;

  return {
    input: {
      pageTitle: snapshot.pageTitle,
      ...(boundedUrl !== undefined ? { sourceUrl: boundedUrl, expectedPageUrl: boundedUrl } : {}),
      ...(options?.navigationGeneration !== undefined
        ? { articleNavigationGeneration: options.navigationGeneration }
        : {}),
      domain: snapshot.domain,
      outlineHeadings: formattedOutlineHeadings,
      excerpts,
      coveredBlockCount: excerpts.length,
      totalEligibleBlockCount,
      coverageMode,
    },
    elementsByExcerptId,
  };
}
