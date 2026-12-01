import type { LayoutPosition } from '../api/types';

export type Positions = Record<string, LayoutPosition>;

const samePosition = (a: LayoutPosition | undefined, b: LayoutPosition) =>
  a?.x === b.x && a.y === b.y;

export function projectPositions(positions: Positions, changes: Readonly<Positions>): Positions {
  let next = positions;
  for (const [id, point] of Object.entries(changes)) {
    if (!positions[id] || !Number.isFinite(point.x) || !Number.isFinite(point.y) ||
        samePosition(positions[id], point)) continue;
    if (next === positions) next = { ...positions };
    next[id] = point;
  }
  return next;
}
