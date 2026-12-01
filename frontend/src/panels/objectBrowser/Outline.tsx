import { useId, type ReactNode, type RefCallback } from 'react';
import { ChevronRight } from 'lucide-react';
import { objectBrowser as copy } from '../../i18n/zh-CN/object-browser';
import type { BrowserResult } from './ResultRow';
import { type BrowserScope, type flattenOutline } from './flattenOutline';

export const pillClass =
  'rounded px-2 py-1 text-[11px] text-fg-secondary hover:bg-hover aria-pressed:bg-selected aria-pressed:text-fg';

export function ScopeSwitch({ label, scope, setScope, visibleCount, allCount }: {
  label: string;
  scope: BrowserScope;
  setScope: (scope: BrowserScope) => void;
  visibleCount: number;
  allCount: number;
}) {
  return (
    <div role="group" aria-label={label} className="vt-ui-segments vt-outline-scope" data-size="sm">
      <button type="button" aria-pressed={scope === 'visible'} onClick={() => setScope('visible')}>
        {copy.visible} {visibleCount}
      </button>
      <button type="button" aria-pressed={scope === 'all'} onClick={() => setScope('all')}>
        {copy.allScope} {allCount}
      </button>
    </div>
  );
}

export function EmptyResult({ children }: { children: string }) {
  return <p className="py-4 text-center text-xs text-[var(--vt-text-secondary)]">{children}</p>;
}

type IndexedNode = ReturnType<typeof flattenOutline>['nodes'][number];
type Measure = RefCallback<HTMLElement>;

export function Outline({ nodes, start, end, measure, renderResult }: {
  nodes: IndexedNode[];
  start: number;
  end: number;
  measure?: Measure;
  renderResult: (result: BrowserResult, index: number, measure?: Measure) => ReactNode;
}) {
  function renderNode(entry: IndexedNode): ReactNode {
    const { node, start: first, end: last, children } = entry;
    if (first >= end || last <= start) return null;
    switch (node.kind) {
      case 'content':
        return <div key={node.key} data-index={first} ref={measure} className="flow-root">{node.content}</div>;
      case 'results': {
        const from = Math.max(first, start);
        return (
          <ul key={node.key} className={node.relations ? 'vt-outline-relation-items' : undefined}>
            {node.rows.slice(from - first, end - first).map((result, index) =>
              renderResult(result, from + index, measure))}
          </ul>
        );
      }
      case 'group': {
        const content = children?.map(renderNode);
        if (!node.header) return <div key={node.key} role="group" aria-label={node.label}>{content}</div>;
        return <Disclosure key={node.key} header={node.header} groupLabel={node.label}
          index={first} showHeader={first >= start} measure={measure}>{content}</Disclosure>;
      }
    }
  }
  return <>{nodes.map(renderNode)}</>;
}

function Disclosure({ header, groupLabel, index, showHeader, measure, children }: {
  header: NonNullable<Extract<IndexedNode['node'], { kind: 'group' }>['header']>;
  groupLabel?: string;
  index: number;
  showHeader: boolean;
  measure?: Measure;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section style={measure ? { marginTop: 0, paddingTop: 0, borderTop: 0 } : undefined}>
      {showHeader && (
        <button type="button" className="vt-outline-row" aria-controls={id} data-index={index} ref={measure}
          aria-expanded={header.expanded} onClick={header.onToggle}>
          <ChevronRight size={13} aria-hidden="true" />
          {header.icon && <span className="shrink-0">{header.icon}</span>}
          <span>{header.label}</span>{' '}<span className="vt-outline-count">{header.count}</span>
        </button>
      )}
      <div id={id} className="vt-outline-children" hidden={!header.expanded}
        style={measure ? { marginBlockEnd: 0 } : undefined}
        role={groupLabel ? 'group' : undefined} aria-label={groupLabel}>
        {children}
      </div>
    </section>
  );
}
