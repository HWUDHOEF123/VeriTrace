import { ChevronDown } from 'lucide-react';
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { casePath } from '../cases/caseRoutes';
import { Popover } from '../components/ui';
import { workspace } from '../i18n/zh-CN/workspace';
import { useWorkbenchStore } from '../store/workbenchStore';

export function CaseSwitcher({ name, navigate }: { name: string; navigate: (path: string) => void }) {
  const cases = useWorkbenchStore(state => state.cases);
  const currentId = useWorkbenchStore(state => state.activeCaseId);
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState<number>();
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const search = query.trim().toLocaleLowerCase('zh-CN');
  const entries = cases.filter(entry => [entry.name, entry.id, entry.timezone]
    .some(value => value.toLocaleLowerCase('zh-CN').includes(search)));
  const currentIndex = entries.findIndex(entry => entry.id === currentId);
  const highlighted = entries.length ? Math.min(cursor ?? Math.max(0, currentIndex), entries.length - 1) : -1;
  const optionId = (index: number) => `${listId}-${index}`;

  useEffect(() => {
    const popover = menu.current?.closest<HTMLElement>('[popover]');
    const onToggle = (event: ToggleEvent) => {
      if (event.newState === 'open') input.current?.focus({ preventScroll: true });
      if (event.newState === 'closed') {
        setQuery('');
        setCursor(undefined);
      }
    };
    popover?.addEventListener('toggle', onToggle);
    return () => popover?.removeEventListener('toggle', onToggle);
  }, []);

  function select(id: string) {
    menu.current?.closest<HTMLElement>('[popover]')?.hidePopover?.();
    navigate(casePath(id));
  }

  function handleKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === 'Enter' && entries[highlighted]) {
      event.preventDefault();
      select(entries[highlighted].id);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!entries.length) return;
      event.preventDefault();
      const next = (highlighted + (event.key === 'ArrowDown' ? 1 : entries.length - 1)) % entries.length;
      setCursor(next);
      document.getElementById(optionId(next))?.scrollIntoView({ block: 'nearest' });
    }
  }

  return <div className="vt-shell-case-switcher">
    <Popover label={workspace.switchCase} trigger={<>
      <span className="truncate" title={name}>{name}</span><ChevronDown size={14} aria-hidden="true" />
    </>}>
      <div className="vt-case-switcher-menu" ref={menu}>
        <input ref={input} type="search" className="vt-input" role="combobox"
          aria-label={workspace.directorySearch} placeholder={workspace.directorySearchHint}
          aria-expanded="true" aria-controls={listId} aria-autocomplete="list"
          aria-activedescendant={highlighted >= 0 ? optionId(highlighted) : undefined}
          value={query} onKeyDown={handleKey} onChange={event => {
            setQuery(event.target.value);
            setCursor(0);
          }} />
        <ul id={listId} role="listbox" aria-label={workspace.switchCase}>
          {entries.map((entry, index) => <li key={entry.id} id={optionId(index)} role="option"
            aria-selected={index === highlighted} aria-current={entry.id === currentId ? 'true' : undefined}
            data-case-id={entry.id} onMouseDown={event => event.preventDefault()}
            onClick={() => select(entry.id)}>{entry.name}</li>)}
        </ul>
        {!entries.length && <p role="status">{workspace.noMatches}</p>}
      </div>
    </Popover>
  </div>;
}
