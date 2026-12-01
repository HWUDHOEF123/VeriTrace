import { useLayoutEffect, useState } from 'react';
import { LEFT_DRAWER_BREAKPOINT, RIGHT_DOCK_BREAKPOINT } from '../store/persistence/preferences';
import { useWorkbenchStore } from '../store/workbenchStore';

export function useWorkbenchViewport() {
  const [isDrawer, setIsDrawer] = useState(() => window.innerWidth < LEFT_DRAWER_BREAKPOINT);
  useLayoutEffect(() => {
    let previous: number | undefined;
    const measure = () => {
      const width = window.innerWidth;
      const boundary = width < LEFT_DRAWER_BREAKPOINT ? 0 : width < RIGHT_DOCK_BREAKPOINT ? 1 : 2;
      if (previous === boundary) return;
      previous = boundary;
      useWorkbenchStore.getState().applyViewportPanelDefaults(width);
      setIsDrawer(boundary === 0);
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);
  return isDrawer;
}
