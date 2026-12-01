import { useStore } from '@xyflow/react';
import { ChevronDown, Ellipsis, Eye, EyeOff, GitMerge, Hand, LayoutGrid, Maximize2, Minus, MousePointer2, Plus, Route, Swords, Trash2, Undo2 } from 'lucide-react';
import { memo, useCallback, useId, useLayoutEffect, useRef, useState } from 'react';
import type { Relation } from '../../api/types';
import { zhCN } from '../../i18n/zh-CN';
import { canvasTools as t } from '../../i18n/zh-CN/canvas-tools';
import { CanvasAddMenu, type CanvasAddCommands } from './CanvasAddMenu';
import { CanvasPopup, type CanvasPopupControl } from './CanvasPopup';
import { CanvasFilterMenu } from './CanvasFilterMenu';
import { LayoutPreview } from './LayoutPreview';
import { SelectionActions, SelectionToolbar } from './SelectionToolbar';
import { runCommand, type CanvasCommand } from '../commands/command';
import type { CanvasObjectCommands } from '../commands/objects';
import type { SelectionCommands } from '../commands/selection';
import type { CanvasMode } from '../CanvasStage';

export interface CanvasToolbarProps {
  popup: CanvasPopupControl;
  mode: CanvasMode;
  pan: CanvasCommand;
  select: CanvasCommand;
  fit: CanvasCommand;
  zoomIn: CanvasCommand;
  zoomOut: CanvasCommand;
  add?: CanvasAddCommands;
  objects?: CanvasObjectCommands;
  path: CanvasCommand;
  filterRelations: readonly Relation[] | null;
  layout?: {
    disabled: boolean;
    calculation: 'idle' | 'working' | 'failed';
    grouped: CanvasCommand;
    focus: CanvasCommand;
    layered: CanvasCommand;
    types: CanvasCommand;
    chronological: CanvasCommand;
    compact: CanvasCommand;
    undo?: CanvasCommand;
    retry?: CanvasCommand;
    status: 'idle' | 'saving' | 'failed' | 'conflict';
  };
  selection: {
    entities: number;
    relations: number;
    commands: SelectionCommands;
    focus: CanvasCommand;
    clear: CanvasCommand;
  };
}

export const CanvasToolbar = memo(function CanvasToolbar({ popup, mode, pan, select, fit, zoomIn, zoomOut, add, objects, path, filterRelations, layout, selection }: CanvasToolbarProps) {
  const percent = useStore((state) => Math.round(state.transform[2] * 100));
  const dock = useRef<HTMLDivElement>(null);
  const tools = useRef<HTMLDivElement>(null);
  const layoutTrigger = useRef<HTMLButtonElement>(null);
  const [compact, setCompact] = useState(false);
  const layoutId = useId();
  const moreId = useId();
  const tooltipId = useId();
  const layoutDisabled = layout?.disabled && !layout.undo;
  const layoutOpen = popup.open === 'layout' && layout && !layoutDisabled;
  const qa = selection.commands.qa;
  const showMore = Boolean(layout?.retry || (compact && qa));
  const moreOpen = showMore && popup.open === 'more';
  const selectedCount = selection.entities + selection.relations;
  const hasSelection = selectedCount > 0;
  const layoutStatus = layout?.calculation === 'working' ? t.layoutWorking
    : layout?.calculation === 'failed' ? t.calculationFailed
    : layout?.status === 'saving' ? t.layoutSaving
    : layout?.status === 'failed' ? t.layoutFailed : layout?.status === 'conflict' ? t.layoutConflict : null;
  const status = layoutStatus ?? objects?.status ?? null;

  const fitActionLabels = useCallback(() => {
    const toolbar = tools.current;
    const frame = toolbar?.closest('.vt-canvas-overlays');
    if (!toolbar || !frame) return;
    const available = frame.getBoundingClientRect().width;
    if (available <= 0) return;

    // Always measure the full row so the labels can return when space opens up.
    toolbar.setAttribute('data-measuring-labels', '');
    const fullWidth = toolbar.getBoundingClientRect().width;
    toolbar.removeAttribute('data-measuring-labels');
    toolbar.toggleAttribute('data-icon-only', fullWidth > available);
  }, []);

  useLayoutEffect(() => {
    const toolbar = tools.current;
    const canvas = toolbar?.closest('.vt-canvas');
    if (!toolbar || !canvas) return;
    const updateCompact = () => {
      const { width } = canvas.getBoundingClientRect();
      if (width > 0) setCompact(width <= 780);
    };
    updateCompact();
    let frame = 0;
    const observer = new ResizeObserver(() => {
      updateCompact();
      cancelAnimationFrame(frame);
      // Changing the labels can also resize the observed toolbar.
      frame = requestAnimationFrame(fitActionLabels);
    });
    observer.observe(canvas);
    observer.observe(toolbar);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [fitActionLabels]);

  useLayoutEffect(fitActionLabels, [fitActionLabels, compact, selectedCount, showMore,
    Boolean(add), Boolean(objects), objects?.visibility.restoring, Boolean(layout), Boolean(qa), qa?.disabled]);

  useLayoutEffect(() => {
    if (popup.open === 'more' && !showMore) {
      popup.close(false);
      dock.current?.querySelector<HTMLButtonElement>('.vt-mode-group button[aria-pressed="true"]')?.focus();
    }
    if (popup.open === 'layout' && !layoutOpen) popup.close(false);
    if (popup.open === 'add' && !add) popup.close(false);
    if (popup.open === 'filter' && !filterRelations) popup.close(false);
  }, [popup.open, popup.close, showMore, layoutOpen, add, filterRelations]);

  const runSecondaryLayout = (command: CanvasCommand | undefined) => {
    popup.close(false);
    if (layoutTrigger.current && !layoutTrigger.current.disabled) layoutTrigger.current.focus();
    else dock.current?.querySelector<HTMLButtonElement>('.vt-mode-group button[aria-pressed="true"]')?.focus();
    runCommand(command);
  };
  const undo = layout?.undo && (
    <button type="button" className="vt-layout-undo"
      onClick={() => runSecondaryLayout(layout.undo)}>
      <Undo2 aria-hidden="true" />{t.undo}
    </button>
  );
  const retry = layout?.retry && (
    <button type="button" onClick={() => runSecondaryLayout(layout.retry)}>
      {t.retryLayout}
    </button>
  );
  return (
    <div className="vt-canvas-dock" ref={dock}>
      <div className="vt-canvas-tools" ref={tools} data-testid="canvas-controls" data-canvas-mode={mode}
        data-compact={compact} role="group" aria-label={t.toolbar}>
        <div role="group" data-testid="canvas-mode-toggle" data-guide-target="canvas" className="vt-tool-group vt-mode-group">
          <button type="button" aria-pressed={mode === 'select'} title={t.select} aria-label={t.select}
            aria-keyshortcuts="V" onClick={() => runCommand(select)}><MousePointer2 aria-hidden="true" /></button>
          <button type="button" aria-pressed={mode === 'pan'} title={t.pan} aria-label={t.pan}
            aria-keyshortcuts="H" onClick={() => runCommand(pan)}><Hand aria-hidden="true" /></button>
        </div>
        <div className="vt-tool-group">
          {add && <CanvasAddMenu popup={popup} {...add} />}
          {[
            objects && { id: 'visibility', label: objects.visibility.restoring ? t.restore : t.hide,
              text: objects.visibility.restoring ? t.restoreShort : t.hide, command: objects.visibility,
              Icon: objects.visibility.restoring ? Eye : EyeOff },
            objects && { id: 'merge', label: t.merge, text: t.merge, command: objects.merge, Icon: GitMerge },
            { id: 'path', label: t.path, text: t.path, command: path, Icon: Route, shortcut: 'P' },
            objects && { id: 'conflict', label: t.conflict, text: t.conflict, command: objects.conflict, Icon: Swords },
            objects && { id: 'delete', label: t.delete, text: t.delete, command: objects.remove, Icon: Trash2, danger: true },
          ].map(action => {
            if (!action) return null;
            const { id, label, text, command, Icon, danger, shortcut } = action;
            const disabled = Boolean(command.disabled || command.disabledReason);
            const descriptionId = command.disabledReason ? `${tooltipId}-${id}` : undefined;
            return <span className="vt-tool-action" key={id}>
              <button type="button" aria-label={label} title={disabled ? undefined : command.title}
                aria-disabled={disabled || undefined} aria-describedby={descriptionId} aria-keyshortcuts={shortcut}
                className={danger ? 'vt-dock-action vt-tool-danger' : 'vt-dock-action'} onClick={() => runCommand(command)}>
                <Icon aria-hidden="true" />
                <span className="vt-tool-label">{text}</span>
              </button>
              {descriptionId && <span className="vt-tool-tooltip" role="tooltip" id={descriptionId}>{command.disabledReason}</span>}
            </span>;
          })}
        </div>
        <div className="vt-tool-group">
          <CanvasFilterMenu popup={popup} relations={filterRelations} />
          {layout && <div className="vt-popup-anchor">
            <button ref={layoutTrigger} type="button" disabled={layoutDisabled} aria-expanded={Boolean(layoutOpen)}
              aria-controls={layoutOpen ? layoutId : undefined} title={t.layout} className="vt-dock-action"
              aria-label={t.layout} onClick={(event) => popup.toggle('layout', event.currentTarget)}>
              <LayoutGrid aria-hidden="true" />
              <span className="vt-tool-label">{t.layout}</span>
              <ChevronDown className="vt-tool-chevron" aria-hidden="true" />
            </button>
            {layoutOpen && <CanvasPopup id={layoutId} label={t.layoutModes} className="vt-layout-picker" close={popup.close}>
              {(['grouped', 'focus', 'layered', 'types', 'chronological', 'compact'] as const).map(kind => (
                <button type="button" key={kind} disabled={layout.disabled || layout[kind].disabled} title={layout[kind].title}
                  onClick={() => { popup.close(); runCommand(layout[kind]); }}>
                  <LayoutPreview kind={kind} />
                  <span>{t[kind]}</span>
                </button>
              ))}
              {undo}
            </CanvasPopup>}
          </div>}
          <button type="button" title={t.zoomOut} aria-label={t.zoomOut}
            onClick={() => runCommand(zoomOut)}><Minus aria-hidden="true" /></button>
          <span className="vt-zoom-value">{percent}%</span>
          <button type="button" title={t.zoomIn} aria-label={t.zoomIn}
            onClick={() => runCommand(zoomIn)}><Plus aria-hidden="true" /></button>
          <button type="button" title={zhCN.actions.fitView} aria-label={zhCN.actions.fitView}
            disabled={fit.disabled} onClick={() => runCommand(fit)}><Maximize2 aria-hidden="true" /></button>
        </div>
        {(hasSelection || showMore) && <div className="vt-tool-group">
          <SelectionToolbar {...selection} compact={compact} />
          {showMore && <div className="vt-popup-anchor">
            <button type="button" aria-label={t.more} title={t.more} aria-expanded={Boolean(moreOpen)}
              aria-controls={moreOpen ? moreId : undefined} onClick={(event) => popup.toggle('more', event.currentTarget)}>
              <Ellipsis aria-hidden="true" />
            </button>
            {moreOpen && <CanvasPopup id={moreId} label={t.more} className="vt-canvas-more" close={popup.close}>
              {compact && <SelectionActions commands={selection.commands} onAction={popup.close} />}
              {retry}
            </CanvasPopup>}
          </div>}
        </div>}
      </div>
      {status && <div className="vt-layout-status" role="status">{status}</div>}
    </div>
  );
});
