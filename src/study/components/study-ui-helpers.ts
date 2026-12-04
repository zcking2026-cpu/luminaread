import type {
  GlossaryDomain,
  GlossaryScope,
  TranslationErrorCategory,
} from '../../shared/types/context';
import type { FsrsCardState } from '../../shared/types/srs';
import { sanitizeHttpUrl } from '../../shared/validation/url-security';

export const GLOSSARY_DOMAIN_OPTIONS: ReadonlyArray<{
  value: GlossaryDomain;
  label: string;
}> = [
  { value: 'general', label: '通用' },
  { value: 'cybersecurity', label: '网络安全' },
  { value: 'ai_ml', label: 'AI / 机器学习' },
  { value: 'systems_engineering', label: '系统工程' },
  { value: 'academic', label: '学术论文' },
  { value: 'legal_policy', label: '法律政策' },
];

export const GLOSSARY_DOMAIN_LABELS: Readonly<Record<GlossaryDomain, string>> = {
  general: '通用',
  cybersecurity: '网络安全',
  ai_ml: 'AI / 机器学习',
  systems_engineering: '系统工程',
  academic: '学术论文',
  legal_policy: '法律政策',
};

export const GLOSSARY_SCOPE_OPTIONS: ReadonlyArray<{
  value: GlossaryScope;
  label: string;
}> = [
  { value: 'global', label: '全局' },
  { value: 'site', label: '站点级' },
  { value: 'article', label: '文章级' },
];

export const GLOSSARY_SCOPE_LABELS: Readonly<Record<GlossaryScope, string>> = {
  global: '全局',
  site: '站点级',
  article: '文章级',
};

export const ERROR_CATEGORY_OPTIONS: ReadonlyArray<{
  value: TranslationErrorCategory;
  label: string;
  hint: string;
}> = [
  {
    value: 'semantic_mistranslation',
    label: '语义误译',
    hint: '核心含义译错、词义误判或逻辑关系偏差',
  },
  {
    value: 'fact_or_number_loss',
    label: '事实或数字遗漏',
    hint: '数值、日期、单位、实体名称或关键事实缺失或错误',
  },
  {
    value: 'negation_or_condition_flip',
    label: '否定或条件反转',
    hint: '否定词、限制条件、因果方向或例外条款被译反',
  },
  {
    value: 'terminology_inconsistency',
    label: '术语不一致',
    hint: '未按领域/术语表译法或前后文同一术语译法冲突',
  },
  {
    value: 'omission_or_truncation',
    label: '漏译或截断',
    hint: '漏掉整句/分句，或译文在中途截断不完整',
  },
  {
    value: 'alignment_or_layout_defect',
    label: '对齐或排版异常',
    hint: '段落错位、误译代码/公式或破坏原有结构排版',
  },
];

export const ERROR_CATEGORY_LABELS: Readonly<Record<TranslationErrorCategory, string>> = {
  semantic_mistranslation: '语义误译',
  fact_or_number_loss: '事实或数字遗漏',
  negation_or_condition_flip: '否定或条件反转',
  terminology_inconsistency: '术语不一致',
  omission_or_truncation: '漏译或截断',
  alignment_or_layout_defect: '对齐或排版异常',
};

export function triggerTextDownload(content: string, filename: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => {
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(url);
    }
  }, 1000);
}

export function extractSiteHostname(rawUrl: string | undefined | null): string | null {
  const safe = sanitizeHttpUrl(rawUrl);
  if (!safe) return null;
  try {
    const parsed = new URL(safe);
    return parsed.hostname ? parsed.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

export function splitDelimitedItems(raw: string, maxItems?: number): string[] {
  const parts = raw
    .split(/[\r\n,，;；]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    if (seen.has(part)) continue;
    seen.add(part);
    unique.push(part);
    if (maxItems !== undefined && unique.length >= maxItems) break;
  }
  return unique;
}

export function formatFsrsScheduleSummary(
  fsrs: FsrsCardState | undefined,
  nextEligibleAt?: number | null,
  now: number = Date.now(),
): string | null {
  if (!fsrs) return null;
  const stability = Number.isFinite(fsrs.stability) ? fsrs.stability.toFixed(1) : '0.0';
  const difficulty = Number.isFinite(fsrs.difficulty) ? fsrs.difficulty.toFixed(1) : '0.0';
  const dueTs = fsrs.dueAt ?? nextEligibleAt ?? null;
  let dueText: string;
  if (dueTs === null) {
    dueText = '已掌握（无待复习）';
  } else if (dueTs <= now) {
    dueText = '已到期';
  } else {
    const d = new Date(dueTs);
    dueText = Number.isNaN(d.getTime()) ? '待定' : d.toLocaleDateString('zh-CN');
  }
  return `FSRS · 稳定性 ${stability} 天 · 难度 ${difficulty} · 下次复习：${dueText}`;
}
