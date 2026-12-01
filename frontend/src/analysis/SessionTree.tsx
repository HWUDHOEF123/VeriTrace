import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { ListTree } from 'lucide-react';
import type { AgentNodeSkeleton } from '../api/agent-types';
import { Button } from '../components/ui';
import { analysis as copy } from '../i18n/zh-CN/analysis';
import { sessionTree } from './session';

export function SessionTree({ nodes, path, selected, current, busy, hidePreviews, confirm }: {
  nodes: ReadonlyMap<string, AgentNodeSkeleton>;
  path: ReadonlySet<string>;
  selected?: string;
  current?: string;
  busy: boolean;
  hidePreviews: boolean;
  confirm: (node: AgentNodeSkeleton, question: string, confirmed: () => void) => (() => void) | undefined;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const pending = useRef<() => void>(undefined);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const [open, setOpen] = useState(false);
  const [focused, setFocused] = useState<string>();
  const rows = useMemo(() => sessionTree(nodes), [nodes]);
  const maxGuides = rows.reduce((max, row) => Math.max(max, row.guides.length), 1);
  const focusId = rows.some(row => row.node.id === focused) ? focused : rows[0]?.node.id;

  useLayoutEffect(() => {
    if (!open) return;
    const popover = layer.current;
    if (popover?.showPopover && !popover.matches(':popover-open')) {
      (popover.showPopover as (options: { source: HTMLElement | undefined }) => void)({ source: trigger.current ?? undefined });
    }
  }, [open]);
  useLayoutEffect(() => {
    if (!open || !focusId) return;
    const button = buttons.current.get(focusId);
    button?.focus();
    button?.scrollIntoView?.({ block: 'nearest' });
  }, [open, focusId]);
  useEffect(() => () => pending.current?.(), []);

  // Native close restores focus before the toggle event removes the rows.
  function cancelPending() {
    pending.current?.();
    pending.current = undefined;
  }

  function dismiss(restoreFocus: boolean) {
    if (layer.current?.hidePopover && layer.current.matches(':popover-open')) layer.current.hidePopover();
    cancelPending();
    setOpen(false);
    if (restoreFocus) trigger.current?.focus();
  }

  function onKey(event: KeyboardEvent<HTMLDivElement>) {
    const index = rows.findIndex(row => row.node.id === focusId);
    const row = rows[index];
    const after = rows[index + 1];
    let next: string | null | undefined;
    switch (event.key) {
      case 'Escape': dismiss(true); break;
      case 'Enter': if (focusId) buttons.current.get(focusId)?.click(); break;
      case 'ArrowDown': next = after?.node.id; break;
      case 'ArrowUp': next = rows[index - 1]?.node.id; break;
      case 'ArrowRight': next = after && after.parent === focusId ? after.node.id : undefined; break;
      case 'ArrowLeft': next = row?.parent; break;
      case 'Home': next = rows[0]?.node.id; break;
      case 'End': next = rows.at(-1)?.node.id; break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (next) setFocused(next);
  }

  return <>
    <Button ref={trigger} size="sm" aria-label={copy.sessionTree} aria-haspopup="tree" aria-controls={id} aria-expanded={open}
      popoverTarget={id} onClick={event => {
        event.preventDefault();
        if (open) {
          dismiss(true);
          return;
        }
        event.currentTarget.focus({ preventScroll: true });
        setFocused(selected ?? current);
        setOpen(true);
      }}><ListTree size={15} aria-hidden="true" />{copy.sessionTree}</Button>
    <div ref={layer} id={id} className="vt-ui-popover vt-analysis-tree-popover" popover="auto" hidden={!open}
      role="tree" aria-label={copy.sessionTree}
      onBeforeToggle={event => { if (event.newState === 'closed') cancelPending(); }}
      onToggle={event => { if (event.newState === 'closed') setOpen(false); }} onKeyDown={onKey}>
      {open && (rows.length ? <div className="vt-analysis-menu" role="none"
        style={{ '--vt-analysis-tree-depth': maxGuides } as CSSProperties}>
        {rows.map(({ node, guides, level, position, size, parent }, index) => {
          const isQuestion = node.kind === 'user';
          const question = (isQuestion ? node.question_text : nodes.get(parent ?? '')?.question_text) ?? '';
          const preview = isQuestion ? question : (!hidePreviews && node.answer_preview) || copy.viewAnswer;
          const status = isQuestion && (node.status === 'running' || node.status === 'canceled' || node.status === 'error')
            ? copy.treeStatus[node.status] : undefined;
          const onPath = path.has(node.id);
          return <div key={node.id} role="none" className="vt-analysis-tree-row">
            {guides.map((guide, i) => <span key={i} data-guide={guide} aria-hidden="true" />)}
            <Button ref={button => {
              if (button) buttons.current.set(node.id, button);
              else buttons.current.delete(node.id);
            }} variant="ghost" size="sm" role="treeitem" tabIndex={focusId === node.id ? 0 : -1}
              aria-label={isQuestion ? copy.treeQuestion(preview, status) : copy.treeAnswer(preview)}
              aria-description={onPath ? copy.onReadingPath : undefined}
              aria-level={level} aria-posinset={position} aria-setsize={size}
              aria-expanded={rows[index + 1]?.parent === node.id ? true : undefined}
              aria-selected={node.id === selected} aria-disabled={busy || undefined}
              data-on-path={onPath || undefined} onFocus={() => setFocused(node.id)} onClick={() => {
                setFocused(node.id);
                if (!busy) pending.current = confirm(node, question, () => dismiss(false));
              }}>
              <span className="vt-analysis-tree-role" data-kind={node.kind} aria-hidden="true">{copy.treeRole[isQuestion ? 'user' : 'assistant']}</span>
              <span className="vt-analysis-tree-preview">{preview}</span>
              {status && <small className="vt-analysis-muted">{status}</small>}
            </Button>
          </div>;
        })}
      </div> : <p>{copy.noQuestions}</p>)}
    </div>
  </>;
}
