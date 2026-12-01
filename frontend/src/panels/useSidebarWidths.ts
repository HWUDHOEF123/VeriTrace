import { useLayoutEffect, useRef, useState } from 'react';
import { useWorkbenchStore, type SidebarWidths } from '../store/workbenchStore';

type Side = 'left' | 'right';
type Widths = Record<Side, number>;

export interface SidebarSizing {
  width: number;
  min: number;
  max: number;
  resize: (width: number) => void;
}

interface SidebarAdjustment {
  preferred: SidebarWidths;
  analysisWidth?: number;
  frame: string;
  widths: Widths;
}

const LEFT_RAIL_WIDTH = 36;
export const RIGHT_RAIL_WIDTH = 40;
const opposite = { left: 'right', right: 'left' } as const;

export function useSidebarWidths(leftOpen: boolean, rightOpen: boolean, leftDrawer: boolean) {
  const containerRef = useRef<HTMLElement>(null);
  const [containerWidth, setContainerWidth] = useState(0);
  const [adjustment, setAdjustment] = useState<SidebarAdjustment>();
  const preferred = useWorkbenchStore(state => state.sidebarWidths);
  const analysisOpen = useWorkbenchStore(state => state.analysisPanelOpen);
  const [analysisWidth, setAnalysisWidth] = useState<number>();
  const setSidebarWidths = useWorkbenchStore(state => state.setSidebarWidths);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const measure = () => setContainerWidth(container.clientWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  const open = { left: leftOpen, right: rightOpen };
  const frame = `${containerWidth}:${leftOpen}:${rightOpen}:${leftDrawer}:${analysisOpen}`;
  const budget = Math.max(0, containerWidth - Math.min(440, Math.ceil(containerWidth * 0.45)) - RIGHT_RAIL_WIDTH);
  const responsiveMin = Math.floor(containerWidth * 0.2);
  const min = {
    left: leftOpen ? Math.min(200, responsiveMin, leftDrawer ? containerWidth : budget) : LEFT_RAIL_WIDTH,
    right: 0,
  };
  const analysisMax = Math.floor(containerWidth * 0.5);
  if (rightOpen) min.right = analysisOpen
    ? Math.min(320, analysisMax, Math.max(0, budget - (leftDrawer ? 0 : min.left)))
    : Math.min(220, responsiveMin, Math.max(0, budget - (leftDrawer ? 0 : LEFT_RAIL_WIDTH)));
  const defaults = {
    left: Math.min(290, Math.round(containerWidth * 0.24)),
    right: analysisOpen ? 420 : Math.min(360, Math.round(containerWidth * 0.26)),
  };
  const drawerMax = Math.floor(containerWidth * 0.8);

  function resolveWidths(): Widths {
    if (adjustment?.frame === frame && adjustment.preferred.left === preferred.left &&
        adjustment.preferred.right === preferred.right && adjustment.analysisWidth === analysisWidth) return adjustment.widths;
    const left = leftOpen ? Math.max(min.left, preferred.left ?? defaults.left) : LEFT_RAIL_WIDTH;
    const right = !rightOpen ? 0 : analysisOpen
      ? Math.max(min.right, Math.min(analysisWidth ?? defaults.right, analysisMax))
      : Math.max(min.right, preferred.right ?? defaults.right);
    if (leftDrawer) return { left: Math.min(left, drawerMax), right: Math.min(right, budget) };
    if (left + right <= budget) return { left, right };

    const extra = Math.max(0, budget - min.left - min.right);
    const requestedExtra = left - min.left + right - min.right;
    if (requestedExtra === 0) return min;
    const leftExtra = Math.round(extra * (left - min.left) / requestedExtra);
    return { left: min.left + leftExtra, right: min.right + extra - leftExtra };
  }

  const widths = resolveWidths();
  function sizing(side: Side): SidebarSizing | undefined {
    if (!open[side] || !containerWidth) return;
    const limit = analysisOpen && side === 'right' ? Math.min(analysisMax, budget - (leftDrawer ? 0 : min.left))
      : leftDrawer ? (side === 'left' ? drawerMax : budget) : budget - widths[opposite[side]];
    const max = Math.max(min[side], limit);
    return {
      width: widths[side],
      min: min[side],
      max,
      resize: value => {
        const width = Math.max(min[side], Math.min(max, Math.round(value)));
        if (width === widths[side]) return;
        // A resize moves just one separator even when the viewport clamps both preferences.
        if (analysisOpen && side === 'right') {
          const left = leftDrawer ? widths.left : Math.min(widths.left, budget - width);
          setAdjustment({ frame, preferred, analysisWidth: width, widths: { left, right: width } });
          setAnalysisWidth(width);
        } else {
          setAdjustment({ frame, preferred: { ...preferred, [side]: width }, analysisWidth, widths: { ...widths, [side]: width } });
          setSidebarWidths({ [side]: width });
        }
      },
    };
  }

  return { containerRef, leftSizing: sizing('left'), rightSizing: sizing('right') };
}
