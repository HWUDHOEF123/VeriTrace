import type { ReactNode } from 'react';
import type { SectionTone } from '../../components/ui/Section';

export function AlertStrip({ children, action, tone = 'warning' }: {
  children: ReactNode;
  action?: ReactNode;
  tone?: Exclude<SectionTone, 'default'>;
}) {
  return <div role="status" className="vt-insp-callout flex flex-wrap items-center justify-between gap-2" data-tone={tone}>
    <div className="min-w-0">{children}</div>
    {action}
  </div>;
}
