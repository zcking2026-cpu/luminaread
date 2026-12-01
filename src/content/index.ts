import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { openBgStream, sendBgMessage } from '../shared/messaging';
import { DEFAULT_SETTINGS, type Settings } from '../shared/types/settings';
import { BilingualTranslator } from './bilingual-translator';
import { ContentApp } from './components/ContentApp';
import pageMarkersCss from './styles/page-markers.css?inline';
import shadowCss from './styles/shadow.css?inline';
import { WordScanner } from './word-scanner';

const ROOT_ID = 'luminaread-root';
const MARKER_STYLE_ID = 'luminaread-page-markers-style';

function injectPageMarkerStyles(): void {
  if (document.getElementById(MARKER_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = MARKER_STYLE_ID;
  style.textContent = pageMarkersCss;
  (document.head ?? document.documentElement).appendChild(style);
}

async function bootstrap(): Promise<void> {
  if (document.getElementById(ROOT_ID)) return;

  injectPageMarkerStyles();

  let initialSettings: Settings = DEFAULT_SETTINGS;
  try {
    initialSettings = await sendBgMessage<Settings>({ type: 'GET_SETTINGS' });
  } catch {
    // Keep defaults if background is still waking
  }

  const translator = new BilingualTranslator({
    style: initialSettings.bilingualStyle,
    translateBatch: (texts, pageTitle, signal) =>
      new Promise<string[]>((resolve, reject) => {
        if (signal.aborted) {
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          return;
        }
        const handle = openBgStream(
          { kind: 'TRANSLATE_BATCH', texts, pageTitle },
          {
            onDelta() {},
            onDone(payload) {
              signal.removeEventListener('abort', onAbort);
              resolve(payload.translations ?? []);
            },
            onError(err) {
              signal.removeEventListener('abort', onAbort);
              reject(new Error(err.message));
            },
          },
        );
        const onAbort = () => {
          handle.abort();
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }),
  });

  const scanner = new WordScanner();

  const host = document.createElement('div');
  host.id = ROOT_ID;
  document.documentElement.appendChild(host);

  const shadowRoot = host.attachShadow({ mode: 'open' });
  const styleEl = document.createElement('style');
  styleEl.textContent = shadowCss;
  shadowRoot.appendChild(styleEl);

  const mountEl = document.createElement('div');
  shadowRoot.appendChild(mountEl);

  createRoot(mountEl).render(
    createElement(ContentApp, {
      initialSettings,
      onToggleBilingual: (preferred) => translator.toggle(preferred) !== 'off',
      isBilingualEnabled: () => translator.isEnabled(),
      onSetTranslationMode: (mode) => translator.setMode(mode),
      getTranslationMode: () => translator.getMode(),
      onSetBilingualStyle: (style) => translator.setStyle(style),
      onRunWordScan: (dueWords) => scanner.scan(dueWords, document.body),
      onClearWordScan: () => scanner.clear(),
      onWordSolvedOnPage: (lemma) => scanner.markSolved(lemma),
      registerMarkClickHandler: (cb) => scanner.onMarkClick(cb),
    }),
  );
}

void bootstrap();
