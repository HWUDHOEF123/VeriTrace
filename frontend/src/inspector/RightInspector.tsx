import './inspector.css';
import { useImperativeHandle, useLayoutEffect, useRef, type ReactNode, type Ref } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { X } from 'lucide-react';
import { IconButton } from '../components/ui';
import { getEntityDisplayName, type Entity, type Relation, type Source } from '../api/types';
import type { FocusedCitation } from '../analysis/CitationChip';
import { zhCN } from '../i18n/zh-CN';
import { analysis } from '../i18n/zh-CN/analysis';
import { inspector as copy } from '../i18n/zh-CN/inspector';
import { objectBrowser } from '../i18n/zh-CN/object-browser';
import { currentInspectorEntry, inspectorMode, useWorkbenchStore } from '../store/workbenchStore';
import { entryKey } from '../store/derive/inspectorNav';
import { InspectorNavStrip, OffCanvasNotice } from './shell/InspectorNavStrip';
import { AlertStrip } from './shell/AlertStrip';
import { CaseOverview } from './CaseOverview';
import { ReviewWorkspace, useReviewWorkspace } from '../review/ReviewWorkspace';
import { EntityDetailView } from './EntityDetailView';
import { InspectorCard, InspectorLink } from './InspectorCard';
import { SelectionDetail } from './SelectionDetail';
import { SourceDetailView } from './SourceDetailView';
import { RelationDetailView } from './RelationDetailView';
import { relationLabel } from './relationDisplay';

export interface RightInspectorProps {
  onOpenImport?: (importId: string) => void;
  onEditCase?: () => void;
  onEditEntity?: (entity: Entity) => void;
  onEditRelation?: (relation: Relation) => void;
  onEditSource?: (sourceId: string) => void;
  onReimportSource?: (source: Source) => void;
  detailRef?: Ref<HTMLDivElement>;
  focusedCitation?: FocusedCitation;
  headerAccessory?: ReactNode;
  readOnly?: boolean;
  onClose?: () => void;
}

const tabsCopy = objectBrowser.inspector;

function RelationLinks({ relations }: { relations: readonly Relation[] }) {
  return (
    <ul className="vt-insp-list">
      {relations.map(relation => (
        <li key={relation.id}>
          <InspectorLink entry={{ kind: 'relation', id: relation.id }}>
            {relation.hidden ? copy.markHidden(relationLabel(relation)) : relationLabel(relation)}
          </InspectorLink>
        </li>
      ))}
    </ul>
  );
}

export function RightInspector(props: RightInspectorProps) {
  const caseId = useWorkbenchStore(s => s.snapshot?.case.id);
  return <CaseInspector key={caseId} {...props} />;
}

function CaseInspector({ onOpenImport, onEditCase, onEditEntity, onEditRelation, onEditSource, onReimportSource,
  detailRef, focusedCitation, headerAccessory, readOnly = false, onClose }: RightInspectorProps) {
  const state = useWorkbenchStore(useShallow(s => ({
    snapshot: s.snapshot, loading: s.loading, appMode: s.appMode, isPreview: s.isPreview,
    open: s.rightPanelOpen,
    entityById: s.entityById, relationsById: s.relationsById,
    sourceById: s.sourceById,
  })));
  const entry = useWorkbenchStore(useShallow(currentInspectorEntry));
  const { snapshot } = state;
  const { writesDisabled, qaDisabled } = inspectorMode(state, readOnly);
  const workspace = useReviewWorkspace(snapshot, entry, writesDisabled);
  const panel = useRef<HTMLDivElement>(null);
  const key = entryKey(entry);
  useImperativeHandle(detailRef, () => panel.current!, []);
  useLayoutEffect(() => {
    const saved = useWorkbenchStore.getState().inspectorScroll;
    if (panel.current) panel.current.scrollTop = saved?.key === key ? saved.scrollTop : 0;
    if (saved && saved.key !== key) useWorkbenchStore.setState({ inspectorScroll: null });
  }, [key]);

  function content() {
    if (!snapshot) return <p className="py-10 text-center text-xs text-[var(--vt-text-muted)]">{state.loading ? zhCN.app.loading : tabsCopy.noSnapshot}</p>;
    switch (entry.kind) {
      case 'entity': {
        const entity = state.entityById[entry.id];
        return entity && <EntityDetailView key={entity.id} entity={entity} snapshot={snapshot} readOnly={writesDisabled} onEditEntity={onEditEntity} />;
      }
      case 'relation': {
        const relation = state.relationsById[entry.id];
        return relation && <RelationDetailView key={relation.id} relation={relation} snapshot={snapshot} readOnly={writesDisabled}
          onEditRelation={onEditRelation} focusedEvidenceId={focusedCitation && 'relation_id' in focusedCitation &&
            focusedCitation.relation_id === relation.id ? focusedCitation.evidence_id : null} />;
      }
      case 'source': {
        const source = state.sourceById[entry.id];
        return source && <SourceDetailView key={source.id} source={source} snapshot={snapshot}
          citation={state.open && focusedCitation && 'sourceTag' in focusedCitation && focusedCitation.sourceTag.source_id === source.id
            ? focusedCitation : undefined}
          readOnly={writesDisabled} onOpenImport={onOpenImport} onEditSource={onEditSource} onReimportSource={onReimportSource} />;
      }
      case 'review': case 'multi_relation':
        return <ReviewWorkspace entry={entry} snapshot={snapshot} readOnly={writesDisabled}
          workspace={workspace} onEditRelation={onEditRelation} />;
      case 'multi_entity': case 'path': {
        const query = entry.kind === 'path' ? entry.query : undefined;
        const ids = entry.kind === 'multi_entity' ? entry.ids : [entry.query.fromId, entry.query.toId].filter(Boolean);
        return <SelectionDetail ids={ids} snapshot={snapshot} query={query} canWrite={!writesDisabled} qaAvailable={!qaDisabled} />;
      }
      case 'mixed_selection': {
        const entities = entry.entityIds.map(id => state.entityById[id]).filter(Boolean);
        const relations = entry.relationIds.map(id => state.relationsById[id]).filter(Boolean);
        if (!entities.length && relations.length === 1) {
          return <RelationDetailView key={relations[0].id} relation={relations[0]} snapshot={snapshot} readOnly={writesDisabled}
            onEditRelation={onEditRelation} />;
        }
        return (
          <div className="vt-insp-stack">
            <InspectorCard title={copy.context.mixed_selection} badge={copy.recordCount(entities.length + relations.length)}>
              {entities.length > 0 && (
                <ul className="vt-insp-list">
                  {entities.map(entity => (
                    <li key={entity.id}>
                      <InspectorLink entry={{ kind: 'entity', id: entity.id }}>
                        {entity.hidden ? copy.markHidden(getEntityDisplayName(entity)) : getEntityDisplayName(entity)}
                      </InspectorLink>
                    </li>
                  ))}
                </ul>
              )}
              {relations.length > 0 && <RelationLinks relations={relations} />}
            </InspectorCard>
          </div>
        );
      }
      case 'case': return <CaseOverview snapshot={snapshot} readOnly={writesDisabled} onEditCase={onEditCase}
        reviewQueue={workspace.queue} />;
    }
  }

  const title = snapshot ? copy.context[entry.kind] : zhCN.inspector.tabs.detail;
  return (
    <div className="vt-detail-pane" hidden={!state.open}>
      <header className="vt-insp-header">
        <h2 title={title}>{title}</h2>
        <div className="vt-insp-header-actions">
          {snapshot && <InspectorNavStrip entry={entry} busy={workspace.reviewBusy} />}
          {onClose && (
            <IconButton size="sm" variant="ghost" label={copy.closeDetail} onClick={onClose}>
              <X size={15} aria-hidden="true" />
            </IconButton>
          )}
        </div>
      </header>
      {headerAccessory}
      <div ref={panel} tabIndex={-1} role="region" aria-label={zhCN.inspector.tabs.detail}
        onScroll={e => useWorkbenchStore.setState({ inspectorScroll: { key, scrollTop: e.currentTarget.scrollTop } })}
        className="vt-insp-panel min-h-0 flex-1 overflow-y-auto">
        {focusedCitation && 'sourceTag' in focusedCitation && !state.sourceById[focusedCitation.sourceTag.source_id] &&
          <AlertStrip tone="danger">{analysis.citation(focusedCitation.sourceTag.tag)} · {analysis.flags.deleted}</AlertStrip>}
        {snapshot && (entry.kind === 'entity' || entry.kind === 'relation') &&
          <OffCanvasNotice key={key} target={entry} snapshot={snapshot} readOnly={writesDisabled} />}
        {content()}
      </div>
    </div>
  );
}
