import { useId, useState, type KeyboardEvent } from 'react';
import type { Entity } from '../../api/types';
import { getEntityDisplayName } from '../../api/types';
import { objectBrowser } from '../../i18n/zh-CN/object-browser';
import { EntityTypeIcon } from '../EntityTypeIcon';

export function EntityPicker({ label, entities, value, onChange, disabled }: {
  label: string; entities: Entity[]; value: string; onChange: (id: string) => void; disabled?: boolean;
}) {
  const id = useId();
  const listId = `${id}-options`;
  const [query, setQuery] = useState<string | null>(null);
  const [cursor, setCursor] = useState(0);
  const selected = entities.find(entity => entity.id === value);
  const results = (query === null ? [] : entities.filter(entity =>
    `${getEntityDisplayName(entity)} ${entity.name} ${entity.aliases.join(' ')}`.toLocaleLowerCase()
      .includes(query.trim().toLocaleLowerCase()))).slice(0, 50);
  const active = Math.min(cursor, results.length - 1);
  const optionId = (index: number) => `${listId}-${index}`;
  function choose(entity: Entity) { onChange(entity.id); setQuery(null); }
  function keyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === 'Escape' && query !== null) { event.preventDefault(); event.stopPropagation(); setQuery(null); }
    else if (event.key === 'Enter' && results[active]) { event.preventDefault(); choose(results[active]); }
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (query === null) setQuery('');
      else if (results.length) setCursor((active + (event.key === 'ArrowDown' ? 1 : results.length - 1)) % results.length);
    }
  }
  return <div className="relative min-w-0 flex-1">
    <label htmlFor={id} className="vt-field">{label}
      <input id={id} role="combobox" aria-autocomplete="list" aria-expanded={query !== null}
        aria-controls={query !== null ? listId : undefined} aria-activedescendant={active >= 0 ? optionId(active) : undefined}
        className="vt-input" data-entity-id={value || undefined} disabled={disabled} value={query ?? (selected ? getEntityDisplayName(selected) : '')}
        onFocus={() => setQuery('')} onBlur={() => setQuery(null)} onKeyDown={keyDown}
        onChange={event => { setQuery(event.target.value); setCursor(0); }} />
    </label>
    {query !== null && <div className="absolute inset-x-0 top-full z-20 max-h-48 overflow-auto rounded border bg-[var(--vt-surface-elevated)] p-1">
      <ul id={listId} role="listbox" aria-label={label}>{results.map((entity, index) => <li id={optionId(index)} role="option"
        aria-selected={active === index} key={entity.id} className="flex cursor-pointer items-center gap-2 rounded px-2 py-1"
        onMouseDown={event => event.preventDefault()} onClick={() => choose(entity)}>
        <EntityTypeIcon type={entity.type} />{getEntityDisplayName(entity)} · {entity.name}
      </li>)}</ul>
      {!results.length && <p role="status">{objectBrowser.noResults}</p>}
    </div>}
  </div>;
}
