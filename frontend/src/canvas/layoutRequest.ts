import { computeChronologicalLayout, computeCompactLayout, computeFocusLayout, computeInitialLayout, computeTypeLayout,
  type CardSizes, type LayoutEntity, type LayoutLink, type Position } from '../engine/layout';
import type { Positions } from './arrangement';

export type LayoutKind = 'grouped' | 'focus' | 'layered' | 'types' | 'chronological' | 'compact';
export type LayoutMode = { kind: Exclude<LayoutKind, 'focus' | 'compact'> } |
  { kind: 'focus'; anchorId: string; anchor: Position } | { kind: 'compact'; positions: Positions };
export type LayoutGraph = { entities: readonly LayoutEntity[]; relations: readonly LayoutLink[] };
export type LayoutRequest = LayoutGraph & { mode: LayoutMode; sizes?: CardSizes };
export type LayoutReply = { positions: Positions } | { failed: true };

export function computeLayout({ mode, entities, relations, sizes }: LayoutRequest): Positions {
  switch (mode.kind) {
    case 'grouped': return computeInitialLayout(entities, relations, 42, sizes);
    case 'focus': return computeFocusLayout(entities, relations, mode.anchorId, mode.anchor, sizes);
    case 'types': return computeTypeLayout(entities, sizes);
    case 'chronological': return computeChronologicalLayout(entities, relations, sizes);
    case 'compact': return computeCompactLayout(entities, mode.positions, sizes);
    case 'layered': throw new Error('Layered layout requires the layout worker');
  }
}
