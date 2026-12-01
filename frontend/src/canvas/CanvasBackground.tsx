import { Background, BackgroundVariant, useStore } from '@xyflow/react';
import { memo, useLayoutEffect, useState } from 'react';
import type { WorkbenchStyle } from '../api/types';

const defaults = { gap: 16, size: 0.8, variant: BackgroundVariant.Dots };

export const CanvasBackground = memo(function CanvasBackground({ workbenchStyle }: { workbenchStyle: WorkbenchStyle }) {
  const flow = useStore(state => state.domNode);
  const [grid, setGrid] = useState<typeof defaults | null>(defaults);
  useLayoutEffect(() => {
    if (!flow) return;
    const css = getComputedStyle(flow);
    const read = (token: string) => css.getPropertyValue(`--vt-canvas-grid${token}`).trim();
    const variant = read('');
    if (variant === 'none') {
      setGrid(null);
      return;
    }
    setGrid({
      gap: Number.parseFloat(read('-gap')) || defaults.gap,
      size: Number.parseFloat(read('-size')) || defaults.size,
      variant: Object.values(BackgroundVariant).find(value => value === variant) ?? defaults.variant,
    });
  }, [flow, workbenchStyle]);
  return grid ? <Background {...grid} color="var(--vt-canvas-grid-color)" />
    : <div aria-hidden="true" className="react-flow__background absolute inset-0"
        style={{ backgroundImage: 'var(--vt-canvas-grid-texture)', backgroundSize: 'var(--vt-canvas-grid-gap) var(--vt-canvas-grid-gap)' }} />;
});
