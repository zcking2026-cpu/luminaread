import { describe, it, expect, beforeEach } from 'vitest';
import { captureSelectionSnapshot } from '../../src/content/selection';

describe('selection extractor', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    document.title = 'Engineering Notes';
  });

  it('captures selected text, enclosing sentence, and surrounding paragraph', () => {
    const p = document.createElement('p');
    p.textContent =
      'First sentence introduces the topic. The authors address subtle edge cases carefully. Final sentence wraps up.';
    document.body.appendChild(p);

    const textNode = p.firstChild as Text;
    const range = document.createRange();
    const start = textNode.data.indexOf('address');
    range.setStart(textNode, start);
    range.setEnd(textNode, start + 'address'.length);
    range.getBoundingClientRect = () =>
      ({ top: 120, left: 80, bottom: 140, right: 140, width: 60, height: 20 } as DOMRect);

    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);

    const snap = captureSelectionSnapshot(document);
    expect(snap).not.toBeNull();
    expect(snap?.text).toBe('address');
    expect(snap?.sentence).toBe('The authors address subtle edge cases carefully.');
    expect(snap?.paragraph).toContain('First sentence introduces the topic.');
    expect(snap?.sourceTitle).toBe('Engineering Notes');
  });

  it('returns null when selection is inside an input or LuminaRead root', () => {
    const host = document.createElement('div');
    host.id = 'luminaread-root';
    host.textContent = 'Inside extension UI';
    document.body.appendChild(host);

    const range = document.createRange();
    range.selectNodeContents(host);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);

    expect(captureSelectionSnapshot(document)).toBeNull();
  });
});
