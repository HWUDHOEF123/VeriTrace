import type { ComponentProps, ReactNode } from 'react';
import { Section, type SectionTone } from '../components/ui/Section';
import { useWorkbenchStore, type InspectionTarget, type InspectorNavEntry } from '../store/workbenchStore';

export type InspectorTone = SectionTone;

export function InspectorCard({ badge, ...props }: Omit<ComponentProps<typeof Section>, 'count' | 'headingLevel'> & {
  badge?: string;
}) {
  return <Section {...props} count={badge} headingLevel={3} />;
}

export function InspectorLink({
  entry,
  inspectOnly,
  className = '',
  children,
}: {
  className?: string;
  children: ReactNode;
} & (
  | { entry: InspectionTarget; inspectOnly: true }
  | { entry: InspectorNavEntry; inspectOnly?: false }
)) {
  return (
    <button
      type="button"
      className={`min-w-0 cursor-pointer text-left text-[var(--vt-accent)] hover:underline [overflow-wrap:anywhere] ${className}`.trim()}
      onClick={() => {
        const { inspectTarget, navigateInspector } = useWorkbenchStore.getState();
        if (inspectOnly) inspectTarget(entry, false);
        else navigateInspector(entry);
      }}
    >
      {children}
    </button>
  );
}
