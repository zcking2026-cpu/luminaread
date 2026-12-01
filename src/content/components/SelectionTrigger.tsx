import type { SelectionRect } from '../selection';

export interface SelectionTriggerProps {
  rect: SelectionRect;
  onActivate: () => void;
  onQuickTranslate?: () => void;
}

export function SelectionTrigger({ rect, onActivate, onQuickTranslate }: SelectionTriggerProps) {
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 800;
  const top = Math.max(10, Math.min(vh - 40, rect.bottom + 8));
  const left = Math.max(10, Math.min(vw - 140, rect.left));

  const preventSelectionClear = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };

  return (
    <div
      className="lr-trigger"
      style={{ top, left }}
      role="group"
      aria-label="划词快捷操作"
      onMouseDown={preventSelectionClear}
    >
      <button
        type="button"
        className="lr-trigger-btn"
        title="唤出 LuminaRead 精读气泡"
        onMouseDown={preventSelectionClear}
        onClick={(e) => {
          e.stopPropagation();
          onActivate();
        }}
      >
        <span className="lr-trigger-dot" />
        <span>精读</span>
      </button>
      <span className="lr-trigger-divider" aria-hidden="true" />
      <button
        type="button"
        className="lr-trigger-btn lr-trigger-btn--translate"
        title="快速翻译选中文本"
        onMouseDown={preventSelectionClear}
        onClick={(e) => {
          e.stopPropagation();
          (onQuickTranslate ?? onActivate)();
        }}
      >
        <span>翻译</span>
      </button>
    </div>
  );
}
