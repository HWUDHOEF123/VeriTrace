import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';

type Popup = 'add' | 'filter' | 'layout' | 'more';

export function useCanvasPopup() {
  const [open, setOpen] = useState<Popup | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const close = useCallback((restoreFocus = true) => {
    setOpen(null);
    if (restoreFocus) trigger.current?.focus();
  }, []);
  const toggle = useCallback((name: Popup, button: HTMLButtonElement) => {
    if (open === name) close();
    else {
      trigger.current = button;
      setOpen(name);
    }
  }, [close, open]);
  return useMemo(() => ({ open, close, toggle }), [open, close, toggle]);
}

export type CanvasPopupControl = ReturnType<typeof useCanvasPopup>;

export function CanvasPopup({ id, label, className = '', children, close, form = false }: {
  id: string;
  label: string;
  className?: string;
  children: ReactNode;
  close: CanvasPopupControl['close'];
  form?: boolean;
}) {
  const popup = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const menu = popup.current;
    const anchor = menu?.parentElement;
    const dock = menu?.closest('.vt-canvas-dock');
    const frame = dock?.closest('.vt-canvas-overlays');
    if (!menu || !anchor || !dock || !frame) return;

    const update = () => {
      const frameRect = frame.getBoundingClientRect();
      const dockTop = dock.getBoundingClientRect().top;
      const lift = Math.max(0, Math.ceil(anchor.getBoundingClientRect().top - dockTop));
      menu.style.setProperty('--vt-popup-lift', `${lift}px`);
      menu.style.setProperty('--vt-popup-max-width', `${frameRect.width}px`);
      menu.style.setProperty('--vt-popup-max-height', `${Math.max(0, Math.floor(dockTop - frameRect.top - 7))}px`);
      menu.style.setProperty('--vt-popup-shift-x', '0px');
      const rect = menu.getBoundingClientRect();
      const shift = Math.max(frameRect.left - rect.left, Math.min(0, frameRect.right - rect.right));
      menu.style.setProperty('--vt-popup-shift-x', `${shift}px`);
    };
    update();
    menu.querySelector<HTMLElement>(form ? '[data-popup-initial-focus]' : 'button:not(:disabled)')?.focus();
    const observer = new ResizeObserver(() => {
      update();
      const focused = document.activeElement;
      if (!(focused instanceof HTMLButtonElement) || !menu.contains(focused)) return;

      // Resizing can clip a button after keyboard focus has already scrolled to it.
      const top = menu.getBoundingClientRect().top + menu.clientTop;
      const bottom = top + menu.clientHeight;
      const rect = focused.getBoundingClientRect();
      if (rect.bottom > bottom) menu.scrollTop += Math.ceil(rect.bottom - bottom);
      else if (rect.top < top) menu.scrollTop -= Math.ceil(top - rect.top);
    });
    observer.observe(dock);
    observer.observe(frame);
    observer.observe(menu);
    return () => observer.disconnect();
  }, [form]);
  useEffect(() => {
    const outside = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element) || popup.current?.parentElement?.contains(target)) return;
      close(!target.closest('button, input, textarea, select, a[href], summary, [tabindex], [role="button"]'));
    };
    document.addEventListener('click', outside, true);
    return () => document.removeEventListener('click', outside, true);
  }, [close]);
  return (
    <div id={id} ref={popup} className={`vt-canvas-popup ${className}`} role={form ? 'dialog' : 'group'} aria-label={label}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.parentElement?.contains(event.relatedTarget)) {
          close(false);
        }
      }}
      onKeyDown={(event) => {
        if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          close();
          return;
        }
        if (form || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
        const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
        if (buttons.length === 0) return;
        event.preventDefault();
        const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
        if (event.key === 'Home') buttons[0].focus();
        else if (event.key === 'End') buttons.at(-1)?.focus();
        else {
          const step = event.key === 'ArrowDown' ? 1 : -1;
          buttons[(current + step + buttons.length) % buttons.length].focus();
        }
      }}>
      {children}
    </div>
  );
}
