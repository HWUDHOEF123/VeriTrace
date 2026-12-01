import type { KeyboardEvent } from 'react';

interface SegmentedControlProps<T extends string> {
  label: string;
  value: T;
  options: readonly { value: T; label: string; disabled?: boolean }[];
  onChange: (value: T) => void;
  disabled?: boolean;
}

// Segments choose one value in a setting, so they use radios with one tab stop.
export function SegmentedControl<T extends string>({
  label, value, options, onChange, disabled = false,
}: SegmentedControlProps<T>) {
  const tabbable = options.find(option => option.value === value && !option.disabled)
    ?? options.find(option => !option.disabled);

  function moveSelection(event: KeyboardEvent<HTMLDivElement>) {
    const forward = event.key === 'ArrowRight' || event.key === 'ArrowDown';
    const backward = event.key === 'ArrowLeft' || event.key === 'ArrowUp';
    if ((!forward && !backward) || event.altKey || event.ctrlKey || event.metaKey) return;

    const enabled = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
    const index = enabled.findIndex(button => button === event.target);
    if (index < 0) return;
    event.preventDefault();
    const next = enabled[(index + (forward ? 1 : -1) + enabled.length) % enabled.length];
    next.focus();
    if (next !== event.target) next.click();
  }

  return <div className="vt-ui-segments" role="radiogroup" aria-label={label}
    aria-disabled={disabled || undefined} onKeyDown={moveSelection}>
    {options.map(option => (
      <button key={option.value} type="button" role="radio" aria-checked={value === option.value}
        tabIndex={!disabled && option === tabbable ? 0 : -1} disabled={disabled || option.disabled}
        onClick={() => onChange(option.value)}>{option.label}</button>
    ))}
  </div>;
}
