import { useId, useLayoutEffect, useRef, type KeyboardEventHandler, type MouseEvent, type ReactNode } from 'react';
import { flushSync } from 'react-dom';

interface DialogProps {
  title: string;
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  className?: string;
  describedBy?: string;
  onKeyDown?: KeyboardEventHandler<HTMLDialogElement>;
  onBackdropClick?: () => void;
}

function isBackdrop(event: MouseEvent<HTMLDialogElement>) {
  if (event.target !== event.currentTarget) return false;
  const rect = event.currentTarget.getBoundingClientRect();
  return event.clientX < rect.left || event.clientX > rect.right ||
    event.clientY < rect.top || event.clientY > rect.bottom;
}

export function Dialog({ title, open, onClose, children, className, describedBy, onKeyDown, onBackdropClick }: DialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const activeModal = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLElement>(null);
  const pressedBackdrop = useRef(false);
  const titleId = useId();

  useLayoutEffect(() => {
    if (!open) {
      trigger.current?.focus({ preventScroll: true });
      trigger.current = null;
      return;
    }
    if (!dialog.current) return;
    const modal = dialog.current;
    const focused = document.activeElement;
    trigger.current = focused instanceof HTMLElement ? focused : null;
    // shortcut: retain the open-attribute fallback until all supported runtimes implement showModal.
    if (typeof modal.showModal !== 'function') {
      modal.setAttribute('open', '');
      return () => modal.removeAttribute('open');
    }
    modal.showModal();
    activeModal.current = modal;
    return () => {
      activeModal.current = null;
      if (modal.open) modal.close();
    };
  }, [open]);

  return <dialog ref={dialog} className={className ? `vt-ui-dialog ${className}` : 'vt-ui-dialog'}
    aria-labelledby={titleId} aria-modal="true"
    aria-describedby={describedBy} onKeyDown={onKeyDown}
    onPointerDown={onBackdropClick && (event => { pressedBackdrop.current = isBackdrop(event); })}
    onClick={onBackdropClick && (event => {
      if (pressedBackdrop.current && isBackdrop(event)) onBackdropClick();
      pressedBackdrop.current = false;
    })}
    onCancel={event => {
      if (event.target !== event.currentTarget) return;
      event.preventDefault();
      onClose();
    }}
    onClose={event => {
      const modal = event.currentTarget;
      if (event.target !== modal || !open || modal.open) return;
      // The browser already closed the dialog. Let React commit an accepted close before restoring it.
      flushSync(onClose);
      if (activeModal.current === modal && !modal.open) modal.showModal();
    }}>
    <h2 id={titleId}>{title}</h2>
    {children}
  </dialog>;
}
