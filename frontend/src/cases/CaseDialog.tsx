import type { ReactNode } from 'react';
import { X } from 'lucide-react';
import { Dialog, IconButton } from '../components/ui';
import { zhCN } from '../i18n/zh-CN';

export function CaseDialog({
  title,
  onClose,
  children,
  describedBy,
  closeDisabled,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  describedBy?: string;
  closeDisabled?: boolean;
}) {
  const dismiss = () => {
    if (!closeDisabled) onClose();
  };

  return (
    <Dialog open title={title} className="[&>h2]:pr-9 [&>h2]:wrap-anywhere"
      describedBy={describedBy} onClose={dismiss} onKeyDown={event => event.stopPropagation()}>
      <IconButton className="absolute top-3 right-3" label={zhCN.actions.close}
        variant="ghost" disabled={closeDisabled} onClick={dismiss}>
        <X size={16} aria-hidden="true" />
      </IconButton>
      {children}
    </Dialog>
  );
}
