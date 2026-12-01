import { useLayoutEffect, useMemo, useRef } from 'react';
import type { InternalNode } from '@xyflow/react';
import { shallow } from 'zustand/shallow';
import { getEntityDisplayName, type Relation, type Snapshot } from '../api/types';
import type { TemporalEvalResult } from '../engine/temporal';
import { inspector as visibilityCopy } from '../i18n/zh-CN/inspector';
import type { EntityFlowNode } from './EntityNode';
import type { Positions } from './arrangement';
import { relationAccessibleLabel, type WorkbenchEdge } from './labelPlacement';

const ORIGIN = { x: 0, y: 0 };

interface VisualState {
  pathActive: boolean;
  pathIds: ReadonlySet<string>;
  qaIds: ReadonlySet<string>;
  recentIds: ReadonlySet<string>;
}

export type CanvasFocusState = 'focus' | 'neighbor' | 'muted';

export function describeCanvasRelations(relations: readonly Relation[], selectedIds: readonly string[]) {
  const selected = new Set(selectedIds);
  const neighborEntities = new Set<string>();
  const neighborRelations = new Set<string>();
  const relationCounts = new Map<string, number>();
  let conflicts = 0;
  for (const relation of relations) {
    const { id, from_entity: source, to_entity: target } = relation;
    relationCounts.set(source, (relationCounts.get(source) ?? 0) + 1);
    if (source !== target) relationCounts.set(target, (relationCounts.get(target) ?? 0) + 1);
    if (selected.has(source) || selected.has(target)) {
      neighborEntities.add(source);
      neighborEntities.add(target);
      neighborRelations.add(id);
    }
    if (relation.has_open_conflict) conflicts++;
  }
  return { selected, neighborEntities, neighborRelations, relationCounts, pulseConflicts: conflicts <= 20 };
}

type RelationVisuals = ReturnType<typeof describeCanvasRelations>;

function highlights(id: string, state: VisualState) {
  const isPathHighlighted = state.pathActive && state.pathIds.has(id);
  return {
    isPathHighlighted,
    isDimmed: state.pathActive && !isPathHighlighted,
    isQaHighlighted: state.qaIds.has(id),
    isRecentAdded: state.recentIds.has(id),
  };
}

/** Reconcile against the last committed list, retaining each unaffected descriptor and data object. */
function useDescriptors<T extends { id: string }>(
  build: (previous: ReadonlyMap<string, T>) => T[],
): T[] {
  const committed = useRef<{ byId: ReadonlyMap<string, T>; list: T[] }>({ byId: new Map(), list: [] });
  const next = useMemo(() => {
    const previous = committed.current;
    const list = build(previous.byId);
    if (list.length === previous.list.length && list.every((item, index) => item === previous.list[index])) {
      return previous;
    }
    return { byId: new Map(list.map((item) => [item.id, item])), list };
  }, [build]);
  useLayoutEffect(() => { committed.current = next; }, [next]);
  return next.list;
}

export function buildNodeDescriptors(
  previous: ReadonlyMap<string, EntityFlowNode>,
  entities: Snapshot['entities'],
  visible: ReadonlyMap<string, boolean> | undefined,
  positions: Positions,
  selected: ReadonlySet<string>,
  visual: VisualState,
  relationVisuals: RelationVisuals,
  getInternalNode: (id: string) => InternalNode<EntityFlowNode> | undefined,
  refreshMeasurements?: ReadonlySet<string>,
): EntityFlowNode[] {
  const nodes: EntityFlowNode[] = [];
  for (const entity of entities) {
    const { id } = entity;
    if (!visible?.get(id)) continue;
    const old = previous.get(id);
    const position = positions[id] ?? ORIGIN;
    const isSelected = selected.has(id);
    const focusState: CanvasFocusState | undefined = isSelected ? 'focus'
      : relationVisuals.neighborEntities.has(id) ? 'neighbor'
      : relationVisuals.selected.size ? 'muted' : undefined;
    const faded = entity.hidden && !visual.pathIds.has(id);
    const data = { entity, faded, focusState, relationCount: relationVisuals.relationCounts.get(id) ?? 0, ...highlights(id, visual) };
    const sameData = old !== undefined && shallow(old.data, data);
    const liveMeasurement = refreshMeasurements?.has(id) ? getInternalNode(id)?.measured : undefined;
    if (sameData && old.position.x === position.x && old.position.y === position.y && old.selected === isSelected &&
        (!liveMeasurement || old.measured === liveMeasurement)) {
      nodes.push(old);
    } else {
      nodes.push({
        id, type: 'entity', position, selected: isSelected,
        ...(faded && { selectable: false, draggable: false, focusable: false }),
        ariaLabel: entity.hidden ? visibilityCopy.markHidden(getEntityDisplayName(entity)) : getEntityDisplayName(entity),
        measured: getInternalNode(id)?.measured,
        data: sameData ? old.data : data,
      });
    }
  }
  return nodes;
}

export function buildEdgeDescriptors(
  previous: ReadonlyMap<string, WorkbenchEdge>,
  visibility: TemporalEvalResult | null,
  relations: readonly Relation[],
  selected: ReadonlySet<string>,
  visual: VisualState,
  relationVisuals: RelationVisuals,
  lanes: ReadonlyMap<string, number> | null,
  makeAttributes: (edge: WorkbenchEdge) => WorkbenchEdge['domAttributes'],
  retainInvisible = false,
): WorkbenchEdge[] {
  if (!visibility) return [];
  const edges: WorkbenchEdge[] = [];
  for (const relation of relations) {
    const { id, from_entity: source, to_entity: target } = relation;
    const state = visibility.relationState.get(id);
    if (!state || (!retainInvisible && (!state.visible || state.temporalStatus === 'future'))) continue;
    const old = previous.get(id);
    const isSelected = selected.has(id);
    const hidden = relation.hidden || visibility.hiddenEntities.has(source) || visibility.hiddenEntities.has(target);
    const { isDimmed, isPathHighlighted, isQaHighlighted, isRecentAdded } = highlights(id, visual);
    const focusState: CanvasFocusState | undefined = relationVisuals.neighborRelations.has(id) ? 'neighbor'
      : isSelected ? 'focus' : relationVisuals.selected.size ? 'muted' : undefined;
    const temporalStatus = state.temporalStatus === 'future' ? 'active' : state.temporalStatus;
    const data = { relation, faded: state.faded, temporalStatus, hidden, lane: lanes?.get(id) ?? 0,
      focusState, isDimmed, isPathHighlighted, isQaHighlighted,
      pulseConflict: relation.has_open_conflict && relationVisuals.pulseConflicts, isRecentAdded };
    const sameData = old !== undefined && shallow(old.data, data);
    if (sameData && old.selected === isSelected) {
      edges.push(old);
    } else {
      const label = relationAccessibleLabel(relation, temporalStatus);
      const edge: WorkbenchEdge = {
        id, source, target, type: 'relation', ariaRole: 'button',
        ...(state.faded && { selectable: false, focusable: false }),
        ariaLabel: hidden ? visibilityCopy.markHidden(label) : label, selected: isSelected, data: sameData ? old.data : data,
      };
      const pathAttributes = { 'data-path-only-highlight': (isPathHighlighted && !isQaHighlighted) || undefined,
        'data-path-dimmed': isDimmed || undefined };
      edge.domAttributes = { ...makeAttributes(edge), ...pathAttributes };
      edges.push(edge);
    }
  }
  return edges;
}

export const useNodeDescriptors = useDescriptors<EntityFlowNode>;
export const useEdgeDescriptors = useDescriptors<WorkbenchEdge>;

export function useDragPreview(
  nodes: EntityFlowNode[], positions: Positions, getInternalNode: (id: string) => InternalNode<EntityFlowNode> | undefined,
) {
  const indices = useMemo(() => new Map(nodes.map(({ id }, index) => [id, index])), [nodes]);
  return useMemo(() => {
    let preview = nodes;
    for (const [id, position] of Object.entries(positions)) {
      const index = indices.get(id);
      if (index === undefined) continue;
      if (preview === nodes) preview = nodes.slice();
      preview[index] = { ...nodes[index], position, dragging: true, measured: getInternalNode(id)?.measured };
    }
    return preview;
  }, [nodes, indices, positions, getInternalNode]);
}
