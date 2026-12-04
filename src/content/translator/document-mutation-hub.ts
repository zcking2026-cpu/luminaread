import {
  collectOpenShadowRoots,
  MAX_OBSERVED_SHADOW_ROOTS,
  MAX_SHADOW_DEPTH,
} from './dom-eligibility';

export interface DocumentMutationHubOptions {
  onMutations: (mutations: MutationRecord[]) => void;
  onShadowRootRemoved?: (root: ShadowRoot) => void;
  onSlotChange?: (slot: HTMLSlotElement, root: ShadowRoot) => void;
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
    'style',
    'class',
    'slot',
  ],
};

interface TrackedSlotListener {
  root: ShadowRoot;
  listener: EventListener;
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

  start(root: HTMLElement): void {
    this.disconnect();
    this.started = true;
    if (typeof MutationObserver !== 'undefined') {
      this.rootObserver = new MutationObserver((mutations) => {
        this.options.onMutations(mutations);
      });
      this.rootObserver.observe(root, MUTATION_OBSERVER_INIT);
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
