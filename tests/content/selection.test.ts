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

  it('excludes stylesheet-hidden (.css-hidden { display: none }), closed details/dialog, and control text in live partial ranges and paragraphs without sel.toString() fallback (A3 F-003)', () => {
    document.body.innerHTML = `
      <style>
        .css-hidden { display: none; }
        .css-vis-hidden { visibility: hidden; }
      </style>
      <div id="css-p">Alpha prefix <span class="css-hidden">SECRET_CSS_DISPLAY</span> middle <span class="css-vis-hidden">SECRET_CSS_VIS</span> <details><summary>SummaryCue</summary><span>ClosedDetailsSecret</span></details> <dialog>ClosedDialogSecret</dialog> <button type="button">CopyBtn</button> beta suffix.</div>
    `;

    const p = document.getElementById('css-p')!;
    const firstText = p.firstChild as Text;
    const lastText = p.lastChild as Text;

    // Partial start/end offsets across hidden stylesheet spans & controls
    const range = document.createRange();
    range.setStart(firstText, firstText.data.indexOf('prefix'));
    range.setEnd(lastText, lastText.data.indexOf('beta') + 'beta'.length);
    range.getBoundingClientRect = () =>
      ({ top: 20, left: 20, bottom: 40, right: 200, width: 180, height: 20 } as DOMRect);

    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);

    const snap = captureSelectionSnapshot(document);
    expect(snap).not.toBeNull();
    expect(snap?.text).toBe('prefix middle SummaryCue beta');
    expect(snap?.text).not.toContain('SECRET_CSS_DISPLAY');
    expect(snap?.text).not.toContain('SECRET_CSS_VIS');
    expect(snap?.text).not.toContain('ClosedDetailsSecret');
    expect(snap?.text).not.toContain('ClosedDialogSecret');
    expect(snap?.text).not.toContain('CopyBtn');
    expect(snap?.paragraph).toBe('Alpha prefix middle SummaryCue beta suffix.');
    expect(snap?.paragraph).not.toContain('SECRET_CSS_DISPLAY');

    // Selection wholly inside stylesheet-hidden span MUST return null (never fall back to sel.toString())
    const hiddenSpan = p.querySelector('.css-hidden')!;
    const hiddenRange = document.createRange();
    hiddenRange.selectNodeContents(hiddenSpan);
    sel.removeAllRanges();
    sel.addRange(hiddenRange);
    expect(captureSelectionSnapshot(document)).toBeNull();
  });

  it('excludes visible contenteditable spans and extension UI (.lr-root) from enclosing sentence and paragraph context (A3 F-003)', () => {
    document.body.innerHTML = `
      <p id="editable-p">Visible lead sentence before <span contenteditable="true">PRIVATE_EDITOR_DRAFT</span> and visible tail words.<span class="lr-root">EXT_UI_LEAK</span></p>
    `;

    const p = document.getElementById('editable-p')!;
    const leadText = p.firstChild as Text;
    const range = document.createRange();
    const start = leadText.data.indexOf('lead');
    range.setStart(leadText, start);
    range.setEnd(leadText, start + 'lead'.length);
    range.getBoundingClientRect = () =>
      ({ top: 30, left: 40, bottom: 50, right: 90, width: 50, height: 20 } as DOMRect);

    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);

    const snap = captureSelectionSnapshot(document);
    expect(snap).not.toBeNull();
    expect(snap?.text).toBe('lead');
    expect(snap?.text).not.toContain('PRIVATE_EDITOR_DRAFT');
    expect(snap?.sentence).not.toContain('PRIVATE_EDITOR_DRAFT');
    expect(snap?.paragraph).not.toContain('PRIVATE_EDITOR_DRAFT');
    expect(snap?.sentence).not.toContain('EXT_UI_LEAK');
    expect(snap?.paragraph).not.toContain('EXT_UI_LEAK');
    expect(snap?.paragraph).toBe('Visible lead sentence before and visible tail words.');

    // Range dragging across the visible contenteditable span excludes it from text, sentence, and paragraph
    const tailText = p.childNodes[2] as Text;
    const acrossRange = document.createRange();
    acrossRange.setStart(leadText, leadText.data.indexOf('before'));
    acrossRange.setEnd(tailText, tailText.data.indexOf('tail') + 'tail'.length);
    acrossRange.getBoundingClientRect = () =>
      ({ top: 30, left: 40, bottom: 50, right: 240, width: 200, height: 20 } as DOMRect);
    sel.removeAllRanges();
    sel.addRange(acrossRange);

    const acrossSnap = captureSelectionSnapshot(document);
    expect(acrossSnap).not.toBeNull();
    expect(acrossSnap?.text).toBe('before and visible tail');
    expect(acrossSnap?.text).not.toContain('PRIVATE_EDITOR_DRAFT');
    expect(acrossSnap?.sentence).not.toContain('PRIVATE_EDITOR_DRAFT');
    expect(acrossSnap?.paragraph).not.toContain('PRIVATE_EDITOR_DRAFT');

    // Selection directly inside contenteditable returns null
    const editableSpan = p.querySelector('[contenteditable="true"]')!;
    const insideRange = document.createRange();
    insideRange.selectNodeContents(editableSpan);
    sel.removeAllRanges();
    sel.addRange(insideRange);
    expect(captureSelectionSnapshot(document)).toBeNull();
  });
});
