import type { ReactNode } from 'react';

export function DetailHeader({ title, kicker, subtitle, icon, badges, action }: {
  title: ReactNode;
  kicker?: ReactNode;
  subtitle?: ReactNode;
  icon?: ReactNode;
  badges?: ReactNode;
  action?: ReactNode;
}) {
  const hasKicker = kicker != null;
  const body = <div className={hasKicker ? 'min-w-0 space-y-1' : 'min-w-0 flex-1 space-y-1'}>
    <h2 className="font-semibold text-[var(--vt-text-primary)]">{title}</h2>
    {subtitle && <div className="text-[var(--vt-text-secondary)]">{subtitle}</div>}
    {badges && <div className="flex flex-wrap gap-1">{badges}</div>}
  </div>;

  if (!hasKicker) return <header className="vt-insp-section flex items-start gap-2">
    {icon && <span aria-hidden="true">{icon}</span>}
    {body}
    {action}
  </header>;

  return <header className="vt-insp-section vt-detail-header flex flex-col gap-1.5">
    <div className="flex items-center justify-between gap-2">
      <div className="flex min-w-0 items-center gap-1.5">
        {icon && <span className="flex shrink-0 items-center" aria-hidden="true">{icon}</span>}
        <div className="min-w-0 truncate">{kicker}</div>
      </div>
      {action && <div className="vt-detail-header-actions shrink-0">{action}</div>}
    </div>
    {body}
  </header>;
}
