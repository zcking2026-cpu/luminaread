import { openBgStream } from '../shared/messaging';
import type { BatchUsageCallbackPayload, BilingualTranslatorOptions } from './bilingual-translator';

export interface TranslateBatchBridgeOptions {
  onBatchSettled?: (info: BatchUsageCallbackPayload) => void;
  getPageUrl?: () => string;
}

/**
 * Creates the production `translateBatchStream` bridge for `BilingualTranslator`
 * over `openBgStream`, keeping `index.ts` free of inline stream plumbing and safe for testing.
 */
export function createTranslateBatchStreamBridge(
  bridgeOptions: TranslateBatchBridgeOptions = {},
): NonNullable<BilingualTranslatorOptions['translateBatchStream']> {
  const getPageUrl =
    bridgeOptions.getPageUrl ??
    (() => (typeof window !== 'undefined' ? window.location.href : ''));

  return (texts, pageTitle, signal, onProgress, options) =>
    new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        return;
      }
      let settled = false;
      let handle: { abort: () => void } | null = null;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        handle?.abort();
        reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      const resolvedPageUrl = options?.pageUrl ?? getPageUrl();
      const resolvedExpectedPageUrl =
        options?.expectedPageUrl ?? (resolvedPageUrl ? resolvedPageUrl : undefined);
      handle = openBgStream(
        {
          kind: 'TRANSLATE_BATCH',
          texts,
          ...(options?.legacyTexts ? { legacyTexts: options.legacyTexts } : {}),
          pageTitle,
          pageUrl: resolvedPageUrl,
          ...(options?.contextBefore ? { contextBefore: options.contextBefore } : {}),
          ...(resolvedExpectedPageUrl !== undefined
            ? { expectedPageUrl: resolvedExpectedPageUrl }
            : {}),
          ...(options?.cacheOnly ? { cacheOnly: true } : {}),
          ...(options?.bypassCache ? { bypassCache: true } : {}),
          ...(options?.translationStyle ? { translationStyle: options.translationStyle } : {}),
          ...(options?.expectedProviderFingerprint !== undefined
            ? { expectedProviderFingerprint: options.expectedProviderFingerprint }
            : {}),
          ...(options?.expectedProfileGeneration !== undefined
            ? { expectedProfileGeneration: options.expectedProfileGeneration }
            : {}),
        },
        {
          onDelta() {},
          onBatchProgress(ev) {
            if (settled || signal.aborted) return;
            onProgress(ev.index, ev.text, ev.done, ev.markupFormat ?? undefined);
          },
          onDone(payload) {
            if (settled) return;
            settled = true;
            signal.removeEventListener('abort', onAbort);
            bridgeOptions.onBatchSettled?.({
              usagePersisted: payload.usagePersisted,
              hadError: false,
            });
            resolve({
              translations: payload.translations ?? [],
              markupFormats: payload.translationMarkupFormats?.map((fmt) => fmt ?? undefined),
            });
          },
          onError(err) {
            if (settled) return;
            settled = true;
            signal.removeEventListener('abort', onAbort);
            bridgeOptions.onBatchSettled?.({
              usagePersisted: err.usagePersisted,
              hadError: true,
            });
            reject(new Error(err.message));
          },
        },
      );
    });
}
