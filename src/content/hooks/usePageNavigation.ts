import { useCallback, useEffect, useRef, type MutableRefObject } from 'react';
import { normalizePageUrl } from '../../shared/utils/url';

export interface UsePageNavigationOptions {
  onNavigate?: (nextUrl: string) => void;
  onNavigateRef?: MutableRefObject<((nextUrl: string) => void) | undefined>;
}

/**
 * Tracks normalized SPA page URLs and increments a monotonic page generation counter
 * on navigation detected via popstate, hashchange, throttled MutationObserver, or
 * 500ms visible polling.
 */
export function usePageNavigation({
  onNavigate,
  onNavigateRef,
}: UsePageNavigationOptions = {}) {
  const activePageUrlRef = useRef<string>(normalizePageUrl(window.location.href));
  const pageGenerationRef = useRef<number>(0);

  const internalOnNavigateRef = useRef<((nextUrl: string) => void) | undefined>(onNavigate);
  internalOnNavigateRef.current = onNavigate;

  const currentDomain = window.location.hostname;
  const normalizedDomain = currentDomain.trim().toLowerCase();

  const syncPageUrlIfChanged = useCallback((): boolean => {
    const nextUrl = normalizePageUrl(window.location.href);
    if (nextUrl === activePageUrlRef.current) return false;

    activePageUrlRef.current = nextUrl;
    pageGenerationRef.current += 1;
    (onNavigateRef?.current ?? internalOnNavigateRef.current)?.(nextUrl);
    return true;
  }, [onNavigateRef]);

  const isPageStillCurrent = useCallback((): boolean => {
    return !syncPageUrlIfChanged();
  }, [syncPageUrlIfChanged]);

  // SPA navigation detection: popstate, hashchange, throttled MutationObserver, and visible 500ms URL poll
  useEffect(() => {
    const onNav = () => {
      syncPageUrlIfChanged();
    };

    window.addEventListener('popstate', onNav);
    window.addEventListener('hashchange', onNav);

    let moTimer: ReturnType<typeof setTimeout> | null = null;
    let lastCheckAt = 0;
    let observer: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined' && document.body) {
      observer = new MutationObserver(() => {
        const now = Date.now();
        if (now - lastCheckAt >= 150) {
          lastCheckAt = now;
          syncPageUrlIfChanged();
        } else if (!moTimer) {
          moTimer = setTimeout(() => {
            moTimer = null;
            lastCheckAt = Date.now();
            syncPageUrlIfChanged();
          }, 150);
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
    }

    const pollTimer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        syncPageUrlIfChanged();
      }
    }, 500);

    return () => {
      window.removeEventListener('popstate', onNav);
      window.removeEventListener('hashchange', onNav);
      observer?.disconnect();
      if (moTimer) clearTimeout(moTimer);
      clearInterval(pollTimer);
    };
  }, [syncPageUrlIfChanged]);

  return {
    activePageUrlRef,
    pageGenerationRef,
    currentDomain,
    normalizedDomain,
    syncPageUrlIfChanged,
    isPageStillCurrent,
  };
}
