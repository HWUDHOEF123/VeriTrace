import { useId, useState, type KeyboardEvent } from 'react';
import type { Relation } from '../../api/types';
import { objectBrowser } from '../../i18n/zh-CN/object-browser';

export function RelationPicker({ label, relations, entities, value, onChange, sharedEndpoint }: {
  label: string;
  relations: Relation[];
  entities: { id: string; name: string; display_name: string | null }[];
  value: string;
  onChange: (id: string) => void;
  sharedEndpoint?: string;
}) {
  const id = useId();
  const listId = `${id}-options`;
  const [query, setQuery] = useState<string | null>(null);
  const [cursor, setCursor] = useState(0);
  const selected = relations.find(relation => relation.id === value);
  const results = (query === null ? [] : relations.filter(relation =>
    `${relation.statement ?? ''} ${relation.predicate} ${relation.relation_type}`
      .toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())).sort((left, right) => {
        const shares = (relation: Relation) => Boolean(sharedEndpoint &&
          (relation.from_entity === sharedEndpoint || relation.to_entity === sharedEndpoint));
        return Number(shares(right)) - Number(shares(left));
      }).slice(0, 50));
  const active = Math.min(cursor, results.length - 1);
  const optionId = (index: number) => `${listId}-${index}`;
  const entityName = (entityId: string) => {
    const entity = entities.find(item => item.id === entityId);
    return entity?.display_name || entity?.name || entityId;
  };
  const relationLabel = (relation: Relation) =>
    `${entityName(relation.from_entity)} → ${entityName(relation.to_entity)} · ${relation.statement || relation.predicate}`;
  function select(relation: Relation) { onChange(relation.id); setQuery(null); }
  function handleKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === 'Escape' && query !== null) {
      event.preventDefault(); event.stopPropagation(); setQuery(null);
    } else if (event.key === 'Enter' && results[active]) {
      event.preventDefault(); select(results[active]);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (query === null) setQuery('');
      else if (results.length) setCursor((active + (event.key === 'ArrowDown' ? 1 : results.length - 1)) % results.length);
    }
  }
  return <div className="relative min-w-0">
    <label htmlFor={id} className="vt-field">{label}
      <input id={id} role="combobox" aria-autocomplete="list" aria-expanded={query !== null}
        aria-controls={query !== null ? listId : undefined}
        aria-activedescendant={active >= 0 ? optionId(active) : undefined}
        className="vt-input" value={query ?? (selected ? relationLabel(selected) : '')}
        onFocus={() => setQuery('')} onBlur={() => setQuery(null)} onKeyDown={handleKey}
        onChange={event => { setQuery(event.target.value); setCursor(0); }} />
    </label>
    {query !== null && <div className="absolute inset-x-0 top-full z-20 max-h-48 overflow-auto rounded border bg-[var(--vt-surface-elevated)] p-1">
      <ul id={listId} role="listbox" aria-label={label}>{results.map((relation, index) => <li
        id={optionId(index)} role="option" aria-selected={index === active} key={relation.id}
        className={`cursor-pointer break-words rounded px-2 py-1 text-xs ${index === active ? 'bg-[var(--vt-accent-soft)]' : 'hover:bg-[var(--vt-surface-hover)]'}`}
        onMouseDown={event => event.preventDefault()} onClick={() => select(relation)}>
        {relationLabel(relation)}
      </li>)}</ul>
      {!results.length && <p role="status" className="px-2 py-1 text-xs text-[var(--vt-text-muted)]">{objectBrowser.noResults}</p>}
    </div>}
  </div>;
}
