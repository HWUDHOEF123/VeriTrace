import { FileText, Image, NotebookPen, type LucideIcon } from 'lucide-react';
import type { SourceKind } from '../api/types';

const legends = {
  document: { Icon: FileText, color: 'var(--vt-source-document)' },
  image: { Icon: Image, color: 'var(--vt-source-image)' },
  note: { Icon: NotebookPen, color: 'var(--vt-source-note)' },
} satisfies Record<SourceKind, { Icon: LucideIcon; color: string }>;

export function SourceKindIcon({ kind, className }: { kind: SourceKind; className?: string }) {
  const { Icon, color } = legends[kind];
  return <Icon size={14} className={className} style={{ color }} aria-hidden="true" />;
}
