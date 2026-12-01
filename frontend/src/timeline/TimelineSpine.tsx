import { memo, useLayoutEffect, type RefObject } from 'react';
import { useWorkbenchStore } from '../store/workbenchStore';
import { TimelineConsole } from './TimelineConsole';

export const TimelineSpine = memo(function TimelineSpine({
  stageRef, inPreview = false, expanded, onToggle, onCollapse,
}: {
  stageRef: RefObject<HTMLDivElement | null>;
  inPreview?: boolean;
  expanded: boolean;
  onToggle: () => void;
  onCollapse: () => void;
}) {
  const caseId = useWorkbenchStore(s => s.snapshot?.case.id);

  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!caseId || !stage) return;
    let wasShort = false;
    const checkHeight = () => {
      const short = stage.clientHeight > 0 && stage.clientHeight < 400;
      if (short && !wasShort) onCollapse();
      wasShort = short;
    };
    checkHeight();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(checkHeight);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [caseId, stageRef, onCollapse]);

  return caseId ? (
    <div className="vt-timeline-spine" data-guide-target="timeline">
      <TimelineConsole expanded={expanded} inPreview={inPreview} onToggle={onToggle} />
    </div>
  ) : null;
});
