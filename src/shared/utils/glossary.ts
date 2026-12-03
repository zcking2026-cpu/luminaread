export interface TermPair {
  en: string;
  zh: string;
}

const LEADING_MULTI_GLUE_REGEX =
  /^(?:通过|配合|使用|采用|利用|基于|结合|关于|涉及|进行|实现|提供|称为|叫做|是指|例如|比如|譬如|就像|所谓|以及|或者|包括|用于|借助|改用|换成|引入|开启|关闭|设置|调整|提高|降低|减少|增加|运用)+/;

const LEADING_CJK_GLUE_REGEX =
  /^[用在对于将把为由经让使向从按及和与或的了是有并且而也都就才再已先更最该此每各其]+/;

const GENERIC_ZH_WORDS = new Set([
  '端口',
  '地址',
  '状态',
  '日志',
  '节点',
  '内容',
  '数据',
  '结果',
  '方式',
  '方法',
  '问题',
  '工具',
  '系统',
  '模型',
  '文本',
  '输出',
  '输入',
  '任务',
  '示例',
  '例子',
  '步骤',
]);

/**
 * Extracts established `中文（English）` concept pairs from a translated Chinese block so
 * subsequent batches on the same page reuse identical Chinese terminology.
 */
export function extractTermPairs(zhText: string): TermPair[] {
  if (!zhText) return [];
  const cleaned = zhText
    .replace(/\[\[\/?hl\]\]/g, '')
    .replace(/\*\*/g, '');

  const results: TermPair[] = [];
  const seen = new Set<string>();
  const regex = /([\u4e00-\u9fff][\u4e00-\u9fff0-9\s]{1,15})[（(]([A-Za-z][A-Za-z0-9\s\-/+]{1,36})[）)]/g;

  for (const match of cleaned.matchAll(regex)) {
    const rawZh = match[1].replace(/\s+/g, ' ').trim();
    const en = match[2].replace(/\s+/g, ' ').trim();
    if (!/[A-Za-z].*[A-Za-z]/.test(en)) continue;
    if (/^\d/.test(en) || /https?:\/\//i.test(en)) continue;

    let zh = rawZh;
    let prev = '';
    while (zh !== prev) {
      prev = zh;
      zh = zh
        .replace(LEADING_MULTI_GLUE_REGEX, '')
        .replace(LEADING_CJK_GLUE_REGEX, '')
        .trim();
    }
    const cjkCount = (zh.match(/[\u4e00-\u9fff]/g) ?? []).length;
    if (cjkCount < 2 || zh.length > 14) continue;
    if (GENERIC_ZH_WORDS.has(zh)) continue;

    // Skip short all-caps acronyms paired with short generic nouns (e.g. "端口（SSH）")
    // while keeping genuine expansions like "检索增强生成（RAG）".
    const isShortAllCaps = /^[A-Z0-9-]+$/.test(en) && en.length <= 4;
    if (isShortAllCaps && cjkCount < 4) continue;

    const key = en.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({ en, zh });
  }

  return results;
}

/**
 * Selects up to `maxTerms` glossary entries, prioritizing terms that appear in `batchTexts`,
 * followed by the most recently established terms on the page.
 */
export function selectRelevantTerms(
  glossary: ReadonlyMap<string, TermPair>,
  batchTexts: string[],
  maxTerms: number = 8,
): TermPair[] {
  if (glossary.size === 0) return [];
  const haystack = batchTexts.join('\n').toLowerCase();
  const matched: TermPair[] = [];
  const matchedKeys = new Set<string>();

  for (const [key, pair] of glossary.entries()) {
    if (haystack.includes(key)) {
      matched.push(pair);
      matchedKeys.add(key);
      if (matched.length >= maxTerms) return matched;
    } else {
      // Also match individual hyphenated/multi-word head tokens (e.g. "one-shot" inside "one-shot prompting")
      const head = key.split(/\s+/)[0];
      if (head && head.length >= 4 && haystack.includes(head)) {
        matched.push(pair);
        matchedKeys.add(key);
        if (matched.length >= maxTerms) return matched;
      }
    }
  }

  const recentLimit = Math.min(maxTerms, matched.length + 4);
  const allEntries = Array.from(glossary.entries()).reverse();
  for (const [key, pair] of allEntries) {
    if (matched.length >= recentLimit) break;
    if (matchedKeys.has(key)) continue;
    matched.push(pair);
    matchedKeys.add(key);
  }

  return matched;
}

export function formatTermsContextLine(pairs: TermPair[], maxChars: number = 260): string {
  if (pairs.length === 0) return '';
  const parts: string[] = [];
  let len = '[Terms] '.length;
  for (const { en, zh } of pairs) {
    const item = `${en} => ${zh}`;
    const sep = parts.length > 0 ? '; ' : '';
    if (len + sep.length + item.length > maxChars) break;
    parts.push(item);
    len += sep.length + item.length;
  }
  return parts.length > 0 ? `[Terms] ${parts.join('; ')}` : '';
}
