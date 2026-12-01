import { useState, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';

export type SectionTone = 'default' | 'warning' | 'danger' | 'accent' | 'success';

export function Section({
  title,
  count,
  tone = 'default',
  action,
  className = '',
  headingLevel = 2,
  collapsible = false,
  defaultOpen = true,
  lazy = false,
  children,
}: {
  title?: string;
  count?: string | number;
  tone?: SectionTone;
  action?: ReactNode;
  className?: string;
  headingLevel?: 2 | 3;
  collapsible?: boolean;
  defaultOpen?: boolean;
  lazy?: boolean;
  children: ReactNode;
}) {
  const [isOpen, setIsOpen] = useState(defaultOpen);
  const Heading = headingLevel === 3 ? 'h3' : 'h2';
  const hasCount = count !== undefined && count !== '';
  const baseClass = tone !== 'default' ? 'vt-insp-callout space-y-2'
    : headingLevel === 3 ? 'vt-insp-section space-y-2' : 'vt-ui-section';
  return (
    <section
      aria-label={title}
      data-tone={tone !== 'default' ? tone : undefined}
      className={`${baseClass} ${className}`.trim()}
    >
      {collapsible && title ? (
        <div className="relative">
          <details className="vt-insp-disclosure vt-insp-card-disclosure" open={isOpen} onToggle={event => {
            if (event.target === event.currentTarget) setIsOpen(event.currentTarget.open);
          }}>
            <summary className="vt-insp-card-summary">
              <ChevronRight size={12} className="vt-insp-chevron" aria-hidden="true" />
              <Heading className="vt-insp-section-title">{title}</Heading>
              {hasCount && <span className={`vt-insp-section-count shrink-0${action ? '' : ' ml-auto'}`}>{count}</span>}
            </summary>
            <div className="vt-insp-card-body space-y-2">{(!lazy || isOpen) && children}</div>
          </details>
          {action && <div className="vt-insp-card-action">{action}</div>}
        </div>
      ) : headingLevel === 2 && title && !hasCount && !action ? (
        <><h2>{title}</h2>{children}</>
      ) : (
        <>
          {(title || hasCount || action) && (
            <header className="vt-insp-section-head">
              <div className="flex min-w-0 items-baseline gap-1.5">
                {title && <Heading className="vt-insp-section-title">{title}</Heading>}
                {hasCount && <span className="vt-insp-section-count">{count}</span>}
              </div>
              {action}
            </header>
          )}
          {children}
        </>
      )}
    </section>
  );
}
