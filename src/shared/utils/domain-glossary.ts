export type BuiltinGlossaryDomain =
  | 'general'
  | 'cybersecurity'
  | 'ai_ml'
  | 'systems_engineering'
  | 'academic'
  | 'legal_policy';

export interface BuiltinGlossaryEntry {
  id: string;
  sourceTerm: string;
  normalizedSourceTerm: string;
  targetTranslation: string;
  alternatives: string[];
  domain: BuiltinGlossaryDomain;
  scope: 'global' | 'site' | 'article';
  scopeKey: string;
  source: 'user' | 'builtin_domain';
  confirmed: boolean;
  notes?: string;
  createdAt: number;
  updatedAt: number;
}

export interface BuiltinDomainTerm {
  sourceTerm: string;
  targetTranslation: string;
  alternatives?: readonly string[];
}

export const BUILTIN_DOMAIN_GLOSSARIES: Readonly<
  Record<BuiltinGlossaryDomain, ReadonlyArray<BuiltinDomainTerm>>
> = {
  cybersecurity: [
    { sourceTerm: 'zero-day', targetTranslation: '零日漏洞', alternatives: ['零日'] },
    { sourceTerm: 'privilege escalation', targetTranslation: '权限提升', alternatives: ['提权'] },
    { sourceTerm: 'lateral movement', targetTranslation: '横向移动' },
    {
      sourceTerm: 'reverse shell',
      targetTranslation: '反弹 Shell',
      alternatives: ['反弹Shell', '反向 Shell', '反向Shell'],
    },
    { sourceTerm: 'buffer overflow', targetTranslation: '缓冲区溢出' },
    { sourceTerm: 'SQL injection', targetTranslation: 'SQL 注入', alternatives: ['SQL注入'] },
    {
      sourceTerm: 'cross-site scripting',
      targetTranslation: '跨站脚本攻击',
      alternatives: ['跨站脚本'],
    },
    { sourceTerm: 'least privilege', targetTranslation: '最小权限原则', alternatives: ['最小权限'] },
    { sourceTerm: 'attack surface', targetTranslation: '攻击面' },
    { sourceTerm: 'threat model', targetTranslation: '威胁模型', alternatives: ['威胁建模'] },
    { sourceTerm: 'command and control', targetTranslation: '命令与控制' },
    { sourceTerm: 'remote code execution', targetTranslation: '远程代码执行' },
    {
      sourceTerm: 'authentication bypass',
      targetTranslation: '身份认证绕过',
      alternatives: ['认证绕过'],
    },
    { sourceTerm: 'supply chain attack', targetTranslation: '供应链攻击' },
    { sourceTerm: 'penetration testing', targetTranslation: '渗透测试' },
    { sourceTerm: 'ransomware', targetTranslation: '勒索软件' },
    { sourceTerm: 'phishing', targetTranslation: '网络钓鱼' },
  ],
  ai_ml: [
    { sourceTerm: 'attention mechanism', targetTranslation: '注意力机制' },
    { sourceTerm: 'fine-tuning', targetTranslation: '微调' },
    { sourceTerm: 'hallucination', targetTranslation: '幻觉' },
    { sourceTerm: 'context window', targetTranslation: '上下文窗口' },
    { sourceTerm: 'retrieval-augmented generation', targetTranslation: '检索增强生成' },
    { sourceTerm: 'gradient descent', targetTranslation: '梯度下降' },
    { sourceTerm: 'overfitting', targetTranslation: '过拟合' },
    { sourceTerm: 'reinforcement learning', targetTranslation: '强化学习' },
    {
      sourceTerm: 'embedding',
      targetTranslation: '词嵌入',
      alternatives: ['嵌入向量', '向量嵌入', '嵌入表示'],
    },
    { sourceTerm: 'tokenization', targetTranslation: '分词', alternatives: ['词元化'] },
    { sourceTerm: 'prompt injection', targetTranslation: '提示词注入', alternatives: ['提示注入'] },
    { sourceTerm: 'backpropagation', targetTranslation: '反向传播' },
    { sourceTerm: 'underfitting', targetTranslation: '欠拟合' },
    { sourceTerm: 'latent space', targetTranslation: '潜在空间', alternatives: ['潜空间'] },
  ],
  systems_engineering: [
    { sourceTerm: 'backpressure', targetTranslation: '背压' },
    { sourceTerm: 'idempotency', targetTranslation: '幂等性', alternatives: ['幂等'] },
    { sourceTerm: 'circuit breaker', targetTranslation: '熔断器', alternatives: ['断路器'] },
    { sourceTerm: 'race condition', targetTranslation: '竞态条件' },
    { sourceTerm: 'deadlock', targetTranslation: '死锁' },
    { sourceTerm: 'memory leak', targetTranslation: '内存泄漏' },
    { sourceTerm: 'garbage collection', targetTranslation: '垃圾回收' },
    { sourceTerm: 'eventual consistency', targetTranslation: '最终一致性' },
    { sourceTerm: 'write-ahead log', targetTranslation: '预写日志' },
    {
      sourceTerm: 'consensus',
      targetTranslation: '共识机制',
      alternatives: ['共识', '共识算法'],
    },
    { sourceTerm: 'rate limiting', targetTranslation: '限流', alternatives: ['速率限制'] },
    { sourceTerm: 'load balancing', targetTranslation: '负载均衡' },
    { sourceTerm: 'observability', targetTranslation: '可观测性' },
  ],
  academic: [
    { sourceTerm: 'ablation study', targetTranslation: '消融实验' },
    { sourceTerm: 'null hypothesis', targetTranslation: '零假设', alternatives: ['原假设'] },
    { sourceTerm: 'p-value', targetTranslation: 'p 值', alternatives: ['p值', 'P 值', 'P值'] },
    { sourceTerm: 'confidence interval', targetTranslation: '置信区间' },
    { sourceTerm: 'peer review', targetTranslation: '同行评审', alternatives: ['同行评议'] },
    { sourceTerm: 'empirical', targetTranslation: '实证', alternatives: ['经验性'] },
    { sourceTerm: 'baseline', targetTranslation: '基线' },
    {
      sourceTerm: 'statistical significance',
      targetTranslation: '统计显著性',
      alternatives: ['统计学显著性'],
    },
    { sourceTerm: 'literature review', targetTranslation: '文献综述' },
    { sourceTerm: 'reproducibility', targetTranslation: '可复现性', alternatives: ['可重复性'] },
  ],
  legal_policy: [
    {
      sourceTerm: 'indemnification',
      targetTranslation: '赔偿责任',
      alternatives: ['损害赔偿', '赔偿'],
    },
    { sourceTerm: 'force majeure', targetTranslation: '不可抗力' },
    { sourceTerm: 'liability', targetTranslation: '法律责任', alternatives: ['责任'] },
    { sourceTerm: 'jurisdiction', targetTranslation: '管辖权', alternatives: ['司法管辖权'] },
    { sourceTerm: 'data controller', targetTranslation: '数据控制者' },
    { sourceTerm: 'data processor', targetTranslation: '数据处理者' },
    { sourceTerm: 'severability', targetTranslation: '可分割性条款', alternatives: ['可分割性'] },
    { sourceTerm: 'intellectual property', targetTranslation: '知识产权' },
    { sourceTerm: 'governing law', targetTranslation: '适用法律', alternatives: ['准据法'] },
    { sourceTerm: 'arbitration', targetTranslation: '仲裁' },
  ],
  general: [],
};

interface DomainSignal {
  term: string;
  weight: number;
}

const AMBIGUOUS_SINGLE_TERMS = new Set([
  'empirical',
  'baseline',
  'liability',
  'consensus',
  'embedding',
  'hallucination',
  'arbitration',
]);

const EXTRA_DOMAIN_SIGNALS: Readonly<
  Record<Exclude<BuiltinGlossaryDomain, 'general'>, ReadonlyArray<DomainSignal>>
> = {
  cybersecurity: [
    { term: 'cve', weight: 2 },
    { term: 'xss', weight: 2 },
    { term: 'csrf', weight: 2 },
    { term: 'ssrf', weight: 2 },
    { term: 'owasp', weight: 2 },
    { term: 'mitre', weight: 2 },
    { term: 'exploit', weight: 2 },
    { term: 'payload', weight: 1 },
    { term: 'vulnerability', weight: 1 },
    { term: 'malware', weight: 2 },
    { term: 'pentest', weight: 2 },
    { term: 'shellcode', weight: 2 },
    { term: 'cybersecurity', weight: 2 },
  ],
  ai_ml: [
    { term: 'llm', weight: 2 },
    { term: 'large language model', weight: 2 },
    { term: 'transformer', weight: 1 },
    { term: 'neural network', weight: 2 },
    { term: 'diffusion model', weight: 2 },
    { term: 'tokenizer', weight: 2 },
    { term: 'rag', weight: 1 },
    { term: 'hyperparameter', weight: 2 },
    { term: 'pretraining', weight: 2 },
    { term: 'few-shot', weight: 2 },
    { term: 'zero-shot', weight: 2 },
    { term: 'machine learning', weight: 2 },
  ],
  systems_engineering: [
    { term: 'microservice', weight: 2 },
    { term: 'microservices', weight: 2 },
    { term: 'kubernetes', weight: 2 },
    { term: 'distributed system', weight: 2 },
    { term: 'distributed systems', weight: 2 },
    { term: 'sharding', weight: 2 },
    { term: 'throughput', weight: 1 },
    { term: 'fault tolerance', weight: 2 },
    { term: 'connection pool', weight: 2 },
    { term: 'high availability', weight: 2 },
    { term: 'replication', weight: 1 },
  ],
  academic: [
    { term: 'peer-reviewed', weight: 2 },
    { term: 'methodology', weight: 1 },
    { term: 'control group', weight: 2 },
    { term: 'confounding', weight: 2 },
    { term: 'arxiv', weight: 2 },
    { term: 'meta-analysis', weight: 2 },
    { term: 'hypothesis', weight: 1 },
    { term: 'empirical study', weight: 2 },
  ],
  legal_policy: [
    { term: 'gdpr', weight: 2 },
    { term: 'ccpa', weight: 2 },
    { term: 'statute', weight: 2 },
    { term: 'plaintiff', weight: 2 },
    { term: 'defendant', weight: 2 },
    { term: 'subpoena', weight: 2 },
    { term: 'breach of contract', weight: 2 },
    { term: 'terms of service', weight: 2 },
    { term: 'privacy policy', weight: 2 },
    { term: 'indemnify', weight: 2 },
    { term: 'compliance', weight: 1 },
  ],
};

const DETECTABLE_DOMAINS: ReadonlyArray<Exclude<BuiltinGlossaryDomain, 'general'>> = [
  'cybersecurity',
  'ai_ml',
  'systems_engineering',
  'academic',
  'legal_policy',
];

const MIN_DOMAIN_SCORE_THRESHOLD = 4;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeDomainTerm(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').toLowerCase();
}

function matchesSignalBoundary(term: string, text: string): boolean {
  if (!term || !text) return false;
  const pattern = escapeRegExp(term).replace(/\s+/g, '\\s+');
  const regex = new RegExp(`(?<![A-Za-z0-9_-])${pattern}(?![A-Za-z0-9_-])`, 'i');
  return regex.test(text);
}

const DOMAIN_SIGNAL_TABLE: Readonly<
  Record<Exclude<BuiltinGlossaryDomain, 'general'>, ReadonlyArray<DomainSignal>>
> = (() => {
  const table = {} as Record<Exclude<BuiltinGlossaryDomain, 'general'>, DomainSignal[]>;
  for (const domain of DETECTABLE_DOMAINS) {
    const signals = new Map<string, number>();
    for (const item of BUILTIN_DOMAIN_GLOSSARIES[domain]) {
      const normalized = normalizeDomainTerm(item.sourceTerm);
      if (!normalized) continue;
      const weight = AMBIGUOUS_SINGLE_TERMS.has(normalized) ? 1 : 2;
      signals.set(normalized, Math.max(signals.get(normalized) ?? 0, weight));
    }
    for (const extra of EXTRA_DOMAIN_SIGNALS[domain]) {
      const normalized = normalizeDomainTerm(extra.term);
      if (!normalized) continue;
      signals.set(normalized, Math.max(signals.get(normalized) ?? 0, extra.weight));
    }
    table[domain] = Array.from(signals.entries()).map(([term, weight]) => ({ term, weight }));
  }
  return table;
})();

/**
 * Lightweight deterministic keyword-scoring classifier for selecting an article's
 * specialized glossary domain. Returns `'general'` unless the clear score threshold is met.
 */
export function detectArticleDomain(title: string, sampleText: string): BuiltinGlossaryDomain {
  const safeTitle = title ?? '';
  const safeSample = sampleText ?? '';
  if (!safeTitle.trim() && !safeSample.trim()) {
    return 'general';
  }

  let bestDomain: BuiltinGlossaryDomain = 'general';
  let bestScore = 0;

  for (const domain of DETECTABLE_DOMAINS) {
    let score = 0;
    for (const signal of DOMAIN_SIGNAL_TABLE[domain]) {
      if (safeTitle && matchesSignalBoundary(signal.term, safeTitle)) {
        score += signal.weight * 2;
      }
      if (safeSample && matchesSignalBoundary(signal.term, safeSample)) {
        score += signal.weight;
      }
    }
    if (score >= MIN_DOMAIN_SCORE_THRESHOLD && score > bestScore) {
      bestScore = score;
      bestDomain = domain;
    }
  }

  return bestDomain;
}

export function getBuiltinDomainGlossaryEntries(
  domain: BuiltinGlossaryDomain,
): BuiltinGlossaryEntry[] {
  const items = BUILTIN_DOMAIN_GLOSSARIES[domain] ?? [];
  return items.map((item) => {
    const normalizedSourceTerm = normalizeDomainTerm(item.sourceTerm);
    return {
      id: `builtin:${domain}:${normalizedSourceTerm}`,
      sourceTerm: item.sourceTerm,
      normalizedSourceTerm,
      targetTranslation: item.targetTranslation,
      alternatives: item.alternatives ? [...item.alternatives] : [],
      domain,
      scope: 'global',
      scopeKey: '',
      source: 'builtin_domain',
      confirmed: true,
      createdAt: 0,
      updatedAt: 0,
    };
  });
}
