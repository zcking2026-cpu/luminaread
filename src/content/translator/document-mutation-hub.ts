import {
  collectOpenShadowRoots,
  MAX_OBSERVED_SHADOW_ROOTS,
  MAX_SHADOW_DEPTH,
} from './dom-eligibility';

export interface DocumentMutationHubOptions {
  onMutations: (mutations: MutationRecord[]) => void;
  onShadowRootRemoved?: (root: ShadowRoot) => void;
  onSlotChange?: (slot: HTMLSlotElement, root: ShadowRoot) => void;
  onDocumentRootStyleChange?: () => void;
  maxShadowRoots?: number;
  maxShadowDepth?: number;
}

const MUTATION_OBSERVER_INIT: MutationObserverInit = {
  childList: true,
  subtree: true,
  characterData: true,
  attributes: true,
  attributeFilter: [
    'contenteditable',
    'type',
    'form',
    'hidden',
    'aria-hidden',
    'open',
    'aria-expanded',
    'aria-sort',
    'aria-haspopup',
    'role',
    'aria-pressed',
    'aria-checked',
    'aria-selected',
    'aria-label',
    'data-glossary',
    'data-term',
    'data-tooltip',
    'data-tip',
    'data-tippy-content',
    'data-state',
    'aria-describedby',
    'data-testid',
    'style',
    'class',
    'slot',
  ],
};

interface TrackedSlotListener {
  root: ShadowRoot;
  listener: EventListener;
}

function isStyleOrLinkElement(node: Node): boolean {
  if (!(node instanceof Element)) return false;
  const tag = node.tagName.toUpperCase();
  return tag === 'STYLE' || tag === 'LINK';
}

function hasStyleOrLinkNode(nodes: NodeList): boolean {
  for (const node of Array.from(nodes)) {
    if (isStyleOrLinkElement(node)) {
      return true;
    }
    if (node instanceof Element && node.querySelector('style, link') !== null) {
      return true;
    }
  }
  return false;
}

function isHeadStylesheetMutation(m: MutationRecord, docHead: HTMLHeadElement): boolean {
  if (m.target !== docHead && !docHead.contains(m.target)) {
    return false;
  }
  if (m.type === 'characterData') {
    return m.target.parentElement?.tagName.toUpperCase() === 'STYLE';
  }
  if (m.type === 'attributes') {
    return isStyleOrLinkElement(m.target);
  }
  if (m.type === 'childList') {
    if (m.target instanceof Element && m.target.tagName.toUpperCase() === 'STYLE') {
      return true;
    }
    return hasStyleOrLinkNode(m.addedNodes) || hasStyleOrLinkNode(m.removedNodes);
  }
  return false;
}

/**
 * Coordinates a Light DOM `MutationObserver` alongside bounded open `ShadowRoot`
 * `MutationObserver`s and `<slot>` `slotchange` listeners with clean teardown.
 */
export class DocumentMutationHub {
  private readonly options: DocumentMutationHubOptions;
  private readonly maxShadowRoots: number;
  private readonly maxShadowDepth: number;
  private rootObserver: MutationObserver | null = null;
  private observedHead: HTMLHeadElement | null = null;
  private headLoadListener: EventListener | null = null;
  private readonly shadowObservers = new Map<ShadowRoot, MutationObserver>();
  private readonly slotListeners = new Map<HTMLSlotElement, TrackedSlotListener>();
  private started = false;

  constructor(options: DocumentMutationHubOptions) {
    this.options = options;
    this.maxShadowRoots = Math.max(
      0,
      Math.floor(options.maxShadowRoots ?? MAX_OBSERVED_SHADOW_ROOTS),
    );
    this.maxShadowDepth = Math.max(
      0,
      Math.floor(options.maxShadowDepth ?? MAX_SHADOW_DEPTH),
    );
  }

  private partitionMutations(mutations: MutationRecord[]): {
    contentMutations: MutationRecord[];
    sawRootStyleChange: boolean;
  } {
    const docEl = typeof document !== 'undefined' ? document.documentElement : null;
    const docHead = typeof document !== 'undefined' ? document.head : null;
    let sawRootStyleChange = false;
    const contentMutations: MutationRecord[] = [];
    for (const m of mutations) {
      if (docEl && m.target === docEl) {
        sawRootStyleChange = true;
      } else if (docHead && (m.target === docHead || docHead.contains(m.target))) {
        if (isHeadStylesheetMutation(m, docHead)) {
          sawRootStyleChange = true;
        }
      } else {
        contentMutations.push(m);
      }
    }
    return { contentMutations, sawRootStyleChange };
  }

  takeRecords(): { contentMutations: MutationRecord[]; sawRootStyleChange: boolean } {
    if (!this.started) {
      return { contentMutations: [], sawRootStyleChange: false };
    }
    const raw: MutationRecord[] = [];
    if (this.rootObserver) {
      raw.push(...this.rootObserver.takeRecords());
    }
    for (const mo of this.shadowObservers.values()) {
      raw.push(...mo.takeRecords());
    }
    return this.partitionMutations(raw);
  }

  start(root: HTMLElement): void {
    this.disconnect();
    this.started = true;
    if (typeof MutationObserver !== 'undefined') {
      this.rootObserver = new MutationObserver((mutations) => {
        if (!this.started) return;
        const { contentMutations, sawRootStyleChange } = this.partitionMutations(mutations);
        if (contentMutations.length > 0) {
          this.options.onMutations(contentMutations);
        }
        if (sawRootStyleChange) {
          this.options.onDocumentRootStyleChange?.();
        }
      });
      this.rootObserver.observe(root, MUTATION_OBSERVER_INIT);
      if (
        typeof document !== 'undefined' &&
        root === document.body &&
        this.options.onDocumentRootStyleChange
      ) {
        if (document.documentElement) {
          this.rootObserver.observe(document.documentElement, {
            attributes: true,
            subtree: false,
            attributeFilter: ['style', 'class'],
          });
        }
        if (document.head) {
          this.rootObserver.observe(document.head, {
            childList: true,
            subtree: true,
            characterData: true,
            attributes: true,
            attributeFilter: ['href', 'media', 'disabled', 'rel'],
          });
        }
      }
    }
    if (
      typeof document !== 'undefined' &&
      root === document.body &&
      this.options.onDocumentRootStyleChange &&
      document.head
    ) {
      const head = document.head;
      const listener: EventListener = (ev: Event) => {
        if (!this.started) return;
        const target = ev.target;
        const isLinkElement =
          (typeof HTMLLinkElement !== 'undefined' && target instanceof HTMLLinkElement) ||
          (target instanceof Element && target.tagName.toUpperCase() === 'LINK' && 'rel' in target);
        if (!isLinkElement) return;
        const link = target as HTMLLinkElement;
        if (link.disabled) return;
        const relAttr = link.rel || link.getAttribute('rel') || '';
        const isStylesheet =
          Boolean(link.relList?.contains('stylesheet')) || /\bstylesheet\b/i.test(relAttr);
        if (!isStylesheet) return;
        this.options.onDocumentRootStyleChange?.();
      };
      // `load` on <link> does not bubble; capture on <head> detects external stylesheet completion.
      head.addEventListener('load', listener, true);
      this.observedHead = head;
      this.headLoadListener = listener;
    }
    this.syncShadowRoots(root);
  }

  syncShadowRoots(root: HTMLElement): void {
    if (!this.started || !root) return;

    const activeRoots = collectOpenShadowRoots(root, this.maxShadowRoots, this.maxShadowDepth);
    const activeSet = new Set<ShadowRoot>(activeRoots);

    for (const shadowRoot of Array.from(this.shadowObservers.keys())) {
      if (!shadowRoot.host.isConnected || !activeSet.has(shadowRoot)) {
        this.teardownShadowRootObserver(shadowRoot);
        this.options.onShadowRootRemoved?.(shadowRoot);
      }
    }

    for (const shadowRoot of activeRoots) {
      if (!this.shadowObservers.has(shadowRoot)) {
        if (this.shadowObservers.size >= this.maxShadowRoots) {
          break;
        }
        if (typeof MutationObserver !== 'undefined') {
          const mo = new MutationObserver((mutations) => {
            this.options.onMutations(mutations);
          });
          mo.observe(shadowRoot, MUTATION_OBSERVER_INIT);
          this.shadowObservers.set(shadowRoot, mo);
        }
      }
      this.syncSlotListenersForRoot(shadowRoot);
    }
  }

  getObservedShadowRootCount(): number {
    return this.shadowObservers.size;
  }

  disconnect(): void {
    this.started = false;
    this.rootObserver?.disconnect();
    this.rootObserver = null;
    if (this.observedHead && this.headLoadListener) {
      this.observedHead.removeEventListener('load', this.headLoadListener, true);
    }
    this.observedHead = null;
    this.headLoadListener = null;

    for (const mo of this.shadowObservers.values()) {
      mo.disconnect();
    }
    this.shadowObservers.clear();

    for (const [slot, entry] of this.slotListeners.entries()) {
      slot.removeEventListener('slotchange', entry.listener);
    }
    this.slotListeners.clear();
  }

  private teardownShadowRootObserver(shadowRoot: ShadowRoot): void {
    const mo = this.shadowObservers.get(shadowRoot);
    if (mo) {
      mo.disconnect();
      this.shadowObservers.delete(shadowRoot);
    }
    for (const [slot, entry] of Array.from(this.slotListeners.entries())) {
      if (entry.root === shadowRoot) {
        slot.removeEventListener('slotchange', entry.listener);
        this.slotListeners.delete(slot);
      }
    }
  }

  private syncSlotListenersForRoot(shadowRoot: ShadowRoot): void {
    const liveSlots = new Set<HTMLSlotElement>(
      Array.from(shadowRoot.querySelectorAll<HTMLSlotElement>('slot')),
    );

    for (const [slot, entry] of Array.from(this.slotListeners.entries())) {
      if (entry.root === shadowRoot && !liveSlots.has(slot)) {
        slot.removeEventListener('slotchange', entry.listener);
        this.slotListeners.delete(slot);
      }
    }

    for (const slot of liveSlots) {
      const existing = this.slotListeners.get(slot);
      if (existing) {
        if (existing.root === shadowRoot) {
          continue;
        }
        slot.removeEventListener('slotchange', existing.listener);
        this.slotListeners.delete(slot);
      }
      const listener: EventListener = () => {
        if (!this.started) return;
        this.options.onSlotChange?.(slot, shadowRoot);
      };
      slot.addEventListener('slotchange', listener);
      this.slotListeners.set(slot, { root: shadowRoot, listener });
    }
  }
}
