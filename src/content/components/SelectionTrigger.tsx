import type { SelectionRect } from '../selection';

export interface SelectionTriggerProps {
  rect: SelectionRect;
  onActivate: () => void;
}

export function SelectionTrigger({ rect, onActivate }: SelectionTriggerProps) {
  const top = Math.max(10, Math.min(window.innerHeight - 40, rect.bottom + 8));
  const left = Math.max(10, Math.min(window.innerWidth - 110, rect.left));

  return (
    <button
      type="button"
      className="lr-trigger"
      style={{ top, left }}
      onMouseDown={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
      onClick={(e) => {
        e.stopPropagation();
        onActivate();
      }}
      aria-label="唤出 LuminaRead 学习气泡"
    >
      <span className="lr-trigger-dot" />
      <span>精读</span>
    </button>
  );
}
