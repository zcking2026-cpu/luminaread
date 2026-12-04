import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { OpenStreamFn } from '../../shared/messaging';
import type { UpsertConceptCardInput } from '../../shared/types/learning';
import type {
  ArticleExcerptManifestItem,
  FollowUpMeta,
  ParsedSentencePayload,
  ParsedWordPayload,
  SelectionKind,
  StreamRequest,
  TabSentenceSaveReceipt,
  TabWordSaveReceipt,
  TabWordView,
  UpsertSentenceInput,
  UpsertWordSenseInput,
} from '../../shared/types/messages';
import type { FollowUpMessage } from '../../shared/types/models';
import type { TranslationStyle } from '../../shared/types/settings';
import {
  parseSafeInlineMarkup,
  stripSafeInlineMarkup,
} from '../../shared/utils/inline-markup';
import { classifySelectionDetailed } from '../../shared/utils/text';
import { normalizePageUrl } from '../../shared/utils/url';
import {
  MAX_FOLLOWUP_HISTORY_TURNS,
  MAX_FOLLOWUP_TURN_CHARS,
  MAX_PAGE_TITLE_CHARS,
  MAX_WORD_CHARS,
} from '../../shared/validation/limits';
import {
  collectArticleAwareExcerptManifest,
  verifyExcerptStillValid,
  type SelectionSnapshot,
} from '../selection';
import { SentenceCard } from './SentenceCard';
import { WordCard } from './WordCard';

export type BubbleMode = 'word' | 'sentence' | 'translate' | 'free';

const SELECTION_KIND_META: ReadonlyArray<{
  kind: SelectionKind;
  shortLabel: string;
  bubbleMode: 'word' | 'sentence';
  title: string;
}> = [
  { kind: 'word', shortLabel: '词', bubbleMode: 'word', title: '按单词语境精讲' },
  { kind: 'phrase', shortLabel: '短语', bubbleMode: 'word', title: '按固定短语/搭配精讲' },
  { kind: 'concept', shortLabel: '概念', bubbleMode: 'word', title: '按专业概念/术语精讲' },
  { kind: 'sentence', shortLabel: '句', bubbleMode: 'sentence', title: '按长难句结构拆解' },
  { kind: 'paragraph', shortLabel: '段', bubbleMode: 'sentence', title: '按段落逻辑与主旨解析' },
];

function getSelectionKindLabel(kind: SelectionKind): string {
  return SELECTION_KIND_META.find((item) => item.kind === kind)?.shortLabel ?? '词';
}

export interface ConceptCardSaveReceipt {
  id: string;
  conceptName: string;
  deduplicated?: boolean;
}

export interface DialogBubbleProps {
  snapshot: SelectionSnapshot;
  initialMode: BubbleMode;
  initialSelectionKind?: SelectionKind;
  autoSave: boolean;
  translationStyle?: TranslationStyle;
  highlightKeyPoints?: boolean;
  existingWord: TabWordView | null;
  onClose: () => void;
  onOpenSettings: () => void;
  openStream: OpenStreamFn;
  isPageStillCurrent?: () => boolean;
  getNavigationGeneration?: () => number;
  onUsageUpdated?: (info: { usagePersisted?: boolean }) => void;
  onSaveWordSense: (input: UpsertWordSenseInput) => Promise<TabWordSaveReceipt>;
  onSaveSentence: (input: UpsertSentenceInput) => Promise<TabSentenceSaveReceipt>;
  onSaveConceptCard?: (input: UpsertConceptCardInput) => Promise<ConceptCardSaveReceipt | unknown>;
  onUndoTabSave: (undoToken: string) => Promise<void>;
}

interface SavedWordState {
  wordId: string;
  senseId: string;
  deduplicated: boolean;
  undoToken?: string;
  followUpWriteToken?: string;
}

interface SavedSentenceState {
  sentenceId: string;
  deduplicated: boolean;
  undoToken?: string;
  followUpWriteToken?: string;
}

interface ConceptCardDraft {
  conceptName: string;
  definition: string;
  plainExplanation: string;
  practicalRole: string;
  examplesText: string;
  misconceptionsText: string;
  relatedConceptsText: string;
}

const MAX_CONCEPT_NAME_LEN = 160;
const MAX_CONCEPT_FIELD_LEN = 800;
const MAX_CONCEPT_LIST_ITEM_LEN = 400;
const MAX_CONCEPT_RELATED_LEN = 120;
const MAX_CONCEPT_PARAGRAPH_LEN = 1200;

function extractLabeledField(prose: string, labels: readonly string[]): string {
  const lines = prose
    .split(/\r?\n/)
    .map((line) => line.replace(/^[\s\-*•\d.)、]+/, '').trim())
    .filter(Boolean);
  for (const line of lines) {
    for (const label of labels) {
      const prefixRegex = new RegExp(`^${label}\\s*[：:]\\s*(.+)$`, 'i');
      const match = line.match(prefixRegex);
      if (match && match[1].trim()) {
        return match[1].trim();
      }
    }
  }
  return '';
}

function splitListText(raw: string, maxItems: number, maxItemLen: number): string[] {
  const parts = raw
    .split(/[\r\n;；]+/)
    .map((item) => item.replace(/^[\s\-*•\d.)、]+/, '').trim())
    .filter(Boolean);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const clipped = part.slice(0, maxItemLen).trim();
    if (!clipped) continue;
    const key = clipped.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clipped);
    if (out.length >= maxItems) break;
  }
  return out;
}

function splitRelatedListText(raw: string): string[] {
  const parts = raw
    .split(/[\r\n,，、;；]+/)
    .map((item) => item.replace(/^[\s\-*•]+/, '').trim())
    .filter(Boolean);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const clipped = part.slice(0, MAX_CONCEPT_RELATED_LEN).trim();
    if (!clipped) continue;
    const key = clipped.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clipped);
    if (out.length >= 12) break;
  }
  return out;
}

function buildConceptCardDraft(params: {
  snapshot: SelectionSnapshot;
  prose: string;
  structuredWord: ParsedWordPayload | null;
  followUps: readonly FollowUpTurn[];
}): ConceptCardDraft {
  const { snapshot, prose, structuredWord, followUps } = params;
  const cleanProse = prose.trim();
  const conceptName = (structuredWord?.displayWord || snapshot.text || '未命名概念')
    .trim()
    .slice(0, MAX_CONCEPT_NAME_LEN);

  const proseSentences = cleanProse
    .split(/(?<=[。！？.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const parsedDef = extractLabeledField(cleanProse, ['核心定义', '定义', '概念定义', 'Definition']);
  const parsedPlain = extractLabeledField(cleanProse, [
    '通俗解释',
    '大白话',
    '直观理解',
    '通俗理解',
    'Plain explanation',
  ]);
  const parsedRole = extractLabeledField(cleanProse, [
    '实际作用',
    '工程作用',
    '作用',
    '核心作用',
    '意义',
    'Practical role',
  ]);
  const parsedExamples = extractLabeledField(cleanProse, ['示例', '例子', '案例', 'Examples?']);
  const parsedMisconceptions = extractLabeledField(cleanProse, [
    '常见误区',
    '误区',
    '易混点',
    'Misconceptions?',
  ]);
  const parsedRelated = extractLabeledField(cleanProse, [
    '相关概念',
    '关联概念',
    '延伸概念',
    'Related concepts?',
  ]);

  const definition = (
    parsedDef ||
    structuredWord?.contextMeaning?.trim() ||
    proseSentences[0] ||
    cleanProse ||
    conceptName
  ).slice(0, MAX_CONCEPT_FIELD_LEN);

  const plainExplanation = (
    parsedPlain ||
    cleanProse ||
    structuredWord?.nuanceNote?.trim() ||
    definition
  ).slice(0, MAX_CONCEPT_FIELD_LEN);

  const practicalRole = (
    parsedRole ||
    structuredWord?.nuanceNote?.trim() ||
    proseSentences[1] ||
    snapshot.sentence.trim() ||
    '在当前阅读语境中承载核心概念作用。'
  ).slice(0, MAX_CONCEPT_FIELD_LEN);

  const examplesList = parsedExamples
    ? splitListText(parsedExamples, 8, MAX_CONCEPT_LIST_ITEM_LEN)
    : snapshot.sentence.trim()
      ? [snapshot.sentence.trim().slice(0, MAX_CONCEPT_LIST_ITEM_LEN)]
      : [];

  const misconceptionsList = parsedMisconceptions
    ? splitListText(parsedMisconceptions, 8, MAX_CONCEPT_LIST_ITEM_LEN)
    : (structuredWord?.distractors ?? [])
        .map((d) =>
          d.distinctionNote ? `${d.meaning}：${d.distinctionNote}` : d.meaning,
        )
        .filter(Boolean)
        .slice(0, 8);

  const followUpTerms = followUps.flatMap((turn) => turn.meta?.relatedTerms ?? []);
  const relatedRaw = [
    ...(parsedRelated ? splitRelatedListText(parsedRelated) : []),
    ...(structuredWord?.otherSenses ?? []),
    ...followUpTerms,
  ];
  const relatedList = splitRelatedListText(relatedRaw.join('\n'));

  return {
    conceptName,
    definition,
    plainExplanation,
    practicalRole,
    examplesText: examplesList.join('\n'),
    misconceptionsText: misconceptionsList.join('\n'),
    relatedConceptsText: relatedList.join('，'),
  };
}

interface FollowUpTurn {
  message: FollowUpMessage;
  meta?: FollowUpMeta;
  excerptManifest?: ArticleExcerptManifestItem[];
  elementsByExcerptId?: Map<string, HTMLElement>;
  navigationGeneration?: number;
}

function computeInitialPos(rect: SelectionSnapshot['rect']) {
  const bubbleW = 440;
  const bubbleH = 420;
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 800;

  let left = Math.max(12, Math.min(vw - bubbleW - 12, rect.left));
  let top = rect.bottom + 10;
  if (top + bubbleH > vh - 12 && rect.top - bubbleH - 10 > 12) {
    top = rect.top - bubbleH - 10;
  } else {
    top = Math.max(12, Math.min(vh - 220, top));
  }
  return { left, top };
}

function boundOutboundFollowUps(
  messages: FollowUpMessage[],
  maxTurns: number,
): FollowUpMessage[] {
  return messages.slice(-maxTurns).map((m) =>
    m.content.length > MAX_FOLLOWUP_TURN_CHARS
      ? { ...m, content: m.content.slice(0, MAX_FOLLOWUP_TURN_CHARS) }
      : m,
  );
}

function formatSaveFailureFeedback(err: unknown): string {
  if (err instanceof Error && err.message.trim()) {
    return `收录失败：${err.message.trim()}`;
  }
  if (
    typeof err === 'object' &&
    err !== null &&
    'message' in err &&
    typeof (err as { message: unknown }).message === 'string' &&
    (err as { message: string }).message.trim()
  ) {
    return `收录失败：${(err as { message: string }).message.trim()}`;
  }
  return '收录失败，请稍后重试';
}

function renderSafeTranslationMarkup(text: string, streaming: boolean): React.ReactNode[] {
  const tokens = parseSafeInlineMarkup(text, { enableHighlights: true, streaming });
  return tokens.map((token, idx) => {
    if (token.type === 'text') {
      return <React.Fragment key={idx}>{token.value}</React.Fragment>;
    }
    if (token.type === 'bold') {
      return <strong key={idx}>{token.value}</strong>;
    }
    return (
      <mark key={idx} className="lr-key-highlight">
        {token.bold ? <strong>{token.value}</strong> : token.value}
      </mark>
    );
  });
}

function renderGroundedFollowUpText(
  turn: FollowUpTurn,
  currentGen: number,
  onCitationClick: (turn: FollowUpTurn, excerptId: string) => void,
): React.ReactNode {
  const content = turn.message.content;
  const manifest = turn.excerptManifest;
  if (
    !manifest ||
    manifest.length === 0 ||
    turn.navigationGeneration === undefined ||
    turn.navigationGeneration !== currentGen
  ) {
    return content;
  }

  const manifestById = new Map<string, ArticleExcerptManifestItem>();
  for (const item of manifest) {
    manifestById.set(item.excerptId, item);
  }

  const parts = content.split(/(\[P\d+\])/g);
  const nodes: React.ReactNode[] = [];
  let textBuf = '';

  const flushText = (keySuffix: number) => {
    if (!textBuf) return;
    nodes.push(<React.Fragment key={`t_${keySuffix}`}>{textBuf}</React.Fragment>);
    textBuf = '';
  };

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (!part) continue;
    if (/^\[P\d+\]$/.test(part)) {
      const excerptId = part.slice(1, -1);
      const item = manifestById.get(excerptId);
      const el = turn.elementsByExcerptId?.get(excerptId);
      if (item && verifyExcerptStillValid(el, item)) {
        flushText(i);
        nodes.push(
          <button
            key={`c_${i}`}
            type="button"
            className="lr-link-btn lr-citation-btn"
            title={`定位到正文 ${excerptId}`}
            onClick={() => onCitationClick(turn, excerptId)}
          >
            {part}
          </button>,
        );
        continue;
      }
    }
    textBuf += part;
  }
  flushText(parts.length);
  return nodes.length > 0 ? nodes : content;
}

export function DialogBubble({
  snapshot,
  initialMode,
  initialSelectionKind,
  autoSave,
  translationStyle = 'standard',
  highlightKeyPoints = true,
  existingWord,
  onClose,
  onOpenSettings,
  openStream,
  isPageStillCurrent,
  getNavigationGeneration,
  onUsageUpdated,
  onSaveWordSense,
  onSaveSentence,
  onSaveConceptCard,
  onUndoTabSave,
}: DialogBubbleProps) {
  const autoDetectedKind = useMemo<SelectionKind | undefined>(
    () =>
      initialSelectionKind ??
      (snapshot.text.trim() ? classifySelectionDetailed(snapshot.text) : undefined),
    [initialSelectionKind, snapshot.text],
  );
  const [mode, setMode] = useState<BubbleMode>(initialMode);
  const [selectionKind, setSelectionKind] = useState<SelectionKind | undefined>(autoDetectedKind);
  const [articleOutline, setArticleOutline] = useState<string[]>([]);
  const [pos, setPos] = useState(() => computeInitialPos(snapshot.rect));
  const [pinned, setPinned] = useState(false);

  const [streaming, setStreaming] = useState(false);
  const [prose, setProse] = useState('');
  const [structuredWord, setStructuredWord] = useState<ParsedWordPayload | null>(null);
  const [structuredSentence, setStructuredSentence] = useState<ParsedSentencePayload | null>(null);
  const [parseFallback, setParseFallback] = useState(false);
  const [localGlossaryMatched, setLocalGlossaryMatched] = useState(false);
  const [error, setError] = useState<{ message: string; code: string } | null>(null);

  const [savedWordRef, setSavedWordRef] = useState<SavedWordState | null>(null);
  const [savedSentenceRef, setSavedSentenceRef] = useState<SavedSentenceState | null>(null);
  const [saveFeedback, setSaveFeedback] = useState<string | null>(null);
  const [conceptSaved, setConceptSaved] = useState(false);
  const [savingConcept, setSavingConcept] = useState(false);
  const [conceptEditorOpen, setConceptEditorOpen] = useState(false);
  const [conceptDraft, setConceptDraft] = useState<ConceptCardDraft | null>(null);
  const [copied, setCopied] = useState(false);

  const [followUps, setFollowUps] = useState<FollowUpTurn[]>([]);
  const [followUpDraft, setFollowUpDraft] = useState('');
  const [followUpStreaming, setFollowUpStreaming] = useState(false);
  const [followUpLive, setFollowUpLive] = useState('');
  const [, setCitationCheckTick] = useState(0);

  const activeStreamRef = useRef<{ abort: () => void } | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flashTargetRef = useRef<HTMLElement | null>(null);
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const mountedPageUrlRef = useRef(normalizePageUrl(window.location.href));
  const dragStateRef = useRef<{ startX: number; startY: number; origLeft: number; origTop: number } | null>(null);
  const followUpReqSeqRef = useRef(0);
  const prevModeInputRef = useRef({
    mode: initialMode,
    selectionKind: autoDetectedKind,
    text: snapshot.text,
    sentence: snapshot.sentence,
  });

  const clearCitationFlash = () => {
    if (flashTimerRef.current) {
      clearTimeout(flashTimerRef.current);
      flashTimerRef.current = null;
    }
    if (flashTargetRef.current) {
      flashTargetRef.current.classList.remove('lr-citation-flash');
      flashTargetRef.current = null;
    }
  };

  const resetFollowUpState = () => {
    followUpReqSeqRef.current += 1;
    setFollowUps([]);
    setFollowUpDraft('');
    setFollowUpLive('');
    setFollowUpStreaming(false);
  };

  const switchMode = (nextMode: BubbleMode) => {
    if (nextMode === mode) return;
    resetFollowUpState();
    if (
      nextMode === 'word' &&
      selectionKind !== 'word' &&
      selectionKind !== 'phrase' &&
      selectionKind !== 'concept'
    ) {
      setSelectionKind('word');
    } else if (
      nextMode === 'sentence' &&
      selectionKind !== 'sentence' &&
      selectionKind !== 'paragraph'
    ) {
      setSelectionKind('sentence');
    }
    setMode(nextMode);
  };

  const switchSelectionKind = (nextKind: SelectionKind) => {
    const nextMode: BubbleMode =
      nextKind === 'sentence' || nextKind === 'paragraph' ? 'sentence' : 'word';
    if (nextKind === selectionKind && nextMode === mode) return;
    resetFollowUpState();
    setSelectionKind(nextKind);
    setMode(nextMode);
  };

  const boundedSourceTitle = snapshot.sourceTitle.slice(0, MAX_PAGE_TITLE_CHARS);

  const ensurePageStillCurrent = (): boolean => {
    if (isPageStillCurrent && !isPageStillCurrent()) {
      activeStreamRef.current?.abort();
      onClose();
      return false;
    }
    if (normalizePageUrl(window.location.href) !== mountedPageUrlRef.current) {
      activeStreamRef.current?.abort();
      onClose();
      return false;
    }
    return true;
  };

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      clearCitationFlash();
    };
  }, []);

  useEffect(() => {
    if (mode !== 'free') {
      setArticleOutline([]);
      return;
    }
    const { outlineHeadings } = collectArticleAwareExcerptManifest(document, undefined, {
      maxItems: 0,
    });
    setArticleOutline(outlineHeadings);
  }, [mode]);

  const runAnalysis = (
    targetMode: BubbleMode,
    targetKind?: SelectionKind,
    options?: { forceDeepExplain?: boolean },
  ) => {
    if (!ensurePageStillCurrent()) return;
    activeStreamRef.current?.abort();
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setError(null);
    setProse('');
    setStructuredWord(null);
    setStructuredSentence(null);
    setParseFallback(false);
    setLocalGlossaryMatched(false);
    setSavedWordRef(null);
    setSavedSentenceRef(null);
    setSaveFeedback(null);
    setConceptSaved(false);
    setSavingConcept(false);
    setConceptEditorOpen(false);
    setConceptDraft(null);
    setCopied(false);

    if (targetMode === 'free' || !snapshot.text.trim()) {
      setStreaming(false);
      return;
    }

    setStreaming(true);
    const req: StreamRequest =
      targetMode === 'word'
        ? {
            kind: 'WORD_LOOKUP',
            word: snapshot.text.slice(0, MAX_WORD_CHARS),
            sentence: snapshot.sentence,
            paragraph: snapshot.paragraph,
            sourceUrl: snapshot.sourceUrl,
            sourceTitle: boundedSourceTitle,
            autoSave,
            ...(targetKind ? { selectionKind: targetKind } : {}),
            ...(options?.forceDeepExplain ? { forceDeepExplain: true } : {}),
          }
        : targetMode === 'sentence'
          ? {
              kind: 'SENTENCE_DISSECT',
              sentence: snapshot.text,
              paragraph: snapshot.paragraph,
              sourceUrl: snapshot.sourceUrl,
              sourceTitle: boundedSourceTitle,
              autoSave,
              ...(targetKind ? { selectionKind: targetKind } : {}),
            }
          : {
              kind: 'QUICK_TRANSLATE',
              text: snapshot.text,
              paragraph: snapshot.paragraph,
              sourceTitle: boundedSourceTitle,
              sourceUrl: snapshot.sourceUrl,
              translationStyle,
            };

    activeStreamRef.current = openStream(req, {
      onDelta(nextProse) {
        setProse(nextProse);
      },
      onDone(payload) {
        setStreaming(false);
        setProse(payload.fullProse);
        if (targetMode === 'word') {
          setLocalGlossaryMatched(Boolean(payload.localGlossaryMatch));
          setStructuredWord(payload.structuredWord ?? null);
          setParseFallback(!payload.structuredWord);
          if (payload.tabWordReceipt) {
            setSavedWordRef({
              wordId: payload.tabWordReceipt.wordId,
              senseId: payload.tabWordReceipt.senseId,
              deduplicated: payload.tabWordReceipt.deduplicated,
              undoToken: payload.tabWordReceipt.undoToken,
              followUpWriteToken:
                payload.tabWordReceipt.followUpWriteToken ?? payload.followUpWriteToken,
            });
          } else if (payload.savedWord && payload.savedSense) {
            setSavedWordRef({
              wordId: payload.savedWord.id,
              senseId: payload.savedSense.senseId,
              deduplicated: Boolean(payload.deduplicated),
              followUpWriteToken: payload.followUpWriteToken,
            });
          }
        } else if (targetMode === 'sentence') {
          setStructuredSentence(payload.structuredSentence ?? null);
          setParseFallback(!payload.structuredSentence);
          if (payload.tabSentenceReceipt) {
            setSavedSentenceRef({
              sentenceId: payload.tabSentenceReceipt.sentenceId,
              deduplicated: payload.tabSentenceReceipt.deduplicated,
              undoToken: payload.tabSentenceReceipt.undoToken,
              followUpWriteToken:
                payload.tabSentenceReceipt.followUpWriteToken ?? payload.followUpWriteToken,
            });
          } else if (payload.savedSentence) {
            setSavedSentenceRef({
              sentenceId: payload.savedSentence.id,
              deduplicated: Boolean(payload.deduplicated),
              followUpWriteToken: payload.followUpWriteToken,
            });
          }
        }
        onUsageUpdated?.({ usagePersisted: payload.usagePersisted });
      },
      onError(err) {
        setStreaming(false);
        setError(err);
        onUsageUpdated?.({ usagePersisted: err.usagePersisted });
      },
    });
  };

  useEffect(() => {
    const prev = prevModeInputRef.current;
    if (
      prev.mode !== mode ||
      prev.selectionKind !== selectionKind ||
      prev.text !== snapshot.text ||
      prev.sentence !== snapshot.sentence
    ) {
      prevModeInputRef.current = {
        mode,
        selectionKind,
        text: snapshot.text,
        sentence: snapshot.sentence,
      };
      resetFollowUpState();
    }
    runAnalysis(mode, selectionKind);
    return () => {
      activeStreamRef.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, selectionKind, snapshot.text, snapshot.sentence]);

  // Escape dismisses cleanly and aborts stream
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        activeStreamRef.current?.abort();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  // Outside click closes unpinned bubble (works across Closed Shadow DOM)
  useEffect(() => {
    const rootNode = bubbleRef.current?.getRootNode();
    const shadowHost =
      typeof ShadowRoot !== 'undefined' && rootNode instanceof ShadowRoot ? rootNode.host : null;

    const handleOutside = (e: MouseEvent, isRootListener: boolean) => {
      if (pinned) return;
      const path = e.composedPath ? e.composedPath() : [];
      if (!isRootListener && shadowHost && (e.target === shadowHost || path.includes(shadowHost))) {
        return;
      }
      if (
        bubbleRef.current &&
        (path.includes(bubbleRef.current) || bubbleRef.current.contains(e.target as Node))
      ) {
        return;
      }
      activeStreamRef.current?.abort();
      onClose();
    };

    const onDocumentMouseDown = (e: MouseEvent) => handleOutside(e, false);
    const onRootMouseDown = (e: Event) => handleOutside(e as MouseEvent, true);

    document.addEventListener('mousedown', onDocumentMouseDown);
    if (shadowHost && rootNode) {
      rootNode.addEventListener('mousedown', onRootMouseDown);
    }
    return () => {
      document.removeEventListener('mousedown', onDocumentMouseDown);
      if (shadowHost && rootNode) {
        rootNode.removeEventListener('mousedown', onRootMouseDown);
      }
    };
  }, [pinned, onClose]);

  const handleHeaderMouseDown = (e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest('button')) return;
    e.preventDefault();
    setPinned(true);
    dragStateRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      origLeft: pos.left,
      origTop: pos.top,
    };

    const onMove = (moveEvent: MouseEvent) => {
      const drag = dragStateRef.current;
      if (!drag) return;
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 800;
      setPos({
        left: Math.max(8, Math.min(vw - 260, drag.origLeft + (moveEvent.clientX - drag.startX))),
        top: Math.max(8, Math.min(vh - 120, drag.origTop + (moveEvent.clientY - drag.startY))),
      });
    };
    const onUp = () => {
      dragStateRef.current = null;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const handleToggleSave = async () => {
    if (mode !== 'word' && mode !== 'sentence') return;
    if (mode === 'word') {
      if (savedWordRef) {
        if (!savedWordRef.undoToken) return;
        try {
          await onUndoTabSave(savedWordRef.undoToken);
          setSavedWordRef(null);
          setSaveFeedback('已撤销本次收录');
        } catch {
          setSaveFeedback('撤销失败，请在安静书房管理该条记录');
        }
      } else if (structuredWord) {
        try {
          const receipt = await onSaveWordSense({
            lemma: structuredWord.lemma,
            displayWord: structuredWord.displayWord,
            wordForm: snapshot.text,
            inflections: structuredWord.inflections,
            phonetic: structuredWord.phonetic,
            partOfSpeech: structuredWord.partOfSpeech,
            contextMeaning: structuredWord.contextMeaning,
            nuanceNote: structuredWord.nuanceNote,
            otherSenses: structuredWord.otherSenses,
            distractors: structuredWord.distractors,
            originalSentence: snapshot.sentence,
            surroundingParagraph: snapshot.paragraph,
            sourceUrl: snapshot.sourceUrl,
            sourceTitle: boundedSourceTitle,
            followUpHistory: followUps.map((t) => t.message),
          });
          setSavedWordRef({
            wordId: receipt.wordId,
            senseId: receipt.senseId,
            deduplicated: receipt.deduplicated,
            undoToken: receipt.undoToken,
            followUpWriteToken: receipt.followUpWriteToken,
          });
          setSaveFeedback(null);
        } catch (err) {
          setSaveFeedback(formatSaveFailureFeedback(err));
        }
      }
    } else if (mode === 'sentence') {
      if (savedSentenceRef) {
        if (!savedSentenceRef.undoToken) return;
        try {
          await onUndoTabSave(savedSentenceRef.undoToken);
          setSavedSentenceRef(null);
          setSaveFeedback('已撤销本次收录');
        } catch {
          setSaveFeedback('撤销失败，请在安静书房管理该条记录');
        }
      } else if (structuredSentence) {
        try {
          const receipt = await onSaveSentence({
            sentence: snapshot.text,
            translation: structuredSentence.translation,
            surroundingParagraph: snapshot.paragraph,
            sourceUrl: snapshot.sourceUrl,
            sourceTitle: boundedSourceTitle,
            dissection: structuredSentence.dissection,
            extensions: structuredSentence.extensions,
            followUpHistory: followUps.map((t) => t.message),
          });
          setSavedSentenceRef({
            sentenceId: receipt.sentenceId,
            deduplicated: receipt.deduplicated,
            undoToken: receipt.undoToken,
            followUpWriteToken: receipt.followUpWriteToken,
          });
          setSaveFeedback(null);
        } catch (err) {
          setSaveFeedback(formatSaveFailureFeedback(err));
        }
      }
    }
  };

  const handleSaveConceptCard = async () => {
    if (!onSaveConceptCard || savingConcept) return;
    const baseDraft =
      conceptDraft ??
      buildConceptCardDraft({
        snapshot,
        prose,
        structuredWord,
        followUps,
      });
    const conceptName =
      baseDraft.conceptName.trim().slice(0, MAX_CONCEPT_NAME_LEN) ||
      snapshot.text.trim().slice(0, MAX_CONCEPT_NAME_LEN) ||
      '未命名概念';
    const definition =
      baseDraft.definition.trim().slice(0, MAX_CONCEPT_FIELD_LEN) || conceptName;
    const plainExplanation =
      baseDraft.plainExplanation.trim().slice(0, MAX_CONCEPT_FIELD_LEN) || definition;
    const practicalRole =
      baseDraft.practicalRole.trim().slice(0, MAX_CONCEPT_FIELD_LEN) ||
      '在当前阅读语境中承载核心概念作用。';
    const examples = splitListText(baseDraft.examplesText, 8, MAX_CONCEPT_LIST_ITEM_LEN);
    const misconceptions = splitListText(
      baseDraft.misconceptionsText,
      8,
      MAX_CONCEPT_LIST_ITEM_LEN,
    );
    const relatedConcepts = splitRelatedListText(baseDraft.relatedConceptsText);
    const surroundingParagraph = snapshot.paragraph.trim().slice(0, MAX_CONCEPT_PARAGRAPH_LEN);

    const payload: UpsertConceptCardInput = {
      conceptName,
      definition,
      plainExplanation,
      practicalRole,
      ...(examples.length > 0 ? { examples } : {}),
      ...(misconceptions.length > 0 ? { misconceptions } : {}),
      ...(relatedConcepts.length > 0 ? { relatedConcepts } : {}),
      ...(surroundingParagraph ? { surroundingParagraph } : {}),
      sourceUrl: snapshot.sourceUrl.slice(0, 2048),
      sourceTitle: boundedSourceTitle,
    };

    setSavingConcept(true);
    try {
      await onSaveConceptCard(payload);
      setConceptDraft(baseDraft);
      setConceptSaved(true);
      setConceptEditorOpen(false);
      setSaveFeedback('已存入概念卡');
    } catch (err) {
      setSaveFeedback(formatSaveFailureFeedback(err));
    } finally {
      setSavingConcept(false);
    }
  };

  const handleToggleConceptEditor = () => {
    if (!conceptEditorOpen && !conceptDraft) {
      setConceptDraft(
        buildConceptCardDraft({
          snapshot,
          prose,
          structuredWord,
          followUps,
        }),
      );
    }
    setConceptEditorOpen((prev) => !prev);
  };

  const updateConceptDraftField = (field: keyof ConceptCardDraft, value: string) => {
    setConceptSaved(false);
    setConceptDraft((prev) => {
      const base =
        prev ??
        buildConceptCardDraft({
          snapshot,
          prose,
          structuredWord,
          followUps,
        });
      return { ...base, [field]: value };
    });
  };

  const handleCopyTranslation = async () => {
    if (!prose || !navigator.clipboard?.writeText) return;
    try {
      const plainText =
        mode === 'translate'
          ? stripSafeInlineMarkup(prose, { enableHighlights: true })
          : prose;
      await navigator.clipboard.writeText(plainText);
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 1800);
    } catch {
      // Ignore clipboard write errors in restricted frames
    }
  };

  const handleFollowUpSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!ensurePageStillCurrent()) return;
    const question = followUpDraft.trim();
    if (!question || followUpStreaming) return;

    const isFreeMode = mode === 'free';
    const readNavGen = () => (getNavigationGeneration ? getNavigationGeneration() : 0);
    const startGen = readNavGen();
    const expectedPageUrl = window.location.href;
    const rawCollection = isFreeMode
      ? collectArticleAwareExcerptManifest(document, question)
      : null;

    // Pre-dispatch re-verification of every collected excerpt before emitting FOLLOW_UP (F-010)
    const verifiedManifest: ArticleExcerptManifestItem[] = [];
    const verifiedElementsByExcerptId = new Map<string, HTMLElement>();
    if (rawCollection) {
      for (const item of rawCollection.manifest) {
        const el = rawCollection.elementsByExcerptId.get(item.excerptId);
        if (el && verifyExcerptStillValid(el, item)) {
          verifiedManifest.push(item);
          verifiedElementsByExcerptId.set(item.excerptId, el);
        }
      }
    }

    if (!ensurePageStillCurrent() || readNavGen() !== startGen) {
      return;
    }

    if (rawCollection) {
      setArticleOutline(rawCollection.outlineHeadings);
    }

    const reqId = (followUpReqSeqRef.current += 1);
    const outgoingHistory = boundOutboundFollowUps(
      followUps.map((t) => t.message),
      MAX_FOLLOWUP_HISTORY_TURNS,
    );
    const userMsg: FollowUpMessage = { role: 'user', content: question, createdAt: Date.now() };
    setFollowUps((prev) => [...prev, { message: userMsg }]);
    setFollowUpDraft('');
    setFollowUpStreaming(true);
    setFollowUpLive('');
    setError(null);

    const activeWordTarget = mode === 'word' ? savedWordRef : null;
    const activeSentenceTarget = mode === 'sentence' ? savedSentenceRef : null;
    const persistenceBinding = activeWordTarget?.followUpWriteToken
      ? {
          savedWordId: activeWordTarget.wordId,
          savedSenseId: activeWordTarget.senseId,
          followUpWriteToken: activeWordTarget.followUpWriteToken,
        }
      : activeSentenceTarget?.followUpWriteToken
        ? {
            savedSentenceId: activeSentenceTarget.sentenceId,
            followUpWriteToken: activeSentenceTarget.followUpWriteToken,
          }
        : {};

    const outlineHeadings = rawCollection?.outlineHeadings ?? [];
    const freeModeFields = isFreeMode
      ? {
          mode: 'free' as const,
          targetText: '',
          paragraph: '',
          expectedPageUrl,
          articleNavigationGeneration: startGen,
          excerptManifest: verifiedManifest,
          outlineHeadings,
        }
      : {
          mode: mode === 'translate' ? ('sentence' as const) : mode,
          targetText: snapshot.text,
          paragraph: snapshot.paragraph,
          ...(selectionKind && mode !== 'translate' ? { selectionKind } : {}),
        };

    activeStreamRef.current?.abort();
    activeStreamRef.current = openStream(
      {
        kind: 'FOLLOW_UP',
        ...freeModeFields,
        sourceTitle: boundedSourceTitle,
        sourceUrl: snapshot.sourceUrl,
        history: outgoingHistory,
        question,
        ...persistenceBinding,
      },
      {
        onDelta(chunk) {
          if (followUpReqSeqRef.current !== reqId) return;
          setFollowUpLive(chunk);
        },
        onDone(payload) {
          if (followUpReqSeqRef.current !== reqId) return;
          setFollowUpStreaming(false);
          setFollowUpLive('');
          setFollowUps((prev) => [
            ...prev,
            {
              message: { role: 'assistant', content: payload.fullProse, createdAt: Date.now() },
              ...(payload.followUpMeta ? { meta: payload.followUpMeta } : {}),
              ...(isFreeMode && verifiedManifest.length > 0
                ? {
                    excerptManifest: verifiedManifest,
                    elementsByExcerptId: verifiedElementsByExcerptId,
                    navigationGeneration: startGen,
                  }
                : {}),
            },
          ]);
          onUsageUpdated?.({ usagePersisted: payload.usagePersisted });
        },
        onError(err) {
          if (followUpReqSeqRef.current !== reqId) return;
          setFollowUpStreaming(false);
          setFollowUpLive('');
          setError(err);
          onUsageUpdated?.({ usagePersisted: err.usagePersisted });
        },
      },
    );
  };

  const handleCitationClick = (turn: FollowUpTurn, excerptId: string) => {
    if (!ensurePageStillCurrent()) return;
    const liveGen = getNavigationGeneration ? getNavigationGeneration() : 0;
    const item = turn.excerptManifest?.find((entry) => entry.excerptId === excerptId);
    const el = turn.elementsByExcerptId?.get(excerptId);
    if (
      turn.navigationGeneration === undefined ||
      liveGen !== turn.navigationGeneration ||
      !item ||
      !el ||
      !verifyExcerptStillValid(el, item)
    ) {
      setCitationCheckTick((t) => t + 1);
      return;
    }
    const nextEl = el.nextElementSibling;
    const scrollTarget =
      el.dataset.lrHiddenSource === 'true' &&
      nextEl instanceof HTMLElement &&
      nextEl.classList.contains('lr-bilingual-block')
        ? nextEl
        : el;
    scrollTarget.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    clearCitationFlash();
    scrollTarget.classList.add('lr-citation-flash');
    flashTargetRef.current = scrollTarget;
    flashTimerRef.current = setTimeout(() => {
      clearCitationFlash();
    }, 1800);
  };

  const currentNavGen = getNavigationGeneration ? getNavigationGeneration() : 0;

  const activeSaved = mode === 'word' ? savedWordRef : mode === 'sentence' ? savedSentenceRef : null;
  const isSaved = Boolean(activeSaved);
  const canUndo = Boolean(activeSaved?.undoToken);
  const isNonUndoableSaved = isSaved && !canUndo;
  const canSave = mode !== 'translate' && Boolean(structuredWord || structuredSentence);
  const canSaveConceptCard =
    selectionKind === 'concept' &&
    mode === 'word' &&
    !streaming &&
    !error &&
    prose.trim().length > 0 &&
    Boolean(onSaveConceptCard);
  const activeConceptDraft =
    conceptEditorOpen
      ? (conceptDraft ??
        buildConceptCardDraft({
          snapshot,
          prose,
          structuredWord,
          followUps,
        }))
      : null;

  return (
    <div
      ref={bubbleRef}
      className="lr-bubble"
      style={{ top: pos.top, left: pos.left }}
      role="dialog"
      aria-label="LuminaRead AI 学习对话气泡"
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="lr-bubble-header" onMouseDown={handleHeaderMouseDown}>
        <span className="lr-brand">
          <span className="lr-trigger-dot" />
          <span>LuminaRead</span>
        </span>

        <div className="lr-header-actions">
          {canSave &&
            (isNonUndoableSaved ? (
              <button
                type="button"
                className="lr-chip-btn lr-chip-btn--active"
                disabled
                title="该条记录已存在于学习本中，请在安静书房管理"
              >
                已在学习本 ✓
              </button>
            ) : (
              <button
                type="button"
                className={`lr-chip-btn ${isSaved ? 'lr-chip-btn--active' : ''}`}
                onClick={() => void handleToggleSave()}
                title={canUndo ? '点击撤销收录' : '收录到学习本'}
              >
                {canUndo ? '已收录 ✓' : '+ 收录'}
              </button>
            ))}

          <button
            type="button"
            className={`lr-icon-btn ${pinned ? 'lr-icon-btn--pinned' : ''}`}
            onClick={() => setPinned((p) => !p)}
            title={pinned ? '取消固定' : '固定气泡'}
            aria-label={pinned ? '取消固定' : '固定气泡'}
          >
            📌
          </button>

          <button
            type="button"
            className="lr-icon-btn"
            onClick={() => {
              activeStreamRef.current?.abort();
              onClose();
            }}
            aria-label="关闭气泡"
            title="关闭 (Esc)"
          >
            ✕
          </button>
        </div>
      </div>

      <div className="lr-mode-switcher" aria-label="阅读与理解模式切换">
        {snapshot.text ? (
          <>
            <div className="lr-mode-row">
              <span className="lr-layer-pill">阅读</span>
              <button
                type="button"
                className={`lr-chip-btn ${mode === 'translate' ? 'lr-chip-btn--active' : ''}`}
                onClick={() => switchMode('translate')}
              >
                快速翻译
              </button>
              <span className="lr-layer-pill">理解</span>
              <button
                type="button"
                className={`lr-chip-btn ${mode === 'word' ? 'lr-chip-btn--active' : ''}`}
                onClick={() => switchMode('word')}
              >
                按生词讲解
              </button>
              <button
                type="button"
                className={`lr-chip-btn ${mode === 'sentence' ? 'lr-chip-btn--active' : ''}`}
                onClick={() => switchMode('sentence')}
              >
                按长难句拆解
              </button>
              <button
                type="button"
                className={`lr-chip-btn ${mode === 'free' ? 'lr-chip-btn--active' : ''}`}
                onClick={() => switchMode('free')}
              >
                全文提问
              </button>
            </div>
            <div className="lr-kind-row" role="group" aria-label="选区粒度切换">
              {autoDetectedKind && (
                <span
                  className="lr-kind-badge"
                  title="自动识别的划词类型，点击右侧标签可一键切换分析粒度"
                >
                  识别：{getSelectionKindLabel(autoDetectedKind)}
                </span>
              )}
              {SELECTION_KIND_META.map((item) => {
                const isActive =
                  (mode === 'word' || mode === 'sentence') && selectionKind === item.kind;
                return (
                  <button
                    key={item.kind}
                    type="button"
                    className={`lr-kind-pill ${isActive ? 'lr-kind-pill--active' : ''}`}
                    title={item.title}
                    aria-pressed={isActive}
                    onClick={() => switchSelectionKind(item.kind)}
                  >
                    {item.shortLabel}
                  </button>
                );
              })}
            </div>
          </>
        ) : (
          <div className="lr-mode-row">
            <span className="lr-layer-pill">理解</span>
            <span className="lr-kind-badge">全文提问</span>
          </div>
        )}
      </div>

      <div className="lr-bubble-body">
        {snapshot.text ? (
          <div className="lr-target-quote">{snapshot.text}</div>
        ) : (
          <div className="lr-muted">当前未选中特定词句，可直接结合本页内容在下方提问。</div>
        )}

        {mode === 'free' && articleOutline.length > 0 && (
          <details className="lr-outline-preview">
            <summary>大纲 ({articleOutline.length} 节)</summary>
            <ul className="lr-outline-list">
              {articleOutline.map((heading, idx) => (
                <li key={idx}>{heading}</li>
              ))}
            </ul>
          </details>
        )}

        {mode === 'word' && existingWord && (
          <div className="lr-past-badge">
            学习本中已收录该词当前义项：<strong>{existingWord.contextMeaning}</strong>
            {existingWord.nuanceNote ? (
              <span className="lr-muted">（{existingWord.nuanceNote}）</span>
            ) : null}
          </div>
        )}

        {saveFeedback && <div className="lr-muted">{saveFeedback}</div>}

        {error && (
          <div className="lr-notice">
            <div>{error.message}</div>
            <div style={{ display: 'flex', gap: 8 }}>
              {error.code === 'MISSING_CONFIG' ? (
                <button type="button" className="lr-btn lr-btn--primary" onClick={onOpenSettings}>
                  前往模型设置
                </button>
              ) : (
                <button
                  type="button"
                  className="lr-btn"
                  onClick={() => runAnalysis(mode, selectionKind)}
                >
                  重试
                </button>
              )}
            </div>
          </div>
        )}

        {streaming && !prose && (
          <div className="lr-muted">
            {mode === 'translate' ? '正在快速翻译…' : '正在结合上下文思考…'}
          </div>
        )}

        {mode === 'word' && localGlossaryMatched && !streaming && !error && (
          <div
            className="lr-past-badge"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              flexWrap: 'wrap',
            }}
          >
            <span className="lr-tag">已命中本地确认术语 · 0 Token</span>
            <button
              type="button"
              className="lr-chip-btn"
              onClick={() => runAnalysis('word', selectionKind, { forceDeepExplain: true })}
            >
              深度 AI 上下文解析
            </button>
          </div>
        )}

        {structuredWord && mode === 'word' && <WordCard structured={structuredWord} />}
        {structuredSentence && mode === 'sentence' && (
          <SentenceCard structured={structuredSentence} />
        )}

        {mode === 'translate' && prose && (
          <div className="lr-card-section lr-translate-card">
            <div className="lr-card-head">
              <span className="lr-section-title">译文</span>
              <button
                type="button"
                className={`lr-chip-btn ${copied ? 'lr-chip-btn--active' : ''}`}
                onClick={() => void handleCopyTranslation()}
              >
                {copied ? '已复制' : '复制译文'}
              </button>
            </div>
            <div
              className="lr-prose"
              data-lr-highlights={highlightKeyPoints ? 'on' : 'off'}
            >
              {renderSafeTranslationMarkup(prose, streaming)}
            </div>
          </div>
        )}

        {prose && mode !== 'translate' && !structuredWord && !structuredSentence && (
          <div className="lr-card-section">
            <div className="lr-prose">{prose}</div>
          </div>
        )}

        {canSaveConceptCard && (
          <div className="lr-concept-save-bar">
            <div className="lr-concept-save-row">
              <button
                type="button"
                className={`lr-chip-btn ${conceptSaved ? 'lr-chip-btn--active' : ''}`}
                disabled={savingConcept}
                onClick={() => void handleSaveConceptCard()}
              >
                {savingConcept ? '保存中…' : conceptSaved ? '已存入概念卡 ✓' : '存为概念卡'}
              </button>
              <button
                type="button"
                className="lr-link-btn"
                onClick={handleToggleConceptEditor}
              >
                {conceptEditorOpen ? '收起 6 要素' : '微调 6 要素'}
              </button>
            </div>
            {conceptEditorOpen && activeConceptDraft && (
              <div className="lr-concept-editor">
                <label className="lr-feedback-field">
                  <span className="lr-section-title">核心定义</span>
                  <textarea
                    className="lr-textarea"
                    rows={2}
                    value={activeConceptDraft.definition}
                    onChange={(e) => updateConceptDraftField('definition', e.target.value)}
                  />
                </label>
                <label className="lr-feedback-field">
                  <span className="lr-section-title">通俗解释</span>
                  <textarea
                    className="lr-textarea"
                    rows={2}
                    value={activeConceptDraft.plainExplanation}
                    onChange={(e) => updateConceptDraftField('plainExplanation', e.target.value)}
                  />
                </label>
                <label className="lr-feedback-field">
                  <span className="lr-section-title">实际作用</span>
                  <textarea
                    className="lr-textarea"
                    rows={2}
                    value={activeConceptDraft.practicalRole}
                    onChange={(e) => updateConceptDraftField('practicalRole', e.target.value)}
                  />
                </label>
                <label className="lr-feedback-field">
                  <span className="lr-section-title">例子（每行一条）</span>
                  <textarea
                    className="lr-textarea"
                    rows={2}
                    value={activeConceptDraft.examplesText}
                    onChange={(e) => updateConceptDraftField('examplesText', e.target.value)}
                  />
                </label>
                <label className="lr-feedback-field">
                  <span className="lr-section-title">常见误区（每行一条）</span>
                  <textarea
                    className="lr-textarea"
                    rows={2}
                    value={activeConceptDraft.misconceptionsText}
                    onChange={(e) => updateConceptDraftField('misconceptionsText', e.target.value)}
                  />
                </label>
                <label className="lr-feedback-field">
                  <span className="lr-section-title">相关概念（逗号分隔）</span>
                  <input
                    type="text"
                    className="lr-input"
                    value={activeConceptDraft.relatedConceptsText}
                    onChange={(e) => updateConceptDraftField('relatedConceptsText', e.target.value)}
                  />
                </label>
              </div>
            )}
          </div>
        )}

        {parseFallback && mode !== 'translate' && !streaming && !error && (
          <div className="lr-notice lr-notice--calm">
            <div>已为你保留模型讲解正文（结构化卡片字段未能完整解析）。</div>
            <div>
              <button
                type="button"
                className="lr-btn"
                onClick={() => runAnalysis(mode, selectionKind)}
              >
                重新生成结构卡片
              </button>
            </div>
          </div>
        )}

        {(followUps.length > 0 || followUpLive) && (
          <div className="lr-followup-list">
            {followUps.map((turn, idx) => {
              const keyTakeaway = turn.meta?.keyTakeaway?.trim();
              const relatedTerms = (turn.meta?.relatedTerms ?? [])
                .map((term) => term.trim())
                .filter(Boolean);
              return (
                <div key={idx} className={`lr-msg lr-msg--${turn.message.role}`}>
                  <div>
                    {turn.message.role === 'assistant'
                      ? renderGroundedFollowUpText(turn, currentNavGen, handleCitationClick)
                      : turn.message.content}
                  </div>
                  {turn.message.role === 'assistant' && keyTakeaway && (
                    <div
                      className="lr-followup-takeaway"
                      style={{
                        marginTop: 6,
                        padding: '5px 8px',
                        borderRadius: 7,
                        background: 'var(--lr-accent-soft)',
                        color: 'var(--lr-accent-ink)',
                        fontSize: 12,
                      }}
                    >
                      <strong>要点：</strong>
                      <span>{keyTakeaway}</span>
                    </div>
                  )}
                  {turn.message.role === 'assistant' && relatedTerms.length > 0 && (
                    <div className="lr-tag-row lr-followup-terms" style={{ marginTop: 6 }}>
                      {relatedTerms.map((term, termIdx) => (
                        <span key={termIdx} className="lr-tag">
                          {term}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
            {followUpLive && <div className="lr-msg lr-msg--assistant">{followUpLive}</div>}
          </div>
        )}
      </div>

      <form className="lr-followup-form" onSubmit={handleFollowUpSubmit}>
        <input
          type="text"
          className="lr-input"
          placeholder="继续追问语法、语气或替换表达…"
          value={followUpDraft}
          onChange={(e) => setFollowUpDraft(e.target.value)}
          disabled={followUpStreaming}
        />
        <button
          type="submit"
          className="lr-btn lr-btn--primary"
          disabled={!followUpDraft.trim() || followUpStreaming}
        >
          {followUpStreaming ? '思考中' : '提问'}
        </button>
      </form>
    </div>
  );
}
