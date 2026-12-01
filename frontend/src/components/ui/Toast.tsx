import { useEffect, useLayoutEffect, useRef } from 'react';
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from 'lucide-react';
import { workspace } from '../../i18n/zh-CN/workspace';
import type { ToastMessage } from '../../store/workbenchStore';
import { Button } from './Button';
import { IconButton } from './IconButton';

const presentation = {
  success: { tone: 'success', Icon: CheckCircle2 },
  warning: { tone: 'warning', Icon: AlertTriangle },
  error: { tone: 'danger', Icon: AlertCircle },
  info: { tone: 'info', Icon: Info },
};

function ToastItem({ toast, onDismiss }: { toast: ToastMessage; onDismiss: (id: string) => void }) {
  const { action } = toast;
  useEffect(() => {
    const timer = window.setTimeout(() => onDismiss(toast.id), action ? 10_000 : 4500);
    return () => window.clearTimeout(timer);
  }, [toast.id, action, onDismiss]);

  const { tone, Icon } = presentation[toast.level];
  return <div role="status" className="vt-toast" data-tone={tone} data-testid={`toast-${toast.level}`}>
    <Icon size={16} aria-hidden="true" />
    <span>{toast.text}</span>
    {action && <Button variant="ghost" size="sm" onClick={() => {
      try {
        action.run();
      } finally {
        onDismiss(toast.id);
      }
    }}>{action.label}</Button>}
    <IconButton variant="ghost" size="sm" label={workspace.dismissNotice} onClick={() => onDismiss(toast.id)}>
      <X size={14} aria-hidden="true" />
    </IconButton>
  </div>;
}

export function Toast({ toasts, onDismiss }: { toasts: readonly ToastMessage[]; onDismiss: (id: string) => void }) {
  const stack = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const layer = stack.current;
    if (!layer?.showPopover) return;
    layer.showPopover();

    // A modal opened after an existing toast enters the top layer above it.
    const observer = new MutationObserver(records => {
      const openedModal = records.some(record =>
        record.type === 'attributes'
          ? record.target instanceof HTMLDialogElement && record.target.open
          : Array.from(record.addedNodes).some(node => node instanceof Element &&
            (node.matches('dialog[open]') || node.querySelector('dialog[open]'))));
      if (!openedModal) return;
      if (layer.matches(':popover-open')) layer.hidePopover();
      layer.showPopover();
    });
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['open'] });
    return () => {
      observer.disconnect();
      if (layer.matches(':popover-open')) layer.hidePopover();
    };
  }, []);

  return <div ref={stack} popover="manual" className="vt-toast-stack" aria-live="polite" aria-label={workspace.notices}>
    {toasts.map(toast => <ToastItem key={toast.id} toast={toast} onDismiss={onDismiss} />)}
  </div>;
}
