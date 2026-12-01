import '@testing-library/jest-dom/vitest';
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { useCallback, useRef, useState } from 'react';
import { Position, ReactFlowProvider, useStoreApi, type NodeChange } from '@xyflow/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from '../../api/client';
import type {
  ReviewItem,
  Entity,
  EntityType,
  Snapshot,
  Source,
  WorkbenchStyle,
} from '../../api/types';
import { makeEvidence } from '../../api/__tests__/fixtures';
import * as timelineSelectors from '../../store/selectors/timeline';
import { currentInspectorEntry, DEFAULT_FILTERS, useWorkbenchStore } from '../../store/workbenchStore';
import { TimelineSpine } from '../../timeline/TimelineSpine';
import { TimelineConsole } from '../../timeline/TimelineConsole';
import { intake } from '../../i18n/zh-CN/source-import';
import { EntityNode, type CanvasLodLevel, type EntityFlowNode } from '../EntityNode';
import { RelationEdge } from '../RelationEdge';
import { buildEdgeLanes, computeEdgeGeometry, groupedRelationEdges } from '../edgeGeometry';
import { GraphCanvas } from '../GraphCanvas';
import { CanvasPopup } from '../tools/CanvasPopup';
import { projectPositions, type Positions } from '../arrangement';
import { buildEdgeDescriptors, buildNodeDescriptors, describeCanvasRelations } from '../canvasRender';
import { CanvasStage } from '../CanvasStage';
import * as canvasStage from '../CanvasStage';
import { computeVisibleGraph } from '../../engine/temporal';
import * as routing from '../routing/CanvasRoutingProvider';
import * as canvasCamera from '../useCanvasCamera';
import { makeRelation } from './relationFixture';

class ResizeObserverMock {
  observe(_target: Element) {}
  unobserve() {}
  disconnect() {}
}

function mockFlowMeasurements(frame?: { width: number; height: number }) {
  const original = globalThis.ResizeObserver;
  class MeasuringResizeObserver extends ResizeObserverMock {
    constructor(private readonly callback: ResizeObserverCallback) { super(); }

    observe(target: Element) {
      queueMicrotask(() => this.callback(
        [{ target } as ResizeObserverEntry],
        this as unknown as ResizeObserver,
      ));
    }
  }
  globalThis.ResizeObserver = MeasuringResizeObserver;
  const width = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return frame && this.classList.contains('react-flow__renderer') ? frame.width : 180;
  });
  const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return frame && this.classList.contains('react-flow__renderer') ? frame.height : 60;
  });
  return () => {
    globalThis.ResizeObserver = original;
    width.mockRestore();
    height.mockRestore();
  };
}

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver =
      ResizeObserverMock as unknown as typeof ResizeObserver;
  }
  if (typeof globalThis.DOMMatrixReadOnly === 'undefined') {
    globalThis.DOMMatrixReadOnly = class {
      m22 = 1;
    } as unknown as typeof DOMMatrixReadOnly;
  }
});

function makeEntity(overrides: Partial<Entity> & { id: string }): Entity {
  return {
    name: overrides.id,
    type: 'Person',
    unclassified: false,
    aliases: [],
    display_name: null,
    merged_ids: [],
    merged_members: [],
    summary: '',
    first_seen_ts: 1_700_000_000_000,
    first_seen_override_ts: null,
    origin: 'graphiti',
    manual_notes: null,
    manual_created_at_ts: null,
    manual_metadata: null,
    hidden: false,
    ...overrides,
  };
}

function makeSource(overrides: Partial<Source> & { id: string }): Source {
  return {
    kind: 'document',
    title: overrides.id,
    source_type: 'news',
    reliability_tier: 2,
    synthetic: false,
    reference_time_ts: 1_700_000_000_000,
    status: 'committed',
    stage: null,
    current_chunk: 1,
    chunk_count: 1,
    ...overrides,
  };
}

function makeReview(overrides: Partial<ReviewItem> & { id: string }): ReviewItem {
  return {
    kind: 'conflict',
    status: 'open',
    reason: '',
    resolution_note: null,
    created_at_ts: 1,
    updated_at_ts: 1,
    resolved_at_ts: null,
    version: 1,
    conflict_relation_ids: [],
    target_relation_id: null,
    trigger_relation_id: null,
    trigger_evidence_id: null,
    proposed_invalid_at_ts: null,
    suggested_winner_id: null,
    stale: false,
    stale_reason: null,
    ...overrides,
  };
}

function makeSnapshot(partial: Partial<Snapshot> = {}): Snapshot {
  return {
    case: {
      id: 'case-test',
      name: '测试案件',
      template: 'general',
      template_version: '1.0',
      timezone: 'UTC',
      read_only: false,
      is_sample: false,
      deletion_pending: false,
      settings: {
        thinking: { extraction: 'off', classification: 'off', qa_default: 'off' },
        known_aliases: [],
      },
    },
    schema_version: '2.1',
    version: 1,
    entities: [],
    relations: [],
    reviews: [],
    sources: [],
    layout: { version: 0, positions: {} },
    ...partial,
  };
}

const { undoRelayout: originalUndoLayout, updateLocalPositions: originalUpdateLayout } = useWorkbenchStore.getState();

function resetStore(snapshot: Snapshot | null = null) {
  useWorkbenchStore.setState({
    appMode: 'live',
    isPreview: false,
    activeCaseId: snapshot?.case.id ?? 'case-test',
    snapshot,

    workbenchStyle: 'temporal_graph',
    filters: DEFAULT_FILTERS,
    timelineRange: null,
    asOfTs: null,
    isPlaying: false,
    isScrubbing: false,
    manuallyRevealedEntityIds: new Set(),
    selectedEntityIds: [],
    selectedRelationIds: [],

    selectedSourceId: null,
    inspectionTarget: null,
    inspectorFocus: null,
    inspectorGroup: null,
    inspectorPath: false,
    inspectorHistoryBack: [],
    inspectorHistoryForward: [],
    activeReviewId: null,

    pathQuery: null,
    analysisHighlightedRelationIds: [],
    localPositions: snapshot ? { ...snapshot.layout.positions } : {},
    layoutUndoPositions: null,
    canUndoLayout: false,
    layoutSaveStatus: 'idle',
    undoRelayout: originalUndoLayout,
    updateLocalPositions: originalUpdateLayout,
    recentAddedIds: new Set<string>(),
    rightPanelOpen: false,
    analysisPanelOpen: false,
    analysisHintIds: [],
  });
}

function mockLayoutWorkers() {
  const jobs: MockWorker[] = [];
  class MockWorker {
    onmessage?: (event: MessageEvent) => void;
    postMessage = vi.fn();
    terminate = vi.fn();
    constructor() { jobs.push(this); }
    reply(data: unknown) { this.onmessage?.(new MessageEvent('message', { data })); }
  }
  vi.stubGlobal('Worker', MockWorker);
  return jobs;
}

function mockLayoutWrites() {
  const store = useWorkbenchStore.getState();
  vi.spyOn(store, 'undoRelayout').mockImplementation(async () => {
    const { layoutUndoPositions } = useWorkbenchStore.getState();
    if (layoutUndoPositions) useWorkbenchStore.setState({
      localPositions: layoutUndoPositions, layoutUndoPositions: null, canUndoLayout: false,
    });
  });
  return vi.spyOn(store, 'updateLocalPositions').mockImplementation((positions, options) => {
    const { localPositions } = useWorkbenchStore.getState();
    useWorkbenchStore.setState({
      localPositions: positions,
      layoutUndoPositions: options?.saveUndo ? localPositions : null,
      canUndoLayout: options?.saveUndo === true,
    });
  });
}

function mockSampleCaseReads(snapshot: Snapshot) {
  vi.spyOn(useWorkbenchStore.getState(), 'connectCaseEvents').mockImplementation(() => {});
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (init?.method && init.method !== 'GET') throw new Error('Unexpected sample mutation');
    const path = String(input);
    if (path.endsWith('/snapshot')) return Response.json(snapshot);
    if (path.endsWith('/brief')) return Response.json({ version: 0 });
    return Response.json([]);
  });
}

function entityCard(entity: Entity, lod: CanvasLodLevel, selected = false) {
  return (
    <ReactFlowProvider>
      <EntityNode
        id={entity.id}
        type="entity"
        selected={selected}
        zIndex={0}
        isConnectable={false}
        selectable={true}
        deletable={false}
        draggable={true}
        positionAbsoluteX={0}
        positionAbsoluteY={0}
        dragging={false}
        data={{
          entity, relationCount: 0, lodOverride: lod,
          isDimmed: false, isPathHighlighted: false, isQaHighlighted: false, isRecentAdded: false,
        }}
      />
    </ReactFlowProvider>
  );
}

describe('Entity card and glyph footprint [F2][M2]', () => {
  afterEach(cleanup);

  it('shows the matching icon and complete display name for every entity type', () => {
    const icons: Record<EntityType, string> = {
      Person: 'user',
      Organization: 'building2',
      Location: 'map-pin',
      Object: 'package',
      Event: 'calendar',
      Concept: 'lightbulb',
    };
    for (const type of Object.keys(icons) as EntityType[]) {
      const entity = makeEntity({
        id: type, type, name: '原名', display_name: '一段不会截断的实体显示名称',
        aliases: ['别名'], subtype: '其他分类', unclassified: true,
      });
      const { unmount } = render(entityCard(entity, 'full'));
      const node = screen.getByTestId(`entity-node-${entity.id}`);
      expect(node).toHaveAttribute('data-entity-type', type);
      const footprint = node.querySelector('[data-node-footprint]');
      expect(footprint?.querySelector(`svg.lucide-${icons[type]}`)).toBeInTheDocument();
      expect(footprint?.querySelector('.vt-entity-name')?.textContent).toBe(entity.display_name);
      expect(node).toHaveAttribute('title', entity.display_name);
      expect(footprint?.querySelector('.truncate')).toBeNull();
      unmount();
    }
  });

  it('keeps the full name accessible at every card LOD in the three skins', () => {
    const entity = makeEntity({ id: 'person', name: '国际供应链核查与登记协调工作组' });
    const styles: WorkbenchStyle[] = ['temporal_graph', 'document_canvas', 'investigation_board'];
    const lods: CanvasLodLevel[] = ['full', 'overview', 'compact'];
    for (const style of styles) {
      for (const lod of lods) {
        const { unmount } = render(<div data-workbench-style={style}>{entityCard(entity, lod)}</div>);
        const node = screen.getByTestId('entity-node-person');
        expect(node).toHaveAttribute('data-lod', lod);
        expect(node).toHaveAttribute('title', entity.name);
        expect(node.querySelector('.vt-entity-name')?.textContent).toBe(entity.name);
        expect(Boolean(node.querySelector('.vt-entity-meta'))).toBe(lod === 'full');
        unmount();
      }
    }
  });

  it('reveals the dot name on hover or selection while preserving the measured glyph', () => {
    const entity = makeEntity({ id: 'person', name: 'Jensen Huang', display_name: '黄仁勋' });
    const { rerender } = render(entityCard(entity, 'dot'));
    const node = screen.getByTestId('entity-node-person');
    const footprint = node.querySelector('[data-node-footprint]');
    expect(footprint?.querySelector('svg.lucide-user')).toBeInTheDocument();
    expect(screen.queryByText('黄仁勋')).not.toBeInTheDocument();

    fireEvent.mouseOver(node);
    expect(screen.getByText('黄仁勋')).toBeInTheDocument();
    expect(footprint).not.toContainElement(screen.getByText('黄仁勋'));
    fireEvent.mouseOut(node);
    expect(screen.queryByText('黄仁勋')).not.toBeInTheDocument();

    rerender(entityCard(entity, 'dot', true));
    expect(screen.getByText('黄仁勋')).toBeInTheDocument();
    expect(node.querySelector('[data-node-footprint]')).toBe(footprint);
    expect(footprint).not.toContainElement(screen.getByText('黄仁勋'));
  });
});

describe('RelationEdge visual channels [F2][09]', () => {
  it('keeps unselected conflicts static when more than 20 conflict edges are visible', () => {
    const conflicts = Array.from({ length: 21 }, (_, index) => makeRelation({
      id: `conflict-${index}`, from_entity: 'a', to_entity: 'b', has_open_conflict: true,
    }));
    expect(describeCanvasRelations(conflicts.slice(0, 20), []).pulseConflicts).toBe(true);
    expect(describeCanvasRelations(conflicts, []).pulseConflicts).toBe(false);
  });

  it.each([
    ['unverified', true, '5 4', 1.25],
    ['unverified', false, null, 1.25],
    ['verified', false, null, 2],
    ['refuted', false, '1 3', 1],
  ] as const)('keeps %s stroke (hypothesis: %s), history opacity and conflict glow independent', (verification, isHypothesis, dash, width) => {
    const relation = makeRelation({
      id: 'r', from_entity: 'a', to_entity: 'b', verification_state: verification, has_open_conflict: true,
      is_unsourced_hypothesis: isHypothesis,
    });
    const styles: WorkbenchStyle[] = ['temporal_graph', 'document_canvas', 'investigation_board'];
    const highlights = [
      { selected: false, isPathHighlighted: false, isQaHighlighted: false, haloStroke: null },
      { selected: true, isPathHighlighted: false, isQaHighlighted: false, haloStroke: 'var(--vt-fg-link)' },
      { selected: false, isPathHighlighted: true, isQaHighlighted: false, haloStroke: 'var(--vt-path-highlight)' },
      { selected: false, isPathHighlighted: false, isQaHighlighted: true, haloStroke: 'var(--vt-qa-highlight)' },
    ];
    for (const style of styles) {
      for (const theme of ['light', 'dark']) {
        for (const { selected, haloStroke, ...highlight } of highlights) {
          for (const temporalStatus of ['active', 'expired'] as const) {
            const { unmount } = render(
              <div data-workbench-style={style} data-workbench-theme={theme}>
                <ReactFlowProvider>
                  <svg>
                    <RelationEdge id={relation.id} source="a" target="b" sourceX={0} sourceY={0} targetX={220} targetY={0}
                      sourcePosition={Position.Right} targetPosition={Position.Left} selected={selected}
                      data={{
                        relation, temporalStatus, hidden: false, lane: 0, isDimmed: false,
                        pulseConflict: true, isRecentAdded: false, ...highlight,
                      }} />
                  </svg>
                </ReactFlowProvider>
              </div>,
            );
            const edge = screen.getByTestId('relation-edge-r');
            const core = edge.querySelector('path[id="r"]')!;
            const hit = edge.querySelector('.react-flow__edge-interaction');
            expect(edge).toHaveAttribute('data-verification-state', verification);
            expect(core.getAttribute('stroke-dasharray')).toBe(dash);
            expect(core).toHaveAttribute('stroke-width', String(width));
            expect(core).toHaveAttribute('stroke', 'var(--vt-relation-violet)');
            expect(core).toHaveAttribute('vector-effect', 'non-scaling-stroke');
            expect(core).toHaveAttribute('d', 'M 0 0 L 220 0');
            expect(hit).toHaveAttribute('stroke-width', '18');
            expect(hit).toHaveAttribute('stroke', 'transparent');
            expect(hit).toHaveAttribute('d', core.getAttribute('d'));
            expect(core.parentElement).toHaveAttribute('opacity', temporalStatus === 'expired' ? '0.35' : '1');
            expect(core.parentElement?.querySelector('polygon')).toHaveAttribute('fill', 'var(--vt-relation-violet)');
            const glow = edge.querySelector('.vt-relation-conflict');
            expect(glow).toHaveAttribute('stroke', 'var(--vt-danger-fg)');
            expect(glow?.parentElement).not.toBe(core.parentElement);
            const halo = screen.queryByTestId('relation-edge-highlight-r');
            if (selected || highlight.isPathHighlighted || highlight.isQaHighlighted) {
              expect(halo).toHaveAttribute('stroke-width', String(width + 2.25));
              expect(halo).toHaveAttribute('stroke', haloStroke);
            } else {
              expect(halo).not.toBeInTheDocument();
            }
            unmount();
          }
        }
      }
    }
  });
});

describe('Contextual relation pills [F2][F3][F5][M2]', () => {
  const affiliation = makeRelation({
    id: 'f-affiliation', from_entity: 'a', to_entity: 'b', relation_type: 'AFFILIATED_WITH',
    has_open_conflict: true, best_source_tier: 1, modality: 'suspected', open_review_ids: ['c-1'],
    evidence_count: 1, evidences: [makeEvidence({ reliability_tier: 1 })],
  });
  const legacy = makeRelation({
    id: 'f-legacy', from_entity: 'b', to_entity: 'a', relation_type: '__proto__', verification_state: 'refuted',
    origin: 'manual', evidence_deleted: true, best_source_tier: null,
  });
  const hypothesis = makeRelation({
    id: 'h-1', from_entity: 'a', to_entity: 'b', statement: '假设说明',
    display_valid_at_ts: affiliation.display_valid_at_ts, is_unsourced_hypothesis: true,
  });
  const snapshot = makeSnapshot({
    entities: [makeEntity({ id: 'a' }), makeEntity({ id: 'b' })],
    relations: [affiliation, legacy, hypothesis],
    layout: { version: 1, positions: { a: { x: 0, y: 0 }, b: { x: 300, y: 0 } } },
  });
  const labels = () => screen.queryAllByTestId(/^relation-edge-label-/);
  let restoreMeasurements: () => void;

  beforeEach(() => {
    restoreMeasurements = mockFlowMeasurements();
    resetStore(snapshot);
    useWorkbenchStore.setState({ activeCaseId: null });
  });

  afterEach(() => {
    cleanup();
    restoreMeasurements();
    resetStore(null);
  });

  it('routes measured rectangles with the same stable lanes across relation states', async () => {
    render(<GraphCanvas onOpenMergeModal={vi.fn()} />);
    const first = await screen.findByTestId('relation-edge-f-affiliation');
    const opposite = screen.getByTestId('relation-edge-f-legacy');
    const hypothetical = screen.getByTestId('relation-edge-h-1');
    const hypothesisStroke = hypothetical.querySelector('path[stroke-dasharray]');
    const hypothesisHit = hypothetical.querySelector('.react-flow__edge-interaction');
    const from = { x: 0, y: 0, width: 180, height: 60 };
    const to = { ...from, x: 300 };
    const lanes = buildEdgeLanes(snapshot.relations);
    expect([...lanes.values()]).toEqual([-1, 0, 1]);
    expect(buildEdgeLanes([...snapshot.relations].reverse())).toEqual(lanes);
    const paths = [
      first.querySelector('path[id]')?.getAttribute('d'),
      opposite.querySelector('path[id]')?.getAttribute('d'),
      hypothesisStroke?.getAttribute('d'),
    ];
    expect(paths).toEqual([
      computeEdgeGeometry(from, to, 'a', 'b', lanes.get(affiliation.id)).path,
      computeEdgeGeometry(to, from, 'b', 'a', lanes.get(legacy.id)).path,
      computeEdgeGeometry(from, to, 'a', 'b', lanes.get(hypothesis.id)).path,
    ]);
    expect(new Set(paths).size).toBe(3);
    expect(labels()).toHaveLength(0);
    expect(hypothesisStroke).toHaveAttribute('stroke-width', '1.25');
    expect(hypothesisStroke).toHaveAttribute('stroke-dasharray', '5 4');
    expect(hypothesisStroke).toHaveAttribute('vector-effect', 'non-scaling-stroke');
    expect(hypothesisHit).toHaveAttribute('stroke-width', '18');
    expect(hypothesisHit).toHaveAttribute('stroke', 'transparent');
    expect(hypothesisHit).toHaveAttribute('d', paths[2]);
    expect(hypothetical.querySelector('circle')).not.toBeInTheDocument();
    expect(screen.getByTestId('rf__edge-h-1')).toHaveAccessibleName(/待核实.*人工猜想/);
    expect(opposite.querySelector('circle')).toBeInTheDocument();
    expect(opposite.querySelector('circle > title')).toHaveTextContent('原信源已删 · 需补证');
    expect(screen.getByTestId('rf__edge-f-legacy')).toHaveAccessibleName(/原信源已删 · 需补证/);

    act(() => useWorkbenchStore.getState().inspectTarget({ kind: 'relation', id: hypothesis.id }, true));
    expect(hypothesisStroke).toHaveAttribute('stroke-width', '1.25');
    expect(screen.getByTestId('relation-edge-highlight-h-1')).toBeInTheDocument();
    expect(hypothesisStroke).toHaveAttribute('d', paths[2]);
    expect(hypothesisHit).toHaveAttribute('stroke-width', '18');

    act(() => useWorkbenchStore.setState({ filters: { ...DEFAULT_FILTERS, showHypotheses: false } }));
    expect(hypothetical).not.toBeInTheDocument();
    expect(first.querySelector('path[id]')).toHaveAttribute('d', paths[0]);
  });

  it('[F2] inspects grouped member relations together while keeping each route selectable', async () => {
    const first = { ...affiliation, id: 'member-1' };
    const second = makeRelation({ id: 'member-2', from_entity: first.from_entity, to_entity: first.to_entity,
      raw_from_entity: 'merged-a', modality: first.modality, is_unsourced_hypothesis: true,
      display_valid_at_ts: first.display_valid_at_ts + 1 });
    const otherClaim = { ...second, id: 'different-claim', modality: 'denied' as const };
    const merged = { ...snapshot, relations: [first, second, otherClaim], version: 2 };
    resetStore(merged);
    expect(groupedRelationEdges(merged.relations).get(second.id)?.map(({ id }) => id)).toEqual([first.id, second.id]);
    expect(groupedRelationEdges(merged.relations).has(otherClaim.id)).toBe(false);

    render(<GraphCanvas onOpenMergeModal={vi.fn()} />);
    const firstEdge = await screen.findByTestId('rf__edge-member-1');
    const secondEdge = screen.getByTestId('rf__edge-member-2');
    const firstPath = firstEdge.querySelector('path[id]')?.getAttribute('d');
    expect(firstPath).toBeDefined();
    expect(secondEdge.querySelector('path[id]')?.getAttribute('d')).not.toBe(firstPath);
    fireEvent.click(secondEdge);
    expect(useWorkbenchStore.getState().selectedRelationIds).toEqual([second.id]);
    fireEvent.click(screen.getByTestId('relation-edge-label-member-2'));
    expect(currentInspectorEntry(useWorkbenchStore.getState())).toEqual({ kind: 'multi_relation', ids: [first.id, second.id] });
    fireEvent.click(firstEdge);
    expect(useWorkbenchStore.getState().selectedRelationIds).toEqual([first.id]);

    act(() => useWorkbenchStore.setState({ filters: { ...DEFAULT_FILTERS, showHypotheses: false } }));
    expect(secondEdge).not.toBeInTheDocument();
    expect(firstEdge.querySelector('path[id]')).toHaveAttribute('d', firstPath);
  });

  it('shows one category on hover, focus or single selection and keeps the hover pill clickable', async () => {
    render(<GraphCanvas onOpenMergeModal={vi.fn()} />);
    const fact = await screen.findByTestId('rf__edge-f-affiliation');
    const legacyEdge = screen.getByTestId('rf__edge-f-legacy');
    const hypothesisEdge = screen.getByTestId('rf__edge-h-1');

    act(() => useWorkbenchStore.setState({ analysisHighlightedRelationIds: [affiliation.id] }));
    expect(labels()).toHaveLength(0);
    act(() => useWorkbenchStore.getState().setSelection([], [legacy.id]));
    expect(labels()).toHaveLength(1);
    expect(labels()[0].textContent).toBe('其他类型');

    act(() => fact.focus());
    const focused = screen.getByTestId('relation-edge-label-f-affiliation');
    expect(labels()).toHaveLength(1);
    expect(focused.textContent).toBe('归属与任职');
    expect(focused).toHaveAttribute('tabIndex', '-1');
    fireEvent.keyDown(fact, { key: 'Enter' });
    expect(useWorkbenchStore.getState().selectedRelationIds).toEqual([affiliation.id]);

    fireEvent.mouseOver(legacyEdge, { clientX: 240, clientY: 40 });
    const hovered = screen.getByTestId('relation-edge-label-f-legacy');
    expect(labels()).toEqual([hovered]);
    vi.useFakeTimers();
    try {
      fireEvent.mouseOut(legacyEdge);
      fireEvent.mouseOver(hovered);
      act(() => vi.advanceTimersByTime(250));
      expect(hovered).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
    fireEvent.click(hovered, { shiftKey: true });
    expect(useWorkbenchStore.getState().selectedRelationIds).toEqual([affiliation.id, legacy.id]);
    fireEvent.keyDown(fact, { key: 'Escape' });
    expect(labels()).toHaveLength(0);

    fireEvent.mouseOver(hypothesisEdge, { clientX: 245, clientY: 44 });
    const pill = screen.getByTestId('relation-edge-label-h-1');
    expect(labels()).toEqual([pill]);
    expect(pill.textContent).toBe('归属与任职');
    fireEvent.click(pill);
    expect(useWorkbenchStore.getState().inspectionTarget).toEqual({ kind: 'relation', id: hypothesis.id });
  });

  it('clears hover and keyboard focus after filtering, deletion and case changes', async () => {
    render(<GraphCanvas onOpenMergeModal={vi.fn()} />);
    const fact = await screen.findByTestId('rf__edge-f-affiliation');
    const legacyEdge = screen.getByTestId('rf__edge-f-legacy');
    act(() => legacyEdge.focus());
    fireEvent.mouseOver(fact, { clientX: 240, clientY: 40 });
    expect(labels()[0]?.textContent).toBe('归属与任职');

    act(() => useWorkbenchStore.setState({ filters: { ...DEFAULT_FILTERS, verification: 'not_refuted' } }));
    act(() => useWorkbenchStore.setState({ filters: DEFAULT_FILTERS }));
    act(() => useWorkbenchStore.setState({ snapshot: { ...snapshot, relations: [legacy] } }));
    expect(labels()).toHaveLength(0);
    act(() => useWorkbenchStore.setState({ snapshot }));
    expect(labels()).toHaveLength(0);

    const nextRelation = await screen.findByTestId('rf__edge-f-affiliation');
    fireEvent.mouseOver(nextRelation, { clientX: 230, clientY: 25 });
    expect(labels()).toHaveLength(1);
    await act(async () => {
      useWorkbenchStore.setState({ snapshot: { ...snapshot, case: { ...snapshot.case, id: 'case-other' } } });
    });
    expect(labels()).toHaveLength(0);
  });
});

describe('SelectionToolbar, GraphCanvas layout/undo, shortcuts & empty state', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    cleanup();
    vi.restoreAllMocks();
    resetStore(null);
  });

  it.each([
    ['source', 'src-1', 'selectSource'],
    ['review', 'conflict-1', 'selectReview'],
    ['review', 'proposal-1', 'selectReview'],
  ] as const)('[F2][F4][09] a blank pane click exits %s details and records them in history', (kind, id, select) => {
    resetStore(makeSnapshot({
      entities: [makeEntity({ id: 'a' }), makeEntity({ id: 'b' })],
      relations: [
        makeRelation({ id: 'fact-1', from_entity: 'a', to_entity: 'b', hidden: true }),
        makeRelation({ id: 'fact-2', from_entity: 'a', to_entity: 'b', hidden: true }),
      ],
      reviews: [
        makeReview({ id: 'conflict-1', conflict_relation_ids: ['fact-1', 'fact-2'] }),
        makeReview({ id: 'proposal-1', kind: 'timeline_proposal', target_relation_id: 'fact-1' }),
      ],
      sources: [makeSource({ id: 'src-1' })],
    }));
    useWorkbenchStore.getState().setFilters({ hiddenObjects: 'omit' });
    useWorkbenchStore.getState()[select](id);
    const entry = { kind, id };
    expect(currentInspectorEntry(useWorkbenchStore.getState())).toEqual(entry);
    expect(useWorkbenchStore.getState()).toMatchObject({ selectedEntityIds: [], selectedRelationIds: [], inspectionTarget: null });
    const { container } = render(<GraphCanvas onOpenMergeModal={vi.fn()} onOpenAddSource={vi.fn()} />);

    fireEvent.click(container.querySelector('.react-flow__pane')!);

    const state = useWorkbenchStore.getState();
    expect(state).toMatchObject({
      selectedSourceId: null, activeReviewId: null,
    });
    expect(currentInspectorEntry(state)).toEqual({ kind: 'case' });
    expect(state.inspectorHistoryBack.at(-1)).toEqual(entry);
    act(() => state.stepInspector('back'));
    expect(currentInspectorEntry(useWorkbenchStore.getState())).toEqual(entry);
  });

  it('[F2][09] preserves analysis scope while a blank pane click exits source details', () => {
    resetStore(makeSnapshot({ entities: [makeEntity({ id: 'a' })], sources: [makeSource({ id: 'src-1' })] }));
    const state = useWorkbenchStore.getState();
    state.selectSource('src-1');
    state.openAnalysis(['a']);
    const { container } = render(<GraphCanvas onOpenMergeModal={vi.fn()} onOpenAddSource={vi.fn()} />);

    fireEvent.click(container.querySelector('.react-flow__pane')!);

    expect(useWorkbenchStore.getState()).toMatchObject({ analysisPanelOpen: true, analysisHintIds: ['a'], selectedSourceId: null });
  });

  it('[F1][F2] keeps the empty case passive and opens source import from the toolbar', () => {
    resetStore(makeSnapshot({ entities: [] }));
    const onOpenAddSource = vi.fn();
    render(
      <GraphCanvas
        onOpenMergeModal={vi.fn()}
        onOpenAddSource={onOpenAddSource}
      />,
    );

    const empty = within(screen.getByTestId('graph-empty-state'));
    expect(empty.getByText('暂无信源')).toBeVisible();
    expect(empty.queryByRole('button')).not.toBeInTheDocument();
    const dock = screen.getByTestId('canvas-controls');
    const add = within(dock).getByRole('button', { name: /^添加$/ });
    expect(dock).toContainElement(add);
    const filter = within(dock).getByRole('button', { name: '画布筛选' });
    expect(filter).toBeEnabled();
    fireEvent.click(filter);
    const popup = within(screen.getByRole('dialog', { name: '画布筛选' }));
    expect(popup.getByRole('status')).toHaveTextContent('实体 0/0关系 0/0');
    expect(popup.queryByText('当前时间和筛选条件下没有可见关系')).toBeNull();
    act(() => useWorkbenchStore.setState({ snapshot: null }));
    expect(screen.getByRole('button', { name: '画布筛选' })).toBeDisabled();
    expect(screen.queryByRole('dialog', { name: '画布筛选' })).toBeNull();
    act(() => useWorkbenchStore.setState({ snapshot: makeSnapshot() }));
    expect(screen.getByRole('button', { name: '排版' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '适配视图' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '框选多选 V' }));
    const loadedDock = screen.getByTestId('canvas-controls');
    expect(loadedDock).toHaveAttribute('data-canvas-mode', 'select');
    fireEvent.click(within(loadedDock).getByRole('button', { name: /^添加$/ }));
    fireEvent.click(within(loadedDock).getByRole('button', { name: /^信源$/ }));
    expect(onOpenAddSource).toHaveBeenCalledOnce();
  });

  it('[F2][F3][F4] shows live canvas counts and retains an absent category until cleared', () => {
    const entities = ['a', 'b', 'c'].map(id => makeEntity({ id }));
    const known = makeRelation({ id: 'one', from_entity: 'a', to_entity: 'b', relation_type: 'AFFILIATED_WITH' });
    const other = makeRelation({ id: 'two', from_entity: 'b', to_entity: 'c', relation_type: '__proto__' });
    const snapshot = makeSnapshot({ entities, relations: [other, known] });
    resetStore(snapshot);
    act(() => useWorkbenchStore.getState().setFilters({ relationCategory: 'OWNS' }));
    render(<GraphCanvas onOpenMergeModal={vi.fn()} />);
    const trigger = screen.getByRole('button', { name: '画布筛选' });
    expect(trigger).toHaveAccessibleDescription('已启用 1 项筛选条件');
    fireEvent.click(trigger);
    const popup = within(screen.getByRole('dialog', { name: '画布筛选' }));
    expect(popup.getByRole('radio', { name: '含历史' })).toHaveFocus();
    expect(popup.getByRole('status')).toHaveTextContent('关系 0/2');
    expect(popup.getByText('当前时间和筛选条件下没有可见关系')).toBeVisible();
    const more = popup.getByText('更多条件', { exact: true });
    expect(more).toHaveTextContent('已启用 1 项筛选条件');
    fireEvent.click(more);
    expect(popup.getByRole('checkbox', { name: '显示人工猜想' })).toBeChecked();
    const category = popup.getByRole('combobox', { name: '关系类型' });
    expect(category).toHaveValue('OWNS');
    expect(within(category).getAllByRole('option').map(option => option.textContent)).toEqual(['不限', '归属与任职', '持有', '其他类型']);
    fireEvent.change(category, { target: { value: 'other' } });
    expect(popup.getByRole('status')).toHaveTextContent('实体 3/3关系 1/2');
    fireEvent.click(popup.getByRole('checkbox', { name: '只显示有可见连线的实体' }));
    expect(popup.getByRole('status')).toHaveTextContent('实体 2/3关系 1/2');
    fireEvent.click(popup.getByRole('button', { name: '清除筛选' }));
    expect(popup.getByRole('status')).toHaveTextContent('实体 3/3关系 2/2');
    expect(trigger).toHaveAccessibleDescription('已启用 0 项筛选条件');
    expect(within(category).queryByRole('option', { name: '持有' })).toBeNull();
  });

  it.each(['setIsScrubbing', 'setIsPlaying'] as const)('[F3] keeps the open filter in sync with timeline counts during %s', startMotion => {
    const snapshot = makeSnapshot({
      entities: [makeEntity({ id: 'early', first_seen_ts: 100 }), makeEntity({ id: 'late', first_seen_ts: 200 })],
      relations: [
        makeRelation({ id: 'late-link', from_entity: 'early', to_entity: 'late', display_valid_at_ts: 200, hidden: true }),
        makeRelation({ id: 'internal', from_entity: 'early', to_entity: 'early', raw_to_entity: 'merged', display_valid_at_ts: 100 }),
      ],
      layout: { version: 1, positions: { early: { x: 0, y: 0 }, late: { x: 300, y: 0 } } },
    });
    resetStore(snapshot);
    const state = useWorkbenchStore.getState();
    state.setAsOfTs(100);
    const count = vi.spyOn(timelineSelectors, 'selectVisibleCounts');
    const stage = vi.spyOn(canvasStage, 'CanvasStage');
    render(<><GraphCanvas onOpenMergeModal={vi.fn()} /><TimelineConsole expanded /></>);
    act(() => state[startMotion](true));
    const trigger = screen.getByRole('button', { name: '画布筛选' });
    const advance = (ts: number) => {
      const descriptors = stage.mock.lastCall![0];
      const renderCount = stage.mock.calls.length;
      act(() => state.setAsOfTs(ts));
      expect(stage.mock.calls).toHaveLength(renderCount);
      expect(stage.mock.lastCall![0].nodes).toBe(descriptors.nodes);
      expect(stage.mock.lastCall![0].edges).toBe(descriptors.edges);
    };
    const timelineCounts = screen.getByTestId('timeline-counts');
    count.mockClear();
    advance(110);
    expect(count.mock.calls.length).toBeGreaterThan(0);
    expect(count.mock.calls.every(([, expanded]) => expanded === true)).toBe(true);

    fireEvent.click(trigger);
    const form = within(screen.getByRole('dialog', { name: '画布筛选' }));
    const status = form.getByRole('status');
    expect(timelineCounts).toHaveTextContent('实体 1/2 · 关系 0/2');
    expect(status).toHaveTextContent('实体 1/2关系 0/2');
    expect(status).toHaveTextContent('当前时间和筛选条件下没有可见关系');

    advance(200);
    expect(timelineCounts).toHaveTextContent('实体 2/2 · 关系 1/2');
    expect(status).toHaveTextContent('实体 2/2关系 1/2');
    expect(status).not.toHaveTextContent('当前时间和筛选条件下没有可见关系');
  });

  it('[F2][F4][09] opens relation drafts with or without endpoints and keeps graph actions in the dock', async () => {
    const a = makeEntity({ id: 'a', hidden: true });
    const b = makeEntity({ id: 'b' });
    const fact = makeRelation({ id: 'f', from_entity: a.id, to_entity: b.id, hidden: true });
    const hypothesis = makeRelation({ id: 'h', from_entity: a.id, to_entity: b.id, raw_from_entity: 'a-member', is_unsourced_hypothesis: true });
    const internal = makeRelation({ id: 'i', from_entity: a.id, to_entity: a.id, raw_from_entity: 'a-member' });
    const snapshot = makeSnapshot({ entities: [a, b], relations: [fact, hypothesis, internal] });
    resetStore(snapshot);
    useWorkbenchStore.getState().setFilters({ hiddenObjects: 'omit' });
    const onOpenMergeModal = vi.fn();
    const onOpenAddRelation = vi.fn();
    const onOpenDeleteObjects = vi.fn();
    let finishVisibility!: (count: number) => void;
    const updateVisibility = vi.spyOn(useWorkbenchStore.getState(), 'updateVisibility')
      .mockImplementationOnce(() => new Promise(resolve => { finishVisibility = resolve; }))
      .mockResolvedValueOnce(2);
    render(<GraphCanvas {...{ onOpenMergeModal, onOpenAddRelation, onOpenDeleteObjects }}
      onOpenAddSource={vi.fn()} onOpenAddEntity={vi.fn()} />);
    const add = screen.getByRole('button', { name: '添加' });
    const merge = screen.getByRole('button', { name: '合并' });
    const remove = screen.getByRole('button', { name: '删除' });
    const hide = screen.getByRole('button', { name: '隐藏' });
    const conflict = within(screen.getByTestId('canvas-controls')).getByRole('button', { name: '冲突' });
    for (const [button, label, icon, hint] of [
      [hide, '隐藏', 'eye-off', '请先选中画布上的实体或关系以隐藏'],
      [merge, '合并', 'git-merge', '请在画布上仅选择 2 个及以上同类型实体'],
      [conflict, '冲突', 'swords', '请先选中 1 条关系检查冲突，或选中 2 条及以上关系标记冲突'],
      [remove, '删除', 'trash2', '请先选中画布上的实体或关系以永久删除'],
    ] as const) {
      expect(within(button).getByText(label, { exact: true })).toBeVisible();
      expect(button).toHaveAccessibleName(label);
      expect(button.querySelector(`svg.lucide-${icon}[aria-hidden="true"]`)).toBeInTheDocument();
      expect(button).toHaveAttribute('aria-disabled', 'true');
      expect(button).toHaveAccessibleDescription(hint);
    }
    expect(screen.queryByTestId('selection-toolbar')).toBeNull();

    function choose(label: string) {
      fireEvent.click(add);
      fireEvent.click(within(screen.getByRole('group', { name: '添加' })).getByRole('button', { name: label }));
    }
    choose('关系');
    expect(onOpenAddRelation).toHaveBeenLastCalledWith(undefined);
    act(() => useWorkbenchStore.setState({ selectedEntityIds: [a.id, b.id] }));
    choose('关系');
    expect(onOpenAddRelation).toHaveBeenLastCalledWith(undefined);
    expect(hide).toHaveAccessibleDescription('有选中项已不在当前画布，请重新选择或调整筛选');
    fireEvent.click(hide);
    expect(updateVisibility).not.toHaveBeenCalled();
    act(() => useWorkbenchStore.setState({ filters: { ...DEFAULT_FILTERS, hiddenObjects: 'fade' } }));
    choose('关系');
    expect(onOpenAddRelation).toHaveBeenLastCalledWith({ initialEndpoints: [a.id, b.id] });
    expect(within(screen.getByTestId('selection-toolbar')).queryByRole('button', { name: /合并|添加假设/ })).toBeNull();
    fireEvent.click(merge);
    expect(onOpenMergeModal).toHaveBeenCalledExactlyOnceWith([a.id, b.id]);

    const latestVersion = snapshot.version + 1;
    act(() => useWorkbenchStore.setState({ snapshot: { ...snapshot, version: latestVersion }, selectedRelationIds: [fact.id] }));
    expect(merge).toHaveAttribute('aria-disabled', 'true');
    expect(merge).toHaveAccessibleDescription('请取消选择关系，仅保留要合并的实体');
    expect(conflict).toHaveAttribute('aria-disabled', 'true');
    expect(conflict).toHaveAccessibleDescription('请取消选择实体，仅保留要检查或标记的关系');
    fireEvent.click(hide);
    fireEvent.click(hide);
    expect(hide).toHaveAttribute('aria-disabled', 'true');
    expect(hide).toHaveAccessibleDescription('正在更新所选对象的显示状态…');
    expect(remove).not.toHaveAttribute('aria-disabled');
    expect(updateVisibility).toHaveBeenCalledExactlyOnceWith(snapshot.case.id, {
      version: latestVersion, entities: [{ id: b.id, hidden: true }], relations: [],
    });
    await act(async () => finishVisibility(1));

    act(() => useWorkbenchStore.setState({ selectedEntityIds: [a.id] }));
    const restore = screen.getByRole('button', { name: '恢复显示' });
    expect(within(restore).getByText('恢复', { exact: true })).toBeVisible();
    expect(restore).toHaveAccessibleName('恢复显示');
    expect(restore.querySelector('svg.lucide-eye[aria-hidden="true"]')).toBeInTheDocument();
    expect(restore).toHaveAttribute('title', '恢复显示所选对象');
    await act(async () => { fireEvent.click(restore); });
    expect(updateVisibility).toHaveBeenLastCalledWith(snapshot.case.id, {
      version: latestVersion, entities: [{ id: a.id, hidden: false }], relations: [{ id: fact.id, hidden: false }],
    });

    act(() => useWorkbenchStore.setState({ selectedEntityIds: [], selectedRelationIds: [hypothesis.id] }));
    expect(screen.getByRole('button', { name: '隐藏' })).not.toHaveAttribute('aria-disabled');
    fireEvent.click(remove);
    expect(onOpenDeleteObjects).toHaveBeenCalledExactlyOnceWith({ entity_ids: [], relation_ids: ['h'] });
    act(() => useWorkbenchStore.setState({ selectedRelationIds: [fact.id, hypothesis.id], rightPanelOpen: false }));
    expect(within(screen.getByTestId('selection-toolbar')).queryByRole('button', { name: '标记冲突' })).toBeNull();
    expect(conflict).not.toHaveAttribute('aria-disabled');
    expect(conflict).toHaveAttribute('title', '将所选关系标记为冲突');
    fireEvent.click(conflict);
    expect(currentInspectorEntry(useWorkbenchStore.getState())).toEqual({
      kind: 'multi_relation', ids: [fact.id, hypothesis.id],
    });
    expect(useWorkbenchStore.getState().rightPanelOpen).toBe(true);
    act(() => useWorkbenchStore.getState().setSelection([], [fact.id, internal.id]));
    for (const button of [hide, conflict, remove]) {
      expect(button).toHaveAttribute('aria-disabled', 'true');
      expect(button).toHaveAccessibleDescription('有选中项已不在当前画布，请重新选择或调整筛选');
    }
    fireEvent.click(remove);
    expect(onOpenDeleteObjects).toHaveBeenCalledOnce();
  });

  it('[F2][F4] checks a single selected relation and clears status on selection changes', async () => {
    const relation = makeRelation({ id: 'r', from_entity: 'a', to_entity: 'b' });
    const other = { ...relation, id: 'other' };
    const snapshot = makeSnapshot({
      entities: [makeEntity({ id: 'a' }), makeEntity({ id: 'b' })], relations: [relation, other], version: 4,
    });
    resetStore(snapshot);
    let finishCheck!: () => void;
    const check = vi.spyOn(api, 'checkRelationConflicts').mockImplementation(() => new Promise(resolve => {
      finishCheck = () => resolve({
        relation_id: relation.id, version: snapshot.version, created_review_ids: [], existing_review_ids: [],
      });
    }));
    const button = () => within(screen.getByTestId('canvas-controls')).getByRole('button', { name: '冲突' });
    const select = (ids: string[]) => act(() => useWorkbenchStore.getState().setSelection([], ids));
    render(<GraphCanvas onOpenMergeModal={vi.fn()} onOpenDeleteObjects={vi.fn()} />);

    act(() => useWorkbenchStore.getState().setSelection(['a'], [relation.id]));
    expect(button()).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(button());
    expect(check).not.toHaveBeenCalled();

    select([relation.id]);
    expect(button()).not.toHaveAttribute('aria-disabled');
    expect(button()).toHaveAttribute('title', '检查所选关系的冲突');
    fireEvent.click(button());
    expect(button()).toHaveAttribute('aria-disabled', 'true');
    expect(button()).toHaveAccessibleDescription('正在检查冲突…');
    fireEvent.click(button());
    expect(check).toHaveBeenCalledExactlyOnceWith(snapshot.case.id, relation.id, { version: snapshot.version });
    expect(screen.getByRole('status')).toHaveClass('vt-layout-status');
    await act(async () => finishCheck());
    expect(screen.getByRole('status')).toHaveTextContent('未发现主张冲突。');

    select([]);
    expect(screen.queryByText('未发现主张冲突。')).toBeNull();
    select([relation.id]);
    fireEvent.click(button());
    select([relation.id, other.id]);
    expect(button()).toHaveAttribute('aria-disabled', 'true');
    expect(button()).toHaveAccessibleDescription('正在检查冲突…');
    expect(screen.getByRole('button', { name: '删除' })).not.toHaveAttribute('aria-disabled');
    fireEvent.click(button());
    expect(useWorkbenchStore.getState().rightPanelOpen).toBe(false);
    expect(check).toHaveBeenCalledTimes(2);
    select([relation.id]);
    await act(async () => finishCheck());
    expect(screen.queryByText('未发现主张冲突。')).toBeNull();
    expect(button()).not.toHaveAttribute('aria-disabled');

    act(() => useWorkbenchStore.setState({ appMode: 'fixture' }));
    expect(within(screen.getByTestId('canvas-controls')).queryByRole('button', { name: '冲突' })).toBeNull();
  });

  it('[F5] leaves the inspector closed when a path endpoint is missing or duplicated', () => {
    resetStore(makeSnapshot({ entities: ['a', 'b'].map(id => makeEntity({ id })) }));
    render(<GraphCanvas onOpenMergeModal={vi.fn()} />);
    const path = screen.getByRole('button', { name: '路径' });
    for (const [ids, reason] of [
      [['a', 'missing'], '有选中项在当前案件中已不存在，请重新选择'],
      [['a', 'a'], '选中项无效或重复，请重新选择'],
    ] as const) {
      act(() => useWorkbenchStore.setState({ selectedEntityIds: [...ids] }));
      fireEvent.keyDown(window, { key: 'p' });
      fireEvent.click(path);
      expect(useWorkbenchStore.getState()).toMatchObject({ rightPanelOpen: false, pathQuery: null });
      expect(path).toHaveAttribute('aria-disabled', 'true');
      expect(path).toHaveAccessibleDescription(reason);
    }
  });

  it('[F2][F3][F5] guards old canvas commands before React renders a changed case, selection or time', () => {
    const a = makeEntity({ id: 'a' });
    const b = makeEntity({ id: 'b', first_seen_ts: a.first_seen_ts + 1000 });
    const c = makeEntity({ id: 'c' });
    const ac = makeRelation({ id: 'ac', from_entity: 'a', to_entity: 'c' });
    const snapshot = makeSnapshot({ entities: [a, b, c], relations: [ac] });
    resetStore(snapshot);
    const updateVisibility = vi.spyOn(useWorkbenchStore.getState(), 'updateVisibility').mockResolvedValue(0);
    const onOpenMergeModal = vi.fn();
    const onOpenDeleteObjects = vi.fn();
    act(() => useWorkbenchStore.getState().setSelection(['a', 'b'], []));
    render(<GraphCanvas {...{ onOpenMergeModal, onOpenDeleteObjects }} />);
    const hide = screen.getByRole('button', { name: '隐藏' });
    const merge = screen.getByRole('button', { name: '合并' });
    const remove = screen.getByRole('button', { name: '删除' });
    act(() => {
      useWorkbenchStore.getState().setAsOfTs(a.first_seen_ts);
      fireEvent.click(hide);
      fireEvent.click(merge);
      fireEvent.click(remove);
    });
    expect(updateVisibility).not.toHaveBeenCalled();
    expect(onOpenMergeModal).not.toHaveBeenCalled();
    expect(onOpenDeleteObjects).not.toHaveBeenCalled();
    expect(merge).toHaveAccessibleDescription('有选中项已不在当前画布，请重新选择或调整筛选');

    act(() => {
      useWorkbenchStore.getState().setSelection(['a', 'c'], []);
      fireEvent.keyDown(window, { key: 'p' });
    });
    expect(useWorkbenchStore.getState()).toMatchObject({ rightPanelOpen: false, pathQuery: null });
    act(() => {
      useWorkbenchStore.setState({ activeCaseId: 'next-case' });
      fireEvent.keyDown(window, { key: 'p' });
      fireEvent.click(remove);
    });
    expect(useWorkbenchStore.getState()).toMatchObject({ rightPanelOpen: false, pathQuery: null });
    expect(onOpenDeleteObjects).not.toHaveBeenCalled();

    act(() => useWorkbenchStore.setState({ activeCaseId: snapshot.case.id, selectedRelationIds: [ac.id] }));
    act(() => {
      useWorkbenchStore.getState().setAsOfTs(b.first_seen_ts);
      fireEvent.keyDown(window, { key: 'p' });
    });
    expect(useWorkbenchStore.getState()).toMatchObject({
      rightPanelOpen: true, pathQuery: { fromId: a.id, toId: c.id },
    });
    expect(screen.getByTestId('path-active-banner')).toHaveTextContent('1 跳');
  });

  it('[F2][F5][09] keeps path in the dock and folds Q&A and layout undo into overflow at 780px', () => {
    const getRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('vt-canvas') ? new DOMRect(0, 0, 780, 500) : getRect.call(this);
    });
    resetStore(makeSnapshot({ entities: [makeEntity({ id: 'a' }), makeEntity({ id: 'b' })] }));
    useWorkbenchStore.setState({ canUndoLayout: true });
    render(<GraphCanvas onOpenMergeModal={vi.fn()} onOpenAddSource={vi.fn()} onOpenDeleteObjects={vi.fn()} />);
    const dock = within(screen.getByTestId('canvas-controls'));
    const path = dock.getByRole('button', { name: /^路径$/ });
    expect(path).toHaveAttribute('aria-disabled', 'true');
    expect(path).toHaveAccessibleDescription('请先选中画布上 2 个实体以查找关联路径');
    act(() => useWorkbenchStore.getState().setSelection(['a', 'b'], []));
    expect(path).not.toHaveAttribute('aria-disabled');
    expect(path).toHaveAttribute('title', '查找关联路径 (P)');
    expect(path).toHaveAttribute('aria-keyshortcuts', 'P');
    expect(screen.getByTestId('canvas-controls')).toHaveAttribute('data-compact', 'true');
    expect(dock.getByRole('button', { name: '排版' })).toHaveTextContent('排版');
    for (const name of ['手型平移 H', '添加', '隐藏', '合并', '删除', '排版', '放大', '适配视图', '聚焦选择', '清除选择']) {
      expect(dock.getByRole('button', { name })).toBeVisible();
    }
    expect(dock.queryByRole('button', { name: '问 AI' })).toBeNull();
    expect(dock.queryByRole('button', { name: '撤销排版' })).toBeNull();
    fireEvent.click(dock.getByRole('button', { name: '更多' }));
    const overflow = within(dock.getByRole('group', { name: '更多' }));
    expect(overflow.getByRole('button', { name: '问 AI' })).toBeEnabled();
    expect(overflow.queryByRole('button', { name: /^(路径|最短路径)$/ })).not.toBeInTheDocument();
    expect(overflow.queryByRole('button', { name: '撤销排版' })).not.toBeInTheDocument();
    fireEvent.click(dock.getByRole('button', { name: '排版' }));
    expect(within(dock.getByRole('group', { name: '排版方式' })).getByRole('button', { name: '撤销排版' })).toBeEnabled();
  });

  it('[F2][09] lifts a popup above the wrapped dock and clamps it to the canvas', () => {
    const close = vi.fn();
    const getRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('vt-canvas-overlays')) return new DOMRect(20, 10, 200, 400);
      if (this.classList.contains('vt-canvas-dock')) return new DOMRect(30, 340, 180, 60);
      if (this.classList.contains('vt-popup-anchor')) return new DOMRect(160, 370.5, 30, 24);
      if (this.classList.contains('vt-canvas-popup')) return new DOMRect(160, 260, 100, 100);
      return getRect.call(this);
    });
    render(
      <div className="vt-canvas-overlays">
        <div className="vt-canvas-dock">
          <div className="vt-popup-anchor">
            <CanvasPopup id="layout-options" label="排版方式" close={close}>
              <button type="button">相连实体集中排列</button>
            </CanvasPopup>
          </div>
        </div>
      </div>,
    );
    const menu = screen.getByRole('group', { name: '排版方式' });
    expect(menu.style.getPropertyValue('--vt-popup-lift')).toBe('31px');
    expect(menu.style.getPropertyValue('--vt-popup-shift-x')).toBe('-40px');
    expect(within(menu).getByRole('button')).toHaveFocus();
    const option = within(menu).getByRole('button');
    fireEvent.keyDown(option, { key: 'Escape', isComposing: true });
    expect(close).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(option, { key: 'Escape' })).toBe(false);
    expect(close).toHaveBeenCalledOnce();
  });

  it('[F1][F2][F5] retains view and path tools without writes or Q&A in fixture mode', () => {
    resetStore(makeSnapshot({ entities: [makeEntity({ id: 'a' }), makeEntity({ id: 'b' })] }));
    const saveLayout = vi.spyOn(useWorkbenchStore.getState(), 'updateLocalPositions');
    useWorkbenchStore.setState({
      appMode: 'fixture',
      rightPanelOpen: false,
      selectedEntityIds: ['a'],
    });
    render(<GraphCanvas onOpenMergeModal={vi.fn()} onOpenAddSource={vi.fn()} />);

    expect(screen.getByTestId('canvas-controls')).toBeVisible();
    expect(screen.getByRole('button', { name: '适配视图' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '放大' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '画布筛选' })).toBeEnabled();
    expect(within(screen.getByTestId('canvas-controls')).queryByRole('button', { name: /^添加$/ })).not.toBeInTheDocument();
    for (const name of ['隐藏', '合并', '冲突', '删除']) expect(screen.queryByRole('button', { name })).toBeNull();
    expect(screen.queryByRole('button', { name: '排版' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '问 AI' })).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'q' });
    expect(useWorkbenchStore.getState().rightPanelOpen).toBe(false);
    expect(useWorkbenchStore.getState().analysisPanelOpen).toBe(false);
    const path = within(screen.getByTestId('canvas-controls')).getByRole('button', { name: /^路径$/ });
    expect(path).toHaveAttribute('aria-disabled', 'true');
    act(() => useWorkbenchStore.getState().setSelection(['a', 'b'], []));
    expect(path).not.toHaveAttribute('aria-disabled');
    fireEvent.click(path);
    expect(useWorkbenchStore.getState()).toMatchObject({
      pathQuery: { fromId: 'a', toId: 'b' }, analysisPanelOpen: false, rightPanelOpen: true,
    });
    expect(saveLayout).not.toHaveBeenCalled();
    saveLayout.mockRestore();
  });

  it('[F2][F3][09] keeps preview gestures and captions separate from selection and inspection', async () => {
    const restoreMeasurements = mockFlowMeasurements();
    try {
      const positions = { a: { x: 0, y: 0 }, b: { x: 300, y: 0 } };
      const savedPositions = { ...positions, b: { x: 600, y: 0 } };
      resetStore(makeSnapshot({
        entities: [makeEntity({ id: 'a' }), makeEntity({ id: 'b' })],
        relations: [makeRelation({ id: 'ab', from_entity: 'a', to_entity: 'b' })],
        layout: { version: 1, positions },
      }));
      const state = useWorkbenchStore.getState();
      state.setSelection(['a', 'b'], []);
      state.startPath('a', 'b');
      function Column() {
        const inPreview = useWorkbenchStore(s => s.isPreview);
        return <><GraphCanvas onOpenMergeModal={vi.fn()} /><TimelineConsole expanded={false} inPreview={inPreview} /></>;
      }
      const view = render(<Column />);
      const node = screen.getByTestId('rf__node-a');
      const relation = await screen.findByTestId('relation-edge-ab');
      const edge = screen.getByTestId('rf__edge-ab');
      const pane = view.container.querySelector('.react-flow__pane')!;
      fireEvent.keyDown(window, { key: 'v' });
      expect(pane).toHaveClass('selection');
      fireEvent.keyDown(window, { key: 'Control', ctrlKey: true });
      const before = useWorkbenchStore.getState();
      await act(async () => {
        fireEvent.click(node, { ctrlKey: true });
        before.setPreview(true);
        useWorkbenchStore.setState({ localPositions: savedPositions });
      });
      fireEvent.keyUp(window, { key: 'Control' });
      expect(screen.queryByTestId('canvas-controls')).toBeNull();
      expect(screen.getByTestId('timeline-console')).toBeInTheDocument();
      expect(screen.queryByTestId('path-active-banner')).toBeNull();
      expect(pane).toHaveClass('draggable');
      expect(pane).not.toHaveClass('selection');
      expect(node).toHaveClass('selected');
      expect(node).not.toHaveAttribute('tabindex');
      expect(screen.getByTestId('rf__node-b')).toHaveStyle({ transform: 'translate(300px,0px)' });
      expect(edge).toHaveRole('img');
      expect(edge).not.toHaveAttribute('tabindex');
      expect(screen.getByTestId('relation-edge-highlight-ab')).toBeInTheDocument();

      const hit = relation.querySelector('.react-flow__edge-interaction')!;
      fireEvent.mouseEnter(hit, { clientX: 200, clientY: 30 });
      const caption = screen.getByTestId('relation-edge-label-ab');
      expect(caption).not.toHaveRole('button');
      const previewState = useWorkbenchStore.getState();
      await act(async () => {
        fireEvent.click(node);
        fireEvent.click(node, { metaKey: true });
        fireEvent.keyDown(node, { key: 'Enter' });
        fireEvent.click(hit);
        fireEvent.keyDown(edge, { key: ' ' });
        fireEvent.click(caption);
        fireEvent.click(pane);
        for (const key of ['p', 'q', 'h', 'v', 'Escape']) fireEvent.keyDown(window, { key });
      });
      expect(useWorkbenchStore.getState()).toMatchObject({
        selectedEntityIds: before.selectedEntityIds,
        selectedRelationIds: before.selectedRelationIds,
        pathQuery: before.pathQuery,
        inspectionTarget: previewState.inspectionTarget,
        inspectorHistoryBack: previewState.inspectorHistoryBack,
        analysisPanelOpen: previewState.analysisPanelOpen,
        localPositions: savedPositions,
      });
      expect(useWorkbenchStore.getState().inspectorHistoryBack).toBe(previewState.inspectorHistoryBack);
      act(() => before.setPreview(false));
      expect(screen.getByTestId('canvas-controls')).toBeInTheDocument();
      expect(pane).toHaveClass('selection');

      const releasePointerCapture = vi.fn();
      Object.assign(pane, { setPointerCapture: vi.fn(), releasePointerCapture, hasPointerCapture: () => true });
      vi.stubGlobal('PointerEvent', class extends MouseEvent {
        constructor(type: string, options: PointerEventInit) {
          super(type, options);
          Object.assign(this, { pointerId: options.pointerId, isPrimary: options.isPrimary, pointerType: options.pointerType });
        }
      });
      const boxPointer = { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0 };
      fireEvent(pane, new PointerEvent('pointerdown', { ...boxPointer, bubbles: true, clientX: 150, clientY: 150 }));
      fireEvent(pane, new PointerEvent('pointermove', { ...boxPointer, bubbles: true, clientX: 200, clientY: 200 }));
      expect(pane.querySelector('.react-flow__selection')).toBeInTheDocument();
      act(() => before.setPreview(true));
      expect(releasePointerCapture).toHaveBeenCalledWith(boxPointer.pointerId);
      expect(pane.querySelector('.react-flow__selection')).toBeNull();
    } finally {
      restoreMeasurements();
    }
  });

  it('[F2][F6] uses the same Q&A command for a live read-only sample', () => {
    const base = makeSnapshot({ entities: [makeEntity({ id: 'a' })] });
    resetStore({ ...base, case: { ...base.case, read_only: true, is_sample: true } });
    useWorkbenchStore.setState({ selectedEntityIds: ['a'] });
    render(<GraphCanvas onOpenMergeModal={vi.fn()} readOnly />);

    expect(screen.getByRole('button', { name: '问 AI' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '排版' })).toBeEnabled();
    fireEvent.keyDown(window, { key: 'q' });
    expect(useWorkbenchStore.getState().analysisPanelOpen).toBe(true);
  });

  it.each(['preview', 'fixture', 'non-sample', 'case mismatch'])(
    '[F2] hides temporary layout in %s', (mode) => {
      const base = makeSnapshot({ entities: [makeEntity({ id: 'a' })] });
      resetStore({ ...base, case: { ...base.case, read_only: true, is_sample: mode !== 'non-sample' } });
      useWorkbenchStore.setState({
        appMode: mode === 'fixture' ? 'fixture' : 'live',
        isPreview: mode === 'preview',
        activeCaseId: mode === 'case mismatch' ? 'other-case' : base.case.id,
      });
      render(<GraphCanvas onOpenMergeModal={vi.fn()} readOnly />);
      expect(screen.queryByRole('button', { name: '排版' })).toBeNull();
    },
  );

  it('[F2][F3] applies a sample worker result to visible coordinates and keeps local undo after a no-op or failure', async () => {
    const jobs = mockLayoutWorkers();
    const positions = { a: { x: 12, y: 50 }, b: { x: 300, y: 70 }, hidden: { x: 60, y: 200 } };
    const base = makeSnapshot({
      entities: ['a', 'b', 'hidden'].map((id) => makeEntity({ id, first_seen_ts: id === 'hidden' ? 400 : 100 })),
      relations: [makeRelation({ id: 'ab', from_entity: 'a', to_entity: 'b', display_valid_at_ts: 200 })],
      layout: { version: 1, positions },
    });
    const snapshot = { ...base, case: { ...base.case, read_only: true, is_sample: true } };
    resetStore();
    const fetch = mockSampleCaseReads(snapshot);
    await useWorkbenchStore.getState().selectCase(snapshot.case.id);
    useWorkbenchStore.setState({ asOfTs: 220 });
    fetch.mockClear();
    const routingProvider = vi.spyOn(routing, 'CanvasRoutingProvider');
    render(<GraphCanvas onOpenMergeModal={vi.fn()} readOnly />);
    const routedPositions = () => routingProvider.mock.lastCall![0].positions;
    const runLayered = () => {
      fireEvent.click(screen.getByRole('button', { name: '排版' }));
      fireEvent.click(screen.getByRole('button', { name: '按关系方向横向排列' }));
      return jobs.at(-1)!;
    };
    const first = runLayered();
    expect(first.postMessage.mock.calls[0][0]).toMatchObject({
      entities: [{ id: 'a' }, { id: 'b' }], relations: [{ from_entity: 'a', to_entity: 'b' }],
    });
    const changed = { ...positions, a: { x: 40, y: 60 } };
    act(() => first.reply({ positions: { ...changed, hidden: { x: 0, y: 0 } } }));
    expect(routedPositions()).toEqual(changed);
    expect(useWorkbenchStore.getState().canUndoLayout).toBe(true);
    expect(screen.getByTestId('rf__node-a')).toHaveStyle({ transform: 'translate(40px,60px)' });

    const noOp = runLayered();
    act(() => noOp.reply({ positions: changed }));
    const failed = runLayered();
    act(() => failed.reply({ positions: null }));
    expect(routedPositions()).toEqual(changed);
    expect(useWorkbenchStore.getState().canUndoLayout).toBe(true);

    const pending = runLayered();
    fireEvent.click(screen.getByRole('button', { name: '排版' }));
    fireEvent.click(screen.getByRole('button', { name: '撤销排版' }));
    act(() => pending.reply({ positions: changed }));
    expect(pending.terminate).toHaveBeenCalledOnce();
    expect(routedPositions()).toEqual(positions);
    expect(screen.queryByRole('button', { name: '更多' })).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().localPositions).toEqual(positions);
    expect(useWorkbenchStore.getState().canUndoLayout).toBe(false);
    await act(() => useWorkbenchStore.getState().selectCase(null));
  });

  it('[F2][F3] drops sample worker replies on visibility changes and resets the draft when reopening', async () => {
    const jobs = mockLayoutWorkers();
    const positions = { a: { x: 12, y: 50 }, b: { x: 300, y: 70 } };
    const base = makeSnapshot({
      entities: ['a', 'b'].map((id) => makeEntity({ id, first_seen_ts: 100 })),
      relations: [makeRelation({ id: 'ab', from_entity: 'a', to_entity: 'b', display_valid_at_ts: 200 })],
      layout: { version: 1, positions },
    });
    const snapshot = { ...base, case: { ...base.case, is_sample: true } };
    resetStore();
    const fetch = mockSampleCaseReads(snapshot);
    await useWorkbenchStore.getState().selectCase(snapshot.case.id);
    fetch.mockClear();
    const routingProvider = vi.spyOn(routing, 'CanvasRoutingProvider');
    render(<GraphCanvas onOpenMergeModal={vi.fn()} readOnly />);
    const runLayered = () => {
      fireEvent.click(screen.getByRole('button', { name: '排版' }));
      fireEvent.click(screen.getByRole('button', { name: '按关系方向横向排列' }));
      return jobs.at(-1)!;
    };
    const changed = { ...positions, a: { x: 40, y: 60 } };
    const visibilityJob = runLayered();
    act(() => {
      useWorkbenchStore.setState({ asOfTs: 150 });
      visibilityJob.reply({ positions: changed });
    });
    expect(visibilityJob.terminate).toHaveBeenCalledOnce();
    expect(routingProvider.mock.lastCall![0].positions).toEqual(positions);
    act(() => useWorkbenchStore.setState({ asOfTs: null }));

    const rangeJob = runLayered();
    act(() => {
      useWorkbenchStore.getState().setTimelineRange({ minTs: 100, maxTs: 150 });
      rangeJob.reply({ positions: changed });
    });
    expect(rangeJob.terminate).toHaveBeenCalledOnce();
    expect(routingProvider.mock.lastCall![0].positions).toEqual(positions);
    act(() => useWorkbenchStore.getState().setTimelineRange(null));

    const stale = runLayered();
    const completed = runLayered();
    act(() => stale.reply({ positions: changed }));
    expect(stale.terminate).toHaveBeenCalledOnce();
    expect(routingProvider.mock.lastCall![0].positions).toEqual(positions);
    act(() => completed.reply({ positions: changed }));
    expect(routingProvider.mock.lastCall![0].positions).toEqual(changed);
    const previewJob = runLayered();
    act(() => useWorkbenchStore.getState().setPreview(true));
    expect(screen.queryByRole('button', { name: '排版' })).toBeNull();
    expect(routingProvider.mock.lastCall![0].positions).toEqual(changed);
    act(() => useWorkbenchStore.getState().setPreview(false));
    act(() => previewJob.reply({ positions: { ...changed, a: { x: 55, y: 90 } } }));
    expect(previewJob.terminate).toHaveBeenCalledOnce();
    expect(routingProvider.mock.lastCall![0].positions).toEqual(changed);
    fireEvent.click(screen.getByRole('button', { name: '排版' }));
    fireEvent.click(screen.getByRole('button', { name: '撤销排版' }));
    expect(routingProvider.mock.lastCall![0].positions).toEqual(positions);
    expect(useWorkbenchStore.getState().localPositions).toEqual(positions);
    expect(useWorkbenchStore.getState().canUndoLayout).toBe(false);
    expect(fetch).not.toHaveBeenCalled();

    const second = runLayered();
    act(() => second.reply({ positions: changed }));
    expect(routingProvider.mock.lastCall![0].positions).toEqual(changed);
    expect(useWorkbenchStore.getState().canUndoLayout).toBe(true);
    const sessionJob = runLayered();
    await act(async () => {
      await useWorkbenchStore.getState().selectCase(null);
      await useWorkbenchStore.getState().selectCase(snapshot.case.id);
      sessionJob.reply({ positions: changed });
    });
    expect(sessionJob.terminate).toHaveBeenCalledOnce();
    expect(routingProvider.mock.lastCall![0].positions).toEqual(positions);
    expect(useWorkbenchStore.getState().canUndoLayout).toBe(false);
    expect(screen.queryByRole('button', { name: '更多' })).toBeNull();
    await act(() => useWorkbenchStore.getState().selectCase(null));
  });

  it('[F3] suspends routing during store-driven scrubbing and playback without changing its positions', () => {
    const fixture = makeSnapshot({
      entities: [makeEntity({ id: 'a', first_seen_ts: 100 }), makeEntity({ id: 'b', first_seen_ts: 300 })],
      layout: { version: 1, positions: { a: { x: 0, y: 0 }, b: { x: 200, y: 0 } } },
    });
    resetStore(fixture);
    const provider = vi.spyOn(routing, 'CanvasRoutingProvider');
    render(<GraphCanvas onOpenMergeModal={vi.fn()} />);
    const initial = provider.mock.lastCall![0].positions;
    act(() => useWorkbenchStore.getState().setIsScrubbing(true));
    expect(provider.mock.lastCall![0]).toMatchObject({ suspended: true });
    act(() => useWorkbenchStore.getState().setAsOfTs(100));
    expect(provider.mock.lastCall![0].positions).toBe(initial);
    act(() => useWorkbenchStore.getState().setIsScrubbing(false));
    expect(provider.mock.lastCall![0].suspended).toBe(false);
    act(() => useWorkbenchStore.getState().setIsPlaying(true));
    expect(provider.mock.lastCall![0].suspended).toBe(true);
    act(() => useWorkbenchStore.getState().setIsPlaying(false));
    expect(provider.mock.lastCall![0].suspended).toBe(false);
  });

  it('[F3] retains the flow wrappers while scrubbing, removes hidden tab stops and commits the final visible set', async () => {
    const fixture = makeSnapshot({
      entities: [makeEntity({ id: 'early', first_seen_ts: 100 }), makeEntity({ id: 'late', first_seen_ts: 200 })],
      relations: [makeRelation({ id: 'late-link', from_entity: 'early', to_entity: 'late', display_valid_at_ts: 200 })],
      layout: { version: 1, positions: { early: { x: 0, y: 0 }, late: { x: 300, y: 0 } } },
    });
    resetStore(fixture);
    useWorkbenchStore.setState({ asOfTs: 100 });
    const restoreMeasurements = mockFlowMeasurements();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(async () => { render(<GraphCanvas onOpenMergeModal={vi.fn()} />); });
      expect(screen.queryByTestId('rf__node-late')).toBeNull();
      await act(async () => { useWorkbenchStore.getState().setIsScrubbing(true); });
      const late = screen.getByTestId('rf__node-late');
      const edge = screen.getByTestId('rf__edge-late-link');
      for (const item of [late, edge]) {
        expect(item).toHaveAttribute('data-time-hidden');
        expect(item).toHaveAttribute('tabindex', '-1');
      }
      act(() => useWorkbenchStore.getState().setAsOfTs(200));
      expect(screen.getByTestId('rf__node-late')).toBe(late);
      expect(screen.getByTestId('rf__edge-late-link')).toBe(edge);
      for (const item of [late, edge]) {
        expect(item).not.toHaveAttribute('data-time-hidden');
        expect(item).toHaveAttribute('tabindex', '0');
      }
      act(() => late.focus());
      expect(late).toHaveFocus();
      act(() => useWorkbenchStore.getState().setIsScrubbing(false, 100));
      expect(late).not.toHaveFocus();
      expect(late).toHaveAttribute('tabindex', '-1');
      act(() => vi.advanceTimersByTime(149));
      expect(screen.getByTestId('rf__node-late')).toBe(late);
      act(() => vi.advanceTimersByTime(1));
      expect(screen.queryByTestId('rf__node-late')).toBeNull();
      expect(screen.queryByTestId('rf__edge-late-link')).toBeNull();
      expect(screen.getByTestId('rf__node-early')).not.toHaveAttribute('data-time-hidden');
    } finally {
      cleanup();
      restoreMeasurements();
      vi.useRealTimers();
    }
  });

  it('[F2] reports a large routing timeout, retries changed geometry and reuses routes across LODs', () => {
    const jobs = mockLayoutWorkers();
    const restoreMeasurements = mockFlowMeasurements();
    const positions = { a: { x: 0, y: 0 }, b: { x: 260, y: 0 } };
    const fixture = makeSnapshot({
      entities: [makeEntity({ id: 'a' }), makeEntity({ id: 'b' })],
      relations: Array.from({ length: 2000 }, (_, i) => makeRelation({ id: `r-${i}`, from_entity: 'a', to_entity: 'b' })),
      layout: { version: 1, positions },
    });
    resetStore(fixture);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    function Stage({ offset = 0 }: { offset?: number }) {
      const flow = useRef<HTMLDivElement>(null);
      const store = useStoreApi();
      return <CanvasStage flow={flow} onCardSizes={vi.fn()} inPreview={false} mode="pan"
        workbenchStyle="temporal_graph" routingSuspended={false}
        positions={{ ...positions, a: { x: offset, y: 0 } }}>
        <button onClick={() => store.setState({ transform: [0, 0, 0.2] })}>Zoom</button>
      </CanvasStage>;
    }
    const stage = (offset: number) => <ReactFlowProvider><Stage offset={offset} /></ReactFlowProvider>;
    try {
      const { container, rerender } = render(stage(0));
      const status = container.querySelector('[data-canvas-routing]');
      act(() => vi.advanceTimersByTime(80));
      expect(jobs).toHaveLength(1);
      expect(jobs[0].postMessage).toHaveBeenCalledWith(expect.objectContaining({ orthogonal: true }));
      act(() => vi.advanceTimersByTime(9_000));
      expect(jobs[0].terminate).toHaveBeenCalledOnce();
      expect(status).toHaveAttribute('data-canvas-routing', 'degraded');
      rerender(stage(12));
      act(() => vi.advanceTimersByTime(80));
      expect(jobs).toHaveLength(2);
      const { generation, caseId, scene } = jobs[1].postMessage.mock.lastCall![0];
      expect(scene.obstacles.a.x).toBe(12);
      act(() => jobs[1].reply({ generation, caseId, band: scene.band, routes: [], orthogonal: true }));
      fireEvent.click(screen.getByRole('button', { name: 'Zoom' }));
      expect(container.querySelector('.react-flow')).toHaveAttribute('data-lod', 'dot');
      act(() => vi.advanceTimersByTime(80));
      expect(jobs).toHaveLength(2);
      expect(jobs[1].postMessage).toHaveBeenCalledOnce();
    } finally {
      cleanup();
      restoreMeasurements();
      vi.useRealTimers();
    }
  });

  it('[F3] keeps routing suspended until 150 ms after the last keyboard step', () => {
    const fixture = makeSnapshot({
      entities: [makeEntity({ id: 'a', first_seen_ts: 100 }), makeEntity({ id: 'b', first_seen_ts: 200 }),
        makeEntity({ id: 'c', first_seen_ts: 300 })],
      layout: { version: 1, positions: { a: { x: 0, y: 0 }, b: { x: 200, y: 0 }, c: { x: 400, y: 0 } } },
    });
    resetStore(fixture);
    useWorkbenchStore.setState({ asOfTs: 100 });
    const provider = vi.spyOn(routing, 'CanvasRoutingProvider');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      render(<><GraphCanvas onOpenMergeModal={vi.fn()} /><TimelineConsole expanded={false} /></>);
      const slider = screen.getByTestId('timeline-slider');
      expect(provider.mock.lastCall![0].suspended).toBe(false);
      fireEvent.keyDown(slider, { key: 'ArrowRight' });
      expect(provider.mock.lastCall![0].suspended).toBe(true);
      act(() => vi.advanceTimersByTime(100));
      fireEvent.keyDown(slider, { key: 'ArrowRight', repeat: true });
      act(() => vi.advanceTimersByTime(149));
      expect(provider.mock.lastCall![0].suspended).toBe(true);
      expect(useWorkbenchStore.getState().settledAsOfTs).toBe(100);
      act(() => vi.advanceTimersByTime(1));
      expect(provider.mock.lastCall![0].suspended).toBe(false);
      expect(useWorkbenchStore.getState().asOfTs).toBeGreaterThan(100);
    } finally {
      vi.useRealTimers();
    }
  });

  it('[F3] suspends canvas routing when the sibling spine is dragged or played', () => {
    resetStore(makeSnapshot({
      entities: [makeEntity({ id: 'a', first_seen_ts: 100 }), makeEntity({ id: 'b', first_seen_ts: 300 })],
    }));
    const provider = vi.spyOn(routing, 'CanvasRoutingProvider');
    render(<div>
      <GraphCanvas onOpenMergeModal={vi.fn()} />
      <TimelineConsole expanded={false} />
    </div>);
    const slider = screen.getByTestId('timeline-slider');
    expect(screen.getByTestId('graph-canvas')).not.toContainElement(slider);
    Object.assign(slider, { setPointerCapture: vi.fn() });
    fireEvent(slider, Object.assign(new MouseEvent('pointerdown', { bubbles: true, button: 0 }), {
      isPrimary: true, pointerId: 1,
    }));
    fireEvent.change(slider, { target: { value: '200' } });
    expect(provider.mock.lastCall![0].suspended).toBe(true);
    fireEvent.pointerUp(slider);
    expect(provider.mock.lastCall![0].suspended).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '播放' }));
    expect(provider.mock.lastCall![0].suspended).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '暂停' }));
    expect(provider.mock.lastCall![0].suspended).toBe(false);
  });

  function startCanvasDrag(group = false, event: MouseEvent | TouchEvent = new MouseEvent('mousemove')) {
    const snapshot = makeSnapshot({
      entities: ['a', 'b', 'c'].map(id => makeEntity({ id })),
      layout: { version: 1, positions: { a: { x: 0, y: 0 }, b: { x: 300, y: 0 }, c: { x: 600, y: 0 } } },
    });
    resetStore(snapshot);
    const write = vi.spyOn(useWorkbenchStore.getState(), 'updateLocalPositions');
    const stage = vi.spyOn(canvasStage, 'CanvasStage');
    render(<GraphCanvas onOpenMergeModal={vi.fn()} />);
    const props = () => stage.mock.lastCall![0];
    const [a, b] = props().nodes!;
    const dragged = group ? [a, b] : [a];
    const stop = (positions: Positions) => {
      const nodes = dragged.filter(node => Object.hasOwn(positions, node.id))
        .map(node => ({ ...node, position: positions[node.id], dragging: false }));
      act(() => props().onNodeDragStop!(event, nodes[0], nodes));
    };
    const change = (...changes: NodeChange<EntityFlowNode>[]) => act(() => props().onNodesChange!(changes));
    const layout = screen.getByRole('button', { name: '排版' });
    const moved = { x: 40, y: 60 };
    expect(layout).toBeEnabled();
    act(() => props().onNodeDragStart!(event, a, dragged));
    change({ type: 'position', id: a.id, position: moved, dragging: true });
    expect(props().routingSuspended).toBe(true);
    expect(layout).toBeDisabled();
    expect(write).not.toHaveBeenCalled();
    return { a, b, snapshot, props, write, change, moved, stop, layout };
  }

  it('[F2][09] completes a two-pointer abort using its final position batch alone', () => {
    const { a, props, write, change, moved, layout } = startCanvasDrag();
    change({ type: 'position', id: 'c', position: { x: 900, y: 20 }, dragging: false });
    expect(props().routingSuspended).toBe(true);
    expect(write).not.toHaveBeenCalled();
    change(
      { type: 'position', id: a.id, position: moved, dragging: false },
      { type: 'position', id: 'c', position: { x: 900, y: 20 }, dragging: false },
    );
    expect(props().routingSuspended).toBe(false);
    expect(layout).toBeEnabled();
    expect(write).toHaveBeenCalledExactlyOnceWith({ a: moved }, { persist: true, saveUndo: true, operation: 'move' });
  });

  it('[F2][09] saves a normal group drag once even when React Flow calls drag stop after the final batch', () => {
    const { a, b, props, write, change, moved, stop } = startCanvasDrag(true);
    const movedB = { x: 340, y: 60 };
    change(
      { type: 'position', id: a.id, position: moved, dragging: false },
      { type: 'position', id: b.id, position: movedB, dragging: false },
    );
    stop({ a: moved, b: movedB });
    expect(props().routingSuspended).toBe(false);
    expect(write).toHaveBeenCalledExactlyOnceWith(
      { a: moved, b: movedB }, { persist: true, saveUndo: true, operation: 'move' },
    );
  });

  it('[F2][09] ends a drag with a positionless final without persisting its preview', () => {
    const { a, props, write, change, layout } = startCanvasDrag();
    change({ type: 'position', id: a.id, dragging: false });
    expect(props().routingSuspended).toBe(false);
    expect(layout).toBeEnabled();
    expect(props().nodes!.find(node => node.id === a.id)?.position).toEqual(a.position);
    expect(write).not.toHaveBeenCalled();
  });

  it('[F2][09] resumes routing when the grabbed entity disappears without any drag callbacks', () => {
    const { a, snapshot, props, write, change, moved, layout } = startCanvasDrag();
    act(() => useWorkbenchStore.setState({ snapshot: {
      ...snapshot, version: snapshot.version + 1, entities: snapshot.entities.filter(entity => entity.id !== a.id),
    } }));
    expect(props().nodes!.some(node => node.id === a.id)).toBe(false);
    expect(props().routingSuspended).toBe(false);
    expect(layout).toBeEnabled();
    change({ type: 'position', id: a.id, position: moved, dragging: false });
    expect(write).not.toHaveBeenCalled();
    const keyboard = { x: 305, y: 0 };
    change({ type: 'position', id: 'b', position: keyboard, dragging: false });
    expect(write).toHaveBeenCalledExactlyOnceWith({ b: keyboard }, { persist: true, saveUndo: true, operation: 'move' });
  });

  it('[F2][09] persists only the live member of a group when another member is deleted', () => {
    const { a, b, snapshot, props, write, change, moved, stop } = startCanvasDrag(true);
    act(() => useWorkbenchStore.setState({ snapshot: {
      ...snapshot, version: snapshot.version + 1, entities: snapshot.entities.filter(entity => entity.id !== b.id),
    } }));
    change(
      { type: 'position', id: a.id, position: moved, dragging: false },
      { type: 'position', id: b.id, position: { x: 340, y: 60 }, dragging: false },
    );
    stop({ a: moved });
    expect(props().routingSuspended).toBe(false);
    expect(write).toHaveBeenCalledExactlyOnceWith({ a: moved }, { persist: true, saveUndo: true, operation: 'move' });
  });

  it('[F2][09] ignores late positions after Escape and keeps keyboard movement available after release', () => {
    const { a, props, write, change, moved, stop, layout } = startCanvasDrag();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(props().routingSuspended).toBe(false);
    expect(layout).toBeEnabled();
    change({ type: 'position', id: a.id, position: moved, dragging: true });
    change({ type: 'position', id: a.id, position: moved, dragging: false });
    stop({ a: moved });
    expect(write).not.toHaveBeenCalled();
    expect(props().nodes!.find(node => node.id === a.id)?.position).toEqual(a.position);
    const keyboard = { x: 5, y: 0 };
    change({ type: 'position', id: a.id, position: keyboard, dragging: false });
    expect(write).toHaveBeenCalledExactlyOnceWith({ a: keyboard }, { persist: true, saveUndo: true, operation: 'move' });
  });

  it('[F2][09] ignores both finals when a cancelled touch drag releases its pointers separately', async () => {
    const { a, write, change, moved } = startCanvasDrag(false, new TouchEvent('touchmove'));
    fireEvent.keyDown(window, { key: 'Escape' });
    const final = { type: 'position' as const, id: a.id, position: moved, dragging: false };
    fireEvent.touchEnd(window, { touches: [{}] });
    change(final);
    await Promise.resolve();
    fireEvent.touchEnd(window, { touches: [] });
    change(final);
    expect(write).not.toHaveBeenCalled();
    await new Promise(resolve => setTimeout(resolve, 0));
    const keyboard = { x: 5, y: 0 };
    change({ ...final, position: keyboard });
    expect(write).toHaveBeenCalledExactlyOnceWith({ a: keyboard }, { persist: true, saveUndo: true, operation: 'move' });
  });

  it('[F2] cancels a 300-node job when another layout wins and ignores its late reply', () => {
    const jobs = mockLayoutWorkers();
    const entities = Array.from({ length: 300 }, (_, i) => makeEntity({ id: `n-${i}` }));
    const positions = Object.fromEntries(entities.map(({ id }, i) => [id, { x: i * 200, y: 0 }]));
    resetStore(makeSnapshot({ entities, layout: { version: 1, positions } }));
    const write = mockLayoutWrites();
    render(<GraphCanvas onOpenMergeModal={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '排版' }));
    expect(jobs).toHaveLength(0);
    expect(write).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '相连实体集中排列' }));
    expect(screen.getByText('正在计算排版…')).toBeVisible();
    const job = jobs[0];
    expect(job.postMessage.mock.calls[0][0]).toMatchObject({ mode: { kind: 'grouped' }, relations: [] });
    expect(job.postMessage.mock.calls[0][0].entities).toHaveLength(300);
    fireEvent.click(screen.getByRole('button', { name: '排版' }));
    expect(screen.getByRole('button', { name: '按关系方向横向排列' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '按实体类型排列' }));
    expect(job.terminate).toHaveBeenCalledTimes(1);
    act(() => jobs[1].reply({ positions: { ...positions, 'n-1': { x: 300, y: 60 } } }));
    const winning = useWorkbenchStore.getState().localPositions;
    expect(winning['n-1']).toEqual({ x: 300, y: 60 });
    act(() => job.reply({ positions }));
    expect(useWorkbenchStore.getState().localPositions).toBe(winning);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it.each(['Esc', 'time', 'relations', 'filter before render', 'navigation', 'session', 'failure', 'no-op'])(
    '[F2] leaves the layout and undo unchanged after %s during a layered job', (reason) => {
      const jobs = mockLayoutWorkers();
      const entities = ['a', 'b', 'hidden'].map((id) => makeEntity({ id, first_seen_ts: id === 'hidden' ? 400 : 100 }));
      const relations = [makeRelation({ id: 'ab', from_entity: 'a', to_entity: 'b', display_valid_at_ts: 200 })];
      const positions = { a: { x: 12, y: 50 }, b: { x: 300, y: 70 }, hidden: { x: 60, y: 200 } };
      const snapshot = makeSnapshot({ entities, relations, layout: { version: 1, positions } });
      resetStore(snapshot);
      useWorkbenchStore.setState({ asOfTs: 220, selectedEntityIds: ['a'] });
      const write = mockLayoutWrites();
      render(<GraphCanvas onOpenMergeModal={vi.fn()} />);
      fireEvent.click(screen.getByRole('button', { name: '排版' }));
      fireEvent.click(screen.getByRole('button', { name: '按关系方向横向排列' }));
      expect(screen.getByRole('button', { name: '排版' })).toHaveFocus();
      expect(screen.getByText('正在计算排版…')).toBeVisible();
      expect(jobs[0].postMessage.mock.calls[0][0]).toMatchObject({
        entities: [{ id: 'a' }, { id: 'b' }], relations: [{ from_entity: 'a', to_entity: 'b' }],
      });
      const late = { positions: { a: { x: 99, y: 11 }, b: { x: 390, y: 11 }, hidden: { x: 0, y: 0 } } };
      if (reason === 'Esc') {
        fireEvent.keyDown(window, { key: 'Escape' });
        expect(useWorkbenchStore.getState().selectedEntityIds).toEqual(['a']);
      }
      if (reason === 'time') act(() => useWorkbenchStore.setState({ asOfTs: 400 }));
      if (reason === 'relations') act(() => useWorkbenchStore.setState({ asOfTs: 150 }));
      if (reason === 'filter before render') act(() => {
        const { filters } = useWorkbenchStore.getState();
        useWorkbenchStore.setState({ filters: { ...filters, tiers: { ...filters.tiers, 2: false } } });
        jobs[0].reply(late);
      });
      if (reason === 'navigation' || reason === 'session') act(() => {
        useWorkbenchStore.setState(reason === 'navigation' ? { activeCaseId: 'other-case' } : { activeCaseId: null, snapshot: null });
        useWorkbenchStore.setState({ activeCaseId: snapshot.case.id, snapshot });
      });
      act(() => jobs[0].reply(reason === 'failure' ? { positions: { a: { x: NaN, y: 0 } } }
        : reason === 'no-op' ? { positions } : late));
      expect(jobs[0].terminate).toHaveBeenCalledTimes(1);
      expect(screen.queryByText('正在计算排版…')).toBeNull();
      if (reason === 'failure') expect(screen.getByRole('status')).toHaveTextContent('排版计算失败');
      expect(write).not.toHaveBeenCalled();
      expect(useWorkbenchStore.getState().localPositions).toEqual(positions);
      expect(useWorkbenchStore.getState().layoutUndoPositions).toBeNull();
    },
  );

  it('[F2][F5] sends rendered path and hypothesis links while preserving hidden positions', () => {
    const jobs = mockLayoutWorkers();
    const entities = [
      makeEntity({ id: 'a', type: 'Person', first_seen_ts: 100 }),
      makeEntity({ id: 'b', type: 'Organization', first_seen_ts: 400 }),
      makeEntity({ id: 'hidden', type: 'Location', first_seen_ts: 100 }),
    ];
    const relations = [makeRelation({ id: 'ab', from_entity: 'a', to_entity: 'b', display_valid_at_ts: 100, best_source_tier: 1 }),
      makeRelation({ id: 'hidden', from_entity: 'a', to_entity: 'hidden', display_valid_at_ts: 100 }),
      makeRelation({ id: 'ba', from_entity: 'b', to_entity: 'a', statement: '推定',
        display_valid_at_ts: 100, is_unsourced_hypothesis: true })];
    const positions = { a: { x: 10, y: 60 }, b: { x: 300, y: 70 }, hidden: { x: 60, y: 200 } };
    resetStore(makeSnapshot({ entities, relations, layout: { version: 1, positions } }));
    const state = useWorkbenchStore.getState();
    useWorkbenchStore.setState({
      asOfTs: 220,
      filters: { ...state.filters, entityTypes: { ...state.filters.entityTypes, Location: false },
        tiers: { ...state.filters.tiers, 1: false } },
      pathQuery: { fromId: 'a', toId: 'b', includeHistory: true, includeHypotheses: false },
    });
    const write = mockLayoutWrites();
    render(<GraphCanvas onOpenMergeModal={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '排版' }));
    fireEvent.click(screen.getByRole('button', { name: '按关系方向横向排列' }));
    expect(jobs[0].postMessage.mock.calls[0][0]).toMatchObject({
      entities: [{ id: 'a' }, { id: 'b' }], relations: [{ from_entity: 'a', to_entity: 'b' }, { from_entity: 'b', to_entity: 'a' }],
    });
    const changed = { a: { x: 40, y: 60 }, b: { x: 130, y: 65 } };
    act(() => jobs[0].reply({ positions: { ...changed, hidden: { x: 0, y: 0 } } }));
    expect(write).toHaveBeenCalledExactlyOnceWith({ ...changed, hidden: positions.hidden },
      { persist: true, saveUndo: true, operation: 'relayout' });
  });

  it('hydrates initial layout, supports relayout + 1-step undo, and executes P/Q/Esc shortcuts', async () => {
    const e1 = makeEntity({ id: 'e1', name: '甲', type: 'Person' });
    const e2 = makeEntity({ id: 'e2', name: '乙', type: 'Person' });
    const e3 = makeEntity({ id: 'e3', name: '丙', type: 'Organization' });
    const f12 = makeRelation({ id: 'f12', from_entity: 'e1', to_entity: 'e2', relation_type: '认识' });
    const f23 = makeRelation({ id: 'f23', from_entity: 'e2', to_entity: 'e3', relation_type: '任职' });

    const snap = makeSnapshot({
      entities: [e1, e2, e3],
      relations: [f12, f23],
    });
    resetStore(snap);
    const updatePositionsSpy = mockLayoutWrites();
    const onOpenMergeModal = vi.fn();
    render(
      <GraphCanvas
        onOpenMergeModal={onOpenMergeModal}
        onOpenAddSource={vi.fn()}
      />,
    );

    // Initial layout hydrated without mutating snapshot, and persisted (P1-1)
    await waitFor(() => {
      const positions = useWorkbenchStore.getState().localPositions;
      expect(Object.keys(positions)).toHaveLength(3);
      expect(updatePositionsSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          e1: expect.objectContaining({ x: expect.any(Number), y: expect.any(Number) }),
          e2: expect.objectContaining({ x: expect.any(Number), y: expect.any(Number) }),
          e3: expect.objectContaining({ x: expect.any(Number), y: expect.any(Number) }),
        }),
        { persist: true, operation: 'anchor' },
      );
    });

    // Anchor a new entity without moving existing entities, and persist (P1-1)
    const beforeE1 = { ...useWorkbenchStore.getState().localPositions.e1 };
    const e4 = makeEntity({ id: 'e4', name: '丁', type: 'Location' });
    updatePositionsSpy.mockClear();
    act(() => {
      useWorkbenchStore.setState({
        snapshot: makeSnapshot({
          version: 2,
          entities: [e1, e2, e3, e4],
          relations: [f12, f23, makeRelation({ id: 'f34', from_entity: 'e3', to_entity: 'e4' })],
        }),
      });
    });

    await waitFor(() => {
      const positions = useWorkbenchStore.getState().localPositions;
      expect(positions.e4).toBeDefined();
      expect(positions.e1).toEqual(beforeE1);
      expect(updatePositionsSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          e4: expect.objectContaining({ x: expect.any(Number), y: expect.any(Number) }),
        }),
        { persist: true, operation: 'anchor' },
      );
    });
    // Relayout + 1-step undo
    fireEvent.click(screen.getByRole('button', { name: '排版' }));
    fireEvent.click(screen.getByRole('button', { name: '相连实体集中排列' }));
    expect(updatePositionsSpy).toHaveBeenLastCalledWith(expect.any(Object),
      { persist: true, saveUndo: true, operation: 'relayout' });
    fireEvent.click(screen.getByRole('button', { name: '排版' }));
    fireEvent.click(screen.getByRole('button', { name: '撤销排版' }));
    await waitFor(() => {
      expect(useWorkbenchStore.getState().layoutUndoPositions).toBeNull();
    });

    // Select 2 same-type entities -> SelectionToolbar actions & P/Q/Esc shortcuts
    act(() => {
      useWorkbenchStore.getState().setSelection(['e1', 'e2'], []);
    });
    await waitFor(() => {
      expect(screen.getByTestId('selection-toolbar')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '合并' }));
    expect(onOpenMergeModal).toHaveBeenCalledWith(['e1', 'e2']);

    // Press P -> shortest path banner appears
    fireEvent.keyDown(window, { key: 'p' });
    await waitFor(() => {
      expect(useWorkbenchStore.getState().pathQuery).toEqual({
        fromId: 'e1',
        toId: 'e2',
        includeHistory: true,
        includeHypotheses: false,
      });
      expect(screen.getByTestId('path-active-banner')).toHaveTextContent('1 跳');
    });

    // Press Q -> opens standalone analysis
    fireEvent.keyDown(window, { key: 'q' });
    expect(useWorkbenchStore.getState()).toMatchObject({
      analysisPanelOpen: true, rightPanelOpen: false, analysisHintIds: ['e1', 'e2'],
    });

    // Press Esc -> clears selection & path
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(useWorkbenchStore.getState().selectedEntityIds).toEqual([]);
      expect(useWorkbenchStore.getState().pathQuery).toBeNull();
    });
  });

  it('[F2] lays out around exactly one visible selected entity, preserves the camera and supports undo', () => {
    const entities = ['a', 'b', 'c'].map((id) => makeEntity({ id }));
    const relations = [makeRelation({ id: 'ab', from_entity: 'a', to_entity: 'b' })];
    const positions = { a: { x: 10, y: 50 }, b: { x: 250, y: 0 }, c: { x: 55, y: 200 } };
    resetStore(makeSnapshot({ entities, relations, layout: { version: 1, positions } }));
    useWorkbenchStore.setState({ selectedEntityIds: ['a', 'b'] });
    const write = mockLayoutWrites();
    const view = render(<GraphCanvas onOpenMergeModal={vi.fn()} onOpenAddSource={vi.fn()} />);
    const camera = () => view.container.querySelector<HTMLElement>('.react-flow__viewport')!.style.transform;
    const before = camera();
    const trigger = screen.getByRole('button', { name: '排版' });
    fireEvent.click(trigger);
    expect(screen.getByRole('button', { name: '围绕选中实体排列' })).toBeDisabled();
    act(() => useWorkbenchStore.getState().setSelection(['a'], []));
    fireEvent.click(screen.getByRole('button', { name: '围绕选中实体排列' }));
    expect(trigger).toHaveFocus();
    expect(write).toHaveBeenCalledTimes(1);
    expect(useWorkbenchStore.getState().localPositions.a).toEqual(positions.a);
    expect(useWorkbenchStore.getState().localPositions.b).not.toEqual(positions.b);
    expect(camera()).toBe(before);
    fireEvent.click(screen.getByRole('button', { name: '排版' }));
    fireEvent.click(screen.getByRole('button', { name: '撤销排版' }));
    expect(useWorkbenchStore.getState().localPositions).toEqual(positions);
    expect(useWorkbenchStore.getState().layoutUndoPositions).toBeNull();
  });

  it('[F2][F3][F6] isolates preview coordinates and rejects hidden relation focus', () => {
    const snapshot = makeSnapshot({
      entities: ['a', 'b'].map((id) => makeEntity({ id, first_seen_ts: 100 })),
      relations: [makeRelation({ id: 'ab', from_entity: 'a', to_entity: 'b', display_valid_at_ts: 200 })],
    });
    resetStore(snapshot);
    const target = { kind: 'relation' as const, id: 'ab' };
    useWorkbenchStore.setState({ asOfTs: 100, selectedEntityIds: ['a'], inspectionTarget: target, appMode: 'fixture' });
    const props = { onOpenMergeModal: vi.fn(), onOpenAddSource: vi.fn() };
    const handled = vi.fn();
    const view = render(<GraphCanvas {...props} focusInspection={target} onFocusRelationHandled={handled} />);
    expect(handled).toHaveBeenCalled();
    expect(view.container.querySelector('.vt-relation-notice')).toBeNull();
    expect(view.container.querySelector('.react-flow__edge[data-id="ab"]')).toBeNull();
    expect(useWorkbenchStore.getState().selectedRelationIds).toEqual([]);
    expect(useWorkbenchStore.getState().localPositions).toEqual({});
    expect(view.container.querySelector('.react-flow__node.draggable')).toBeNull();
    expect(screen.queryByText('问 AI')).toBeNull();
    fireEvent.keyDown(window, { key: 'q' });
    expect(useWorkbenchStore.getState().analysisPanelOpen).toBe(false);
    const positions = { a: { x: 700, y: 300 }, b: { x: 0, y: 0 } };
    act(() => useWorkbenchStore.setState({ localPositions: positions, appMode: 'live' }));
    view.rerender(<GraphCanvas {...props} />);
    expect(view.container.querySelector<HTMLElement>('.react-flow__node[data-id="a"]')!.style.transform)
      .toContain('700px,300px');
    expect(useWorkbenchStore.getState().localPositions).toEqual(positions);
  });

  it.each(['editable', 'sample', 'fixture'])('[F2][09] restores the %s camera after preview gestures', async (mode) => {
    const jobs = mockLayoutWorkers();
    const frame = new DOMRect(0, 0, 1000, 700);
    const restoreMeasurements = mockFlowMeasurements(frame);
    const getRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (useWorkbenchStore.getState().isPreview) {
        if (this.classList.contains('react-flow')) return frame;
      }
      return getRect.call(this);
    });
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    try {
      const nodes = ['a', 'b'].map((id) => makeEntity({ id }));
      const positions = { a: { x: 50, y: 60 }, b: { x: 350, y: 60 } };
      const snapshot = makeSnapshot({ entities: nodes, relations: [makeRelation({ id: 'ab', from_entity: 'a', to_entity: 'b' })], layout: { version: 1, positions } });
      snapshot.case = { ...snapshot.case, id: `preview-camera-${mode}` };
      if (mode === 'sample') snapshot.case = { ...snapshot.case, read_only: true, is_sample: true };
      resetStore(snapshot);
      if (mode === 'fixture') useWorkbenchStore.setState({ appMode: 'fixture' });
      const write = mockLayoutWrites();
      const props = { onOpenMergeModal: vi.fn(), onOpenAddSource: vi.fn(), readOnly: mode !== 'editable' };
      const view = render(<GraphCanvas {...props} />);
      const zoom = () => screen.getByTestId('canvas-controls').querySelector('.vt-zoom-value')!.textContent;
      const viewport = () => view.container.querySelector<HTMLElement>('.react-flow__viewport')!;
      const pane = view.container.querySelector('.react-flow__pane')!;
      const pan = () => {
        const down = createEvent.mouseDown(pane, { clientX: 30, clientY: 40, buttons: 1 });
        const move = createEvent.mouseMove(window, { clientX: 80, clientY: 90, buttons: 1 });
        const up = createEvent.mouseUp(window, { clientX: 80, clientY: 90 });
        for (const event of [down, move, up]) Object.defineProperty(event, 'view', { value: window });
        fireEvent(pane, down);
        fireEvent(window, move);
        fireEvent(window, up);
      };
      fireEvent.click(screen.getByLabelText('放大'));
      await waitFor(() => expect(zoom()).toBe('120%'));
      const zoomedTransform = viewport().style.transform;
      pan();
      await waitFor(() => expect(viewport().style.transform).not.toBe(zoomedTransform));
      const editViewport = viewport();
      const editTransform = editViewport.style.transform;
      if (mode === 'editable') {
        fireEvent.click(screen.getByRole('button', { name: '排版' }));
        fireEvent.click(screen.getByRole('button', { name: '按关系方向横向排列' }));
        expect(screen.getByText('正在计算排版…')).toBeVisible();
      }
      fireEvent.keyDown(window, { key: 'Shift', shiftKey: true });
      act(() => useWorkbenchStore.getState().setPreview(true));
      fireEvent.keyUp(window, { key: 'Shift' });
      if (mode === 'editable') {
        expect(jobs[0].terminate).toHaveBeenCalledTimes(1);
        act(() => jobs[0].reply({ positions: { ...positions, a: { x: 0, y: 0 } } }));
      }
      expect(viewport()).toBe(editViewport);
      await waitFor(() => expect(viewport().style.transform).not.toBe(editTransform));
      const fittedTransform = viewport().style.transform;
      expect(screen.queryByText('正在计算排版…')).toBeNull();
      pan();
      await waitFor(() => expect(viewport().style.transform).not.toBe(fittedTransform));
      const pannedTransform = viewport().style.transform;
      fireEvent.wheel(pane, { deltaY: 100, clientX: 80, clientY: 90 });
      await waitFor(() => expect(viewport().style.transform).not.toBe(pannedTransform));
      act(() => useWorkbenchStore.getState().setPreview(false));
      await waitFor(() => expect(viewport().style.transform).toBe(editTransform));
      expect(useWorkbenchStore.getState().localPositions).toEqual(positions);
      expect(useWorkbenchStore.getState().layoutUndoPositions).toBeNull();
      expect(write).not.toHaveBeenCalled();
      expect(screen.queryByText('正在计算排版…')).toBeNull();
      expect(editTransform).not.toMatch(/NaN|Infinity/);
      if (mode === 'editable') {
        act(() => useWorkbenchStore.getState().setPreview(true));
        fireEvent.pointerDown(view.container.querySelector('.vt-canvas-stage')!);
        await act(async () => {
          for (let frame = 0; frame < 4; frame++) {
            await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          }
        });
        expect(viewport().style.transform).toBe(editTransform);
        act(() => useWorkbenchStore.getState().setPreview(false));
      }
    } finally {
      restoreMeasurements();
      vi.unstubAllGlobals();
    }
  });

  it('[F2] merges three current roots and disables mixed, missing, or incompatible selections', () => {
    const selection = ['a', 'b', 'c'];
    const entities = selection.map(id => makeEntity({ id, type: 'Person' }));
    const relation = makeRelation({ id: 'ab', from_entity: 'a', to_entity: 'b' });
    resetStore(makeSnapshot({
      entities: [...entities, makeEntity({ id: 'd', type: 'Organization' })], relations: [relation],
    }));
    const onOpenMergeModal = vi.fn();
    render(<GraphCanvas onOpenMergeModal={onOpenMergeModal} />);
    const merge = screen.getByRole('button', { name: '合并' });
    act(() => useWorkbenchStore.getState().setSelection(selection, []));
    expect(merge).not.toHaveAttribute('aria-disabled');
    const remove = screen.getByRole('button', { name: '删除' });
    expect(remove).toHaveAttribute('aria-disabled', 'true');
    expect(remove).toHaveAccessibleDescription('当前无法打开删除确认');
    fireEvent.click(merge);
    expect(onOpenMergeModal).toHaveBeenCalledExactlyOnceWith(selection);
    for (const [ids, relations] of [
      [selection, [relation.id]], [['a', 'b', 'd'], []], [['a', 'a', 'b'], []], [['a', 'missing'], []],
    ]) {
      act(() => useWorkbenchStore.setState({ selectedEntityIds: ids, selectedRelationIds: relations }));
      expect(merge).toHaveAttribute('aria-disabled', 'true');
    }
  });

  it('disables merge across different types and disables mutations in fixture mode', async () => {
    const e1 = makeEntity({ id: 'e1', name: '甲', type: 'Person' });
    const e3 = makeEntity({ id: 'e3', name: '丙', type: 'Organization' });
    resetStore(makeSnapshot({ entities: [e1, e3] }));

    act(() => {
      useWorkbenchStore.getState().setSelection(['e1', 'e3'], []);
    });
    render(<GraphCanvas onOpenMergeModal={vi.fn()} />);

    const mergeBtn = screen.getByRole('button', { name: '合并' });
    expect(mergeBtn).toHaveAttribute('aria-disabled', 'true');
    expect(mergeBtn).toHaveAccessibleDescription('仅支持合并相同类型的实体');

    // The fixture dock omits case mutations even with two relations selected.
    act(() => {
      useWorkbenchStore.setState({ appMode: 'fixture' });
      useWorkbenchStore.getState().setSelection([], ['f1', 'f2']);
    });
    expect(screen.queryByRole('button', { name: '冲突' })).not.toBeInTheDocument();
  });

  it('temporarily renders filtered winning path edges when pathQuery is active (P1-5)', async () => {
    const t0 = Date.UTC(2025, 0, 1, 0, 0);
    const tEnd = Date.UTC(2025, 0, 2, 0, 0);
    const tNow = Date.UTC(2025, 0, 5, 0, 0);

    const e1 = makeEntity({ id: 'e1', name: '甲', first_seen_ts: t0 });
    const e2 = makeEntity({ id: 'e2', name: '乙', first_seen_ts: t0 });
    const e3 = makeEntity({ id: 'e3', name: '丙', first_seen_ts: t0 });
    const e4 = makeEntity({ id: 'e4', name: '丁', first_seen_ts: t0 });

    const fExpired = makeRelation({
      id: 'f-expired',
      from_entity: 'e1',
      to_entity: 'e2',
      relation_type: '旧职务',
      display_valid_at_ts: t0,
      invalid_at_ts: tEnd,
    });
    const fHypothesis = makeRelation({
      id: 'f-hypothesis',
      from_entity: 'e2',
      to_entity: 'e3',
      relation_type: '疑似联系',
      display_valid_at_ts: t0,
      is_unsourced_hypothesis: true,
    });
    const fNormal = makeRelation({
      id: 'f-normal',
      from_entity: 'e1',
      to_entity: 'e4',
      relation_type: '常规合作',
      display_valid_at_ts: t0,
    });

    const snap = makeSnapshot({
      entities: [e1, e2, e3, e4],
      relations: [fExpired, fHypothesis, fNormal],
      layout: {
        version: 1,
        positions: {
          e1: { x: 0, y: 0 },
          e2: { x: 220, y: 0 },
          e3: { x: 440, y: 0 },
          e4: { x: 0, y: 220 },
        },
      },
    });
    resetStore(snap);
    useWorkbenchStore.setState({
      asOfTs: tNow,
      filters: {
        ...DEFAULT_FILTERS,
        entityTypes: { ...DEFAULT_FILTERS.entityTypes },
        tiers: { ...DEFAULT_FILTERS.tiers },
        showHistory: false,
        showHypotheses: false,
      },
    });

    const restoreMeasurements = mockFlowMeasurements();
    try {
      render(
        <GraphCanvas onOpenMergeModal={vi.fn()} onOpenAddSource={vi.fn()} />,
      );

      await waitFor(() => {
        expect(screen.getByTestId('relation-edge-f-normal')).toBeInTheDocument();
      });
      expect(screen.queryByTestId('relation-edge-f-expired')).not.toBeInTheDocument();
      expect(screen.queryByTestId('relation-edge-f-hypothesis')).not.toBeInTheDocument();

      // Activate path discovery including history and hypotheses while canvas filters still hide them
      act(() => {
        useWorkbenchStore.setState({
          pathQuery: {
            fromId: 'e1',
            toId: 'e3',
            includeHistory: true,
            includeHypotheses: true,
          },
        });
      });

      await waitFor(() => {
        expect(screen.getByTestId('path-active-banner')).toHaveTextContent('2 跳');
        expect(screen.getByTestId('relation-edge-f-expired')).toBeInTheDocument();
        expect(screen.getByTestId('relation-edge-f-hypothesis')).toBeInTheDocument();
      });

      expect(screen.getByTestId('relation-edge-f-normal')).toHaveAttribute('opacity', '0.15');
      expect(screen.queryAllByTestId(/^relation-edge-label-/)).toHaveLength(0);
    } finally {
      restoreMeasurements();
    }
  });

  it('preserves selection, inspectionTarget, and camera fit when focusing entity via focusInspection [F2]', () => {
    const targetA = { kind: 'entity' as const, id: 'a' };
    const targetB = { kind: 'entity' as const, id: 'b' };
    const snap = makeSnapshot({
      entities: [makeEntity({ id: 'a' }), makeEntity({ id: 'b' })],
      layout: { version: 1, positions: { a: { x: 0, y: 0 }, b: { x: 240, y: 0 } } },
    });
    resetStore(snap);
    useWorkbenchStore.setState({
      selectedEntityIds: ['a', 'b'],
      inspectionTarget: targetA,
      inspectorFocus: null,
    });

    const realUseCanvasCamera = canvasCamera.useCanvasCamera;
    const fitSpy = vi.fn().mockResolvedValue(undefined);
    const cameraSpy = vi.spyOn(canvasCamera, 'useCanvasCamera').mockImplementation(() => {
      const result = realUseCanvasCamera();
      return { ...result, fit: fitSpy };
    });
    const setSelectionSpy = vi.spyOn(useWorkbenchStore.getState(), 'setSelection');

    try {
      const view = render(
        <GraphCanvas
          onOpenMergeModal={vi.fn()}
          focusInspection={targetA}
        />,
      );

      expect(setSelectionSpy).not.toHaveBeenCalled();
      expect(useWorkbenchStore.getState().inspectionTarget).toEqual(targetA);
      expect(useWorkbenchStore.getState().selectedEntityIds).toEqual(['a', 'b']);
      expect(fitSpy).toHaveBeenCalledWith({
        nodeIds: ['a'],
        isCurrent: expect.any(Function),
      });
      const firstIsCurrent = fitSpy.mock.calls.at(-1)?.[0]?.isCurrent as () => boolean;
      expect(firstIsCurrent()).toBe(true);

      fitSpy.mockClear();
      act(() => {
        useWorkbenchStore.setState({
          inspectionTarget: null,
          inspectorFocus: targetB,
          selectedEntityIds: ['b'],
        });
      });
      view.rerender(
        <GraphCanvas
          onOpenMergeModal={vi.fn()}
          focusInspection={targetB}
        />,
      );

      expect(setSelectionSpy).not.toHaveBeenCalled();
      expect(useWorkbenchStore.getState().inspectorFocus).toEqual(targetB);
      expect(fitSpy).toHaveBeenCalledWith({
        nodeIds: ['b'],
        isCurrent: expect.any(Function),
      });
      const secondIsCurrent = fitSpy.mock.calls.at(-1)?.[0]?.isCurrent as () => boolean;
      expect(secondIsCurrent()).toBe(true);

      act(() => useWorkbenchStore.getState().setPreview(true));
      expect(secondIsCurrent()).toBe(false);
      fitSpy.mockClear();
      act(() => useWorkbenchStore.setState({ inspectionTarget: targetA }));
      view.rerender(<GraphCanvas onOpenMergeModal={vi.fn()} focusInspection={targetA} />);
      expect(fitSpy).not.toHaveBeenCalled();
      act(() => useWorkbenchStore.getState().setPreview(false));
      expect(fitSpy).not.toHaveBeenCalled();

      act(() => {
        useWorkbenchStore.setState({ inspectorFocus: null });
      });
      expect(secondIsCurrent()).toBe(false);
    } finally {
      cameraSpy.mockRestore();
      setSelectionSpy.mockRestore();
    }
  });
});

describe('TimelineConsole (F3)', () => {
  afterEach(() => {
    cleanup();
    resetStore(null);
  });

  it('includes hypothesis starts in the slider, stepping, histogram and jump to end [F2][F3]', () => {
    const from = makeEntity({ id: 'a' });
    const to = makeEntity({ id: 'b' });
    const relationStart = from.first_seen_ts + 60_000;
    const relation = makeRelation({ id: 'real', from_entity: from.id, to_entity: to.id,
      valid_at_ts: relationStart, display_valid_at_ts: relationStart });
    const hypothesisStart = relationStart + 60_000;
    const hypothesis = makeRelation({ id: 'lead', from_entity: from.id, to_entity: to.id, statement: '两人可能另有联系',
      valid_at_ts: hypothesisStart, display_valid_at_ts: hypothesisStart, is_unsourced_hypothesis: true });
    const snapshot = makeSnapshot({ entities: [from, to], relations: [relation, hypothesis] });
    resetStore(snapshot);
    useWorkbenchStore.setState({ asOfTs: from.first_seen_ts, filters: { ...DEFAULT_FILTERS, showHistory: false } });
    render(<TimelineConsole expanded />);

    expect(computeVisibleGraph(snapshot, hypothesisStart - 1, DEFAULT_FILTERS).relationState.get(hypothesis.id)?.visible).toBe(false);
    expect(computeVisibleGraph(snapshot, hypothesisStart, DEFAULT_FILTERS).relationState.get(hypothesis.id)?.visible).toBe(true);
    expect(screen.getByTestId('timeline-slider')).toHaveAttribute('max', String(hypothesisStart));
    expect(screen.getByTestId('histogram-bucket-39')).toHaveAccessibleName(/关系 1/);
    fireEvent.click(screen.getByLabelText('下一步'));
    expect(useWorkbenchStore.getState().asOfTs).toBe(relationStart);
    fireEvent.click(screen.getByLabelText('下一步'));
    expect(useWorkbenchStore.getState().asOfTs).toBe(hypothesisStart);
    expect(screen.getByTestId('timeline-counts')).toHaveTextContent('实体 2/2 · 关系 2/2');

    fireEvent.click(screen.getByLabelText('上一步'));
    expect(useWorkbenchStore.getState()).toMatchObject({ asOfTs: relationStart });
    fireEvent.click(screen.getByLabelText('跳至末尾'));
    expect(useWorkbenchStore.getState()).toMatchObject({ asOfTs: hypothesisStart, filters: { showHistory: false } });
  });

  it('renders 40 histogram buckets with T1 & conflict markers, supports step/jump, editable as-of & rAF scrub', async () => {
    const t0 = Date.UTC(2025, 0, 1, 0, 0);
    const t1 = Date.UTC(2025, 0, 2, 12, 0);
    const t2 = Date.UTC(2025, 0, 4, 18, 0);

    const e1 = makeEntity({ id: 'e1', first_seen_ts: t0 });
    const e2 = makeEntity({ id: 'e2', first_seen_ts: t1 });
    const e3 = makeEntity({ id: 'e3', first_seen_ts: t2 });

    const f1 = makeRelation({
      id: 'f1',
      from_entity: 'e1',
      to_entity: 'e2',
      display_valid_at_ts: t1,
      has_open_conflict: true,
      open_review_ids: ['c1'],
    });
    const f2 = makeRelation({
      id: 'f2',
      from_entity: 'e2',
      to_entity: 'e3',
      display_valid_at_ts: t2,
    });

    const s1 = makeSource({ id: 's1', reliability_tier: 1, reference_time_ts: t0 });
    const c1 = makeReview({ id: 'c1', conflict_relation_ids: ['f1', 'f2'] });

    const snap = makeSnapshot({
      entities: [e1, e2, e3],
      relations: [f1, f2],
      sources: [s1],
      reviews: [c1],
    });

    resetStore(snap);
    useWorkbenchStore.setState({ asOfTs: t2 });

    render(<TimelineConsole expanded />);

    // Histogram renders 40 buckets + T1 diamond + conflict warning
    expect(screen.getByTestId('histogram-bucket-0')).toBeInTheDocument();
    expect(screen.getByTestId('histogram-bucket-39')).toBeInTheDocument();
    expect(screen.getByTestId('histogram-t1-0')).toBeInTheDocument();
    expect(screen.getByTestId('histogram-conflict-18')).toBeInTheDocument();
    expect(screen.getByTestId('timeline-counts')).toHaveTextContent('实体 3/3 · 关系 2/2');

    // Step back from t2 -> jumps to t1
    fireEvent.click(screen.getByLabelText('上一步'));
    expect(useWorkbenchStore.getState().asOfTs).toBe(t1);
    expect(screen.getByTestId('timeline-counts')).toHaveTextContent('实体 2/3 · 关系 1/2');

    // Step forward -> jumps back to t2
    fireEvent.click(screen.getByLabelText('下一步'));
    expect(useWorkbenchStore.getState().asOfTs).toBe(t2);

    // Click the first histogram bucket to jump inside it.
    fireEvent.click(screen.getByTestId('histogram-bucket-0'));
    expect(useWorkbenchStore.getState().asOfTs).toBeLessThan(t1);

    // Choose a calendar date and time, then reject an invalid hour.
    const trigger = screen.getByTestId('timeline-date-bubble');
    fireEvent.click(trigger);
    const calendar = screen.getByRole('dialog', { name: '当前时刻' });
    const hour = within(calendar).getByLabelText(intake.calendar.hour);
    const minute = within(calendar).getByLabelText(intake.calendar.minute);
    const confirm = within(calendar).getByRole('button', { name: intake.calendar.confirm });
    fireEvent.click(within(calendar).getByRole('button', { name: '2025-01-02' }));
    fireEvent.change(hour, { target: { value: '32' } });
    expect(confirm).toBeDisabled();
    fireEvent.change(hour, { target: { value: '12' } });
    fireEvent.change(minute, { target: { value: '00' } });
    fireEvent.click(confirm);
    expect(useWorkbenchStore.getState().asOfTs).toBe(t1);

    // rAF-throttled slider scrub
    const slider = screen.getByTestId('timeline-slider') as HTMLInputElement;
    fireEvent.change(slider, { target: { value: String(t0) } });
    await waitFor(() => {
      expect(useWorkbenchStore.getState().asOfTs).toBe(t0);
    });

    fireEvent.click(screen.getByLabelText('跳至末尾'));
    expect(useWorkbenchStore.getState().asOfTs).toBe(t2);
  });

  it('chooses calendar steps by span and displays the case timezone [F3]', () => {
    const t0 = Date.UTC(2025, 0, 1, 0, 0);
    const tEnd = Date.UTC(2025, 0, 5, 0, 0);
    const snapDay = makeSnapshot();
    snapDay.case = { ...snapDay.case, timezone: 'Asia/Shanghai' };
    snapDay.entities = [makeEntity({ id: 'e1', first_seen_ts: t0 }), makeEntity({ id: 'e2', first_seen_ts: tEnd })];
    resetStore(snapDay);
    useWorkbenchStore.setState({ asOfTs: tEnd });

    render(<TimelineConsole expanded />);
    const slider = screen.getByTestId('timeline-slider');
    expect(screen.getByTestId('timeline-console')).toHaveAttribute('data-granularity', 'day');
    expect(screen.getByTestId('timeline-as-of')).toHaveTextContent('2025-01-05 08:00');
    fireEvent.keyDown(slider, { key: 'ArrowLeft', shiftKey: true });
    expect(useWorkbenchStore.getState().asOfTs).toBe(tEnd - 8 * 3_600_000);

    const setSpan = (end: number) => act(() => useWorkbenchStore.setState({
      snapshot: { ...snapDay, entities: [snapDay.entities[0], makeEntity({ id: 'e2', first_seen_ts: end })] },
      asOfTs: end,
    }));
    const hourEnd = t0 + 12 * 3_600_000;
    setSpan(hourEnd);
    expect(screen.getByTestId('timeline-console')).toHaveAttribute('data-granularity', 'hour');
    fireEvent.keyDown(slider, { key: 'ArrowLeft', shiftKey: true });
    expect(useWorkbenchStore.getState().asOfTs).toBe(hourEnd - 3_600_000);
    const minuteEnd = t0 + 90 * 60_000;
    setSpan(minuteEnd);
    expect(screen.getByTestId('timeline-console')).toHaveAttribute('data-granularity', 'minute');
    fireEvent.keyDown(slider, { key: 'ArrowLeft', shiftKey: true });
    expect(useWorkbenchStore.getState().asOfTs).toBe(minuteEnd - 60_000);
  });

  it('[F2][F3][F5] leaves hidden inspection off canvas and makes zero network calls during scrub and pathfinding', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const t0 = Date.UTC(2025, 0, 1, 0, 0);
    const tFuture = Date.UTC(2025, 0, 10, 0, 0);

    const e1 = makeEntity({ id: 'e1', name: '可见实体', first_seen_ts: t0 });
    const e2 = makeEntity({ id: 'e2', name: '未来实体', first_seen_ts: tFuture });
    const snap = makeSnapshot({
      entities: [e1, e2],
      relations: [
        makeRelation({
          id: 'f1',
          from_entity: 'e1',
          to_entity: 'e2',
          display_valid_at_ts: tFuture,
        }),
      ],
      layout: {
        version: 1,
        positions: {
          e1: { x: 0, y: 0 },
          e2: { x: 240, y: 0 },
        },
      },
    });
    resetStore(snap);
    const target = { kind: 'entity' as const, id: 'e2' };
    useWorkbenchStore.setState({ asOfTs: t0, inspectionTarget: target });

    const onFocusHandled = vi.fn();
    render(
      <><GraphCanvas
        onOpenMergeModal={vi.fn()}
        onOpenAddSource={vi.fn()}
        focusInspection={target}
        onFocusHandled={onFocusHandled}
      /><TimelineConsole expanded={false} /></>,
    );

    expect(onFocusHandled).toHaveBeenCalled();
    expect(screen.queryByTestId('hidden-entity-reveal-prompt')).toBeNull();
    expect(screen.queryByTestId('rf__node-e2')).toBeNull();
    expect(useWorkbenchStore.getState().selectedEntityIds).toEqual([]);
    expect(useWorkbenchStore.getState().manuallyRevealedEntityIds.has('e2')).toBe(false);

    // Trigger pathfinding & timeline step -> zero fetch calls
    act(() => {
      useWorkbenchStore.getState().startPath('e1', 'e2');
    });
    fireEvent.click(screen.getByLabelText('下一步'));
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('renders 5 evenly spaced calendar tick labels in case timezone when maxTs > minTs (P1-6)', () => {
    const t0 = Date.UTC(2025, 0, 1, 0, 0); // 2025-01-01 08:00 Asia/Shanghai
    const tEnd = Date.UTC(2025, 0, 5, 0, 0); // 2025-01-05 08:00 Asia/Shanghai

    const snap = makeSnapshot({
      case: {
        id: 'c-ticks',
        name: '刻度测试案件',
        template: 'general',
        template_version: '1.0',
        timezone: 'Asia/Shanghai',
        read_only: false,
        is_sample: false,
        deletion_pending: false,
        settings: {
          thinking: { extraction: 'off', classification: 'off', qa_default: 'off' },
          known_aliases: [],
        },
      },
      entities: [
        makeEntity({ id: 'e1', first_seen_ts: t0 }),
        makeEntity({ id: 'e2', first_seen_ts: tEnd }),
      ],
    });
    resetStore(snap);
    useWorkbenchStore.setState({ asOfTs: tEnd });

    render(<TimelineConsole expanded />);

    const ticksContainer = screen.getByTestId('timeline-ticks');
    expect(ticksContainer).toBeInTheDocument();
    expect(screen.getByTestId('timeline-tick-0')).toHaveTextContent('2025-01-01');
    expect(screen.getByTestId('timeline-tick-1')).toHaveTextContent('2025-01-02');
    expect(screen.getByTestId('timeline-tick-2')).toHaveTextContent('2025-01-03');
    expect(screen.getByTestId('timeline-tick-3')).toHaveTextContent('2025-01-04');
    expect(screen.getByTestId('timeline-tick-4')).toHaveTextContent('2025-01-05');
  });

  it('toggles Figma-style Pan (H) and Box-Select (V) modes and enforces 8-entity QA cap in SelectionToolbar', async () => {
    const entities = Array.from({ length: 9 }, (_, idx) =>
      makeEntity({ id: `e-${idx + 1}`, name: `实体${idx + 1}` }),
    );
    const snap = makeSnapshot({
      entities,
      layout: {
        version: 1,
        positions: Object.fromEntries(
          entities.map((e, i) => [e.id, { x: i * 100, y: 0 }]),
        ),
      },
    });
    resetStore(snap);

    render(
      <GraphCanvas onOpenMergeModal={vi.fn()} onOpenAddSource={vi.fn()} />,
    );

    const controls = screen.getByTestId('canvas-controls');
    const panBtn = screen.getByRole('button', { name: '手型平移 H' });
    const selectBtn = screen.getByRole('button', { name: '框选多选 V' });

    expect(controls).toHaveAttribute('data-canvas-mode', 'pan');
    expect(panBtn).toHaveAttribute('aria-pressed', 'true');
    expect(selectBtn).toHaveAttribute('aria-pressed', 'false');

    // Keyboard V switches to select, H switches back to pan
    fireEvent.keyDown(window, { key: 'v' });
    expect(controls).toHaveAttribute('data-canvas-mode', 'select');
    expect(selectBtn).toHaveAttribute('aria-pressed', 'true');

    fireEvent.keyDown(window, { key: 'h' });
    expect(controls).toHaveAttribute('data-canvas-mode', 'pan');
    expect(panBtn).toHaveAttribute('aria-pressed', 'true');

    // Ignore H/V inside editable inputs
    const input = document.createElement('input');
    document.body.appendChild(input);
    try {
      fireEvent.keyDown(input, { key: 'v' });
      expect(controls).toHaveAttribute('data-canvas-mode', 'pan');
    } finally {
      input.remove();
    }

    // Button click toggles mode
    fireEvent.click(selectBtn);
    expect(controls).toHaveAttribute('data-canvas-mode', 'select');

    // The selection count and view hints are independent of permission to ask.
    act(() => {
      useWorkbenchStore.getState().setSelection(
        entities.slice(0, 3).map((e) => e.id),
        [],
      );
    });
    expect(screen.getByText('已选 3')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '问 AI' })).toBeEnabled();

    act(() => {
      useWorkbenchStore.getState().setSelection(
        entities.map((e) => e.id),
        [],
      );
    });
    expect(screen.getByText('已选 9')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '问 AI' }));
    expect(useWorkbenchStore.getState().analysisHintIds).toEqual(entities.map(entity => entity.id));
  });
});

describe('[F2][F3][M2] render descriptors and card arrangement', () => {
  it('retains unchanged node and edge descriptors across selection, positions and time', () => {
    const entities = ['a', 'b', 'c', 'd'].map((id) => makeEntity({ id, first_seen_ts: 10 }));
    const relations = [
      makeRelation({ id: 'ab', from_entity: 'a', to_entity: 'b', display_valid_at_ts: 10 }),
      makeRelation({ id: 'bc', from_entity: 'b', to_entity: 'c', display_valid_at_ts: 20 }),
    ];
    const snapshot = makeSnapshot({ entities, relations });
    const visual = { pathActive: false, pathIds: new Set<string>(),
      qaIds: new Set<string>(), recentIds: new Set<string>() };
    const attrs = vi.fn(() => ({}));
    const positions = { a: { x: 0, y: 0 }, b: { x: 200, y: 0 }, c: { x: 400, y: 0 } };
    const frame1 = computeVisibleGraph(snapshot, 20, DEFAULT_FILTERS);
    const frame2 = computeVisibleGraph(snapshot, 10, DEFAULT_FILTERS);
    const initialFocus = describeCanvasRelations(relations, ['b']);
    const nextFocus = describeCanvasRelations(relations.slice(0, 1), ['b']);
    const selected = new Set(['b']);
    const byId = <T extends { id: string }>(items: T[]) => new Map(items.map((item) => [item.id, item]));
    const initialNodes = buildNodeDescriptors(new Map(), entities, frame1.entityVisible, positions, selected, visual, initialFocus, () => undefined);
    const initialEdges = buildEdgeDescriptors(new Map(), frame1, relations, new Set(), visual, initialFocus, null, attrs);
    const nextNodes = buildNodeDescriptors(byId(initialNodes), entities, frame2.entityVisible,
      { ...positions, a: { x: 75, y: 40 } }, selected, visual, nextFocus, () => undefined);
    const nextEdges = buildEdgeDescriptors(byId(initialEdges), frame2, relations, new Set(), visual, nextFocus, null, attrs);
    expect(nextNodes[0]).not.toBe(initialNodes[0]);
    expect(nextNodes[0].data).toBe(initialNodes[0].data);
    expect(nextNodes[1]).not.toBe(initialNodes[1]);
    expect(nextNodes[1].data).toMatchObject({ focusState: 'focus', relationCount: 1 });
    expect(nextNodes[2].data.focusState).toBe('muted');
    expect(nextNodes[3]).toBe(initialNodes[3]);
    expect(nextEdges).toHaveLength(1);
    expect(nextEdges[0]).toBe(initialEdges[0]);
    expect(nextEdges[0].data?.focusState).toBe('neighbor');
    expect(attrs).toHaveBeenCalledTimes(2);
  });

  it('projects only valid changes to known node positions', () => {
    const positions = { a: { x: 0, y: 5 }, b: { x: 100, y: 5 } };
    expect(projectPositions(positions, { a: { x: Infinity, y: 5 }, missing: { x: 1, y: 1 } })).toBe(positions);
    expect(projectPositions(positions, { a: { x: 3, y: 5 } })).toEqual({ ...positions, a: { x: 3, y: 5 } });
  });
});

describe('[F3][09] docked timeline drawer', () => {
  it('starts compact, auto-collapses across 400px and still allows manual expansion', () => {
    resetStore(makeSnapshot());
    let observeResize!: () => void;
    const original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class extends ResizeObserverMock {
      constructor(callback: ResizeObserverCallback) {
        super();
        observeResize = () => callback([], this as unknown as ResizeObserver);
      }
    };
    try {
      function Column() {
        const stage = useRef<HTMLDivElement>(null);
        const [expanded, setExpanded] = useState(false);
        const collapse = useCallback(() => setExpanded(false), []);
        return <div>
          <div className="vt-canvas-stage" ref={stage} />
          <TimelineSpine stageRef={stage} expanded={expanded}
            onToggle={() => setExpanded(value => !value)} onCollapse={collapse} />
        </div>;
      }
      const { container } = render(<Column />);
      const canvas = container.querySelector('.vt-canvas-stage')!;
      const toggle = screen.getByTestId('timeline-drawer-toggle');
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      expect(screen.getByTestId('timeline-mini-track')).toContainElement(screen.getByTestId('timeline-slider'));
      Object.defineProperty(canvas, 'clientHeight', { value: 401, configurable: true });
      act(observeResize);
      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getByTestId('timeline-ticks')).toBeInTheDocument();
      expect(screen.queryByTestId('timeline-mini-track')).not.toBeInTheDocument();
      Object.defineProperty(canvas, 'clientHeight', { value: 399, configurable: true });
      act(observeResize);
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      fireEvent.click(toggle);
      act(observeResize);
      expect(toggle).toHaveAttribute('aria-expanded', 'true');
    } finally {
      cleanup();
      globalThis.ResizeObserver = original;
    }
  });
});


it('[F6] reports when all requested analysis relations are outside the visible canvas', async () => {
  const snapshot = makeSnapshot();
  resetStore(snapshot);
  render(<GraphCanvas onOpenMergeModal={vi.fn()} />);
  act(() => useWorkbenchStore.setState({ analysisFocusRequest: { caseId: snapshot.case.id, relationIds: ['missing'] } }));
  await waitFor(() => expect(useWorkbenchStore.getState().analysisFocusRequest).toBeNull());
  expect(useWorkbenchStore.getState().toasts.at(-1)?.text).toBe('这些对象当前未显示在画布上。');
});


it('[F6] focuses all visible requested relations without revealing a hidden relation', async () => {
  const restoreMeasurements = mockFlowMeasurements({ width: 900, height: 600 });
  const snapshot = makeSnapshot({
    entities: [makeEntity({ id: 'a' }), makeEntity({ id: 'b' }), makeEntity({ id: 'c' })],
    relations: [makeRelation({ id: 'r1', from_entity: 'a', to_entity: 'b' }),
      makeRelation({ id: 'r2', from_entity: 'b', to_entity: 'c' }),
      makeRelation({ id: 'hidden', from_entity: 'a', to_entity: 'c', hidden: true })],
    layout: { version: 1, positions: { a: { x: 0, y: 0 }, b: { x: 240, y: 0 }, c: { x: 480, y: 0 } } },
  });
  resetStore(snapshot);
  const realCamera = canvasCamera.useCanvasCamera;
  const fit = vi.fn().mockResolvedValue(undefined);
  const camera = vi.spyOn(canvasCamera, 'useCanvasCamera').mockImplementation(() => ({ ...realCamera(), fit }));
  try {
    render(<GraphCanvas onOpenMergeModal={vi.fn()} />);
    act(() => useWorkbenchStore.setState({ analysisFocusRequest: { caseId: snapshot.case.id, relationIds: ['r1', 'r2', 'hidden'] } }));
    await waitFor(() => expect(fit).toHaveBeenCalledWith({ edgeIds: ['r1', 'r2'], isCurrent: expect.any(Function) }));
    expect(useWorkbenchStore.getState().analysisFocusRequest).toBeNull();
  } finally { camera.mockRestore(); restoreMeasurements(); }
});
