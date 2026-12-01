import { useCallback, useDeferredValue, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { ChevronLeft, ChevronRight, Search } from 'lucide-react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { objectBrowser as copy } from '../../i18n/zh-CN/object-browser';
import { entityIsFaded, selectVisibleGraph } from '../../store/selectors/visibleGraph';
import { selectSettledVisibleGraph } from '../../store/selectors/timeline';
import { canEditCase, useWorkbenchStore } from '../../store/workbenchStore';
import { WorkbenchSidebar } from '../WorkbenchSidebar';
import type { SidebarSizing } from '../useSidebarWidths';
import { entitySection } from './EntitySection';
import { flattenOutline, type BrowserScope, type DisclosureState } from './flattenOutline';
import { EmptyResult, Outline, pillClass } from './Outline';
import { relationSection, tripletKey, type RelationGroupBy } from './RelationSection';
import { ResultRow, type BrowserResult } from './ResultRow';
import { sourceSection, useSourceGroups } from './SourceSection';
import { useObjectSearch } from './useObjectSearch';

export interface LeftPanelProps {
  onJumpToEntity: (entityId: string) => void;
  onOpenImport?: (importId: string) => void;
  onOpenDraft?: (draftId: string) => void;
  onJumpToRelation?: (relationId: string) => void;
  readOnly?: boolean;
  sizing?: SidebarSizing;
}

const STATIC_ROW_LIMIT = 48;
const OVERSCAN = 4;

export function ObjectBrowser({
  onJumpToEntity, onOpenDraft, onOpenImport, onJumpToRelation, readOnly = false, sizing,
}: LeftPanelProps) {
  const [search, setSearch] = useState('');
  const query = search.trim().toLowerCase();
  const searching = query !== '';
  const [expanded, setExpanded] = useState<Record<string, boolean>>({ sources: true, entities: true, relations: true });
  const [searchExpanded, setSearchExpanded] = useState<Record<string, boolean>>({});
  const [entityScope, setEntityScope] = useState<BrowserScope>('visible');
  const [relationScope, setRelationScope] = useState<BrowserScope>('visible');
  const [relationGroupBy, setRelationGroupBy] = useState<RelationGroupBy>('type');
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const listboxId = useId();
  const scrollRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const leftPanelOpen = useWorkbenchStore((s) => s.leftPanelOpen);
  const needsVisibility = leftPanelOpen && (searching || expanded.entities || expanded.relations);
  const graph = useWorkbenchStore((s) => needsVisibility ? selectSettledVisibleGraph(s) : null);
  const visibility = useDeferredValue(graph);
  const editable = useWorkbenchStore(canEditCase);
  const toggleLeftPanel = useWorkbenchStore((s) => s.toggleLeftPanel);
  const snapshot = useWorkbenchStore((s) => s.snapshot);
  const imports = useWorkbenchStore((s) => s.sourceImports);
  const sourcesById = useWorkbenchStore((s) => s.sourceById);
  const drafts = useWorkbenchStore((s) => s.drafts);
  const selectedSourceId = useWorkbenchStore((s) => s.selectedSourceId);
  const selectedEntityIds = useWorkbenchStore((s) => s.selectedEntityIds);
  const selectedRelationIds = useWorkbenchStore((s) => s.selectedRelationIds);
  const inspectionTarget = useWorkbenchStore((s) => s.inspectionTarget);

  const { entities, relations, duplicateTriplets } = useObjectSearch(snapshot, query);
  const visibleEntities = useMemo(() => entities.filter(({ entity }) => visibility?.entityVisible.get(entity.id)), [entities, visibility]);
  const visibleRelations = useMemo(() => relations.filter(({ relation }) => visibility?.relationState.get(relation.id)?.visible), [relations, visibility]);
  const canWrite = !readOnly && editable;
  const sourceGroups = useSourceGroups(snapshot?.sources, sourcesById, imports, drafts, query,
    canWrite && Boolean(onOpenImport), canWrite && Boolean(onOpenDraft));
  const sourceCount = Array.from(sourceGroups.values()).reduce((sum, group) => sum + group.length, 0);
  const matchCount = sourceCount + (entityScope === 'visible' ? visibleEntities.length : entities.length)
    + (relationScope === 'visible' ? visibleRelations.length : relations.length);
  const allMatchCount = sourceCount + entities.length + relations.length;

  const disclosure = useCallback<DisclosureState>((key, openOnSearch) => {
    const open = searching ? (searchExpanded[key] ?? openOnSearch) : Boolean(expanded[key]);
    const setOpen = searching ? setSearchExpanded : setExpanded;
    return {
      expanded: open,
      onToggle: () => {
        setActiveKey(null);
        setOpen((previous) => ({ ...previous, [key]: !open }));
      },
    };
  }, [searching, expanded, searchExpanded]);

  const { nodes, rows, results } = useMemo(() => {
    const sources = sourceSection(sourceGroups, sourceCount, disclosure, searching);
    const entity = entitySection({
      all: entities, visible: visibleEntities, scope: entityScope, setScope: setEntityScope, disclosure, searching,
    });
    const relation = relationSection({
      all: relations, visible: visibleRelations, scope: relationScope, setScope: setRelationScope,
      groupBy: relationGroupBy, setGroupBy: setRelationGroupBy, disclosure, searching,
    });
    const outline = searching ? [entity, relation, sources] : [sources, entity, relation];
    if (searching && !allMatchCount) {
      outline.push({
        kind: 'content', key: 'empty', height: 48, content: <EmptyResult>{copy.noResults}</EmptyResult>,
      });
    }
    return flattenOutline(outline);
  }, [sourceGroups, sourceCount, entities, visibleEntities, entityScope, relations, visibleRelations,
    relationScope, relationGroupBy, disclosure, searching, allMatchCount]);

  const virtual = leftPanelOpen && rows.length > STATIC_ROW_LIMIT;
  const getScrollElement = useCallback(() => scrollRef.current, []);
  const getItemKey = useCallback((index: number) => rows[index].key, [rows]);
  const estimateSize = useCallback((index: number) => rows[index].height, [rows]);
  const virtualizer = useVirtualizer({
    enabled: virtual,
    count: rows.length,
    getScrollElement,
    getItemKey,
    estimateSize,
    overscan: OVERSCAN,
    paddingStart: 5,
    paddingEnd: 8,
  });
  const virtualRows = virtual ? virtualizer.getVirtualItems() : [];
  const first = virtualRows[0];
  const last = virtualRows.at(-1);

  const onOpen = useCallback((result: BrowserResult) => {
    const state = useWorkbenchStore.getState();
    if (result.kind === 'source') {
      state.selectSource(result.source.id);
    } else if (result.kind === 'entity' || result.kind === 'relation') {
      const currentGraph = selectVisibleGraph(state);
      const id = result.kind === 'entity' ? result.entity.id : result.relation.id;
      const visible = result.kind === 'entity'
        ? currentGraph?.entityVisible.get(id) === true && !entityIsFaded(currentGraph, id)
        : currentGraph?.relationState.get(id)?.visible === true && !currentGraph.relationState.get(id)?.faded;
      state.inspectTarget({ kind: result.kind, id }, visible);
      if (visible) (result.kind === 'entity' ? onJumpToEntity : onJumpToRelation)?.(id);
    } else if (result.openable) {
      if (result.kind === 'import') onOpenImport?.(result.batchId);
      else onOpenDraft?.(result.draftId);
    }
  }, [onJumpToEntity, onJumpToRelation, onOpenImport, onOpenDraft]);

  const keyboardIndex = activeKey === null ? -1 : results.findIndex(({ index }) => rows[index].key === activeKey);
  const currentIndex = Math.max(0, keyboardIndex);
  const active = results[currentIndex];
  const activeOptionId = searching && active ? listboxId + '-' + currentIndex : undefined;

  function searchKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === 'Escape') {
      const state = useWorkbenchStore.getState();
      if (state.inspectionTarget) state.clearInspection();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (active) onOpen(active.result);
    } else if (searching && active && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      const nextIndex = Math.max(0, Math.min(results.length - 1, currentIndex + (event.key === 'ArrowDown' ? 1 : -1)));
      const { index } = results[nextIndex];
      setActiveKey(rows[index].key);
      if (virtual) virtualizer.scrollToIndex(index, { align: 'auto' });
      else scrollRef.current?.querySelector('[data-index="' + index + '"]')?.scrollIntoView?.({ block: 'nearest' });
    }
  }

  const toggleLabel = leftPanelOpen ? copy.collapse : copy.expand;

  return (
    <WorkbenchSidebar side="left" label={leftPanelOpen ? copy.title : copy.collapsed} expanded={leftPanelOpen} sizing={sizing}>
      <header data-guide-target={leftPanelOpen ? undefined : 'browse'}
        className="vt-sidebar-header sticky top-0 z-10 flex shrink-0 items-center gap-1 bg-[var(--vt-surface-bg)]">
        <button type="button" className="vt-sidebar-toggle" aria-label={toggleLabel}
          aria-expanded={leftPanelOpen} title={toggleLabel} onClick={toggleLeftPanel}>
          {leftPanelOpen ? <ChevronLeft size={15} /> : <ChevronRight size={15} />}
        </button>
        {leftPanelOpen && (
          <form role="search" className="flex min-w-0 flex-1 items-center gap-1.5 rounded border border-[var(--vt-border)] px-2"
            onSubmit={(event) => { event.preventDefault(); if (active) onOpen(active.result); }}>
            <Search size={14} className="shrink-0 text-[var(--vt-text-secondary)]" aria-hidden="true" />
            <input type="search" data-testid="object-browser-search" aria-label={copy.search} ref={searchRef}
              aria-controls={searching ? listboxId : undefined} aria-activedescendant={activeOptionId}
              placeholder={copy.search} value={search} onKeyDown={searchKeyDown}
              onChange={(event) => {
                setSearch(event.target.value);
                setSearchExpanded({});
                setActiveKey(null);
                if (scrollRef.current) scrollRef.current.scrollTop = 0;
              }}
              className="min-w-0 flex-1 bg-transparent py-1.5 text-xs placeholder:text-[var(--vt-text-muted)]" />
          </form>
        )}
      </header>

      {leftPanelOpen && searching && (
        <div className="shrink-0 space-y-1 px-3 py-1 text-xs text-[var(--vt-text-secondary)]">
          <p role="status">{copy.matchCount(matchCount)}</p>
          {matchCount === 0 && allMatchCount > 0 && (
            <button type="button" className={pillClass} onClick={() => {
              if (entities.length) setEntityScope('all');
              if (relations.length) setRelationScope('all');
              setActiveKey(null);
              searchRef.current?.focus();
            }}>{copy.matchesInAllScope(allMatchCount)}</button>
          )}
          {/* Mirror the active option while preserving the row buttons' pressed semantics. */}
          <div role="listbox" id={listboxId} aria-label={copy.searchResults} className="sr-only">
            {activeOptionId && <div id={activeOptionId} role="option" aria-label={active.result.label}
              aria-selected="true" aria-posinset={currentIndex + 1} aria-setsize={results.length} />}
          </div>
        </div>
      )}

      {leftPanelOpen && (
        <div ref={scrollRef} data-guide-target="browse" className="min-h-0 flex-1 overflow-auto">
          <div className="vt-object-outline">
            {first && <div aria-hidden="true" style={{ height: first.start - 5 }} />}
            <Outline nodes={nodes} start={virtual ? first?.index ?? 0 : 0} end={virtual ? (last?.index ?? -1) + 1 : rows.length}
              measure={virtual ? virtualizer.measureElement : undefined}
              renderResult={(result, index, measure) => {
                const graphResult = result.kind === 'entity' || result.kind === 'relation';
                const id = result.kind === 'entity' ? result.entity.id : result.kind === 'relation' ? result.relation.id : undefined;
                const visible = result.kind === 'entity' ? visibility?.entityVisible.get(result.entity.id) === true
                  : result.kind === 'relation' ? visibility?.relationState.get(result.relation.id)?.visible === true : true;
                let selected = result.kind === 'source' && selectedSourceId === result.source.id;
                if (graphResult && id) {
                  selected = inspectionTarget ? inspectionTarget.kind === result.kind && inspectionTarget.id === id
                    : visible && (result.kind === 'entity' ? selectedEntityIds : selectedRelationIds).includes(id);
                }
                return <ResultRow key={result.key} result={result} index={index} measure={measure} visible={visible}
                  selected={selected} keyboardActive={keyboardIndex >= 0 && active.index === index} query={query}
                  timezone={snapshot?.case.timezone} duplicate={result.kind === 'relation' && duplicateTriplets.has(tripletKey(result.relation))}
                  onOpen={onOpen} />;
              }} />
            {last && <div aria-hidden="true" style={{ height: Math.max(0, virtualizer.getTotalSize() - last.end - 8) }} />}
          </div>
        </div>
      )}
    </WorkbenchSidebar>
  );
}
