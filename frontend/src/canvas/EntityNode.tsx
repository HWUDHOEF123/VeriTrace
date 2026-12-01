import { memo, useEffect, useRef, useState, type CSSProperties } from 'react';
import { EyeOff } from 'lucide-react';
import { Handle, Position, useStore, type Node, type NodeProps } from '@xyflow/react';
import { getEntityDisplayName, type Entity, type EntityType } from '../api/types';
import { EntityTypeIcon, getEntityTypeColor } from '../components/EntityTypeIcon';
import { zhCN } from '../i18n/zh-CN';
import { inspector } from '../i18n/zh-CN/inspector';
import type { CanvasFocusState } from './canvasRender';
import { useRelationHover } from './labelPlacement';
import './entity-node.css';

export type CanvasLodLevel = 'full' | 'overview' | 'compact' | 'dot';

export interface EntityNodeData extends Record<string, unknown> {
  entity: Entity;
  faded?: boolean;
  focusState?: CanvasFocusState;
  relationCount: number;
  isDimmed: boolean;
  isPathHighlighted: boolean;
  isQaHighlighted: boolean;
  isRecentAdded: boolean;
  lodOverride?: CanvasLodLevel;
}

export type EntityFlowNode = Node<EntityNodeData, 'entity'>;

const handleStyle: CSSProperties = {
  left: '50%',
  top: '50%',
  width: 6,
  height: 6,
  opacity: 0,
  pointerEvents: 'none',
  transform: 'translate(-50%, -50%)',
};

export function EntityCardContent({ name, lod = 'full', type, relationCount }: {
  name: string;
  lod?: CanvasLodLevel;
  type?: EntityType;
  relationCount?: number;
}) {
  return (
    <>
      <span className="vt-entity-glyph-tile">
        {type && <EntityTypeIcon type={type} className="vt-entity-glyph" />}
      </span>
      {lod !== 'dot' && (
        <span className="vt-entity-card-text">
          <span className="vt-entity-name" data-routing-card-name={!type ? name : undefined}>{type && name}</span>
          {lod === 'full' && (
            <span className="vt-entity-meta">
              {type && `${zhCN.entityTypes[type]} · ${inspector.relationCount(relationCount ?? 0)}`}
            </span>
          )}
        </span>
      )}
    </>
  );
}

function DotNameOverlay({ name }: { name: string }) {
  const zoom = useStore((state) => state.transform[2]);
  return (
    <div
      aria-hidden="true"
      className="vt-entity-card vt-entity-name-overlay"
      style={{ transform: `scale(${1 / zoom}) translateX(6px)` }}
    >
      <span className="vt-entity-name">{name}</span>
    </div>
  );
}

function EntityNodeComponent({ data, selected }: NodeProps<EntityFlowNode>) {
  const lod = data.lodOverride;
  const root = useRef<HTMLDivElement>(null);
  const [hovered, setHovered] = useState(false);
  const [keyboardFocused, setKeyboardFocused] = useState(false);

  useEffect(() => {
    // React Flow owns the focus stop. The label only subscribes to zoom while open.
    const wrapper = root.current?.parentElement;
    if (!wrapper?.classList.contains('react-flow__node')) return;
    if (!lod && root.current) root.current.dataset.lod = wrapper.closest<HTMLElement>('.react-flow')?.dataset.lod ?? 'full';
    const syncFocus = () => setKeyboardFocused(wrapper.matches(':focus-visible'));
    const clearFocus = () => setKeyboardFocused(false);
    syncFocus();
    wrapper.addEventListener('focus', syncFocus);
    wrapper.addEventListener('blur', clearFocus);
    return () => {
      wrapper.removeEventListener('focus', syncFocus);
      wrapper.removeEventListener('blur', clearFocus);
    };
  }, [lod]);

  const { entity, focusState, relationCount, isDimmed, isPathHighlighted, isQaHighlighted, isRecentAdded } = data;
  const displayName = getEntityDisplayName(entity);
  const isRelationEndpoint = useRelationHover(entity.id, 'entity');

  return (
    <div
      ref={root}
      data-testid={`entity-node-${entity.id}`}
      data-entity-type={entity.type}
      title={data.faded ? undefined : displayName}
      data-lod={lod}
      data-lod-override={lod}
      data-selected={selected}
      data-analyst-hidden={entity.hidden || undefined}
      data-faded={data.faded || undefined}
      data-dimmed={isDimmed}
      data-focus={focusState}
      data-relation-endpoint={isRelationEndpoint || undefined}
      data-highlight={isPathHighlighted ? 'path' : isQaHighlighted ? 'qa' : undefined}
      data-recent={isRecentAdded}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      className="vt-entity-node"
      style={{ '--vt-entity-color': getEntityTypeColor(entity.type) } as CSSProperties}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} style={handleStyle} />
      <Handle type="source" position={Position.Right} isConnectable={false} style={handleStyle} />

      {!data.faded && (!lod || lod === 'dot') && (hovered || keyboardFocused || selected) && <DotNameOverlay name={displayName} />}

      <div data-node-footprint="" className="vt-entity-card">
        <EntityCardContent name={displayName} lod={lod} type={entity.type} relationCount={relationCount} />
        {entity.hidden && <EyeOff className="vt-hidden-entity-icon" size={14} aria-hidden="true" />}
      </div>
    </div>
  );
}

export const EntityNode = memo(EntityNodeComponent);
