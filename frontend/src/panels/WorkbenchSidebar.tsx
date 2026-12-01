import { useId, useRef, type PointerEvent, type ReactNode } from 'react';
import { objectBrowser } from '../i18n/zh-CN/object-browser';
import type { SidebarSizing } from './useSidebarWidths';

const KEYBOARD_STEP = 16;

function SidebarSeparator({ side, controls, sizing }: {
  side: 'left' | 'right';
  controls: string;
  sizing: SidebarSizing;
}) {
  const drag = useRef<{ pointerId: number; x: number; width: number } | null>(null);
  const direction = side === 'left' ? 1 : -1;
  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointerId !== event.pointerId) return;
    drag.current = null;
    delete event.currentTarget.dataset.resizing;
  };

  return (
    <div
      className="vt-sidebar-separator"
      role="separator"
      tabIndex={0}
      aria-label={side === 'left' ? objectBrowser.resize : objectBrowser.inspector.resize}
      aria-orientation="vertical"
      aria-controls={controls}
      aria-valuemin={sizing.min}
      aria-valuemax={sizing.max}
      aria-valuenow={sizing.width}
      aria-valuetext={objectBrowser.widthInPixels(sizing.width)}
      onPointerDown={(event) => {
        if (!event.isPrimary || event.button !== 0 || drag.current) return;
        event.preventDefault();
        event.currentTarget.focus({ preventScroll: true });
        event.currentTarget.setPointerCapture(event.pointerId);
        event.currentTarget.dataset.resizing = 'true';
        drag.current = { pointerId: event.pointerId, x: event.clientX, width: sizing.width };
      }}
      onPointerMove={(event) => {
        const start = drag.current;
        if (start?.pointerId !== event.pointerId) return;
        sizing.resize(start.width + direction * (event.clientX - start.x));
      }}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && drag.current) {
          const { pointerId } = drag.current;
          drag.current = null;
          delete event.currentTarget.dataset.resizing;
          if (event.currentTarget.hasPointerCapture(pointerId)) {
            event.currentTarget.releasePointerCapture(pointerId);
          }
        } else if (event.key === 'Home') {
          sizing.resize(sizing.min);
        } else if (event.key === 'End') {
          sizing.resize(sizing.max);
        } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          const delta = event.key === 'ArrowRight' ? KEYBOARD_STEP : -KEYBOARD_STEP;
          sizing.resize(sizing.width + direction * delta);
        } else {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
      }}
    />
  );
}

export function WorkbenchSidebar({ side, expanded, label, sizing, hidden, children }: {
  side: 'left' | 'right';
  expanded: boolean;
  label: string;
  sizing?: SidebarSizing;
  hidden?: boolean;
  children: ReactNode;
}) {
  const contentId = useId();
  const separator = expanded && sizing && <SidebarSeparator side={side} controls={contentId} sizing={sizing} />;

  return (
    <aside
      aria-label={label}
      data-expanded={expanded}
      hidden={hidden}
      className={`vt-workbench-sidebar vt-workbench-sidebar-${side} h-full shrink-0 bg-[var(--vt-surface-bg)] text-[var(--vt-text-primary)] ${hidden ? '' : 'flex'}`}
      style={{ width: hidden ? 0 : expanded ? sizing?.width : undefined }}
    >
      {side === 'right' && separator}
      <div id={contentId} className="vt-sidebar-content flex min-w-0 flex-1 flex-col">
        {children}
      </div>
      {side === 'left' && separator}
    </aside>
  );
}
