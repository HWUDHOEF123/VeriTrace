import { zhCN } from '../../i18n/zh-CN';
import { canvasTools as t } from '../../i18n/zh-CN/canvas-tools';
import { useWorkbenchStore } from '../../store/workbenchStore';
import type { CanvasCommand } from './command';

export type SelectionCommandId = 'qa';
export type SelectionCommands = Partial<Record<SelectionCommandId, CanvasCommand>>;
export function invalidSelection(ids: readonly string[], hasId: (id: string) => boolean) {
  if (ids.some(id => !id) || new Set(ids).size !== ids.length) return t.selectionInvalid;
  if (ids.some(id => !hasId(id))) return t.selectionMissing;
}

export function selectionCommands({
  objectIds, qaAllowed,
}: {
  objectIds: string[];
  qaAllowed: boolean;
}): SelectionCommands {
  const commands: SelectionCommands = {};
  if (qaAllowed && objectIds.length > 0) {
    commands.qa = {
      run: () => useWorkbenchStore.getState().openAnalysis(objectIds),
      title: t.qaSelection,
    };
  }
  return commands;
}

export const selectionCommandLabels: Record<SelectionCommandId, string> = {
  qa: zhCN.actions.askQuestion,
};
