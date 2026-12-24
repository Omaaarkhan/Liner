import type { KeyboardEvent } from "react";

const STEPS: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

/**
 * Lets the arrow keys move through a group of radio buttons, as they do for native
 * ones. A radio marked data-manual only gets the focus, because choosing it does more
 * than select (it opens a file picker, for example).
 */
export function handleRadioKeys(event: KeyboardEvent<HTMLElement>): void {
  const step = STEPS[event.key];
  if (!step) {
    return;
  }
  const radios = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]'));
  const current = radios.indexOf(document.activeElement as HTMLElement);
  const next = radios[(current + step + radios.length) % radios.length];
  if (current === -1 || !next) {
    return;
  }
  event.preventDefault();
  next.focus();
  if (next.dataset.manual === undefined) {
    next.click();
  }
}

interface SegmentedControlProps<T extends string> {
  label: string;
  options: Array<{ id: T; label: string; title?: string }>;
  value: T;
  onChange: (value: T) => void;
}

/** A row of choices of which exactly one is on. */
export function SegmentedControl<T extends string>({ label, options, value, onChange }: SegmentedControlProps<T>) {
  return (
    <div className="segmented" role="radiogroup" aria-label={label} onKeyDown={handleRadioKeys}>
      {options.map((option) => {
        const isOn = option.id === value;
        return (
          <button
            key={option.id}
            type="button"
            role="radio"
            aria-checked={isOn}
            tabIndex={isOn ? 0 : -1}
            className={isOn ? "is-on" : undefined}
            title={option.title}
            onClick={() => onChange(option.id)}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
