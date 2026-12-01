import { useId, type ReactNode } from 'react';
import { Button } from './Button';

interface PopoverProps {
  label: string;
  trigger: ReactNode;
  children: ReactNode;
  disabled?: boolean;
}

export function Popover({ label, trigger, children, disabled }: PopoverProps) {
  // React IDs may contain characters that need escaping in a CSS anchor name.
  // popoverTarget supplies the implicit anchor without generating a CSS identifier.
  const id = useId();
  return <>
    <Button popoverTarget={id} aria-label={label} disabled={disabled}>{trigger}</Button>
    <div id={id} popover="auto" className="vt-ui-popover" role="group" aria-label={label}>
      {children}
    </div>
  </>;
}
