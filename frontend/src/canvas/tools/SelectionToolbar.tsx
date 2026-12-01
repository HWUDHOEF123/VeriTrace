import { Focus, MessageSquareText, X } from 'lucide-react';
import { canvasTools as t } from '../../i18n/zh-CN/canvas-tools';
import { runCommand, type CanvasCommand } from '../commands/command';
import { selectionCommandLabels, type SelectionCommands } from '../commands/selection';

export function SelectionActions({ commands, onAction }: {
  commands: SelectionCommands;
  onAction?: () => void;
}) {
  const { qa } = commands;
  if (!qa) return null;
  return (
      <button type="button" title={qa.title}
        onClick={() => { onAction?.(); runCommand(qa); }}>
        <MessageSquareText aria-hidden="true" />{selectionCommandLabels.qa}
      </button>
  );
}

export function SelectionToolbar({ entities, relations, commands, focus, clear, compact }: {
  entities: number;
  relations: number;
  commands: SelectionCommands;
  focus: CanvasCommand;
  clear: CanvasCommand;
  compact: boolean;
}) {
  if (!entities && !relations) return null;
  const countLabel = entities && relations ? t.selectedMixed(entities, relations)
    : entities ? t.selectedEntities(entities)
      : t.selectedRelations(relations);

  return (
    <div data-testid="selection-toolbar" role="group" aria-label={t.selection}
      className="vt-selection-actions">
      <span className="vt-selection-count" title={countLabel}>{t.selectedCount(entities + relations)}</span>
      <button type="button" aria-label={t.focusSelection} title={t.focusSelection}
        disabled={focus.disabled} onClick={() => runCommand(focus)}><Focus aria-hidden="true" /></button>
      {!compact && <SelectionActions commands={commands} />}
      <button type="button" aria-label={t.clearSelection} title={t.clearSelectionHint}
        onClick={() => runCommand(clear)}><X aria-hidden="true" /></button>
    </div>
  );
}
