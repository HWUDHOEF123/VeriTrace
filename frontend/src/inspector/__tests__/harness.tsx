import '@testing-library/jest-dom/vitest';
import { useState } from 'react';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import { makeCaseInfo as makeCaseFixture, makeEntity, makeRelation as makeRelationFixture, makeReview } from '../../api/__tests__/fixtures';
import type { CaseInfo, DecisionRecord, EvidenceSummary, Entity, Relation, ReviewItem, Snapshot, Source } from '../../api/types';
import { useWorkbenchStore } from '../../store/workbenchStore';
import { EntityEditDialog } from '../../panels/EntityEditDialog';
import { RelationCreateDialog } from '../../panels/RelationCreateDialog';
import { RightInspector } from '../RightInspector';

const initialState = useWorkbenchStore.getState();
const pendingEvidence: (() => void)[] = [];
export const start = 1_700_000_000_123;
export const end = start + 86_400_000;
export const source: Source = {
  id: 'src-1', title: '工商登记信息', source_type: 'official', kind: 'document', reliability_tier: 1,
  tier_origin: 'manual', tier_reason: '原始公告', synthetic: false, reference_time_ts: start, status: 'committed', stage: null,
  current_chunk: 1, chunk_count: 1,
};
export const evidence: EvidenceSummary = {
  id: 'e-1', record_kind: 'source_excerpt', source_id: source.id, origin_key: 'origin-1', episode_id: 'ep-1', chunk_index: 1,
  reliability_tier: 1, reference_time_ts: start, title: source.title, excerpt: '张伟此前担任首席架构师',
  located: 'auto', synthetic: false,
};

export function makeCaseInfo(overrides: Partial<CaseInfo> = {}) {
  return { ...makeCaseFixture('case-1'), ...overrides };
}

export function makeRelation(overrides: Partial<Relation> = {}) {
  return makeRelationFixture({
    id: 'r-1', from_entity: 'ent-a', to_entity: 'ent-b', relation_type: 'AFFILIATED_WITH', predicate: '担任',
    statement: '张伟担任星辰科技首席架构师', display_valid_at_ts: start, evidence_count: 1, evidences: [evidence],
    asserted_by: '官方公告', best_source_tier: 1, version: 7, ...overrides,
  });
}

export function makeSnapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    schema_version: '2.1', version: 3, case: makeCaseInfo(), layout: { version: 1, positions: {} },
    entities: [
      makeEntity({ id: 'ent-a', name: '张伟', first_seen_ts: start }),
      makeEntity({ id: 'ent-b', name: '星辰科技', type: 'Organization', first_seen_ts: start }),
      makeEntity({ id: 'ent-c', name: '林芳', first_seen_ts: start }),
    ],
    relations: [makeRelation(), makeRelation({ id: 'r-2', raw_from_entity: 'ent-b', from_entity: 'ent-b',
      raw_to_entity: 'ent-c', to_entity: 'ent-c', statement: '星辰科技与林芳曾有合作' })],
    reviews: [], sources: [source], ...overrides,
  };
}

export function makeDecision(overrides: Partial<DecisionRecord> = {}): DecisionRecord {
  return {
    id: 'decision-1', case_id: 'case-1', object_type: 'review', object_id: 'review-1', action: 'adjudicate', actor: 'analyst',
    inputs: {}, before: null, after: null, note: '采信公告', caused_by_decision_id: null,
    undone: false, undone_by_decision_id: null, created_at_ts: end, undo: { eligible: true, reason: null }, ...overrides,
  };
}

export function proposal(overrides: Partial<ReviewItem> = {}) {
  return makeReview({
    id: 'review-2', kind: 'timeline_proposal', conflict_relation_ids: [], target_relation_id: 'r-1',
    trigger_relation_id: 'r-2', reason: '后续公告提出关系结束', proposed_invalid_at_ts: end, version: 8,
    ...overrides,
  });
}

export function openRelation(id = 'r-1') {
  useWorkbenchStore.getState().navigateInspector({ kind: 'relation', id });
}

export function setSnapshot(snapshot: Snapshot) {
  useWorkbenchStore.setState({ snapshot });
}

export const button = (name: string) => screen.getByRole('button', { name });
export const stanceButton = (statement: string, stance: '采纳' | '证伪') =>
  within(screen.getByRole('radiogroup', { name: `对「${statement}」的表态` })).getByRole('radio', { name: stance });
export const historyButton = (name: string) => within(screen.getByRole('group', { name: '检查器导航' }))
  .getByRole('button', { name });

export function EditableInspector() {
  const [relation, editRelation] = useState<Relation>();
  const [entity, editEntity] = useState<Entity>();
  return <>
    <RightInspector onEditRelation={editRelation} onEditEntity={editEntity} />
    {relation && <RelationCreateDialog caseId="case-1" editing={relation} onClose={() => editRelation(undefined)} />}
    {entity && <EntityEditDialog caseId="case-1" entity={entity} onClose={() => editEntity(undefined)} />}
  </>;
}

export async function saveDialog() {
  const dialog = screen.getByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: '保存' }));
  await waitFor(() => expect(dialog).not.toBeInTheDocument());
}

beforeEach(() => {
  const snapshot = makeSnapshot();
  useWorkbenchStore.setState({
    ...initialState, appMode: 'live', activeCaseId: snapshot.case.id, snapshot, asOfTs: start, rightPanelOpen: true,
    loadEvidenceForRelation: vi.fn(() => new Promise<void>(resolve => { pendingEvidence.push(resolve); })),
  }, true);
});

afterEach(async () => {
  cleanup();
  pendingEvidence.splice(0).forEach(resolve => resolve());
  await Promise.resolve();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
