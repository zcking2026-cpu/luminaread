import { useEffect, useMemo, useState } from 'react';
import type { GlossaryScope, UserGlossaryEntry } from '../../shared/types/context';
import type { ContentPublicSettings } from '../../shared/types/settings';
import { matchGlossaryTermInText, normalizeGlossaryTerm } from '../../shared/utils/glossary';
import { buildArticleStructureSnapshot } from '../translator/article-structure';

export const MAX_PROACTIVE_MATCHED_TERMS = 6;
const MAX_PROACTIVE_SCAN_CHARS = 32_000;

export interface ProactiveAssistHintProps {
  settings: Pick<
    ContentPublicSettings,
    'proactiveAssistEnabled' | 'globalDoNotDisturb' | 'isCurrentDomainMuted'
  >;
  glossaryEntries: readonly UserGlossaryEntry[];
  navigationKey: string;
  doc?: Document;
  onOpenGlossary: () => void;
}

const SCOPE_PRIORITY: Readonly<Record<GlossaryScope, number>> = {
  article: 3,
  site: 2,
  global: 1,
};

const SCOPE_LABELS: Readonly<Record<GlossaryScope, string>> = {
  article: '本页',
  site: '本站',
  global: '全局',
};

function selectConfirmedCandidates(
  entries: readonly UserGlossaryEntry[],
): UserGlossaryEntry[] {
  const confirmed = entries.filter(
    (entry) =>
      entry.confirmed === true &&
      entry.sourceTerm.trim().length > 0 &&
      entry.targetTranslation.trim().length > 0,
  );
  if (confirmed.length === 0) return [];

  const sorted = [...confirmed].sort((a, b) => {
    const scopeDiff = (SCOPE_PRIORITY[b.scope] ?? 0) - (SCOPE_PRIORITY[a.scope] ?? 0);
    if (scopeDiff !== 0) return scopeDiff;
    return (b.updatedAt || 0) - (a.updatedAt || 0);
  });

  const deduped: UserGlossaryEntry[] = [];
  const seen = new Set<string>();
  for (const entry of sorted) {
    const key = normalizeGlossaryTerm(entry.normalizedSourceTerm || entry.sourceTerm);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    deduped.push(entry);
  }
  return deduped;
}

function collectSampledVisibleArticleText(doc: Document): string {
  const snapshot = buildArticleStructureSnapshot(doc);
  if (snapshot.blocks.length === 0) return '';
  const chunks: string[] = [];
  let totalChars = 0;
  for (const block of snapshot.blocks) {
    if (!block.text) continue;
    const remaining = MAX_PROACTIVE_SCAN_CHARS - totalChars;
    if (remaining <= 0) break;
    const part = block.text.length <= remaining ? block.text : block.text.slice(0, remaining);
    chunks.push(part);
    totalChars += part.length + 1;
  }
  return chunks.join('\n');
}

/**
 * Restrained, strictly opt-in, zero-LLM local proactive glossary hint.
 * Matches only locally confirmed user glossary entries against visible readable blocks.
 */
export function ProactiveAssistHint({
  settings,
  glossaryEntries,
  navigationKey,
  doc,
  onOpenGlossary,
}: ProactiveAssistHintProps) {
  const [dismissed, setDismissed] = useState(false);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    setDismissed(false);
    setExpanded(false);
  }, [navigationKey]);

  const isEnabled =
    settings.proactiveAssistEnabled === true &&
    !settings.globalDoNotDisturb &&
    !settings.isCurrentDomainMuted;

  useEffect(() => {
    if (!isEnabled) {
      setExpanded(false);
    }
  }, [isEnabled]);

  const confirmedCandidates = useMemo(
    () => (isEnabled && !dismissed ? selectConfirmedCandidates(glossaryEntries) : []),
    [isEnabled, dismissed, glossaryEntries],
  );

  const matchedTerms = useMemo(() => {
    if (!isEnabled || dismissed || confirmedCandidates.length === 0) {
      return [];
    }
    const targetDoc = doc ?? (typeof document !== 'undefined' ? document : null);
    if (!targetDoc) return [];
    const articleText = collectSampledVisibleArticleText(targetDoc);
    if (!articleText) return [];

    const matched: UserGlossaryEntry[] = [];
    for (const entry of confirmedCandidates) {
      if (matched.length >= MAX_PROACTIVE_MATCHED_TERMS) break;
      if (matchGlossaryTermInText(entry.sourceTerm, articleText)) {
        matched.push(entry);
      }
    }
    return matched;
  }, [isEnabled, dismissed, confirmedCandidates, doc, navigationKey]);

  if (!isEnabled || dismissed || matchedTerms.length === 0) {
    return null;
  }

  return (
    <div
      className="lr-proactive-hint"
      role="region"
      aria-label="本地术语提示"
      onMouseDown={(e) => e.stopPropagation()}
    >
      {expanded && (
        <div className="lr-proactive-popover" role="dialog" aria-label="本页已确认术语提示">
          <div className="lr-proactive-head">
            <span className="lr-brand">
              <span className="lr-trigger-dot" />
              <span>本地术语提示</span>
            </span>
            <span className="lr-proactive-badge">零模型消耗</span>
          </div>

          <ul className="lr-proactive-list">
            {matchedTerms.map((entry) => (
              <li key={entry.id} className="lr-proactive-item">
                <div className="lr-proactive-term-row">
                  <span className="lr-proactive-term">{entry.sourceTerm}</span>
                  <span className="lr-proactive-scope">{SCOPE_LABELS[entry.scope] ?? '全局'}</span>
                </div>
                <div className="lr-proactive-trans">{entry.targetTranslation}</div>
              </li>
            ))}
          </ul>

          <div className="lr-proactive-actions">
            <button
              type="button"
              className="lr-btn lr-dock-action-btn"
              onClick={(e) => {
                e.stopPropagation();
                onOpenGlossary();
              }}
            >
              管理术语库
            </button>
            <button
              type="button"
              className="lr-btn lr-dock-action-btn"
              onClick={(e) => {
                e.stopPropagation();
                setExpanded(false);
                setDismissed(true);
              }}
            >
              关闭本次提示
            </button>
          </div>
        </div>
      )}

      <button
        type="button"
        className="lr-proactive-pill"
        aria-expanded={expanded}
        onClick={(e) => {
          e.stopPropagation();
          setExpanded((prev) => !prev);
        }}
      >
        <span className="lr-trigger-dot" aria-hidden="true" />
        <span>本地术语提示 · 本页匹配 {matchedTerms.length} 个已确认术语</span>
      </button>
    </div>
  );
}
