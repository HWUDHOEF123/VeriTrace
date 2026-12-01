import { zhCN } from '../i18n/zh-CN';
import { Badge } from '../components/ui/Badge';

export function RelationTags({ tags }: { tags: readonly string[] }) {
  if (!tags.length) return null;
  return (
    <div role="group" aria-label={zhCN.relationTags.label} className="space-y-1.5 pt-0.5 text-xs text-[var(--vt-text-secondary)]">
      <ul className="flex min-w-0 flex-wrap gap-1.5">
        {tags.map(tag => (
          <li key={tag} className="min-w-0 max-w-full"><Badge className="max-w-full whitespace-normal [overflow-wrap:anywhere]">{tag}</Badge></li>
        ))}
      </ul>
    </div>
  );
}
