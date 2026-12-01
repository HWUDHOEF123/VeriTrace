import type { AgentNodeStatus, AgentProposalStatus } from '../api/agent-types';
import { Badge, Button } from '../components/ui';
import { analysis as copy } from '../i18n/zh-CN/analysis';
import { writeUndoTarget, type SessionNode } from './session';

export type WriteNode = SessionNode<'action' | 'proposal'>;
export type WriteCommand = 'confirm' | 'dismiss' | 'undo';

export function writeLabel(node: WriteNode) {
  if (node.kind === 'proposal') return node.payload.preview.title;
  const { kind, result } = node.payload;
  if (typeof result.summary_zh === 'string' && result.summary_zh) return result.summary_zh;
  return kind === 'set_visibility' && Array.isArray(result.targets)
    ? copy.targetsChanged(result.targets.length) : copy.action[kind];
}

export function AgentWrite({ node, status, busy, command }: {
  node: WriteNode;
  status: AgentNodeStatus;
  busy: boolean;
  command: (node: WriteNode, action: WriteCommand) => void;
}) {
  const undo = status === 'applied' && writeUndoTarget(node) &&
    <> · <Button size="sm" variant="ghost" disabled={busy} onClick={() => command(node, 'undo')}>{copy.undo}</Button></>;
  if (node.kind === 'action') {
    return <div className="vt-analysis-action">
      <span>{status === 'undone' ? `${copy.statuses.undone} · ${writeLabel(node)}` : writeLabel(node)}</span>
      {undo}
      {status === 'applied' && <small>{copy.wholeCase}</small>}
    </div>;
  }
  const { preview } = node.payload;
  const label = copy.statuses[status as AgentProposalStatus] ?? copy.statuses.pending;
  const unchanged = preview.changes.length > 0 && preview.changes.every(({ before, after }) => before === after);
  return <section className="vt-analysis-proposal" data-status={status} aria-label={preview.title}>
    <header>
      <h2>{preview.title}</h2>
      {status !== 'applied' && <Badge variant={status === 'pending' ? 'warning' : 'neutral'}>{label}</Badge>}
    </header>
    {unchanged && <div><Badge variant="warning">{copy.unchangedProposal}</Badge></div>}
    <p>{preview.summary_zh}</p>
    <ul className="vt-analysis-changes">
      {preview.changes.map(({ label, before, after }, index) => <li key={index}>
        {before === after ? <p className="vt-analysis-change-kept">{copy.keptValue(label, before)}</p> : <>
          <h3>{label}</h3>
          <p className="vt-analysis-change-value vt-analysis-change-before">
            <span aria-hidden="true">−</span><span>{copy.before}</span><del>{before}</del>
          </p>
          <p className="vt-analysis-change-value vt-analysis-change-after">
            <span aria-hidden="true">+</span><span>{copy.after}</span><strong>{after}</strong>
          </p>
        </>}
      </li>)}
    </ul>
    {!!preview.warnings.length && <ul className="vt-analysis-flags">
      {preview.warnings.map((warning, index) => <li key={index}><Badge variant="warning">{warning}</Badge></li>)}
    </ul>}
    <div className="vt-analysis-actions">
      {status === 'pending' ? <>
        <Button size="sm" variant="primary" disabled={busy} onClick={() => command(node, 'confirm')}>{copy.confirm}</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => command(node, 'dismiss')}>{copy.dismiss}</Button>
      </> : status === 'applied' ? <span><Badge>{label}</Badge>{undo}</span> : null}
    </div>
    {status === 'applied' && <small>{copy.wholeCase}</small>}
  </section>;
}
