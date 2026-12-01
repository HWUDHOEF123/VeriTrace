import { useLayoutEffect, useRef } from 'react';
import { useReactFlow, type Viewport } from '@xyflow/react';
import type { Snapshot } from '../../api/types';
import type { selectVisibleGraph } from '../../store/selectors/visibleGraph';
import { useWorkbenchStore } from '../../store/workbenchStore';
import type { useCanvasCamera } from '../useCanvasCamera';

export function usePreviewCamera({
  inPreview, activeCaseId, snapshot, visibility, hasNodes, fit, captureCamera,
}: {
  inPreview: boolean;
  activeCaseId: string | null;
  snapshot: Snapshot | null;
  visibility: ReturnType<typeof selectVisibleGraph>;
  hasNodes: boolean;
  fit: ReturnType<typeof useCanvasCamera>['fit'];
  captureCamera: ReturnType<typeof useCanvasCamera>['capture'];
}) {
  const { getViewport, setViewport, viewportInitialized } = useReactFlow();
  const previous = useRef(inPreview);
  const working = useRef<Viewport | null>(null);
  const pendingFit = useRef<(() => boolean) | null>(null);

  useLayoutEffect(() => {
    if (previous.current === inPreview) return;
    previous.current = inPreview;
    pendingFit.current = null;
    if (inPreview) {
      working.current = getViewport();
      // An immediate transform interrupts any animation from the working view.
      void setViewport(working.current, { duration: 0 });
      if (snapshot?.entities.some(({ id }) => visibility?.entityVisible.get(id))) pendingFit.current = captureCamera();
    } else if (working.current) {
      void setViewport(working.current, { duration: 0 });
      working.current = null;
    }
  }, [inPreview, getViewport, setViewport, snapshot, visibility, captureCamera]);

  useLayoutEffect(() => {
    if (!inPreview || !viewportInitialized || !hasNodes || !pendingFit.current) return;
    const cameraIsCurrent = pendingFit.current;
    pendingFit.current = null;
    if (cameraIsCurrent()) void fit({ duration: 0, defer: true, isCurrent: () => {
      const state = useWorkbenchStore.getState();
      return state.isPreview && state.activeCaseId === activeCaseId;
    } });
  }, [inPreview, viewportInitialized, hasNodes, activeCaseId, fit]);
}
