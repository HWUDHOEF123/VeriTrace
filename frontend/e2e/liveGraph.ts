import { expect, type Locator, type Page } from '@playwright/test';
import type { CaseInfo, CreateSourceImportItem, DecisionRecord, Entity, EvidenceDetail, Relation, ReviewItem, Snapshot, SourceImportItem } from '../src/api/types';

export const start = Date.UTC(2025, 0, 1, 8);
export const path = '/cases/graph-workflow';
export const endpoint = '/api/v1' + path;
export const dock = (page: Page) => page.getByRole('group', { name: '画布工具', exact: true });
export const detail = (page: Page) => page.getByRole('region', { name: '详情', exact: true });
export const button = (root: Page | Locator, name: string) =>
  root.getByRole('button', { name, exact: true });
export const asOf = (page: Page) => button(page.getByTestId('timeline-as-of'), '当前时刻');
export const relationRow = (page: Page, id: string) => page.locator(`button[data-relation-id="${id}"]`);

export async function inspectRelation(page: Page, id: string, statement: string) {
  await page.getByRole('searchbox').fill(statement);
  await relationRow(page, id).click();
  await expect(detail(page).getByRole('heading', { name: statement, exact: true })).toBeVisible();
}

export function entity(id: string, name: string, fields: Partial<Entity> = {}): Entity {
  return {
    id, name, display_name: null, type: 'Location', unclassified: false, aliases: [], merged_ids: [],
    merged_members: [], summary: '', first_seen_ts: start, first_seen_override_ts: null, origin: 'graphiti',
    manual_notes: null, manual_created_at_ts: null, manual_metadata: null, hidden: false, ...fields,
  };
}

export function relation(id: string, from: string, to: string, statement: string, fields: Partial<Relation> = {}): Relation {
  return {
    id, from_entity: from, to_entity: to, raw_from_entity: from, raw_to_entity: to,
    statement, relation_type: 'LOCATED_AT', predicate: '位于', modality: 'stated', asserted_by: null,
    tags: [], display_valid_at_ts: start, valid_at_ts: start, valid_at_inferred: false, invalid_at_ts: null,
    verification_state: 'unverified', verification_origin: 'auto', confidence: null, confidence_origin: 'auto',
    origin: fields.is_unsourced_hypothesis ? 'manual' : 'extracted',
    evidence_deleted: false, evidence_count: 0, independent_origin_count: 0,
    best_source_tier: null, evidences: [], analyst_record: fields.is_unsourced_hypothesis ? {
      id: `analyst-${id}`, record_kind: 'analyst_record', statement, modality: fields.modality ?? 'stated',
      note: null, created_at_ts: start,
    } : null, is_unsourced_hypothesis: false, derived_from: [], possible_duplicate_of: [], open_review_ids: [],
    has_open_conflict: false, has_open_timeline_proposal: false,
    hidden: false, version: 1, ...fields,
  };
}

export function review(id: string, reason: string, fields: Partial<ReviewItem> = {}): ReviewItem {
  return {
    id, kind: 'conflict', status: 'open', reason, resolution_note: null, created_at_ts: start,
    updated_at_ts: start, resolved_at_ts: null, version: 1, conflict_relation_ids: [],
    target_relation_id: null, trigger_relation_id: null, trigger_evidence_id: null,
    proposed_invalid_at_ts: null, suggested_winner_id: null, stale: false, stale_reason: null, ...fields,
  };
}

export function caseInfo(fields: Partial<CaseInfo> = {}): CaseInfo {
  return {
    id: 'graph-workflow', name: '码头调查', timezone: 'UTC', template: 'general', template_version: '2.0.0',
    settings: { thinking: { extraction: 'off', classification: 'off', qa_default: 'off' }, known_aliases: [] },
    read_only: false, is_sample: false, deletion_pending: false, ...fields,
  };
}

export function importItem(input: CreateSourceImportItem, result: Partial<SourceImportItem> = {}): SourceImportItem {
  return {
    ...input, reference_time_ts: input.reference_time_ts ?? null,
    notes: input.notes ?? null, reliability_tier: input.reliability_tier ?? null, speaker: input.speaker ?? null,
    review: input.review ?? false, status: 'awaiting_upload', source_id: null, draft_id: null, error: null, ...result,
  };
}

export function graphSnapshot(): Snapshot {
  return {
    schema_version: '2.1',
    case: caseInfo(),
    version: 1,
    entities: [entity('a', '南门'), entity('b', '码头'), entity('c', '调度室')],
    relations: [], sources: [], reviews: [],
    layout: { version: 1, positions: { a: { x: 0, y: 0 }, b: { x: 220, y: 150 }, c: { x: 460, y: 0 } } },
  };
}

export async function mockGraph(page: Page, snapshot: Snapshot, { fixture = false, decisions = [], evidence = {} }: {
  fixture?: boolean; decisions?: DecisionRecord[]; evidence?: Record<string, EvidenceDetail[]>;
} = {}) {
  await page.route('**/api/v1/**', async route => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    expect(request.method()).toBe('GET');
    const evidencePath = pathname.match(/^\/api\/v1\/cases\/graph-workflow\/relations\/([^/]+)\/evidence$/);
    if (evidencePath) {
      const relation_id = evidencePath[1];
      return route.fulfill({ json: { relation_id, evidences: evidence[relation_id] ?? [] } });
    }
    switch (pathname) {
      case '/api/v1/health':
        return route.fulfill({ json: { status: 'ok', app_mode: fixture ? 'fixture' : 'live', auth_required: false } });
      case '/api/v1/cases': return route.fulfill({ json: [{
        ...snapshot.case, source_count: snapshot.sources.length,
        open_review_count: snapshot.reviews.filter(review => review.status === 'open').length,
        updated_at_ts: null,
      }] });
      case endpoint: return route.fulfill({ json: snapshot.case });
      case '/api/v1/providers/llm': return route.fulfill({ json: { model: 'stub', thinking_levels: [], recipient_hosts: [] } });
      case '/api/v1/templates':
      case endpoint + '/source-imports':
      case endpoint + '/image-drafts': return route.fulfill({ json: [] });
      case endpoint + '/decisions': return route.fulfill({ json: decisions });
      case endpoint + '/snapshot': return route.fulfill({ json: snapshot });
      case endpoint + '/sources': return route.fulfill({ json: snapshot.sources });
      case endpoint + '/layout': return route.fulfill({ json: { ...snapshot.layout, undo_decision_id: null } });
      case endpoint + '/brief': return route.fulfill({ json: { version: 0, text: '', updated_at_ts: 0 } });
      case endpoint + '/events': return route.fulfill({ contentType: 'text/event-stream',
        body: `id: mock:${snapshot.version}\nevent: hello\ndata: {"version":${snapshot.version}}\n\n` });
      default: throw new Error(`Unexpected API request ${request.method()} ${pathname}`);
    }
  });
}
