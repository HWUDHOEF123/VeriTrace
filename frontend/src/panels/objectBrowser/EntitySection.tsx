import { Network } from 'lucide-react';
import type { EntityType } from '../../api/types';
import { EntityTypeIcon } from '../../components/EntityTypeIcon';
import { zhCN } from '../../i18n/zh-CN';
import { objectBrowser as copy } from '../../i18n/zh-CN/object-browser';
import type { EntityResult } from './ResultRow';
import { EmptyResult, ScopeSwitch } from './Outline';
import type { BrowserScope, DisclosureState, OutlineNode } from './flattenOutline';

const ENTITY_TYPES: EntityType[] = ['Person', 'Organization', 'Location', 'Object', 'Event', 'Concept'];

export function entitySection({ all, visible, scope, setScope, disclosure, searching }: {
  all: EntityResult[];
  visible: EntityResult[];
  scope: BrowserScope;
  setScope: (scope: BrowserScope) => void;
  disclosure: DisclosureState;
  searching: boolean;
}): OutlineNode {
  const groups = new Map(ENTITY_TYPES.map((type) => [type, [] as EntityResult[]]));
  for (const result of scope === 'visible' ? visible : all) groups.get(result.entity.type)?.push(result);
  return {
    kind: 'group', key: 'entities',
    header: { label: copy.entities, count: all.length, icon: <Network size={15} aria-hidden="true" />,
      ...disclosure('entities', all.length > 0) },
    children: [
      {
        kind: 'content', key: 'scope', height: 38,
        content: <ScopeSwitch label={copy.entityScope} scope={scope} setScope={setScope}
          visibleCount={visible.length} allCount={all.length} />,
      },
      {
        kind: 'group', key: 'categories', label: copy.entityCategories,
        children: ENTITY_TYPES.map((type) => {
          const rows = groups.get(type) ?? [];
          return {
            kind: 'group', key: type,
            header: { label: zhCN.entityTypes[type], count: rows.length, icon: <EntityTypeIcon type={type} />,
              ...disclosure(type, rows.length > 0) },
            children: rows.length ? [{ kind: 'results', key: 'matches', rows }] : [{
              kind: 'content', key: 'empty', height: 48,
              content: <EmptyResult>{searching ? copy.noResults : copy.noEntities}</EmptyResult>,
            }],
          };
        }),
      },
    ],
  };
}
