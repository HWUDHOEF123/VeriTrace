import { EyeOff } from 'lucide-react';
import { memo } from 'react';
import type { Edge, EdgeProps } from '@xyflow/react';
import type { Relation, TemporalStatus, VerificationState } from '../api/types';
import { relationColor } from '../engine/relationColors';
import { zhCN } from '../i18n/zh-CN';
import type { CanvasFocusState } from './canvasRender';
import { useRelationHover } from './labelPlacement';
import { useEdgeGeometry } from './useEdgeGeometry';

export interface RelationEdgeData extends Record<string, unknown> {
  relation: Relation;
  temporalStatus: Exclude<TemporalStatus, 'future'>;
  hidden: boolean;
  faded?: boolean;
  lane: number;
  focusState?: CanvasFocusState;
  isDimmed: boolean;
  isPathHighlighted: boolean;
  isQaHighlighted: boolean;
  pulseConflict: boolean;
  isRecentAdded: boolean;
}

export type RelationFlowEdge = Edge<RelationEdgeData, 'relation'>;

const STROKES: Record<VerificationState, { width: number; dash?: string }> = {
  unverified: { width: 1.25 },
  verified: { width: 2 },
  refuted: { width: 1, dash: '1 3' },
};

export const RelationEdge = memo(function RelationEdge({
  id, source, target, sourceX, sourceY, targetX, targetY, selected, data,
}: EdgeProps<RelationFlowEdge>) {
  const hovered = useRelationHover(id, 'relation');
  const geometry = useEdgeGeometry(id, source, target, data?.lane ?? 0, sourceX, sourceY, targetX, targetY);
  if (!data || !geometry) return null;

  const {
    relation, temporalStatus, hidden, focusState, isDimmed, isPathHighlighted, isQaHighlighted,
    isRecentAdded, pulseConflict,
  } = data;
  const { path, arrowPoints, label } = geometry;
  const stroke = STROKES[relation.verification_state];
  const width = stroke.width + (hovered ? 1.5 : 0);
  const strokeDasharray = relation.verification_state === 'unverified' && relation.is_unsourced_hypothesis ? '5 4' : stroke.dash;
  const color = relationColor(relation.relation_type);
  // Scale around the routed tip without extending the arrow past a short final segment.
  const arrowScale = Math.min(1, 0.5 + width / 4);
  const [tipX, tipY] = arrowPoints.split(' ', 1)[0].split(',').map(Number);
  const arrowTransform = arrowScale < 1
    ? `translate(${tipX} ${tipY}) scale(${arrowScale}) translate(${-tipX} ${-tipY})` : undefined;
  const opacity = hovered ? 1 : isDimmed ? 0.15 : focusState === 'muted' ? 0.25 : 1;
  const highlightColor = isPathHighlighted ? 'var(--vt-path-highlight)'
    : isQaHighlighted ? 'var(--vt-qa-highlight)' : selected ? 'var(--vt-fg-link)' : null;

  return (
    <g data-testid={`relation-edge-${id}`} data-routing={geometry.routed ? 'avoid' : 'local'}
      data-verification-state={relation.verification_state} data-temporal-status={temporalStatus}
      data-faded={data.faded || undefined} data-analyst-hidden={hidden || undefined} data-focus={focusState} data-hovered={hovered || undefined} opacity={opacity}>
      <path d={path} fill="none" stroke="transparent" strokeWidth={18} className="react-flow__edge-interaction" />
      <g className={isRecentAdded ? 'vt-fade-in' : undefined} pointerEvents="none" aria-hidden="true">
        {highlightColor && (
          <path data-testid={`relation-edge-highlight-${id}`} d={path} fill="none" stroke={highlightColor}
            strokeWidth={width + 2.25} strokeOpacity={0.32} strokeLinecap="round" vectorEffect="non-scaling-stroke" />
        )}
        {relation.has_open_conflict && (
          <path d={path} fill="none" stroke="var(--vt-danger-fg)" strokeWidth={width + 4} strokeOpacity={0.76}
            strokeDasharray="7 9" className="vt-relation-conflict"
            data-pulse={pulseConflict || selected || hovered || undefined} vectorEffect="non-scaling-stroke" />
        )}
        <g opacity={!data.faded && temporalStatus === 'expired' ? 0.35 : 1}>
          <path id={id} d={path} fill="none" stroke={color} strokeWidth={width} strokeDasharray={strokeDasharray}
            strokeLinecap="round" vectorEffect="non-scaling-stroke" />
          <polygon points={arrowPoints} fill={color} transform={arrowTransform} />
        </g>
        {hidden && <EyeOff x={label.x - 7} y={label.y - 17} size={14} color={color} />}
        {relation.evidence_deleted && relation.evidence_count === 0 && (
          <circle cx={label.x} cy={label.y + 15} r={2.5} fill="var(--vt-fg-secondary)"
            stroke="var(--vt-bg-raised)" pointerEvents={data.faded ? undefined : 'visiblePainted'}>
            <title>{zhCN.relation.evidenceDeleted}</title>
          </circle>
        )}
      </g>
    </g>
  );
});
