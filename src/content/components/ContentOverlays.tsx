import { openBgStream, sendBgMessage } from '../../shared/messaging';
import type {
  BlockOccurrenceDescriptor,
  TranslationErrorReportInput,
  TranslationRevisionInput,
  TranslationRevisionRecord,
  UnappliedRevisionEntry,
  UserGlossaryEntry,
} from '../../shared/types/context';
import type {
  SelectionKind,
  TabSentenceSaveReceipt,
  TabWordSaveReceipt,
  TabWordView,
} from '../../shared/types/messages';
import type { ContentPublicSettings } from '../../shared/types/settings';
import type { BlockFeedbackModalState } from '../hooks/usePageTranslationController';
import type { ActiveEncounter } from '../hooks/useWordEncounter';
import type { SelectionSnapshot } from '../selection';
import { ArticleSummaryModal } from './ArticleSummaryModal';
import { BlockFeedbackModal } from './BlockFeedbackModal';
import {
  DialogBubble,
  type BubbleMode,
  type ConceptCardSaveReceipt,
} from './DialogBubble';
import { ProactiveAssistHint } from './ProactiveAssistHint';
import { SelectionTrigger } from './SelectionTrigger';
import { WordEncounterBubble } from './WordEncounterBubble';

export interface ActiveDialogState {
  snapshot: SelectionSnapshot;
  mode: BubbleMode;
  selectionKind?: SelectionKind;
  existingWord: TabWordView | null;
}

export interface ContentOverlaysProps {
  settings: ContentPublicSettings;
  activePageUrl: string;
  activeModelLabel: string;
  selectionTrigger: SelectionSnapshot | null;
  dialogState: ActiveDialogState | null;
  activeEncounter: ActiveEncounter | null;
  summaryOpen: boolean;
  feedbackModal: BlockFeedbackModalState | null;
  unappliedRevisions: UnappliedRevisionEntry[];
  glossaryEntries?: readonly UserGlossaryEntry[];
  getLiveBlockDescriptors: () => BlockOccurrenceDescriptor[];
  syncPageUrlIfChanged: () => boolean;
  isPageStillCurrent: () => boolean;
  getNavigationGeneration: () => number;
  onOpenDialogFromSnapshot: (snap: SelectionSnapshot | null, forcedMode?: BubbleMode) => void;
  onCloseDialog: () => void;
  onCloseSummary: () => void;
  onCloseFeedbackModal: () => void;
  onUsageUpdated: (info: { usagePersisted?: boolean }) => void;
  onEncounterSolved: (wordId: string, senseId: string) => void;
  onEncounterMissed: (wordId: string, senseId: string) => void;
  onCloseEncounter: () => void;
  onSaveRevision: (input: TranslationRevisionInput) => Promise<TranslationRevisionRecord>;
  onDeleteRevision: (revisionId: string) => Promise<void>;
  onRebindUnappliedRevision: (
    revisionId: string,
    targetOccurrenceKey: string,
  ) => Promise<TranslationRevisionRecord | null>;
  onSubmitErrorReport: (input: TranslationErrorReportInput) => Promise<void>;
}

/**
 * Renders the Shadow DOM overlay surfaces (`SelectionTrigger`, `DialogBubble`,
 * `WordEncounterBubble`, `ArticleSummaryModal`, and `BlockFeedbackModal`) so
 * `ContentApp` remains a slim lifecycle coordinator under the entrypoint line cap.
 */
export function ContentOverlays({
  settings,
  activePageUrl,
  activeModelLabel,
  selectionTrigger,
  dialogState,
  activeEncounter,
  summaryOpen,
  feedbackModal,
  unappliedRevisions,
  glossaryEntries = [],
  getLiveBlockDescriptors,
  syncPageUrlIfChanged,
  isPageStillCurrent,
  getNavigationGeneration,
  onOpenDialogFromSnapshot,
  onCloseDialog,
  onCloseSummary,
  onCloseFeedbackModal,
  onUsageUpdated,
  onEncounterSolved,
  onEncounterMissed,
  onCloseEncounter,
  onSaveRevision,
  onDeleteRevision,
  onRebindUnappliedRevision,
  onSubmitErrorReport,
}: ContentOverlaysProps) {
  const openGuardedStream: typeof openBgStream = (req, callbacks) => {
    if (syncPageUrlIfChanged()) {
      return { abort() {} };
    }
    return openBgStream(req, callbacks);
  };

  const openModelSettings = () => {
    void sendBgMessage({ type: 'OPEN_STUDY_TAB', hash: 'settings' });
  };

  const openGlossaryTab = () => {
    void sendBgMessage({ type: 'OPEN_STUDY_TAB', hash: 'glossary' });
  };

  const navigationKey = `${activePageUrl}#${getNavigationGeneration()}`;

  return (
    <>
      {selectionTrigger && !dialogState && !activeEncounter && (
        <SelectionTrigger
          rect={selectionTrigger.rect}
          onActivate={() => onOpenDialogFromSnapshot(selectionTrigger)}
          onQuickTranslate={() => onOpenDialogFromSnapshot(selectionTrigger, 'translate')}
        />
      )}

      {dialogState && (
        <DialogBubble
          snapshot={dialogState.snapshot}
          initialMode={dialogState.mode}
          initialSelectionKind={dialogState.selectionKind}
          autoSave={settings.autoSaveLookups}
          translationStyle={settings.translationStyle}
          highlightKeyPoints={settings.highlightKeyPoints}
          existingWord={dialogState.existingWord}
          onClose={onCloseDialog}
          onOpenSettings={openModelSettings}
          isPageStillCurrent={isPageStillCurrent}
          getNavigationGeneration={getNavigationGeneration}
          openStream={openGuardedStream}
          onUsageUpdated={onUsageUpdated}
          onSaveWordSense={(input) =>
            sendBgMessage<TabWordSaveReceipt>({
              type: 'UPSERT_WORD_SENSE',
              input,
            })
          }
          onSaveSentence={(input) =>
            sendBgMessage<TabSentenceSaveReceipt>({
              type: 'UPSERT_SENTENCE',
              input,
            })
          }
          onSaveConceptCard={(input) =>
            sendBgMessage<ConceptCardSaveReceipt>({
              type: 'UPSERT_CONCEPT_CARD',
              input,
            })
          }
          onUndoTabSave={async (undoToken) => {
            await sendBgMessage({ type: 'UNDO_TAB_SAVE', undoToken });
          }}
        />
      )}

      {activeEncounter && (
        <WordEncounterBubble
          wordView={activeEncounter.wordView}
          encounterSentence={activeEncounter.sentence}
          wordForm={activeEncounter.wordForm}
          anchorRect={activeEncounter.rect}
          onSolved={onEncounterSolved}
          onMissed={onEncounterMissed}
          onReExplainWithAi={(wordForm, sentence) => {
            const snap: SelectionSnapshot = {
              text: wordForm,
              rect: {
                top: activeEncounter.rect.top,
                left: activeEncounter.rect.left,
                bottom: activeEncounter.rect.bottom,
                right: activeEncounter.rect.right,
                width: activeEncounter.rect.width,
                height: activeEncounter.rect.height,
              },
              sentence,
              paragraph: sentence,
              sourceUrl: window.location.href,
              sourceTitle: document.title || window.location.hostname,
            };
            onOpenDialogFromSnapshot(snap, 'word');
          }}
          onClose={onCloseEncounter}
        />
      )}

      {summaryOpen && (
        <ArticleSummaryModal
          openStream={openGuardedStream}
          isPageStillCurrent={isPageStillCurrent}
          getNavigationGeneration={getNavigationGeneration}
          onClose={onCloseSummary}
          onOpenSettings={openModelSettings}
          onUsageUpdated={onUsageUpdated}
        />
      )}

      {feedbackModal && (
        <BlockFeedbackModal
          mode={feedbackModal.mode}
          target={feedbackModal.target}
          pageUrl={activePageUrl || window.location.href}
          pageTitle={document.title || window.location.hostname}
          activeModelLabel={activeModelLabel}
          activeProviderFingerprint={settings.activeProviderFingerprint}
          unappliedRevisions={unappliedRevisions}
          liveDescriptors={getLiveBlockDescriptors()}
          onClose={onCloseFeedbackModal}
          onSaveRevision={onSaveRevision}
          onDeleteRevision={onDeleteRevision}
          onRebindUnappliedRevision={onRebindUnappliedRevision}
          onSubmitErrorReport={onSubmitErrorReport}
        />
      )}

      <ProactiveAssistHint
        settings={settings}
        glossaryEntries={glossaryEntries}
        navigationKey={navigationKey}
        onOpenGlossary={openGlossaryTab}
      />
    </>
  );
}
