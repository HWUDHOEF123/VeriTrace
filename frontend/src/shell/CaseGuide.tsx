import { X } from 'lucide-react';
import { useImperativeHandle, useLayoutEffect, useRef, useState, type Ref, type RefObject } from 'react';
import { Button, IconButton } from '../components/ui';
import { workspace } from '../i18n/zh-CN/workspace';
import { useWorkbenchStore } from '../store/workbenchStore';

const copy = workspace.caseGuide;
const steps = ['add', 'browse', 'canvas', 'filter', 'timeline', 'detail'] as const;
const gap = 8;

export default function CaseGuide({ ref, containerRef, onClose, canImport, canEditLayout, canAsk }: {
  ref: Ref<() => void>;
  containerRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  canImport: boolean;
  canEditLayout: boolean;
  canAsk: boolean;
}) {
  const first = canImport ? 0 : 1;
  const [index, setIndex] = useState(first);
  const card = useRef<HTMLElement>(null);
  const step = steps[Math.max(index, first)];
  const browsePanelOpen = useWorkbenchStore(state => step === 'browse' && state.leftPanelOpen);
  const selector = `[data-guide-target="${step}"]`;
  const isLast = index === steps.length - 1;
  const { title, body } = step === 'detail' && !canAsk ? copy.detailOnly : copy[step];

  function dismiss() {
    if (card.current?.contains(document.activeElement)) {
      const anchor = containerRef.current?.querySelector<HTMLElement>(selector);
      const button = 'button:not(:disabled, [aria-disabled="true"])';
      const focusTarget = anchor?.matches(button) ? anchor : anchor?.querySelector<HTMLElement>(button);
      focusTarget?.focus({ preventScroll: true });
    }
    onClose();
  }
  useImperativeHandle(ref, () => dismiss);

  useLayoutEffect(() => {
    const frame = containerRef.current;
    const tip = card.current;
    if (!frame || !tip) return;
    let targets: HTMLElement[] = [];
    let resize: ResizeObserver | undefined;

    function attach() {
      if (!frame || !tip) return false;
      targets = [...frame.querySelectorAll<HTMLElement>(selector)];
      if (!targets.length) return false;
      const toolbar = frame.querySelector('.vt-canvas-tools');
      const canvas = toolbar?.closest('.vt-canvas-overlays');
      const outline = browsePanelOpen ? targets[0] : undefined;
      const position = () => {
        const bounds = frame.getBoundingClientRect();
        const rects = targets.map(target => target.getBoundingClientRect());
        const left = Math.min(...rects.map(rect => rect.left)) - bounds.left;
        const right = Math.max(...rects.map(rect => rect.right)) - bounds.left;
        const top = Math.min(...rects.map(rect => rect.top)) - bounds.top;
        const bottom = Math.max(...rects.map(rect => rect.bottom)) - bounds.top;
        const { offsetWidth: width, offsetHeight: height } = tip;
        const browseFitsBeside = step === 'browse' && right + width + 2 * gap <= bounds.width;
        let x = (left + right - width) / 2;
        let y = (step === 'timeline' && toolbar
          ? Math.min(top, toolbar.getBoundingClientRect().top - bounds.top) : top) - height - gap;
        if (step === 'detail') {
          x = left - width - gap;
          y = top;
        } else if (browseFitsBeside) {
          x = right + gap;
          y = top;
        } else if (outline) {
          y = bounds.height - height - gap;
        } else if (y < gap) {
          y = bottom + gap;
        }
        // Keep the full scroll range usable when the tip sits below the drawer outline.
        if (outline) outline.style.marginBottom = browseFitsBeside ? '' : `${height + 2 * gap}px`;
        tip.style.left = `${Math.max(gap, Math.min(x, bounds.width - width - gap))}px`;
        tip.style.top = `${Math.max(gap, Math.min(y, bounds.height - height - gap))}px`;
        tip.style.visibility = 'visible';
      };
      targets.forEach(target => target.setAttribute('data-guide-active', ''));
      position();
      if (typeof ResizeObserver !== 'undefined') {
        resize = new ResizeObserver(position);
        for (const element of [frame, tip, ...targets, canvas, toolbar]) {
          if (element) resize.observe(element);
        }
      }
      return true;
    }

    let mounts: MutationObserver | undefined;
    if (!attach()) {
      // The toolbar or dock may still be mounting when the case starts.
      mounts = new MutationObserver(() => { if (attach()) mounts?.disconnect(); });
      mounts.observe(frame, { childList: true, subtree: true });
    }
    return () => {
      mounts?.disconnect();
      resize?.disconnect();
      targets.forEach(target => target.removeAttribute('data-guide-active'));
      if (browsePanelOpen && targets[0]) targets[0].style.marginBottom = '';
      tip.style.visibility = 'hidden';
    };
  }, [browsePanelOpen, containerRef, selector, step]);

  return (
    <aside ref={card} className="vt-case-guide" data-case-guide aria-label={copy.label}>
      <div aria-live="polite" aria-atomic="true">
        <h2>{title}</h2>
        <p>{step === 'filter' && !canEditLayout ? copy.filterOnly : body}</p>
        <span className="vt-case-guide-progress">{Math.max(index, first) - first + 1}/{steps.length - first}</span>
      </div>
      <IconButton variant="ghost" size="sm" className="vt-case-guide-close" label={copy.close}
        aria-keyshortcuts="Escape" onClick={dismiss}>
        <X size={16} aria-hidden="true" />
      </IconButton>
      <Button variant="primary" size="sm" className="vt-case-guide-next"
        onClick={isLast ? dismiss : () => setIndex(Math.max(index, first) + 1)}>
        {isLast ? copy.finish : copy.next}
      </Button>
    </aside>
  );
}
