import { useId } from 'react';
import { ChevronDown, Folder, Link2, Network, Plus } from 'lucide-react';
import { zhCN } from '../../i18n/zh-CN';
import { canvasTools as t } from '../../i18n/zh-CN/canvas-tools';
import { objectBrowser } from '../../i18n/zh-CN/object-browser';
import { runCommand, type CanvasCommand } from '../commands/command';
import { CanvasPopup, type CanvasPopupControl } from './CanvasPopup';

export interface CanvasAddCommands {
  source?: CanvasCommand;
  entity?: CanvasCommand;
  relation?: CanvasCommand;
}

export function CanvasAddMenu({ popup, source, entity, relation }: CanvasAddCommands & {
  popup: CanvasPopupControl;
}) {
  const id = useId();
  const open = popup.open === 'add';
  const items = [
    { label: objectBrowser.sources, Icon: Folder, command: source },
    { label: objectBrowser.entities, Icon: Network, command: entity },
    { label: zhCN.relation.label, Icon: Link2, command: relation },
  ];
  return (
    <div className="vt-popup-anchor">
      <button type="button" data-guide-target="add" className="vt-dock-add" aria-label={t.add} title={t.add}
        aria-expanded={open} aria-controls={open ? id : undefined}
        onClick={(event) => popup.toggle('add', event.currentTarget)}>
        <Plus aria-hidden="true" />
        <span className="vt-tool-label">{t.add}</span>
        <ChevronDown className="vt-tool-chevron" aria-hidden="true" />
      </button>
      {open && <CanvasPopup id={id} label={t.add} close={popup.close}>
        {items.map(({ label, Icon, command }) => command && (
          <button type="button" key={label} disabled={command.disabled}
            onClick={() => { popup.close(); runCommand(command); }}>
            <Icon aria-hidden="true" />{label}
          </button>
        ))}
      </CanvasPopup>}
    </div>
  );
}
