import { openBgStream } from '../shared/messaging';
import type { BatchProgressEventMeta } from '../shared/types/messages';
import type {
  BatchTranslateOptions,
  BatchTranslateReturn,
  BatchUsageCallbackPayload,
  BilingualTranslatorOptions,
} from './bilingual-translator';

type BridgeBatchTranslateOptions = BatchTranslateOptions & {
  navigationGeneration?: number;
};

type BridgeBatchTranslateReturn = Exclude<BatchTranslateReturn, string[]> & {
  providerFingerprints?: Array<string | undefined>;
};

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

  return (texts, pageTitle, signal, onProgress, options?: BridgeBatchTranslateOptions) =>
    new Promise<BridgeBatchTranslateReturn>((resolve, reject) => {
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
          ...(options?.glossaryRevision !== undefined
            ? { glossaryRevision: options.glossaryRevision }
            : {}),
          ...(options?.inferredTermSnapshot !== undefined
            ? { inferredTermSnapshot: options.inferredTermSnapshot }
            : {}),
          ...(options?.articleDomain !== undefined
            ? { articleDomain: options.articleDomain }
            : {}),
          ...(options?.navigationGeneration !== undefined
            ? { navigationGeneration: options.navigationGeneration }
            : {}),
        },
        {
          onDelta() {},
          onBatchProgress(ev) {
            if (settled || signal.aborted) return;
            const meta: BatchProgressEventMeta = {};
            let hasMeta = false;
            if (ev.provisional !== undefined) {
              meta.provisional = ev.provisional;
              hasMeta = true;
            }
            if (ev.acceptanceTier !== undefined) {
              meta.acceptanceTier = ev.acceptanceTier;
              hasMeta = true;
            }
            if (ev.qualityStatus !== undefined) {
              meta.qualityStatus = ev.qualityStatus;
              hasMeta = true;
            }
            if (ev.effectiveStyle !== undefined) {
              meta.effectiveStyle = ev.effectiveStyle;
              hasMeta = true;
            }
            if (ev.providerFingerprint !== undefined) {
              meta.providerFingerprint = ev.providerFingerprint;
              hasMeta = true;
            }
            if (ev.conciseFallback !== undefined) {
              meta.conciseFallback = ev.conciseFallback;
              hasMeta = true;
            }
            if (hasMeta) {
              onProgress(ev.index, ev.text, ev.done, ev.markupFormat ?? undefined, meta);
            } else {
              onProgress(ev.index, ev.text, ev.done, ev.markupFormat ?? undefined);
            }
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
              ...(payload.translationAcceptanceTiers
                ? {
                    acceptanceTiers: payload.translationAcceptanceTiers.map(
                      (tier) => tier ?? undefined,
                    ),
                  }
                : {}),
              ...(payload.translationQualityStatuses
                ? {
                    qualityStatuses: payload.translationQualityStatuses.map(
                      (status) => status ?? undefined,
                    ),
                  }
                : {}),
              ...(payload.translationEffectiveStyles
                ? {
                    effectiveStyles: payload.translationEffectiveStyles.map(
                      (style) => style ?? undefined,
                    ),
                  }
                : {}),
              ...(payload.translationProviderFingerprints
                ? {
                    providerFingerprints: payload.translationProviderFingerprints.map(
                      (fp) => fp ?? undefined,
                    ),
                  }
                : {}),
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
