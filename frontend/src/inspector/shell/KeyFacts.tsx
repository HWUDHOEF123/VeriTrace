import { Fragment, type ReactNode } from 'react';

export function KeyFacts({ items }: { items: readonly { label: string; value: ReactNode }[] }) {
  return <dl className="grid grid-cols-[auto_1fr] items-baseline gap-x-3 gap-y-1">
    {items.map(({ label, value }) => <Fragment key={label}>
      <dt className="text-[var(--vt-text-muted)]">{label}</dt>
      <dd className="min-w-0 [overflow-wrap:anywhere]">{value}</dd>
    </Fragment>)}
  </dl>;
}
