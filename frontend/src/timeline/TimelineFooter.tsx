import { useState } from 'react';
import { Button, Dialog } from '../components/ui';
import { formatCaseTime } from '../engine/time/format';
import { zhCN } from '../i18n/zh-CN';
import { objectBrowser } from '../i18n/zh-CN/object-browser';
import { timelineLegend } from '../i18n/zh-CN/timeline';
import { useWorkbenchStore } from '../store/workbenchStore';
import type { TimelineModel } from './useTimelineModel';

const t = zhCN.timeline;
const legend = [
  ['t1', 'T1'],
  ['conflict', t.conflict],
  ['timeline_proposal', zhCN.review.kinds.timeline_proposal],
  ['peak', timelineLegend.peak],
] as const;

export function TimelineFooter({ model, inPreview, onLocate }: {
  model: Pick<TimelineModel, 'caseTimezone' | 'counts' | 'moment' | 'offscreen'>;
  inPreview: boolean;
  onLocate: () => void;
}) {
  const { caseTimezone, counts, moment, offscreen } = model;
  const [listOpen, setListOpen] = useState(false);
  const primaryRelationId = moment?.primaryRelationId;
  const MomentSummary = inPreview ? 'span' : 'button';
  const from = moment && formatCaseTime(moment.firstTs, caseTimezone);
  const to = moment && formatCaseTime(moment.lastTs, caseTimezone);
  const windowLabel = from ? t.momentWindow(to === from ? from : `${from} — ${to}`) : undefined;
  const openRelation = (id: string) => {
    const state = useWorkbenchStore.getState();
    if (!state.isPreview) state.navigateInspector({ kind: 'relation', id });
  };

  return (
    <div className="vt-timeline-footer">
      <span data-testid="timeline-counts" className="vt-timeline-counts vt-timeline-ellipsis">
        {objectBrowser.entities} {counts.visibleEntities}/{counts.totalEntities} · {zhCN.relation.label}{' '}
        {counts.visibleRelations}/{counts.totalRelations}
      </span>
      {offscreen ? (
        <button type="button" className="vt-timeline-locate vt-timeline-ellipsis" title={t.locateCursor}
          onClick={onLocate}>
          {t.locateCursor}
        </button>
      ) : moment && primaryRelationId ? (
        <MomentSummary type={inPreview ? undefined : 'button'} className="vt-timeline-moment" data-testid="timeline-moment"
          title={[windowLabel, moment.headline].filter(Boolean).join(' · ')}
          aria-haspopup={!inPreview && moment.relations.length > 1 ? 'dialog' : undefined}
          onClick={inPreview ? undefined : () => moment.relations.length > 1
            ? setListOpen(true) : openRelation(primaryRelationId)}>
          <span className="vt-timeline-ellipsis">{windowLabel}</span>
          {moment.addedCount > 0 && <span>{t.added(moment.addedCount)}</span>}
          {moment.expiredCount > 0 && <span>{t.expired(moment.expiredCount)}</span>}
          {moment.conflictCount > 0 && <span className="vt-timeline-moment-conflict">{t.conflicts(moment.conflictCount)}</span>}
          <span className="vt-timeline-ellipsis">{moment.headline}</span>
        </MomentSummary>
      ) : (
        <span className="vt-timeline-legend">
          {legend.map(([kind, label]) => <span key={kind} title={label}>
            <i className={`vt-timeline-${kind}`} aria-hidden />
            <span className="vt-timeline-legend-label">{label}</span>
          </span>)}
        </span>
      )}
      <Dialog title={t.momentRelations} className="vt-timeline-moment-dialog"
        open={listOpen && !inPreview && !offscreen && Boolean(moment)}
        onClose={() => setListOpen(false)}>
        {listOpen && <>
          <p className="vt-timeline-moment-window">{windowLabel}</p>
          <ul className="vt-timeline-moment-list" role="list">
            {moment?.relations.map(({ id, statement }) => <li key={id}>
              <Button variant="ghost" onClick={() => { setListOpen(false); openRelation(id); }}>{statement}</Button>
            </li>)}
          </ul>
          <footer><Button size="sm" onClick={() => setListOpen(false)}>{zhCN.actions.close}</Button></footer>
        </>}
      </Dialog>
    </div>
  );
}
