import type { Entity } from '../../api/types';
import { canvasTools as t } from '../../i18n/zh-CN/canvas-tools';
import { useWorkbenchStore } from '../../store/workbenchStore';
import type { CanvasCommand } from './command';
import { invalidSelection } from './selection';

export function pathCommand(caseId: string | null, entityIds: string[], entities: ReadonlyMap<string, Entity>): CanvasCommand {
  const [from, to] = entityIds;
  return {
    disabledReason: !caseId ? t.caseUnavailable
      : entityIds.length !== 2 ? t.pathHint : invalidSelection(entityIds, id => entities.has(id)),
    title: t.pathSelection,
    run: () => {
      const state = useWorkbenchStore.getState();
      const ids = state.selectedEntityIds;
      if (state.isPreview || !caseId || state.activeCaseId !== caseId || state.snapshot?.case.id !== caseId ||
          ids.length !== 2 || ids[0] !== from || ids[1] !== to ||
          invalidSelection(ids, id => Object.hasOwn(state.entityById, id))) return;
      state.startPath(from, to);
    },
  };
}
