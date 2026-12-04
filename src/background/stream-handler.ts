import type { StreamRequest } from '../shared/types/messages';
import { loadPublicSettings } from '../storage/settings-store';
import { runPortSession } from './port-session';
import type { StreamSessionContext } from './services/page-scope';
import { handleStudyStream } from './services/study-service';
import {
  handleQuickTranslateStream,
  handleTranslateBatchStream,
} from './services/translation-service';
import {
  isDocumentCurrentForTab,
  verifyContentPageBinding,
  verifyFollowUpWriteToken,
} from './trust';

export const STREAM_PORT_NAME = 'luminaread-stream';

async function dispatchStreamRequest(
  req: StreamRequest,
  session: StreamSessionContext,
): Promise<void> {
  const { ctx, isTrusted } = session;

  // 1. Surface permission checks
  if (
    (req.kind === 'GENERATE_PUZZLE' || req.kind === 'IMITATION_FEEDBACK') &&
    !isTrusted
  ) {
    session.emitTerminal({
      type: 'ERROR',
      code: 'FORBIDDEN',
      error: '无权从网页上下文调用书房出题或仿写接口。',
    });
    return;
  }

  // 2. Content-script document/page/capability-token guards BEFORE any branch or LLM work
  let contentBoundBatchUrl = '';
  if (ctx.kind === 'content') {
    if (req.kind === 'TRANSLATE_BATCH') {
      const binding = await verifyContentPageBinding(
        ctx,
        req.expectedPageUrl ?? req.pageUrl,
      );
      if (session.abortEarly()) return;
      if (!binding.ok) {
        session.emitTerminal({
          type: 'ERROR',
          code: binding.code,
          error: binding.error,
        });
        return;
      }
      contentBoundBatchUrl = binding.pageUrl;
    } else {
      const docCurrent = await isDocumentCurrentForTab(ctx.tabId, ctx.documentId);
      if (session.abortEarly()) return;
      if (!docCurrent) {
        session.emitTerminal({
          type: 'ERROR',
          code: 'STALE_DOCUMENT',
          error: '当前页面文档已过期，请刷新页面后重试。',
        });
        return;
      }
      if (req.kind === 'FOLLOW_UP' && (req.savedWordId || req.savedSentenceId)) {
        const tokenValid = await verifyFollowUpWriteToken(req.followUpWriteToken ?? '', {
          tabId: ctx.tabId,
          documentId: ctx.documentId,
          targetKind: req.savedWordId ? 'word' : 'sentence',
          targetId: (req.savedWordId ?? req.savedSentenceId)!,
          ...(req.savedWordId ? { senseId: req.savedSenseId } : {}),
        });
        if (session.abortEarly()) return;
        if (!tokenValid) {
          session.emitTerminal({
            type: 'ERROR',
            code: 'FORBIDDEN',
            error: '缺少有效的追问写入凭证。',
          });
          return;
        }
      }
    }
  }

  // 3. Immediate short-circuit for empty TRANSLATE_BATCH before loading settings or creating any LLM client
  if (req.kind === 'TRANSLATE_BATCH' && req.texts.length === 0) {
    if (session.abortEarly()) return;
    session.emitTerminal({
      type: 'DONE',
      payload: { fullProse: '', translations: [] },
    });
    return;
  }

  const pub = await loadPublicSettings();
  if (session.abortEarly()) return;
  session.setUsageMeta({ customPricing: pub.customModelPricing });

  switch (req.kind) {
    case 'WORD_LOOKUP':
    case 'SENTENCE_DISSECT':
    case 'FOLLOW_UP':
    case 'SUMMARIZE_ARTICLE':
    case 'GENERATE_PUZZLE':
    case 'IMITATION_FEEDBACK':
      await handleStudyStream(req, pub, session);
      return;

    case 'TRANSLATE_BATCH':
      await handleTranslateBatchStream(req, pub, contentBoundBatchUrl, session);
      return;

    case 'QUICK_TRANSLATE':
      await handleQuickTranslateStream(req, pub, session);
      return;
  }
}

export function attachStreamPort(port: chrome.runtime.Port): void {
  runPortSession(port, dispatchStreamRequest);
}
