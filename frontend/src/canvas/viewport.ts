import type { Rect, Viewport } from '@xyflow/react';
import type { WorkbenchEdge } from './labelPlacement';

export const MIN_ZOOM = 0.15;
export const MAX_ZOOM = 2.5;
export const FIRST_VIEW_ZOOM = 0.6;

export function visibleNeighbors(ids: Iterable<string>, edges: Iterable<WorkbenchEdge>) {
  const neighbors = new Map(Array.from(ids, id => [id, new Set<string>()]));
  for (const edge of edges) {
    if (edge.hidden || edge.data?.faded || edge.source === edge.target) continue;
    const from = neighbors.get(edge.source);
    const to = neighbors.get(edge.target);
    if (!from || !to) continue;
    from.add(edge.target);
    to.add(edge.source);
  }
  return neighbors;
}

export function byVisibleDegree(neighbors: ReadonlyMap<string, ReadonlySet<string>>) {
  return (a: string, b: string) =>
    neighbors.get(b)!.size - neighbors.get(a)!.size || (a < b ? -1 : a > b ? 1 : 0);
}
export const motionDuration = (ms: number) =>
  window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 0 : ms;

interface Box { left: number; top: number; right: number; bottom: number }

/** F2/F3: fit inside the current frame around floating controls. */
export function canvasFitViewport(
  canvas: HTMLElement, frame: DOMRectReadOnly, bounds: Rect, minZoom: number, maxZoom: number,
): Viewport | null {
  if (frame.width <= 0 || frame.height <= 0 ||
      ![frame.width, frame.height, bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)) return null;
  const gap = 8;
  const insetX = frame.width > gap * 2 ? gap : 0;
  const insetY = frame.height > gap * 2 ? gap : 0;
  const frameArea = {
    left: insetX, top: insetY, right: frame.width - insetX, bottom: frame.height - insetY,
  };
  let free: Box[] = [frameArea];
  for (const control of canvas.querySelectorAll(
    '.vt-canvas-tools, .vt-canvas-popup, .vt-canvas-head > div > *, .react-flow__minimap',
  )) {
    const box = control.getBoundingClientRect();
    if (!box.width || !box.height) continue;
    const left = box.left - frame.left - gap;
    const right = box.right - frame.left + gap;
    const top = box.top - frame.top - gap;
    const bottom = box.bottom - frame.top + gap;
    free = free.flatMap((area) => {
      if (right <= area.left || left >= area.right || bottom <= area.top || top >= area.bottom) return [area];
      return [
        { ...area, right: left }, { ...area, left: right },
        { ...area, bottom: top }, { ...area, top: bottom },
      ].filter((box) => box.right > box.left && box.bottom > box.top);
    });
  }
  const width = Math.max(1, bounds.width);
  const height = Math.max(1, bounds.height);
  const fitZoom = (a: Box) => Math.min((a.right - a.left) / width, (a.bottom - a.top) / height);
  const visibleArea = (a: Box) =>
    Math.min(a.right - a.left, width * minZoom) * Math.min(a.bottom - a.top, height * minZoom);
  const centerDistance = (a: Box) =>
    Math.hypot((a.left + a.right - frame.width) / 2, (a.top + a.bottom - frame.height) / 2);
  const best = free.sort((a, b) => {
    const aZoom = fitZoom(a);
    const bZoom = fitZoom(b);
    if (Math.max(aZoom, bZoom) >= minZoom) {
      return Math.min(bZoom, maxZoom) - Math.min(aZoom, maxZoom) || centerDistance(a) - centerDistance(b);
    }
    // When the minimum zoom clips the bounds, keep as much of them visible as possible.
    return visibleArea(b) - visibleArea(a) || centerDistance(a) - centerDistance(b);
  })[0] ?? frameArea;
  const zoom = Math.max(minZoom, Math.min(maxZoom, fitZoom(best)));
  return {
    x: (best.left + best.right) / 2 - (bounds.x + bounds.width / 2) * zoom,
    y: (best.top + best.bottom) / 2 - (bounds.y + bounds.height / 2) * zoom,
    zoom,
  };
}
