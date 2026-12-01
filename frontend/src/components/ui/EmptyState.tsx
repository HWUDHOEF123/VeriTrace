import { useId, type ReactNode } from 'react';

interface EmptyStateProps {
  title: string;
  description?: string;
  icon?: ReactNode;
  actions?: ReactNode;
}

export function EmptyState({ title, description, icon, actions }: EmptyStateProps) {
  const id = useId();
  return <section className="vt-ui-empty" aria-labelledby={id} aria-describedby={description ? `${id}-description` : undefined}>
    {icon && <div className="vt-ui-empty-icon" aria-hidden="true">{icon}</div>}
    <h2 id={id}>{title}</h2>
    {description && <p id={`${id}-description`}>{description}</p>}
    {actions && <div className="vt-ui-empty-actions">{actions}</div>}
  </section>;
}
