import { createContext, useContext, useLayoutEffect, useState, type MouseEvent } from 'react';
import { EdgeLabelRenderer, useStoreApi, type XYPosition } from '@xyflow/react';
import { useStore } from 'zustand';
import { createStore } from 'zustand/vanilla';
import { canvasTools } from '../i18n/zh-CN/canvas-tools';
import { zhCN } from '../i18n/zh-CN';
import type { Relation, TemporalStatus } from '../api/types';
import { relationTypeLabel } from '../inspector/relationDisplay';
import type { RelationFlowEdge } from './RelationEdge';
import type { RouteEdge } from './routing/routeScene';
import { useEdgeGeometry } from './useEdgeGeometry';

export type WorkbenchEdge = RelationFlowEdge;

type Interaction = {
  hovered: { id: string; point: XYPosition; source: string; target: string } | null;
  focusedId: string | null;
};
const EMPTY_INTERACTION: Interaction = { hovered: null, focusedId: null };
const idleInteraction = createStore(() => EMPTY_INTERACTION);
export const RelationInteractionContext = createContext(idleInteraction);

export function useRelationHover(id: string, kind: 'entity' | 'relation') {
  return useStore(useContext(RelationInteractionContext), ({ hovered }) => {
    if (!hovered) return false;
    return kind === 'relation' ? hovered.id === id : hovered.source === id || hovered.target === id;
  });
}

export function relationAccessibleLabel(relation: Relation, status: TemporalStatus) {
  return [
    relationTypeLabel(relation),
    relation.statement || relation.predicate,
    zhCN.verificationStates[relation.verification_state],
    status === 'expired' ? zhCN.relationFlags.historical : null,
    relation.has_open_conflict ? zhCN.review.kinds.conflict : null,
    relation.is_unsourced_hypothesis ? zhCN.relation.unsourcedHypothesis : null,
    relation.evidence_deleted && relation.evidence_count === 0 ? zhCN.relation.evidenceDeleted : null,
  ].filter(Boolean).join(' · ');
}

// Hover updates the pill, edge and endpoints without rebuilding descriptors or routes.
export function useRelationInteraction() {
  const flow = useStoreApi();
  const [interaction] = useState(() => {
    const store = createStore(() => EMPTY_INTERACTION);
    let leaveTimer: ReturnType<typeof setTimeout> | undefined;
    function holdHover() {
      clearTimeout(leaveTimer);
    }
    return {
      store,
      holdHover,
      enter(id: string, point: XYPosition) {
        holdHover();
        if (store.getState().hovered?.id === id) return;
        const edge = flow.getState().edgeLookup.get(id);
        if (edge) store.setState({ hovered: { id, point, source: edge.source, target: edge.target } });
      },
      leave(id: string) {
        if (store.getState().hovered?.id !== id) return;
        holdHover();
        // Give the pointer time to move from the SVG to the caption button.
        leaveTimer = setTimeout(() => store.setState({ hovered: null }), 180);
      },
      focus(id: string) {
        holdHover();
        store.setState({ hovered: null, focusedId: id });
      },
      blur(id: string) {
        if (store.getState().focusedId === id) store.setState({ focusedId: null });
      },
      clear() {
        holdHover();
        store.setState(EMPTY_INTERACTION, true);
      },
      prune(visible: ReadonlyMap<string, WorkbenchEdge>) {
        const { hovered, focusedId } = store.getState();
        if (hovered && !visible.has(hovered.id)) {
          holdHover();
          store.setState({ hovered: null });
        }
        const edge = hovered && visible.get(hovered.id);
        if (edge && (edge.source !== hovered.source || edge.target !== hovered.target)) {
          store.setState({ hovered: { ...hovered, source: edge.source, target: edge.target } });
        }
        if (focusedId && !visible.has(focusedId)) store.setState({ focusedId: null });
      },
    };
  });

  useLayoutEffect(() => () => interaction.clear(), [interaction]);
  return interaction;
}

type RelationInteraction = ReturnType<typeof useRelationInteraction>;

interface LabelProps {
  interaction: RelationInteraction;
  edges: ReadonlyMap<string, WorkbenchEdge>;
  groups?: ReadonlyMap<string, readonly RouteEdge[]>;
  selectedId: string | null;
  onActivate?: (event: MouseEvent, edge: WorkbenchEdge, memberIds: string[]) => void;
}

export function ContextualEdgeLabel({ interaction, edges, groups, selectedId, onActivate }: LabelProps) {
  const { hovered, focusedId } = useStore(interaction.store);
  const hoverEdge = hovered ? edges.get(hovered.id) : undefined;
  const edge = hoverEdge ??
    (focusedId ? edges.get(focusedId) : undefined) ??
    (selectedId ? edges.get(selectedId) : undefined);
  if (!edge || edge.data?.faded) return null;
  const members = groups?.get(edge.id)?.flatMap(({ id }) => edges.has(id) && !edges.get(id)?.data?.faded ? [id] : []) ?? [];
  return <RelationPill key={edge.id} edge={edge} point={hoverEdge ? hovered?.point : undefined}
    interaction={interaction} onActivate={onActivate} members={members} />;
}

function RelationPill({ edge, point, interaction, onActivate, members }: {
  edge: WorkbenchEdge;
  point?: XYPosition;
  interaction: RelationInteraction;
  onActivate: LabelProps['onActivate'];
  members: string[];
}) {
  const route = useEdgeGeometry(edge.id, edge.source, edge.target, edge.data?.lane ?? 0);
  if (!route || !edge.data) return null;

  const { relation } = edge.data;
  const label = relationTypeLabel(relation);
  const anchor = point ?? route.label;
  const grouped = members.length > 1;
  const captionProps = {
    'data-testid': `relation-edge-label-${edge.id}`,
    'data-verification-state': relation.verification_state,
    'data-evidence-deleted': (relation.evidence_deleted && relation.evidence_count === 0) || undefined,
    style: { left: anchor.x, top: anchor.y },
  };
  return (
    <EdgeLabelRenderer>
      {onActivate ? <button
        {...captionProps}
        type="button"
        tabIndex={grouped && edge.selected ? 0 : -1}
        aria-label={canvasTools.viewEvidence(grouped ? `${label} (${members.length})` : label)}
        className="vt-edge-label nodrag nopan"
        onMouseEnter={interaction.holdHover}
        onMouseLeave={() => interaction.leave(edge.id)}
        onMouseDown={(event) => event.preventDefault()}
        onClick={(event) => onActivate(event, edge, members)}
      >
        {label}
      </button> : <span {...captionProps} className="vt-edge-label">{label}</span>}
    </EdgeLabelRenderer>
  );
}
