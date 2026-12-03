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

  it('ignores selections inside .lr-bilingual-block and excludes nested translation blocks from captured paragraph context', () => {
    const card = document.createElement('div');
    card.textContent = 'Firewall log received. ';
    const zh = document.createElement('div');
    zh.className = 'lr-bilingual-block';
    zh.textContent = '已收到防火墙日志。';
    card.appendChild(zh);
    document.body.appendChild(card);

    // Selecting inside injected Chinese block returns null
    const zhRange = document.createRange();
    zhRange.selectNodeContents(zh);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(zhRange);
    expect(captureSelectionSnapshot(document)).toBeNull();

    // Selecting English word inside card excludes nested .lr-bilingual-block from paragraph context
    const enNode = card.firstChild as Text;
    const enRange = document.createRange();
    enRange.setStart(enNode, 0);
    enRange.setEnd(enNode, 8);
    enRange.getBoundingClientRect = () =>
      ({ top: 10, left: 10, bottom: 30, right: 80, width: 70, height: 20 } as DOMRect);
    sel.removeAllRanges();
    sel.addRange(enRange);

    const snap = captureSelectionSnapshot(document);
    expect(snap?.text).toBe('Firewall');
    expect(snap?.paragraph).toBe('Firewall log received.');
    expect(snap?.paragraph).not.toContain('已收到防火墙日志');

    // F-005: Mixed range dragging across English text AND nested .lr-bilingual-block strips injected Chinese from selected text
    const mixedRange = document.createRange();
    mixedRange.setStart(enNode, 0);
    mixedRange.setEnd(zh.firstChild!, 4);
    mixedRange.getBoundingClientRect = () =>
      ({ top: 10, left: 10, bottom: 50, right: 120, width: 110, height: 40 } as DOMRect);
    sel.removeAllRanges();
    sel.addRange(mixedRange);

    const mixedSnap = captureSelectionSnapshot(document);
    expect(mixedSnap?.text).toBe('Firewall log received.');
    expect(mixedSnap?.text).not.toContain('已收到');
    expect(mixedSnap?.paragraph).toBe('Firewall log received.');
  });
});
