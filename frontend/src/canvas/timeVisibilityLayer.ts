import { useLayoutEffect, useState, type RefObject } from 'react';
import { resolveWorkbenchPath } from '../engine/pathfinder';
import { selectTimeMotion } from '../store/selectors/timeline';
import { selectVisibleGraph } from '../store/selectors/visibleGraph';
import { useWorkbenchStore } from '../store/workbenchStore';

const SETTLE_MS = 150;

export function useRetainedTime() {
  const [retained, setRetained] = useState(() => selectTimeMotion(useWorkbenchStore.getState()) !== 'idle');
  useLayoutEffect(() => {
    let settle: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = useWorkbenchStore.subscribe((state, previous) => {
      const moving = selectTimeMotion(state) !== 'idle';
      if (moving === (selectTimeMotion(previous) !== 'idle')) return;
      clearTimeout(settle);
      if (moving) setRetained(true);
      else settle = setTimeout(() => setRetained(false), SETTLE_MS);
    });
    return () => { unsubscribe(); clearTimeout(settle); };
  }, []);
  return retained;
}

const FLOW_OBJECT = '.react-flow__node[data-id], .react-flow__edge[data-id], [data-testid^="relation-edge-label-"]';
type FlowObject = { id: string; kind: 'node' | 'edge' | 'label'; tab?: string };

export function useTimeVisibilityLayer(flow: RefObject<HTMLDivElement | null>) {
  useLayoutEffect(() => {
    const root = flow.current;
    if (!root) return;
    const objects = new Map<Element, FlowObject>();
    let graph: ReturnType<typeof selectVisibleGraph> = null;
    let pathRelations: Set<string> | null = null;
    let hasPathQuery = false;
    let settle: ReturnType<typeof setTimeout> | undefined;
    let clearFrame: number | undefined;
    let active = false;

    const apply = (item: FlowObject, element: Element) => {
      const { id, kind } = item;
      const relation = kind === 'node' ? undefined : graph?.relationState.get(id);
      const faded = Boolean(active && (kind === 'node'
        ? graph?.hiddenEntities.has(id) && !graph.pathEntityIds?.has(id) : relation?.faded));
      const hidden = active && (!(kind === 'node' ? graph?.entityVisible.get(id) : relation?.visible) ||
        (kind === 'label' && faded));
      element.toggleAttribute('data-time-hidden', hidden);
      element.toggleAttribute('data-time-faded', faded);
      element.toggleAttribute('data-time-normal', active && !faded);
      if (kind !== 'label' && hasPathQuery) {
        const member = kind === 'node' ? graph?.pathEntityIds?.has(id) : pathRelations?.has(id);
        const path = member ? 'member' : pathRelations ? 'other' : 'missing';
        if (element.getAttribute('data-time-path') !== path) element.setAttribute('data-time-path', path);
      } else {
        element.removeAttribute('data-time-path');
      }
      if (hidden || faded) {
        const tab = element.getAttribute('tabindex');
        if (tab !== null && tab !== '-1') {
          item.tab = tab;
          element.setAttribute('tabindex', '-1');
        }
        if (element === document.activeElement) (element as HTMLElement | SVGElement).blur();
      } else if (item.tab !== undefined) {
        if (element.getAttribute('tabindex') === '-1') element.setAttribute('tabindex', item.tab);
        item.tab = undefined;
      }
      if (kind === 'edge') {
        element.toggleAttribute('data-time-expired', active && relation?.temporalStatus === 'expired' && !faded);
        element.toggleAttribute('data-time-active', active && (faded || relation?.temporalStatus !== 'expired'));
      }
    };

    const index = (element: Element, add: boolean) => {
      if (add) {
        const kind = element.classList.contains('react-flow__node') ? 'node'
          : element.classList.contains('react-flow__edge') ? 'edge' : 'label';
        const id = element.getAttribute('data-id') ?? element.getAttribute('data-testid')!.slice('relation-edge-label-'.length);
        const item: FlowObject = { id, kind };
        objects.set(element, item);
        if (active) apply(item, element);
      } else {
        objects.delete(element);
      }
    };
    const visit = (node: Node, add: boolean) => {
      if (!(node instanceof Element)) return;
      if (node.matches(FLOW_OBJECT)) index(node, add);
      node.querySelectorAll(FLOW_OBJECT).forEach(element => index(element, add));
    };
    visit(root, true);
    const observer = new MutationObserver(records => {
      for (const { addedNodes, removedNodes } of records) {
        removedNodes.forEach(node => visit(node, false));
        addedNodes.forEach(node => visit(node, true));
      }
    });
    observer.observe(root, { childList: true, subtree: true });

    const sync = (state: ReturnType<typeof useWorkbenchStore.getState>, previous?: typeof state) => {
      const moving = selectTimeMotion(state) !== 'idle';
      if (moving) {
        clearTimeout(settle);
        if (clearFrame !== undefined) cancelAnimationFrame(clearFrame);
        active = true;
      } else if (previous && selectTimeMotion(previous) !== 'idle') {
        settle = setTimeout(() => {
          // Let React Flow commit the settled arrays before exposing the retained wrappers.
          clearFrame = requestAnimationFrame(() => {
            active = false;
            graph = null;
            hasPathQuery = false;
            pathRelations = null;
            objects.forEach(apply);
          });
        }, SETTLE_MS);
      }
      if (active) {
        const next = selectVisibleGraph(state);
        if (graph !== next) {
          graph = next;
          hasPathQuery = Boolean(state.pathQuery);
          const path = resolveWorkbenchPath(state.snapshot, state.pathQuery, state.asOfTs, state.filters.entityTypes);
          pathRelations = path?.found ? new Set(path.relationIds) : null;
          objects.forEach(apply);
        }
      }
    };
    sync(useWorkbenchStore.getState());
    const unsubscribe = useWorkbenchStore.subscribe(sync);
    return () => {
      unsubscribe();
      observer.disconnect();
      clearTimeout(settle);
      if (clearFrame !== undefined) cancelAnimationFrame(clearFrame);
    };
  }, [flow]);
}
