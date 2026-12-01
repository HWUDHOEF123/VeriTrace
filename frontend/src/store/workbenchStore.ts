import { create, type StateCreator } from 'zustand';
import type { Viewport } from '@xyflow/react';
import {
  ApiError,
  CaseEventStream,
  createRelation as apiCreateRelation,
  patchRelation as apiPatchRelation,
  patchRelationTimes as apiPatchRelationTimes,
  resolveReview as apiResolveReview,
  type CaseEventStreamHandlers,
  confirmImageDraft as apiConfirmImageDraft,
  createCase as apiCreateCase,
  createManualConflict as apiCreateManualConflict,
  mergeEntities as apiMergeEntities,
  createSource as apiCreateSource,
  createSourceFromUrl as apiCreateSourceFromUrl,
  currentAuthGeneration,
  deleteCase as apiDeleteCase,
  deleteObjects as apiDeleteObjects,
  deleteSource as apiDeleteSource,
  getRelationEvidence as apiGetRelationEvidence,
  getCaseBrief as apiGetCaseBrief,
  getHealth as apiGetHealth,
  getLayout as apiGetLayout,
  getProviderLLM as apiGetProviderLLM,
  getSnapshot as apiGetSnapshot,
  getTemplates as apiGetTemplates,
  isQuotaExhaustion,
  listCases as apiListCases,
  listDecisions as apiListDecisions,
  listImageDrafts as apiListImageDrafts,
  listSourceImports as apiListSourceImports,
  listSources as apiListSources,
  notifyQuotaExhaustion,
  patchCase as apiPatchCase,
  patchSourceTitle as apiPatchSourceTitle,
  patchLayout as apiPatchLayout,
  previewObjectDeletion as apiPreviewObjectDeletion,
  putManualEntity as apiPutManualEntity,
  renameCase as apiRenameCase,
  resumeSource as apiResumeSource,
  splitMerge as apiSplitMerge,
  undoDecision as apiUndoDecision,
  undoLayout as apiUndoLayout,
  updateCaseBrief as apiUpdateCaseBrief,
  updateCaseSettings as apiUpdateCaseSettings,
  patchEntityOverlay as apiPatchEntityOverlay,
  updateVisibility as apiUpdateVisibility,
  updateManualEntity as apiUpdateManualEntity,
  previewSourceDeletion as apiPreviewSourceDeletion,
  updateImageDraft as apiUpdateImageDraft,
} from '../api/client';
import type {
  CaseBrief,
  ConflictCreateRequest,
  CreatedObject,
  CreateRelationRequest,
  DecisionResult,
  RelationPatchBody,
  PatchRelationTimesRequest,
  ReviewItem,
  ReviewResolveRequest,
  CaseInfo,
  CaseSummary,
  CaseSSEEvent,
  ConfirmImageDraftRequest,
  CreateCaseRequest,
  CreateMergeRequest,
  CreateSourceRequest,
  CreateDocumentSourceRequest,
  CreateSourceResponse,
  CreateUrlSourceRequest,
  DecisionRecord,
  SourceDeletionPreview,
  UpdateManualEntityRequest,
  UpdateVisibilityRequest,
  Entity,
  EntityType,
  RelationEvidenceResponse,
  Relation,
  HealthInfo,
  ImageDraft,
  LayoutOperation,
  LayoutPosition,
  ManualEntityInput,
  ObjectDeletionPreview,
  ObjectDeletionRequest,
  ObjectDeleteTargets,
  ProviderLLMInfo,
  PatchCaseRequest,
  PatchCaseResponse,
  RenameCaseRequest,
  Snapshot,
  SnapshotResult,
  Source,
  SourceImport,
  SplitMergeRequest,
  TemplateConfig,
  Tier,
  UpdateBriefRequest,
  UpdateCaseSettingsRequest,
  PatchEntityOverlayRequest,
  UpdateImageDraftRequest,
  VersionResponse,
  WorkbenchStyle,
} from '../api/types';
import { computeTimeSpan, isValidRelationInterval, type CanvasFilters, type TimelineRange } from '../engine/temporal';
import type { PathQuery } from '../engine/pathfinder';
import { getEntityFirstSeen, matchesMergeSelection, mergePrimaryOptions, mergeRoots } from '../engine/entities';
import { objectDeletion as deletionCopy, zhCN } from '../i18n/zh-CN';
import { inlineName } from '../i18n/zh-CN/inline-name';
import { objectBrowser } from '../i18n/zh-CN/object-browser';
import { intake } from '../i18n/zh-CN/source-import';
import { importError } from '../intake/errors';
import { workspace } from '../i18n/zh-CN/workspace';
import { manualEntities as manualEntityCopy } from '../i18n/zh-CN/manual-entities';
import {
  appendInspectorEntry, currentScrollTop, clearInspectorContext, currentInspectorEntry, emptyInspectorHistory, entryKey, selectionEntry,
  findInspectorStepIndex, inspectorEntryExists, inspectorEntryState, inspectorHistory, inspectorVisibility, openDetailTool,
  type InspectionTarget, type InspectorNavEntry,
} from './derive/inspectorNav';
import {
  buildSnapshotIndexes, EMPTY_REVEALED_ENTITIES, indexForInspection, keepExistingReveals, keepIndexedIds,
} from './derive/snapshotIndexes';
import { extractErrorCode, formatLocalizedError, isStaleVersionError } from './errors';
import { LayoutSync, type LayoutSaveStatus } from './layoutSync';
import {
  normalizeFilters, readPersistedUI, readThemeMode, stylePreferences, UI_STORAGE_KEY, workspaceStorageKey, writePersistedUI,
  LEFT_DRAWER_BREAKPOINT, RIGHT_DOCK_BREAKPOINT, hasPanelPreference,
  type PersistedUIState, type SidebarWidths, type ThemeMode, type WorkbenchTheme,
} from './persistence/preferences';
import { selectWorkspaceMode } from './selectors/workspaceMode';
import { clampCursor, cursorSpan, reconcileTimelineCursor, reconcileTimelineRange } from './selectors/timeline';
import { SourceSync } from './sync/sourceSync';

export {
  currentInspectorEntry, findInspectorStepIndex, inspectorEntryExists, inspectorVisibility,
  type InspectionTarget, type InspectorNavEntry,
} from './derive/inspectorNav';
export type { SnapshotIndexes } from './derive/snapshotIndexes';
export { DEFAULT_FILTERS, UI_STORAGE_KEY, type SidebarWidths, type ThemeMode, type WorkbenchTheme } from './persistence/preferences';
export { selectSyncStatus, type SyncStatus } from './selectors/syncStatus';
export { selectEntityVisible, selectVisibleGraph } from './selectors/visibleGraph';
export { selectWorkspaceMode } from './selectors/workspaceMode';

export type { PathQuery } from '../engine/pathfinder';

export const MAX_CASE_NAME_LENGTH = 120;
const SNAPSHOT_RETRY_BASE_MS = 1500;
const MAX_SNAPSHOT_RETRY_ATTEMPTS = 3;
const RECENT_ADDED_CLEAR_MS = 600;
const MAX_TOASTS = 6;
export type ToastLevel = 'info' | 'success' | 'warning' | 'error';

export interface ToastMessage {
  id: string;
  level: ToastLevel;
  text: string;
  action?: { label: string; run: () => unknown };
}

export type { CanvasFilters } from '../engine/temporal';

export type CanvasFiltersPatch = Partial<Omit<CanvasFilters, 'entityTypes' | 'tiers'>> & {
  entityTypes?: Partial<Record<EntityType, boolean>>;
  tiers?: Partial<Record<Tier, boolean>>;
};

export type LayoutUndoEntry = Record<string, LayoutPosition>;

export interface CaseEventStreamLike {
  start: () => void;
  close: () => void;
  cursor?: string | null;
}

export interface WorkbenchApiClient {
  getHealth: () => Promise<HealthInfo>;
  getTemplates: () => Promise<TemplateConfig[]>;
  getProviderLLM: () => Promise<ProviderLLMInfo>;
  listCases: (signal?: AbortSignal) => Promise<CaseSummary[]>;
  createCase: (body: CreateCaseRequest, idempotencyKey?: string) => Promise<CaseInfo>;
  deleteCase: (caseId: string) => Promise<void>;
  renameCase: (caseId: string, body: RenameCaseRequest) => Promise<VersionResponse>;
  patchCase: typeof apiPatchCase;
  updateCaseSettings: (
    caseId: string,
    body: UpdateCaseSettingsRequest,
  ) => Promise<VersionResponse>;
  getCaseBrief: typeof apiGetCaseBrief;
  updateCaseBrief: (caseId: string, body: UpdateBriefRequest) => Promise<CaseBrief>;
  getLayout: typeof apiGetLayout;
  patchLayout: typeof apiPatchLayout;
  undoLayout: typeof apiUndoLayout;
  putManualEntity: typeof apiPutManualEntity;
  updateManualEntity: typeof apiUpdateManualEntity;
  previewObjectDeletion: typeof apiPreviewObjectDeletion;
  deleteObjects: typeof apiDeleteObjects;
  updateVisibility: typeof apiUpdateVisibility;
  previewSourceDeletion: typeof apiPreviewSourceDeletion;
  deleteSource: typeof apiDeleteSource;
  getSnapshot: typeof apiGetSnapshot;
  createSource: (
    caseId: string,
    body: CreateSourceRequest | CreateDocumentSourceRequest,
    idempotencyKey?: string,
  ) => Promise<CreateSourceResponse>;
  createSourceFromUrl?: typeof apiCreateSourceFromUrl;
  listSourceImports: typeof apiListSourceImports;
  listSources: typeof apiListSources;
  patchSourceTitle?: typeof apiPatchSourceTitle;
  resumeSource: (sourceId: string) => Promise<CreateSourceResponse>;
  listImageDrafts: typeof apiListImageDrafts;
  updateImageDraft: (
    draftId: string,
    body: UpdateImageDraftRequest,
  ) => Promise<ImageDraft>;
  confirmImageDraft: (
    draftId: string,
    body: ConfirmImageDraftRequest,
    idempotencyKey?: string,
  ) => Promise<CreateSourceResponse>;
  getRelationEvidence: typeof apiGetRelationEvidence;
  createRelation: typeof apiCreateRelation;
  patchRelation: typeof apiPatchRelation;
  patchRelationTimes: typeof apiPatchRelationTimes;
  createManualConflict: typeof apiCreateManualConflict;
  resolveReview: typeof apiResolveReview;
  mergeEntities: typeof apiMergeEntities;
  patchEntityOverlay: typeof apiPatchEntityOverlay;
  splitMerge: (
    caseId: string,
    mergeId: string,
    body: SplitMergeRequest,
  ) => Promise<VersionResponse>;
  undoDecision: typeof apiUndoDecision;
  listDecisions: (caseId: string, signal?: AbortSignal) => Promise<DecisionRecord[]>;
  createEventStream: (
    caseId: string,
    handlers: CaseEventStreamHandlers,
    initialLastEventId?: string | null,
  ) => CaseEventStreamLike;
}

const defaultApiClient: Required<WorkbenchApiClient> = {
  getHealth: apiGetHealth,
  getTemplates: apiGetTemplates,
  getProviderLLM: apiGetProviderLLM,
  listCases: apiListCases,
  createCase: apiCreateCase,
  deleteCase: apiDeleteCase,
  renameCase: apiRenameCase,
  patchCase: apiPatchCase,
  updateCaseSettings: apiUpdateCaseSettings,
  getCaseBrief: apiGetCaseBrief,
  updateCaseBrief: apiUpdateCaseBrief,
  getLayout: apiGetLayout,
  patchLayout: apiPatchLayout,
  undoLayout: apiUndoLayout,
  putManualEntity: apiPutManualEntity,
  updateManualEntity: apiUpdateManualEntity,
  previewObjectDeletion: apiPreviewObjectDeletion,
  deleteObjects: apiDeleteObjects,
  updateVisibility: apiUpdateVisibility,
  previewSourceDeletion: apiPreviewSourceDeletion,
  deleteSource: apiDeleteSource,
  getSnapshot: apiGetSnapshot,
  createSource: apiCreateSource,
  createSourceFromUrl: apiCreateSourceFromUrl,
  listSourceImports: apiListSourceImports,
  listSources: apiListSources,
  patchSourceTitle: apiPatchSourceTitle,
  resumeSource: apiResumeSource,
  listImageDrafts: apiListImageDrafts,
  updateImageDraft: apiUpdateImageDraft,
  confirmImageDraft: apiConfirmImageDraft,
  getRelationEvidence: apiGetRelationEvidence,
  createRelation: apiCreateRelation,
  patchRelation: apiPatchRelation,
  patchRelationTimes: apiPatchRelationTimes,
  resolveReview: apiResolveReview,
  createManualConflict: apiCreateManualConflict,
  mergeEntities: apiMergeEntities,
  patchEntityOverlay: apiPatchEntityOverlay,
  splitMerge: apiSplitMerge,
  undoDecision: apiUndoDecision,
  listDecisions: (caseId, signal) => apiListDecisions(caseId, { include_layout: false }, signal),
  createEventStream: (caseId, handlers, initialLastEventId) =>
    new CaseEventStream(caseId, handlers, initialLastEventId, { layoutEvents: true }),
};

export function computeLatestEventTs(snapshot: Snapshot): number | null {
  let maxTs: number | null = null;
  const consider = (ts: number | null | undefined) => {
    if (typeof ts === 'number' && Number.isFinite(ts)) {
      maxTs = maxTs === null ? ts : Math.max(maxTs, ts);
    }
  };
  for (const relation of snapshot.relations) {
    consider(relation.display_valid_at_ts);
    consider(relation.invalid_at_ts);
  }
  for (const entity of snapshot.entities) {
    consider(getEntityFirstSeen(entity));
  }
  for (const source of snapshot.sources) {
    consider(source.reference_time_ts);
  }
  return maxTs;
}

function initialTimelineState(snapshot: Snapshot, preferences: PersistedUIState) {
  const savedTs = preferences.timelineTsByCase?.[snapshot.case.id];
  const span = cursorSpan(snapshot);
  return { asOfTs: span && (typeof savedTs === 'number' && Number.isFinite(savedTs) ? clampCursor(savedTs, span) : span.maxTs) };
}

function computeRecentAddedIds(prev: Snapshot | null, next: Snapshot): Set<string> {
  if (!prev || prev.case.id !== next.case.id || next.version <= prev.version) {
    return new Set();
  }
  const prevEntityIds = new Set(prev.entities.map((e) => e.id));
  const prevRelationIds = new Set(prev.relations.map((f) => f.id));
  const added = new Set<string>();
  for (const entity of next.entities) {
    if (!prevEntityIds.has(entity.id)) {
      added.add(entity.id);
    }
  }
  for (const relation of next.relations) {
    if (!prevRelationIds.has(relation.id)) {
      added.add(relation.id);
    }
  }
  return added;
}

let toastSeq = 0;
function nextToastId(): string {
  toastSeq += 1;
  return `toast-${Date.now()}-${toastSeq}`;
}

function withSnapshotIndexes(
  fn: StateCreator<WorkbenchStore>,
): StateCreator<WorkbenchStore> {
  return (set, get, api) => {
    const wrappedSet: typeof set = (partial, replace) => {
      const computeNext = (
        state: WorkbenchStore,
      ): WorkbenchStore | Partial<WorkbenchStore> => {
        const nextPartial =
          typeof partial === 'function' ? partial(state) : partial;
        if (replace) {
          const replaced = nextPartial as WorkbenchStore;
          return {
            ...replaced,
            ...buildSnapshotIndexes(replaced.snapshot ?? null),
          };
        }
        if (
          nextPartial &&
          typeof nextPartial === 'object' &&
          'snapshot' in nextPartial
        ) {
          const nextSnap =
            (nextPartial as Partial<WorkbenchStore>).snapshot ?? null;
          if (nextSnap !== state.snapshot) {
            const indexes = buildSnapshotIndexes(nextSnap, state);
            const inspectionTarget = 'inspectionTarget' in nextPartial
              ? nextPartial.inspectionTarget
              : state.inspectionTarget;
            const sameCase = nextSnap?.case.id === state.snapshot?.case.id;
            const range = state.timelineRange;
            const timelineRange = sameCase && range && nextSnap && state.snapshot
              ? reconcileTimelineRange(range,
                computeTimeSpan(state.snapshot), computeTimeSpan(nextSnap)) : null;

            return {
              ...(sameCase && nextSnap && {
                selectedSourceId: state.selectedSourceId && Object.hasOwn(indexes.sourceById, state.selectedSourceId)
                  ? state.selectedSourceId : null,
                selectedEntityIds: keepIndexedIds(nextPartial.selectedEntityIds ?? state.selectedEntityIds, indexes.entityById),
                selectedRelationIds: keepIndexedIds(nextPartial.selectedRelationIds ?? state.selectedRelationIds, indexes.relationsById),
                analysisHighlightedRelationIds: keepIndexedIds(nextPartial.analysisHighlightedRelationIds ?? state.analysisHighlightedRelationIds, indexes.relationsById),
                activeReviewId: state.activeReviewId && Object.hasOwn(indexes.reviewsById, state.activeReviewId)
                  ? state.activeReviewId : null,
                pathQuery: state.pathQuery && [state.pathQuery.fromId, state.pathQuery.toId]
                  .every(id => !id || Object.hasOwn(indexes.entityById, id)) ? state.pathQuery : null,
              }),
              ...(!sameCase && emptyInspectorHistory()),
              ...(sameCase && timelineRange !== range && { timelineRange }),
              ...nextPartial,
              ...(sameCase ? {
                analysisHintIds: analysisHints(indexes, nextPartial.analysisHintIds ?? state.analysisHintIds),
              } : {
                timelineRange: null, analysisPanelOpen: false, analysisVisited: false,
                analysisHintIds: [], analysisDetailHint: null, analysisHighlightedRelationIds: [],
              }),
              ...indexes,
              inspectionTarget: inspectionTarget && sameCase &&
                Object.hasOwn(indexForInspection(indexes, inspectionTarget.kind), inspectionTarget.id) ? inspectionTarget : null,
              inspectorFocus: state.inspectorFocus && sameCase &&
                Object.hasOwn(indexForInspection(indexes, state.inspectorFocus.kind), state.inspectorFocus.id) ? state.inspectorFocus : null,
              manuallyRevealedEntityIds: keepExistingReveals(
                nextPartial.manuallyRevealedEntityIds ?? state.manuallyRevealedEntityIds,
                indexes.entityById,
              ),
            };
          }
        }
        return nextPartial;
      };
      if (replace) {
        set(computeNext as (state: WorkbenchStore) => WorkbenchStore, true);
      } else {
        set(computeNext);
      }
    };
    api.setState = wrappedSet as typeof api.setState;
    return fn(wrappedSet, get, api);
  };
}

export interface WorkbenchState {
  // App & Case metadata
  appMode: 'live' | 'fixture';
  templates: TemplateConfig[];
  providerLLM: ProviderLLMInfo | null;
  cases: CaseSummary[];
  activeCaseId: string | null;
  snapshot: Snapshot | null;
  entityById: Record<string, Entity>;
  relationsById: Record<string, Relation>;
  sourceById: Record<string, Source>;
  reviewsById: Record<string, ReviewItem>;
  relationsByEntityId: Record<string, Relation[]>;
  snapshotEtag: string | null;
  brief: CaseBrief | null;
  drafts: ImageDraft[];
  sourceImports: SourceImport[];
  decisions: DecisionRecord[];
  loading: boolean;
  error: string | null;
  snapshotRecoverySources: Source[] | null;
  metadataStatus: 'idle' | 'loading' | 'ready' | 'error';
  caseNotFound: boolean;

  // Persisted UI & style preferences
  workbenchStyle: WorkbenchStyle;
  workbenchTheme: WorkbenchTheme;
  themeMode: ThemeMode;
  sidebarWidths: SidebarWidths;
  leftPanelOpen: boolean;
  rightPanelOpen: boolean;
  caseGuideEnabled: boolean;
  filters: CanvasFilters;
  asOfTs: number | null;
  settledAsOfTs: number | null;
  newerRelationIds: ReadonlySet<string>;

  // Transient session state
  timelineRange: TimelineRange | null;
  isScrubbing: boolean;
  isPlaying: boolean;
  isPreview: boolean;
  selectedEntityIds: string[];
  selectedRelationIds: string[];
  inspectionTarget: InspectionTarget | null;
  inspectorFocus: InspectionTarget | null;
  inspectorScroll: { key: string; scrollTop: number } | null;
  inspectorHistoryBack: InspectorNavEntry[];
  inspectorHistoryForward: InspectorNavEntry[];
  inspectorGroup: Extract<InspectorNavEntry, { kind: 'multi_entity' | 'multi_relation' | 'mixed_selection' }> | null;
  inspectorPath: boolean;
  selectedSourceId: string | null;
  activeReviewId: string | null;
  pathQuery: PathQuery | null;
  analysisPanelOpen: boolean;
  analysisVisited: boolean;
  analysisHintIds: string[];
  analysisDetailHint: { kind: string; id: string } | null;
  analysisHighlightedRelationIds: string[];
  analysisFocusRequest: { caseId: string; relationIds: string[] } | null;
  manuallyRevealedEntityIds: ReadonlySet<string>;
  localPositions: Record<string, LayoutPosition>;
  getCanvasViewport: (caseId: string) => Viewport | undefined;
  rememberCanvasViewport: (caseId: string, viewport: Viewport) => void;
  layoutUndoPositions: LayoutUndoEntry | null;
  canUndoLayout: boolean;
  layoutSaveStatus: LayoutSaveStatus;
  recentAddedIds: Set<string>;
  evidenceByRelationId: Record<string, RelationEvidenceResponse>;
  evidenceCacheVersion: number;
  toasts: ToastMessage[];
  sseConnected: boolean;
  readonly sseReconnectAttempts: number;
  readonly snapshotSyncActivity: 'idle' | 'syncing' | 'stale';
}

export interface WorkbenchActions {
  resetSession: (accountId?: string | null) => void;
  bootstrap: (options?: { selectDefaultCase?: boolean; health?: HealthInfo }) => Promise<void>;
  selectCase: (caseId: string | null) => Promise<void>;
  refreshSnapshot: (
    force?: boolean,
    opts?: { resetPositionsFromSnapshot?: boolean; targetVersion?: number },
  ) => Promise<void>;
  refreshSources: (options?: { coalesce?: boolean }) => Promise<void>;
  refreshSourceImports: () => Promise<void>;
  refreshDrafts: () => Promise<void>;
  connectCaseEvents: (caseId: string) => void;
  disconnectCaseEvents: () => void;
  loadEvidenceForRelation: (relationId: string) => Promise<void>;

  updateLocalPositions: (
    positions: Record<string, LayoutPosition>,
    opts?: { saveUndo?: boolean; persist?: boolean; operation?: LayoutOperation },
  ) => void;
  undoRelayout: () => Promise<void>;
  retryLayoutSave: () => Promise<void>;

  setSelection: (entityIds: string[], relationIds: string[], browse?: boolean) => void;
  navigateInspector: (entry: InspectorNavEntry) => void;
  stepInspector: (direction: 'back' | 'forward') => void;
  inspectTarget: (target: InspectionTarget, selectOnCanvas: boolean) => void;
  clearInspection: () => void;
  saveManualEntity: (caseId: string, id: string, body: ManualEntityInput) => Promise<boolean>;
  previewObjectDeletion: (caseId: string, targets: ObjectDeleteTargets, signal?: AbortSignal) => Promise<ObjectDeletionPreview | null>;
  deleteObjects: (caseId: string, req: ObjectDeletionRequest) => Promise<boolean>;
  updateManualEntity: (caseId: string, id: string, body: UpdateManualEntityRequest) => Promise<boolean>;
  updateVisibility: (caseId: string, body: UpdateVisibilityRequest) => Promise<number>;
  previewSourceDeletion: (caseId: string, id: string, version: number, signal: AbortSignal, retainRelationIds?: string[]) => Promise<SourceDeletionPreview | null>;
  patchSourceTitle: (...args: Parameters<typeof apiPatchSourceTitle>) => Promise<VersionResponse | null>;
  deleteSource: (caseId: string, id: string, expectedVersion: number, retainRelationIds?: string[], onStale?: () => void) => Promise<boolean>;
  selectSource: (sourceId: string | null, options?: { keepCanvasSelection?: boolean }) => void;
  clearSelection: () => void;
  selectReview: (reviewId: string | null) => void;
  startPath: (fromId: string, toId: string) => void;
  setPathOptions: (
    opts: Partial<
      Pick<PathQuery, 'fromId' | 'toId' | 'includeHistory' | 'includeHypotheses' | 'includeHidden' | 'includeRefuted'>
    >,
  ) => void;
  clearPath: () => void;
  setAsOfTs: (ts: number | null) => void;
  jumpToAsOfTs: (ts: number, source?: 'keyboard') => void;
  persistTimelineCursor: () => void;
  setTimelineRange: (range: TimelineRange | null) => void;
  setIsPlaying: (playing: boolean) => void;
  setIsScrubbing: (scrubbing: boolean, finalTs?: number) => void;
  setPreview: (preview: boolean) => void;
  setAnalysisPanelOpen: (open: boolean) => void;
  toggleAnalysisTool: () => void;
  toggleDetailTool: () => void;
  setAnalysisHintIds: (objectIds: string[]) => void;
  openAnalysis: (objectIds?: string[], preserveDetail?: boolean) => void;
  setAnalysisHighlightedRelationIds: (relationIds: string[]) => void;
  setManuallyRevealedEntityIds: (ids: ReadonlySet<string>) => void;
  setFilters: (patch: CanvasFiltersPatch) => void;
  setWorkbenchStyle: (style: WorkbenchStyle) => void;
  setWorkbenchTheme: (theme: WorkbenchTheme) => void;
  setThemeMode: (mode: ThemeMode) => void;
  setSidebarWidths: (patch: SidebarWidths) => void;
  setCaseGuideEnabled: (enabled: boolean) => void;
  applyViewportPanelDefaults: (viewportWidth: number) => void;
  toggleLeftPanel: () => void;
  toggleRightPanel: () => void;
  pushToast: (toast: Omit<ToastMessage, 'id'>) => string;
  dismissToast: (id: string) => void;
  clearError: () => void;

  createNewCase: (body: CreateCaseRequest, idempotencyKey?: string) => Promise<CaseInfo | null>;
  removeCase: (caseId: string) => Promise<string | null>;
  renameCase: (caseId: string, name: string) => Promise<boolean>;
  patchCase: (caseId: string, body: PatchCaseRequest) => Promise<PatchCaseResponse | null>;
  refreshCaseEdit: (caseId: string, targetVersion: number) => Promise<void>;
  updateBrief: (input: string | UpdateBriefRequest) => Promise<CaseBrief | null>;
  updateSettings: (body: UpdateCaseSettingsRequest) => Promise<boolean>;
  submitDocumentOrNote: (
    body: CreateSourceRequest | CreateDocumentSourceRequest,
    idempotencyKey?: string,
  ) => Promise<CreateSourceResponse | null>;
  submitUrlSource: (body: CreateUrlSourceRequest, idempotencyKey?: string) => Promise<CreateSourceResponse | null>;
  updateImageDraft: (
    draftId: string,
    body: UpdateImageDraftRequest,
    options?: { rethrow?: boolean },
  ) => Promise<ImageDraft | null>;
  confirmImageDraft: (
    draftId: string,
    body: ConfirmImageDraftRequest,
    idempotencyKey?: string,
    options?: { rethrow?: boolean },
  ) => Promise<CreateSourceResponse | null>;
  resumeSource: (sourceId: string) => Promise<CreateSourceResponse | null>;
  createRelation: (caseId: string, body: CreateRelationRequest) => Promise<CreatedObject | null>;
  patchRelation: (caseId: string, id: string, body: RelationPatchBody) => Promise<DecisionResult | null>;
  patchRelationTimes: (caseId: string, id: string, body: PatchRelationTimesRequest) => Promise<DecisionResult | null>;
  createManualConflict: (body: ConflictCreateRequest) => Promise<CreatedObject | null>;
  resolveReview: (reviewId: string, body: ReviewResolveRequest) => Promise<DecisionResult | null>;
  patchEntityOverlay: (caseId: string, id: string, body: PatchEntityOverlayRequest) => Promise<VersionResponse | null>;
  mergeEntities: (caseId: string, body: CreateMergeRequest) => Promise<boolean>;
  renameEntity: (caseId: string, entityId: string, displayName: string | null) => Promise<boolean>;
  splitMerge: (mergeId: string) => Promise<boolean>;
  undoDecision: (decisionId: string) => Promise<boolean>;
}

export type WorkbenchStore = WorkbenchState & WorkbenchActions;

export function inspectorMode(state: Pick<WorkbenchState, 'appMode' | 'isPreview' | 'snapshot'>, readOnly = false) {
  const mode = selectWorkspaceMode(state);
  return {
    writesDisabled: readOnly || mode.kind !== 'live',
    qaDisabled: !mode.canAsk || (readOnly && mode.kind !== 'live_sample'),
  };
}

const MAX_ANALYSIS_HINTS = 20;

type AnalysisSelection = Pick<WorkbenchState, 'selectedEntityIds' | 'selectedRelationIds' | 'entityById' | 'relationsById'>;

function analysisHints(state: Pick<WorkbenchState, 'entityById' | 'relationsById'>, ids: string[]) {
  return [...new Set(ids)].filter(id => Object.hasOwn(state.entityById, id) || Object.hasOwn(state.relationsById, id))
    .slice(0, MAX_ANALYSIS_HINTS);
}

export function canvasAnalysisSelectionIds(state: AnalysisSelection) {
  return analysisHints(state, [...state.selectedEntityIds, ...state.selectedRelationIds]);
}

export function canEditCase(state: WorkbenchState, caseId = state.activeCaseId): boolean {
  return state.activeCaseId === caseId && selectWorkspaceMode(state).canWrite;
}

export function createWorkbenchStore(apiOverrides?: Partial<WorkbenchApiClient>) {
  const client = {
    ...defaultApiClient,
    ...apiOverrides,
  };

  let storageKey = UI_STORAGE_KEY;
  const readWorkspacePreferences = () => readPersistedUI(storageKey);
  const persistWorkspacePreferences = (patch: Partial<PersistedUIState>) => {
    if (sessionActive) writePersistedUI(storageKey, patch);
  };

  const persisted = readWorkspacePreferences();

  let activeStream: CaseEventStreamLike | null = null;
  let inFlightRefreshPromise: Promise<void> | null = null;
  let pendingTargetVersion: number | null = null;
  let pendingCoalescedRefresh = false;
  let pendingForce = false;
  let pendingResetPositions = false;
  let snapshotRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let snapshotRetryAttempts = 0;
  let recentAddedClearTimer: ReturnType<typeof setTimeout> | null = null;
  const pendingEvidence = new Map<string, symbol>();
  let sessionActive = true;
  let sessionGeneration = 0;
  const deletionRechecks = new Map<string, AbortController>();
  let caseSelectToken = 0;
  let caseReadController: AbortController | null = null;
  let decisionRefresh: { version: number; promise: Promise<void> } | null = null;
  const caseNameRevisions = new Map<string, { version: number; name: string }>();
  let metadataRequest: Promise<void> | null = null;
  let previewBaseline: Pick<WorkbenchState,
    'asOfTs' | 'isPlaying' | 'filters' | 'timelineRange' | 'manuallyRevealedEntityIds' |
    'analysisPanelOpen' | 'rightPanelOpen'> &
    { snapshot: Snapshot } | null = null;
  let draftsRequest = 0;

  const keepLatestCaseName = (snapshot: Snapshot): Snapshot => {
    const { case: entry, version } = snapshot;
    const latest = caseNameRevisions.get(entry.id);
    if (latest && latest.version > version) {
      return entry.name === latest.name ? snapshot : { ...snapshot, case: { ...entry, name: latest.name } };
    }
    caseNameRevisions.set(entry.id, { version, name: entry.name });
    return snapshot;
  };

  const clearSnapshotRetryTimer = () => {
    if (snapshotRetryTimer !== null) {
      clearTimeout(snapshotRetryTimer);
      snapshotRetryTimer = null;
    }
  };

  const clearRecentAddedTimer = () => {
    if (recentAddedClearTimer !== null) {
      clearTimeout(recentAddedClearTimer);
      recentAddedClearTimer = null;
    }
  };

  return create<WorkbenchStore>()(
    withSnapshotIndexes((set, get, api) => {
    let keyboardSettleTimer: ReturnType<typeof setTimeout> | undefined;
    const clearKeyboardSettle = () => {
      clearTimeout(keyboardSettleTimer);
      keyboardSettleTimer = undefined;
    };

    let stopWatchingTheme: (() => void) | undefined;
    const applyThemeMode = (themeMode: ThemeMode) => {
      stopWatchingTheme?.();
      stopWatchingTheme = undefined;
      if (themeMode !== 'system') return { themeMode, workbenchTheme: themeMode };

      const media = typeof window !== 'undefined' ? window.matchMedia?.('(prefers-color-scheme: dark)') : undefined;
      if (media && sessionActive) {
        const onChange = (event: MediaQueryListEvent) => set({ workbenchTheme: event.matches ? 'dark' : 'light' });
        media.addEventListener('change', onChange);
        stopWatchingTheme = () => media.removeEventListener('change', onChange);
      }
      return { themeMode, workbenchTheme: media?.matches ? 'dark' as const : 'light' as const };
    };

    const publishSnapshotSyncActivity = () => {
      const state = get();
      const awaitingSnapshot = state.snapshotRecoverySources !== null ||
        (pendingTargetVersion !== null && pendingTargetVersion > (state.snapshot?.version ?? 0));
      const activity = inFlightRefreshPromise || snapshotRetryTimer !== null ? 'syncing' :
        awaitingSnapshot ? 'stale' : 'idle';
      if (activity !== state.snapshotSyncActivity) set({ snapshotSyncActivity: activity });
    };

    const pushErrorToast = (err: unknown): void => {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      const { level, text } = formatLocalizedError(err);
      set({ error: text });
      get().pushToast({ level, text });
    };

    const canEditLayout = (state: WorkbenchState) => selectWorkspaceMode(state).canEditLayout;

    const layoutsByCase = new Map<string, LayoutSync>();
    const viewportsByCase = new Map<string, Viewport>();
    let activeLayout: LayoutSync | null = null;
    let unloadGuardAttached = false;
    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    const updateUnloadGuard = () => {
      if (typeof window === 'undefined') return;
      const unsaved = [...layoutsByCase.values()].some(layout => layout.hasUnsavedPositions);
      if (unsaved === unloadGuardAttached) return;
      unloadGuardAttached = unsaved;
      if (unsaved) window.addEventListener('beforeunload', warnBeforeUnload);
      else window.removeEventListener('beforeunload', warnBeforeUnload);
    };

    const observeLayout = (snapshot: Snapshot, resetScratch = false): LayoutSync => {
      const id = snapshot.case.id;
      let layout = layoutsByCase.get(id);
      if (!layout) {
        const isActive = () => activeLayout === sync && get().snapshot?.case.id === id;
        const sync: LayoutSync = new LayoutSync(id, snapshot, {
          api: client,
          publish: () => {
            updateUnloadGuard();
            if (isActive()) {
              set((state) => ({
                ...sync.view,
                ...(state.snapshot && state.snapshot.layout !== sync.layout
                  ? { snapshot: { ...state.snapshot, layout: sync.layout } }
                  : {}),
              }));
            } else if (!sync.hasPendingWork && layoutsByCase.get(id) === sync) {
              sync.cancel();
              layoutsByCase.delete(id);
            }
          },
          refreshGraph: async () => {
            if (isActive() && canEditCase(get())) await get().refreshSnapshot(true);
          },
          undoRejected: (err) => {
            if (isActive() && canEditCase(get())) pushErrorToast(err);
          },
        });
        layoutsByCase.set(id, sync);
        layout = sync;
      }
      activeLayout = layout;
      layout.observeSnapshot(snapshot, resetScratch);
      const readOnly = get().appMode !== 'live' || snapshot.case.read_only || snapshot.case.is_sample;
      layout.attach(readOnly ? get().appMode === 'live' && snapshot.case.is_sample ? 'sample' : 'readOnly'
        : get().isPreview ? 'preview' : 'editable');
      updateUnloadGuard();
      return layout;
    };

    let pendingManualConflict: symbol | null = null;
    let mergeVersionFloors = new Map<string, number>();
    let pendingObjectDeletionVersion: number | null = null;
    const reconcileObjectDeletion = () => {
      const state = get();
      if (pendingObjectDeletionVersion === null || !state.snapshot || state.snapshot.version < pendingObjectDeletionVersion) return;
      pendingObjectDeletionVersion = null;
      const exists = (entry: InspectorNavEntry) => inspectorEntryExists(state, entry);
      const prune = (entries: InspectorNavEntry[]) => entries.every(exists) ? entries : entries.filter(exists);
      set({
        inspectorHistoryBack: prune(state.inspectorHistoryBack),
        inspectorHistoryForward: prune(state.inspectorHistoryForward),
        inspectorGroup: state.inspectorGroup && exists(state.inspectorGroup) ? state.inspectorGroup : null,
      });
    };
    const resetCaseState = (
      caseId: string | null,
      latestPersisted: PersistedUIState,
      patch: Partial<WorkbenchState> = {},
    ) => {
      pendingManualConflict = null;
      pendingObjectDeletionVersion = null;
      const previousId = get().activeCaseId;
      const previousLayout = activeLayout;
      activeLayout = null;
      previousLayout?.detach();
      if (previousId && previousLayout && !previousLayout.hasPendingWork) {
        previousLayout.cancel();
        layoutsByCase.delete(previousId);
      }
      updateUnloadGuard();
      caseSelectToken += 1;
      decisionRefresh = null;
      pendingEvidence.clear();
      sourceSync.reset();
      caseReadController?.abort();
      caseReadController = caseId === null ? null : new AbortController();

      activeStream?.close();
      activeStream = null;
      clearSnapshotRetryTimer();
      clearRecentAddedTimer();
      snapshotRetryAttempts = 0;
      inFlightRefreshPromise = null;
      pendingTargetVersion = null;
      pendingCoalescedRefresh = false;
      pendingForce = false;
      pendingResetPositions = false;
      clearKeyboardSettle();
      previewBaseline = null;

      const caseSavedFilters = caseId ? latestPersisted.filtersByCase?.[caseId] : undefined;

      set((curr) => ({
        activeCaseId: caseId,
        loading: caseId !== null,
        error: null,
        snapshotRecoverySources: null,
        caseNotFound: false,
        snapshot: null,
        snapshotEtag: null,
        brief: null,
        sourceImports: [],
        drafts: [],
        decisions: [],
        isScrubbing: false,
        isPlaying: false,
        isPreview: false,
        asOfTs: null,
        settledAsOfTs: null,
        newerRelationIds: new Set<string>(),
        timelineRange: null,
        selectedEntityIds: [],
        selectedRelationIds: [],

        inspectionTarget: null,
        ...emptyInspectorHistory(),
        selectedSourceId: null,
        activeReviewId: null,
        pathQuery: null,
        analysisPanelOpen: false,
        analysisVisited: false,
        analysisHintIds: [],
        analysisDetailHint: null,
        analysisHighlightedRelationIds: [],
        analysisFocusRequest: null,
        localPositions: {},
        layoutUndoPositions: null,
        canUndoLayout: false,
        layoutSaveStatus: 'idle',
        recentAddedIds: new Set<string>(),
        evidenceByRelationId: {},
        evidenceCacheVersion: curr.evidenceCacheVersion + 1,
        toasts: [],
        sseConnected: false,
        sseReconnectAttempts: 0,
        snapshotSyncActivity: 'idle',
        filters: normalizeFilters(
          caseSavedFilters ?? (latestPersisted.filtersByCase ? undefined : latestPersisted.filters),
        ),
        manuallyRevealedEntityIds: EMPTY_REVEALED_ENTITIES,
        ...patch,
      }));
    };

    const clearUnavailableCase = (caseId: string, pendingEntry?: CaseSummary) => {
      deletionRechecks.get(caseId)?.abort();
      deletionRechecks.delete(caseId);
      const { activeCaseId, cases } = get();
      const remainingCases = cases.filter(entry => entry.id !== caseId);
      if (pendingEntry) remainingCases.push(pendingEntry);
      if (sessionActive) writePersistedUI(storageKey, {}, caseId);
      layoutsByCase.get(caseId)?.cancel();
      layoutsByCase.delete(caseId);
      viewportsByCase.delete(caseId);
      caseNameRevisions.delete(caseId);
      if (activeCaseId === caseId) {
        // Teardown must discard layout edits instead of flushing them to the deleted case.
        activeLayout = null;
        resetCaseState(null, readWorkspacePreferences(), { cases: remainingCases, caseNotFound: true });
      } else {
        updateUnloadGuard();
        set({ cases: remainingCases });
      }
    };

    const recheckCaseDeletion = async (caseId: string) => {
      deletionRechecks.get(caseId)?.abort();
      const controller = new AbortController();
      deletionRechecks.set(caseId, controller);
      try {
        const entries = await client.listCases(controller.signal);
        if (controller.signal.aborted) return;
        const entry = entries.find(candidate => candidate.id === caseId);
        if (!entry || entry.deletion_pending) clearUnavailableCase(caseId, entry);
      } catch {
        // Keep the last confirmed state. A failed read does not establish deletion.
      } finally {
        if (deletionRechecks.get(caseId) === controller) deletionRechecks.delete(caseId);
      }
    };

    const observeCaseDeletionPending = (caseId: string) => {
      const entry = get().cases.find(candidate => candidate.id === caseId);
      clearUnavailableCase(caseId, entry && { ...entry, deletion_pending: true });
      void recheckCaseDeletion(caseId);
    };

    const handleCaseNotFound = (caseId: string) => {
      clearUnavailableCase(caseId);
      if (get().appMode === 'live') void recheckCaseDeletion(caseId);
    };

    const isCaseNotFound = (err: unknown) =>
      extractErrorCode(err) === 'not_found' || (err instanceof ApiError && err.status === 404);

    const refreshDecisionsForCase = (
      caseId: string,
      version = get().snapshot?.version ?? -1,
      force = false,
    ): Promise<void> => {
      if (get().activeCaseId !== caseId) return Promise.resolve();
      const previous = decisionRefresh;
      if (!force && previous && previous.version >= version) return previous.promise;

      const promise = client.listDecisions(caseId, caseReadController?.signal).then(decisions => {
        // An SSE publication can supersede this read before its snapshot arrives.
        if (decisionRefresh?.promise === promise && decisionRefresh.version >= (pendingTargetVersion ?? -1)) {
          set({ decisions });
        }
      }).catch(() => {
        if (decisionRefresh?.promise === promise) decisionRefresh = null;
      });
      decisionRefresh = { version: Math.max(version, previous?.version ?? -1), promise };
      return promise;
    };

    const refreshDraftsForCase = async (caseId: string): Promise<void> => {
      const myToken = caseSelectToken;
      const generation = currentAuthGeneration();
      try {
        const request = ++draftsRequest;
        const drafts = await client.listImageDrafts(caseId, caseReadController?.signal);
        if (request === draftsRequest && myToken === caseSelectToken && get().activeCaseId === caseId) {
          const previous = new Map(get().drafts.flatMap(draft => draft.images.map(image => [image.image_id, image.error] as const)));
          const exhausted = drafts.flatMap(draft => draft.images).find(image =>
            isQuotaExhaustion(image.error) && previous.get(image.image_id) !== image.error);
          set({ drafts });
          if (exhausted) notifyQuotaExhaustion(exhausted.error, generation);
        }
      } catch (err) {
        if (myToken === caseSelectToken && get().activeCaseId === caseId) {
          pushErrorToast(err);
        }
      }
    };

    const sourceSync = new SourceSync({
      api: {
        listSources: caseId => client.listSources(caseId, caseReadController?.signal),
        listSourceImports: caseId => client.listSourceImports(caseId, caseReadController?.signal),
        resumeSource: client.resumeSource,
      },
      get, set, refreshDrafts: refreshDraftsForCase, onImportError: pushErrorToast,
    });

    const commitBrief = (caseId: string, token: number, brief: CaseBrief): boolean => {
      if (token !== caseSelectToken || get().activeCaseId !== caseId) return false;
      if (brief.version > (get().brief?.version ?? -1)) set({ brief });
      return true;
    };

    const refreshBriefForCase = async (caseId: string): Promise<void> => {
      const myToken = caseSelectToken;
      try {
        commitBrief(caseId, myToken, await client.getCaseBrief(caseId, caseReadController?.signal));
      } catch {
        // Ignore transient brief refresh errors.
      }
    };

    const refreshPendingSnapshot = (): void => {
      const force = pendingForce;
      const resetPositions = pendingResetPositions;
      pendingForce = false;
      pendingResetPositions = false;
      void get().refreshSnapshot(force, { resetPositionsFromSnapshot: resetPositions });
    };

    const setSnapshotTarget = (targetVersion: number | undefined): void => {
      if (targetVersion !== undefined && targetVersion > (get().snapshot?.version ?? 0)) {
        pendingTargetVersion = Math.max(pendingTargetVersion ?? 0, targetVersion);
        snapshotRetryAttempts = 0;
      }
    };

    const refreshSnapshotAfterWrite = (targetVersion: number | undefined, resetPositions = false) => {
      if (targetVersion === undefined || resetPositions) {
        return get().refreshSnapshot(true, { targetVersion, resetPositionsFromSnapshot: resetPositions });
      }
      if (inFlightRefreshPromise) {
        setSnapshotTarget(targetVersion);
        return inFlightRefreshPromise;
      }
      if ((get().snapshot?.version ?? -1) >= targetVersion) return Promise.resolve();
      return get().refreshSnapshot(true, { targetVersion });
    };

    const scheduleSnapshotRetry = (
      targetCaseId: string,
      myToken: number,
    ): void => {
      if (
        snapshotRetryTimer !== null ||
        snapshotRetryAttempts >= MAX_SNAPSHOT_RETRY_ATTEMPTS
      ) {
        return;
      }
      snapshotRetryAttempts += 1;
      const delayMs = SNAPSHOT_RETRY_BASE_MS * snapshotRetryAttempts;
      snapshotRetryTimer = setTimeout(() => {
        snapshotRetryTimer = null;
        if (
          myToken !== caseSelectToken ||
          get().activeCaseId !== targetCaseId ||
          (pendingTargetVersion === null && get().snapshotRecoverySources === null)
        ) {
          return;
        }
        if (!inFlightRefreshPromise) refreshPendingSnapshot();
      }, delayMs);
      publishSnapshotSyncActivity();
    };

    const runSnapshotRefreshLoop = async (
      targetCaseId: string,
      initialForce: boolean,
      initialResetPositions: boolean,
    ): Promise<void> => {
      const myToken = caseSelectToken;
      let force = initialForce;
      let resetPositions = initialResetPositions;
      let belowTargetCount = 0;

      while (true) {
        if (myToken !== caseSelectToken || get().activeCaseId !== targetCaseId) {
          return;
        }
        const etag = force ? null : get().snapshotEtag;
        let result: SnapshotResult;
        try {
          result = await client.getSnapshot(targetCaseId, etag, undefined, caseReadController?.signal);
        } catch (err) {
          if (myToken !== caseSelectToken || get().activeCaseId !== targetCaseId) {
            return;
          }
          if (get().appMode === 'live' && isCaseNotFound(err)) {
            handleCaseNotFound(targetCaseId);
            return;
          }
          if (force) {
            pendingForce = true;
          }
          if (resetPositions) {
            pendingResetPositions = true;
          }
          const recovering = get().snapshotRecoverySources !== null;
          if (extractErrorCode(err) === 'snapshot_busy' && (recovering || pendingTargetVersion !== null)) {
            scheduleSnapshotRetry(targetCaseId, myToken);
            return;
          }
          if (recovering) {
            set({ loading: false, caseNotFound: isCaseNotFound(err) });
          }
          pushErrorToast(err);
          if (pendingTargetVersion !== null) {
            scheduleSnapshotRetry(targetCaseId, myToken);
          }
          return;
        }

        if (myToken !== caseSelectToken || get().activeCaseId !== targetCaseId) {
          return;
        }

        clearSnapshotRetryTimer();

        if (!result.notModified) {
          const incoming = keepLatestCaseName(result.snapshot);
          const current = get().snapshot;
          const isSameCase = current !== null && current.case.id === incoming.case.id;

          // Version guard: drop stale snapshot responses.
          if (incoming.case.id !== targetCaseId || (isSameCase && incoming.version < current.version)) {
            // Dropped stale version.
          } else {
            sourceSync.observeSnapshot(current, incoming);
            const recentAddedIds = computeRecentAddedIds(current, incoming);
            const layout = observeLayout(incoming, resetPositions || !isSameCase);
            const invalidateEvidence =
              !isSameCase || incoming.version !== current?.version;
            let committedNewerVersion = false;
            clearRecentAddedTimer();
            if (recentAddedIds.size > 0) {
              recentAddedClearTimer = setTimeout(() => {
                recentAddedClearTimer = null;
                if (myToken !== caseSelectToken || get().activeCaseId !== targetCaseId) return;
                set((curr) => (curr.recentAddedIds === recentAddedIds ? { recentAddedIds: new Set<string>() } : curr));
              }, RECENT_ADDED_CLEAR_MS);
            }
            set((curr) => {
              const prevSnap = curr.snapshot;
              const sameCase =
                prevSnap !== null && prevSnap.case.id === incoming.case.id;
              committedNewerVersion =
                sameCase && incoming.version > prevSnap.version;
              const nextSnapshot: Snapshot = sameCase
                ? {
                    ...incoming,
                    sources: sourceSync.mergeSnapshotSources(
                      prevSnap.sources,
                      incoming.sources,
                      committedNewerVersion,
                    ),
                  }
                : incoming;
              const timeline = sameCase ? { asOfTs: reconcileTimelineCursor(curr, nextSnapshot) } :
                initialTimelineState(nextSnapshot, readWorkspacePreferences());
              const workingTime = previewBaseline ? reconcileTimelineCursor(previewBaseline, nextSnapshot) : timeline.asOfTs;
              const newerRelationIds = committedNewerVersion ? new Set(nextSnapshot.relations
                .filter(relation => workingTime !== null && relation.display_valid_at_ts > workingTime &&
                  (curr.newerRelationIds.has(relation.id) || !Object.hasOwn(curr.relationsById, relation.id)))
                .map(relation => relation.id)) : curr.newerRelationIds;
              return {
                snapshot: nextSnapshot.layout === layout.layout
                  ? nextSnapshot : { ...nextSnapshot, layout: layout.layout },
                snapshotEtag: result.etag,
                ...layout.view,
                recentAddedIds,
                evidenceByRelationId: invalidateEvidence ? {} : curr.evidenceByRelationId,
                evidenceCacheVersion: invalidateEvidence
                  ? curr.evidenceCacheVersion + 1
                  : curr.evidenceCacheVersion,
                ...timeline,
                newerRelationIds,
                ...(!sameCase && {
                  loading: false,
                  caseNotFound: false,
                  snapshotRecoverySources: null,
                  error: null,
                }),
                cases: curr.cases.some((c) => c.id === incoming.case.id)
                  ? curr.cases.map((c) =>
                      c.id === incoming.case.id ? { ...c, ...incoming.case } : c,
                    )
                  : curr.cases,
              };
            });
            reconcileObjectDeletion();
            if (!isSameCase && get().sseConnected) layout.refresh();
            if (!isSameCase || committedNewerVersion) {
              void refreshDecisionsForCase(targetCaseId, incoming.version);
              void get().refreshSources({ coalesce: true });
            }
          }
        }

        const currentVersion = get().snapshot?.version ?? 0;
        if (
          pendingTargetVersion !== null &&
          currentVersion >= pendingTargetVersion
        ) {
          pendingTargetVersion = null;
        }

        if (pendingCoalescedRefresh) {
          pendingCoalescedRefresh = false;
          force = pendingForce || result.notModified;
          resetPositions = pendingResetPositions;
          pendingForce = false;
          pendingResetPositions = false;
          continue;
        }

        if (pendingTargetVersion === null) {
          snapshotRetryAttempts = 0;
          pendingForce = false;
          pendingResetPositions = false;
          break;
        }

        belowTargetCount += 1;
        if (belowTargetCount >= 2) {
          if (result.notModified) {
            pendingForce = true;
          }
          if (resetPositions) {
            pendingResetPositions = true;
          }
          scheduleSnapshotRetry(targetCaseId, myToken);
          break;
        }

        force = pendingForce || result.notModified;
        resetPositions = pendingResetPositions;
        pendingForce = false;
        pendingResetPositions = false;
      }
    };

    const handleSSEEvent = (caseId: string, event: CaseSSEEvent, firstHello: boolean, reconnectHello: boolean): void => {
      if (get().activeCaseId !== caseId) {
        return;
      }

      switch (event.event) {
        case 'hello': {
          const currentVersion = get().snapshot?.version ?? 0;
          if (firstHello && get().appMode === 'live') {
            void refreshDraftsForCase(caseId);
            void get().refreshSourceImports();
            void get().refreshSources({ coalesce: true });
            void refreshBriefForCase(caseId);
          } else if (event.data.version > currentVersion) {
            void refreshBriefForCase(caseId);
          }
          const target = Math.max(event.data.version, pendingTargetVersion ?? 0);
          if (target <= currentVersion) break;
          const raisedTarget = target > (pendingTargetVersion ?? 0);
          pendingTargetVersion = target;
          // The initial hello can move a cold case ahead of its fallback timer.
          const initialHello = firstHello && !reconnectHello;
          if (inFlightRefreshPromise || (snapshotRetryTimer !== null && !initialHello)) break;
          if (initialHello || reconnectHello) snapshotRetryAttempts = 0;
          if (reconnectHello || (raisedTarget && snapshotRetryAttempts < MAX_SNAPSHOT_RETRY_ATTEMPTS)) {
            refreshPendingSnapshot();
          }
          break;
        }
        case 'source.progress': {
          sourceSync.onProgress(caseId, event.data);
          break;
        }
        case 'graph.changed': {
          const targetVersion = event.data.version;
          const currentVersion = get().snapshot?.version ?? 0;
          if (targetVersion <= currentVersion && !inFlightRefreshPromise) {
            break;
          }
          pendingTargetVersion = Math.max(
            pendingTargetVersion ?? 0,
            targetVersion,
          );
          snapshotRetryAttempts = 0;
          if (!inFlightRefreshPromise) {
            void get().refreshSnapshot();
          }
          break;
        }
        case 'layout.changed': {
          activeLayout?.refresh(event.data.layout_version);
          break;
        }
        case 'draft.progress': {
          sourceSync.scheduleProgressRefresh(caseId, true);
          break;
        }
        case 'case.brief_updated': {
          commitBrief(caseId, caseSelectToken, event.data);
          break;
        }
        case 'case.deleted': {
          clearUnavailableCase(caseId);
          break;
        }
        case 'case.deletion_pending': {
          observeCaseDeletionPending(caseId);
          break;
        }
        case 'resync': {
          activeLayout?.refresh();
          sourceSync.scheduleProgressRefresh(caseId, true);
          snapshotRetryAttempts = 0;
          void get().refreshSnapshot(true, { targetVersion: event.data.version });
          void refreshDecisionsForCase(caseId, event.data.version, true);
          void refreshBriefForCase(caseId);
          void get().refreshSources();
          break;
        }
        default:
          break;
      }
    };

    const runMutation = async <T extends VersionResponse | CreateSourceResponse>(
      fn: (caseId: string) => Promise<T>,
      options: {
        successToast?: string;
        showErrorToast?: boolean;
        throwError?: boolean;
        refreshDecisions?: boolean;
        refreshDrafts?: boolean;
        resetPositionsFromSnapshot?: boolean;
        refreshOnStale?: 'case' | 'object';
        onStale?: () => void;
      } = {},
    ): Promise<T | null> => {
      const caseId = get().activeCaseId;
      if (!caseId || get().isPreview) {
        return null;
      }
      const myToken = caseSelectToken;
      try {
        const result = await fn(caseId);
        if (myToken !== caseSelectToken || get().activeCaseId !== caseId) {
          return null;
        }
        const tasks = [
          refreshSnapshotAfterWrite('version' in result ? result.version : undefined, options.resetPositionsFromSnapshot),
          get().refreshSources(),
        ];
        if (options.refreshDecisions !== false) {
          tasks.push(refreshDecisionsForCase(caseId, 'version' in result ? result.version : undefined));
        }
        if (options.refreshDrafts) {
          tasks.push(refreshDraftsForCase(caseId));
          if (get().sourceImports.length) tasks.push(get().refreshSourceImports());
        }
        await Promise.all(tasks);
        if (myToken !== caseSelectToken || get().activeCaseId !== caseId) {
          return null;
        }
        if (options.successToast) {
          get().pushToast({ level: 'success', text: options.successToast });
        }
        return result;
      } catch (err) {
        if (options.refreshOnStale && err instanceof ApiError && err.status === 409 && err.code === 'stale_version' &&
          myToken === caseSelectToken && get().activeCaseId === caseId) {
          options.onStale?.();
          const version = options.refreshOnStale === 'case'
            ? err.details?.version
            : undefined;
          await get().refreshSnapshot(true, { targetVersion: typeof version === 'number' && Number.isSafeInteger(version) ? version : undefined });
        }
        if (myToken === caseSelectToken && get().activeCaseId === caseId) {
          if (options.throwError) throw err;
          if (options.showErrorToast !== false) pushErrorToast(err);
        }
        return null;
      }
    };

    return {
      // App & Case metadata
      appMode: 'live',
      templates: [],
      providerLLM: null,
      cases: [],
      activeCaseId: null,
      snapshot: null,
      entityById: {},
      relationsById: {},
      sourceById: {},
      reviewsById: {},
      relationsByEntityId: {},
      snapshotEtag: null,
      brief: null,
      sourceImports: [],
      drafts: [],
      decisions: [],
      loading: false,
      error: null,
      snapshotRecoverySources: null,
      metadataStatus: 'idle',
      caseNotFound: false,

      // Persisted UI & style preferences
      ...stylePreferences(persisted),
      ...applyThemeMode(readThemeMode(persisted)),
      filters: normalizeFilters(persisted.filters),
      asOfTs: null,
      settledAsOfTs: null,
      newerRelationIds: new Set<string>(),
      timelineRange: null,

      // Transient session state
      isScrubbing: false,
      isPlaying: false,
      isPreview: false,
      selectedEntityIds: [],
      selectedRelationIds: [],

      inspectionTarget: null,
      ...emptyInspectorHistory(),
      selectedSourceId: null,
      activeReviewId: null,
      pathQuery: null,
      analysisPanelOpen: false,
      analysisVisited: false,
      analysisHintIds: [],
      analysisDetailHint: null,
      analysisHighlightedRelationIds: [],
      analysisFocusRequest: null,
      manuallyRevealedEntityIds: EMPTY_REVEALED_ENTITIES,
      localPositions: {},
      getCanvasViewport: caseId => viewportsByCase.get(caseId),
      rememberCanvasViewport: (caseId, viewport) => {
        const state = get();
        if (sessionActive && !state.isPreview && state.activeCaseId === caseId && state.snapshot?.case.id === caseId) {
          viewportsByCase.set(caseId, viewport);
        }
      },
      layoutUndoPositions: null,
      canUndoLayout: false,
      layoutSaveStatus: 'idle',
      recentAddedIds: new Set<string>(),
      evidenceByRelationId: {},
      evidenceCacheVersion: 0,
      toasts: [],
      sseConnected: false,
      sseReconnectAttempts: 0,
      snapshotSyncActivity: 'idle',

      resetSession: (accountId) => {
        sessionGeneration += 1;
        for (const controller of deletionRechecks.values()) controller.abort();
        deletionRechecks.clear();
        mergeVersionFloors = new Map();
        sessionActive = accountId !== undefined;
        storageKey = workspaceStorageKey(accountId);
        metadataRequest = null;
        caseNameRevisions.clear();
        for (const layout of layoutsByCase.values()) layout.cancel();
        layoutsByCase.clear();
        viewportsByCase.clear();
        activeLayout = null;
        const preferences = sessionActive ? readWorkspacePreferences() : {};
        // Account changes discard unsent writes and close the stream before publishing the reset.
        resetCaseState(null, preferences, {
          appMode: 'live',
          cases: [],
          templates: [],
          providerLLM: null,
          metadataStatus: 'idle',
          ...stylePreferences(preferences),
          ...applyThemeMode(readThemeMode(preferences)),
        });
      },

      bootstrap: async ({ selectDefaultCase = false, health } = {}) => {
        if (!sessionActive) return;
        const myToken = caseSelectToken;
        const mySession = sessionGeneration;
        if (get().metadataStatus !== 'ready' && !metadataRequest) {
          set({ metadataStatus: 'loading' });
          const request = Promise.all([
            health ?? client.getHealth(),
            client.getProviderLLM(),
            client.listCases(),
          ]).then(([health, providerLLM, cases]) => {
            if (mySession !== sessionGeneration) return;
            set({
              appMode: health.app_mode === 'fixture' ? 'fixture' : 'live',
              ...(health.app_mode === 'fixture' && { analysisPanelOpen: false }),
              providerLLM,
              cases,
              metadataStatus: 'ready',
            });
            // Legacy source labels can arrive after the workspace opens.
            void client.getTemplates().then((templates) => {
              if (mySession === sessionGeneration) set({ templates });
            }).catch(() => {});
          }).catch(() => {
            if (mySession === sessionGeneration) set({ metadataStatus: 'error' });
          }).finally(() => {
            if (metadataRequest === request) metadataRequest = null;
          });
          metadataRequest = request;
        }
        await metadataRequest;
        if (mySession !== sessionGeneration) return;
        const { metadataStatus, cases, activeCaseId } = get();
        if (selectDefaultCase && metadataStatus === 'ready' && myToken === caseSelectToken) {
          const target = cases.find((entry) => entry.id === activeCaseId) ?? cases[0];
          if (target && !get().snapshot) {
            await get().selectCase(target.id);
          }
        }
      },

      selectCase: async (caseId) => {
        if (!sessionActive) return;
        const latestPersisted = readWorkspacePreferences();
        resetCaseState(caseId, latestPersisted);
        const myToken = caseSelectToken;

        if (!caseId) {
          return;
        }
        const signal = caseReadController?.signal;

        try {
          const selectSourcesFetchSeq = sourceSync.beginList();
          const snapshotRequest = client.getSnapshot(caseId, undefined, undefined, signal).catch(err => {
            if (extractErrorCode(err) === 'snapshot_busy') return null;
            throw err;
          });
          // A temporarily unavailable auxiliary read must not prevent the cold case from subscribing.
          const readForColdCase = async <T>(request: Promise<T>, fallback: T): Promise<T> => {
            try {
              return await request;
            } catch (err) {
              if (await snapshotRequest === null) return fallback;
              throw err;
            }
          };
          const [snapshotRes, brief, drafts, decisions, listedSources] =
            await Promise.all([
              snapshotRequest,
              readForColdCase<CaseBrief | null>(client.getCaseBrief(caseId, signal), null),
              readForColdCase(client.listImageDrafts(caseId, signal), []),
              readForColdCase(client.listDecisions(caseId, signal), []),
              client.listSources(caseId, signal).catch(() => null),
              get().refreshSourceImports(),
            ]);

          if (myToken !== caseSelectToken || get().activeCaseId !== caseId) {
            return;
          }
          if (brief) commitBrief(caseId, myToken, brief);
          const initialDecisions = decisionRefresh ? {} : { decisions };

          if (snapshotRes === null) {
            set({ drafts, ...initialDecisions, snapshotRecoverySources: listedSources ?? [] });
            scheduleSnapshotRetry(caseId, myToken);
          } else if (!snapshotRes.notModified && snapshotRes.snapshot.case.id === caseId) {
            const snap = keepLatestCaseName(snapshotRes.snapshot);
            const mergedSnap = sourceSync.initialSnapshot(snap, listedSources, selectSourcesFetchSeq);
            const layout = observeLayout(mergedSnap);

            set({
              snapshot: mergedSnap.layout === layout.layout
                ? mergedSnap : { ...mergedSnap, layout: layout.layout },
              snapshotEtag: snapshotRes.etag,
              ...layout.view,
              ...initialTimelineState(mergedSnap, latestPersisted),
              drafts,
              ...initialDecisions,
              cases: get().cases.map((entry) => entry.id === caseId ? { ...entry, ...snap.case } : entry),
              loading: false,
            });
          } else {
            throw new Error(workspace.caseLoadError);
          }

          get().connectCaseEvents(caseId);
        } catch (err) {
          if (myToken !== caseSelectToken || get().activeCaseId !== caseId) {
            return;
          }
          const notFound = isCaseNotFound(err);
          if (get().appMode === 'live' && notFound) {
            handleCaseNotFound(caseId);
            return;
          }
          pushErrorToast(err);
          set({ loading: false, caseNotFound: notFound });
        }
      },

      refreshSnapshot: async (force = false, opts) => {
        const caseId = get().activeCaseId;
        if (!caseId) {
          return;
        }
        const resetPositions = Boolean(opts?.resetPositionsFromSnapshot);
        setSnapshotTarget(opts?.targetVersion);

        if (inFlightRefreshPromise) {
          pendingCoalescedRefresh = true;
          pendingForce = pendingForce || force;
          pendingResetPositions = pendingResetPositions || resetPositions;
          return inFlightRefreshPromise;
        }

        clearSnapshotRetryTimer();
        const promise = runSnapshotRefreshLoop(
          caseId,
          force,
          resetPositions,
        ).finally(() => {
          if (inFlightRefreshPromise === promise) {
            inFlightRefreshPromise = null;
            publishSnapshotSyncActivity();
          }
        });
        inFlightRefreshPromise = promise;
        publishSnapshotSyncActivity();
        return promise;
      },

      refreshSources: (options) => sourceSync.refreshSources(options),

      refreshSourceImports: () => sourceSync.refreshSourceImports(),

      refreshDrafts: async () => {
        const caseId = get().activeCaseId;
        if (!caseId) {
          return;
        }
        await refreshDraftsForCase(caseId);
      },

      connectCaseEvents: (caseId: string) => {
        get().disconnectCaseEvents();
        if (get().activeCaseId !== caseId) {
          return;
        }
        const myToken = caseSelectToken;
        let receivedHello = false;
        let connectedOnce = false;
        let awaitingReconnectHello = false;
        const isCurrentStream = () => activeStream === stream &&
          myToken === caseSelectToken && get().activeCaseId === caseId;
        const stream = client.createEventStream(caseId, {
          onConnect: () => {
            if (!isCurrentStream()) {
              stream.close();
              return;
            }
            awaitingReconnectHello = connectedOnce;
            connectedOnce = true;
            set({ sseConnected: true, sseReconnectAttempts: 0 });
            activeLayout?.refresh();
          },
          onEvent: (event) => {
            if (!isCurrentStream()) {
              return;
            }
            const isHello = event.event === 'hello';
            const firstHello = isHello && !receivedHello;
            const reconnectHello = isHello && awaitingReconnectHello;
            if (isHello) {
              receivedHello = true;
              awaitingReconnectHello = false;
            }
            handleSSEEvent(caseId, event, firstHello, reconnectHello);
          },
          onError: () => {
            if (isCurrentStream()) {
              set(state => ({ sseConnected: false, sseReconnectAttempts: state.sseReconnectAttempts + 1 }));
            }
          },
          onTerminal: (code) => {
            if (!isCurrentStream()) return;
            if (code === 'not_found') handleCaseNotFound(caseId);
            else get().disconnectCaseEvents();
          },
        });
        activeStream = stream;
        stream.start();
      },

      disconnectCaseEvents: () => {
        if (activeStream) {
          activeStream.close();
          activeStream = null;
        }
        if (get().sseConnected || get().sseReconnectAttempts > 0) {
          set({ sseConnected: false, sseReconnectAttempts: 0 });
        }
      },

      loadEvidenceForRelation: async (relationId) => {
        const myToken = caseSelectToken;
        const { activeCaseId: caseId, snapshot, isPlaying, isScrubbing, relationsById, evidenceByRelationId } = get();
        if (!caseId || !snapshot || isPlaying || isScrubbing ||
          !Object.hasOwn(relationsById, relationId) || Object.hasOwn(evidenceByRelationId, relationId)) return;
        const key = `${snapshot.version}:${relationId}`;
        if (pendingEvidence.has(key)) return;
        const request = Symbol();
        pendingEvidence.set(key, request);
        const isCurrent = () => myToken === caseSelectToken && get().activeCaseId === caseId &&
          get().snapshot?.version === snapshot.version;
        try {
          const evidence = await client.getRelationEvidence(caseId, relationId, snapshot.version);
          if (isCurrent() && evidence.relation_id === relationId) {
            set(curr => ({ evidenceByRelationId: { ...curr.evidenceByRelationId, [relationId]: evidence } }));
          }
        } catch (err) {
          if (isCurrent() && !get().isPlaying && !get().isScrubbing) {
            if (isStaleVersionError(err)) void get().refreshSnapshot(true);
            else pushErrorToast(err);
          }
        } finally {
          if (pendingEvidence.get(key) === request) pendingEvidence.delete(key);
        }
      },

      updateLocalPositions: (positions, opts) => {
        if (!sessionActive || !canEditLayout(get())) return;
        const operation = opts?.operation ?? (opts?.saveUndo ? 'relayout' : 'move');
        activeLayout?.edit(positions, operation, opts?.persist !== false, opts?.saveUndo === true);
      },

      undoRelayout: async () => {
        if (sessionActive && canEditLayout(get())) await activeLayout?.undo();
      },

      retryLayoutSave: async () => {
        if (sessionActive && canEditCase(get())) await activeLayout?.retry();
      },

      setSelection: (entityIds, relationIds, browse = false) => {
        const state = get();
        const equal = (a: string[], b: string[]) => a.length === b.length && a.every(id => b.includes(id));
        const entry = selectionEntry(entityIds, relationIds);
        const opensDetail = browse && (entry.kind !== 'case' || !state.analysisPanelOpen);
        if (equal(entityIds, state.selectedEntityIds) && equal(relationIds, state.selectedRelationIds) &&
          (!browse || ((!opensDetail || state.rightPanelOpen) && entryKey(entry) === entryKey(currentInspectorEntry(state))))) return;
        set({ ...clearInspectorContext, selectedEntityIds: [...entityIds], selectedRelationIds: [...relationIds],
          ...(browse && inspectorHistory(state, entry)),
          ...(opensDetail && openDetailTool),
        });
      },

      navigateInspector: (entry) => {
        const state = get();
        if (state.isPreview || !inspectorEntryExists(state, entry)) return;
        const next = inspectorEntryState(state, entry);
        set({ ...inspectorHistory(state, entry), ...next });
        persistWorkspacePreferences({ rightPanelOpen: true });
      },

      stepInspector: (direction) => {
        const state = get();
        const back = direction === 'back';
        const stack = back ? state.inspectorHistoryBack : state.inspectorHistoryForward;
        const current = currentInspectorEntry(state);
        const index = findInspectorStepIndex(state, direction);
        if (index < 0) return;
        const { scrollTop = 0, ...destination } = stack[index];
        const next = inspectorEntryState(state, destination);
        const opposite = back ? state.inspectorHistoryForward : state.inspectorHistoryBack;
        const appended = inspectorEntryExists(state, current) ? appendInspectorEntry(opposite, current, currentScrollTop(state, current)) : opposite;
        set({ ...next, inspectorScroll: back && scrollTop ? { key: entryKey(destination), scrollTop } : null,
          inspectorHistoryBack: back ? stack.slice(0, index) : appended,
          inspectorHistoryForward: back ? appended : stack.slice(0, index) });
        persistWorkspacePreferences({ rightPanelOpen: true });
      },

      inspectTarget: (target, selectOnCanvas) => {
        const state = get();
        if (!inspectorEntryExists(state, target)) return;
        set({ ...inspectorHistory(state, target), ...inspectorEntryState(state, target, selectOnCanvas) });
        persistWorkspacePreferences({ rightPanelOpen: true });
      },

      clearInspection: () => set({ inspectionTarget: null, inspectorFocus: null }),

      selectSource: (sourceId, options) => {
        if (sourceId === null) { set({ selectedSourceId: null }); return; }
        // The left browser may show a new source before the snapshot refreshes.
        const state = get();
        const entry = { kind: 'source', id: sourceId } as const;
        set({ ...inspectorHistory(state, entry), ...inspectorEntryState(state, entry),
          ...(!options?.keepCanvasSelection && { selectedEntityIds: [], selectedRelationIds: [] }),
        });
        persistWorkspacePreferences({ rightPanelOpen: true });
      },

      clearSelection: () => {
        set({ ...clearInspectorContext, selectedEntityIds: [], selectedRelationIds: [],
          pathQuery: null });
      },

      selectReview: (id) => {
        if (id) get().navigateInspector({ kind: 'review', id });
        else set({ activeReviewId: null });
      },

      startPath: (fromId, toId) => {
        get().navigateInspector({ kind: 'path', query: { fromId, toId, includeHistory: true, includeHypotheses: false } });
      },

      setPathOptions: (opts) => {
        set((curr) => {
          if (!curr.pathQuery) {
            return curr;
          }
          return {
            pathQuery: {
              ...curr.pathQuery,
              ...opts,
            },
          };
        });
      },

      clearPath: () => {
        set({ pathQuery: null });
      },

      setAsOfTs: (ts) => {
        if (get().asOfTs !== ts) set({ asOfTs: ts });
      },

      persistTimelineCursor: () => {
        const { activeCaseId: caseId, isPreview, asOfTs } = get();
        if (sessionActive && caseId && !isPreview && asOfTs !== null &&
            readWorkspacePreferences().timelineTsByCase?.[caseId] !== asOfTs) {
          persistWorkspacePreferences({ timelineTsByCase: { [caseId]: asOfTs } });
        }
      },

      jumpToAsOfTs: (ts, source) => {
        const state = get();
        clearKeyboardSettle();
        if (source === 'keyboard') {
          const moving = state.isScrubbing || state.isPlaying;
          if (!moving && ts === state.asOfTs) return;
          set({
            isScrubbing: true,
            isPlaying: false,
            asOfTs: ts,
            settledAsOfTs: moving ? state.settledAsOfTs : state.asOfTs,
          });
          keyboardSettleTimer = setTimeout(() => get().setIsScrubbing(false), 150);
        } else {
          set({ asOfTs: ts, isScrubbing: false, isPlaying: false });
          get().persistTimelineCursor();
        }
      },

      setTimelineRange: (timelineRange) => set({ timelineRange }),

      setIsPlaying: (playing) => {
        const state = get();
        if (playing === state.isPlaying) return;
        if (playing) {
          clearKeyboardSettle();
          set({ isPlaying: true, isScrubbing: false,
            settledAsOfTs: state.isScrubbing ? state.settledAsOfTs : state.asOfTs });
        } else {
          set({ isPlaying: false });
          if (!state.isScrubbing) get().persistTimelineCursor();
        }
      },

      setIsScrubbing: (scrubbing, finalTs) => {
        const state = get();
        clearKeyboardSettle();
        if (scrubbing === state.isScrubbing && finalTs === undefined) return;
        set({
          isScrubbing: scrubbing,
          ...(scrubbing && !state.isPlaying ? { settledAsOfTs: state.asOfTs } : {}),
          ...(finalTs !== undefined ? { asOfTs: finalTs } : {}),
        });
        if (!scrubbing && !state.isPlaying) get().persistTimelineCursor();
      },

      setPreview: (preview) => {
        const state = get();
        if (preview === state.isPreview || !state.snapshot) {
          return;
        }
        clearKeyboardSettle();
        if (preview) {
          if (canEditCase(state) && !state.snapshot.case.is_sample) activeLayout?.attach('preview');
          const { asOfTs, filters, isPlaying, timelineRange, manuallyRevealedEntityIds,
            analysisPanelOpen, rightPanelOpen } = state;
          previewBaseline = { asOfTs, filters, isPlaying, timelineRange, manuallyRevealedEntityIds,
            analysisPanelOpen, rightPanelOpen, snapshot: state.snapshot };
          set({
            ...activeLayout?.view,
            isPreview: true,
            isPlaying: false,
            isScrubbing: false,
            analysisPanelOpen: false,
          });
        } else if (previewBaseline) {
          const workingState = { ...state, isPreview: false };
          if (canEditCase(workingState) && !state.snapshot.case.is_sample) {
            activeLayout?.attach('editable');
          }
          const { snapshot: baselineSnapshot, ...baseline } = previewBaseline;
          const asOfTs = state.snapshot === baselineSnapshot ? baseline.asOfTs :
            reconcileTimelineCursor(previewBaseline, state.snapshot);
          set({
            ...baseline,
            asOfTs,
            settledAsOfTs: asOfTs,
            isScrubbing: false,
            ...(baseline.timelineRange && {
              timelineRange: reconcileTimelineRange(baseline.timelineRange,
                computeTimeSpan(baselineSnapshot),
                computeTimeSpan(state.snapshot)),
            }),
            ...activeLayout?.view,
            isPreview: false,
            analysisPanelOpen: baseline.analysisPanelOpen && !inspectorMode(workingState).qaDisabled,
            manuallyRevealedEntityIds: keepExistingReveals(
              previewBaseline.manuallyRevealedEntityIds,
              state.entityById,
            ),
          });
          previewBaseline = null;
        }
        activeLayout?.refresh();
      },

      setAnalysisPanelOpen: (open) => {
        if (open) {
          const state = get();
          const initialHints = !state.analysisVisited && !state.analysisHintIds.length
            ? canvasAnalysisSelectionIds(state) : undefined;
          state.openAnalysis(initialHints);
        } else {
          set({ analysisPanelOpen: false });
        }
      },
      toggleAnalysisTool: () => {
        const state = get();
        if (!inspectorMode(state).qaDisabled) state.setAnalysisPanelOpen(!state.analysisPanelOpen);
      },
      toggleDetailTool: () => get().toggleRightPanel(),
      setAnalysisHintIds: (ids) => set({ analysisHintIds: analysisHints(get(), ids) }),
      openAnalysis: (ids, preserveDetail) => {
        const state = get();
        if (!state.snapshot || state.snapshot.case.id !== state.activeCaseId || inspectorMode(state).qaDisabled) return;
        const entry = state.rightPanelOpen && !preserveDetail ? currentInspectorEntry(state) : null;
        set({
          analysisPanelOpen: true, rightPanelOpen: false, analysisVisited: true,
          ...(entry && { analysisDetailHint: 'id' in entry ? { kind: entry.kind, id: entry.id } : null }),
          ...(ids && {
            analysisHintIds: analysisHints(state, [...ids, ...state.analysisHintIds]),
          }),
        });
      },

      setAnalysisHighlightedRelationIds: (relationIds) => {
        set({ analysisHighlightedRelationIds: keepIndexedIds([...relationIds], get().relationsById) });
      },

      setManuallyRevealedEntityIds: (ids) => {
        const next = keepExistingReveals(ids, get().entityById);
        set({ manuallyRevealedEntityIds: next.size ? new Set(next) : EMPTY_REVEALED_ENTITIES });
      },

      setFilters: (patch) => {
        const curr = get().filters;
        const next: CanvasFilters = {
          entityTypes: patch.entityTypes
            ? { ...curr.entityTypes, ...patch.entityTypes }
            : curr.entityTypes,
          tiers: patch.tiers
            ? { ...curr.tiers, ...patch.tiers }
            : curr.tiers,
          showHistory: patch.showHistory ?? curr.showHistory,
          verification: patch.verification ?? curr.verification,
          review: patch.review ?? curr.review,
          relationCategory: patch.relationCategory === undefined ? curr.relationCategory : patch.relationCategory,
          includeUntiered: patch.includeUntiered ?? curr.includeUntiered,
          connectedOnly: patch.connectedOnly ?? curr.connectedOnly,
          hideSynthetic: patch.hideSynthetic ?? curr.hideSynthetic,
          showHypotheses: patch.showHypotheses ?? curr.showHypotheses,
          hiddenObjects: patch.hiddenObjects ?? curr.hiddenObjects,
        };
        set({ filters: next });
        const { activeCaseId: caseId, isPreview } = get();
        if (!isPreview) {
          persistWorkspacePreferences({
            filters: next,
            ...(caseId ? { filtersByCase: { [caseId]: next } } : {}),
          });
        }
      },

      setWorkbenchStyle: (style) => {
        set({ workbenchStyle: style });
        persistWorkspacePreferences({ workbenchStyle: style });
      },

      setWorkbenchTheme: (theme) => get().setThemeMode(theme),

      setThemeMode: (mode) => {
        set(applyThemeMode(mode));
        persistWorkspacePreferences({ themeMode: mode });
      },

      setSidebarWidths: (patch) => {
        set(state => ({ sidebarWidths: { ...state.sidebarWidths, ...patch } }));
        persistWorkspacePreferences({ sidebarWidths: patch });
      },

      setCaseGuideEnabled: (caseGuideEnabled) => {
        if (!sessionActive || get().caseGuideEnabled === caseGuideEnabled) return;
        persistWorkspacePreferences({ caseGuideEnabled });
        set({ caseGuideEnabled });
      },

      applyViewportPanelDefaults: (viewportWidth) => {
        const preferences = readWorkspacePreferences();
        const state = get();
        const left = hasPanelPreference(preferences, 'left')
          ? state.leftPanelOpen : viewportWidth >= LEFT_DRAWER_BREAKPOINT;
        const right = hasPanelPreference(preferences, 'right')
          ? state.rightPanelOpen : viewportWidth >= RIGHT_DOCK_BREAKPOINT && !state.analysisPanelOpen;
        if (left !== state.leftPanelOpen || right !== state.rightPanelOpen) {
          set({ leftPanelOpen: left, rightPanelOpen: right });
        }
      },

      toggleLeftPanel: () => {
        const next = !get().leftPanelOpen;
        set({ leftPanelOpen: next });
        persistWorkspacePreferences({ leftPanelOpen: next });
      },

      toggleRightPanel: () => {
        const next = !get().rightPanelOpen;
        set(next ? openDetailTool : { rightPanelOpen: false });
        persistWorkspacePreferences({ rightPanelOpen: next });
      },

      pushToast: (toast) => {
        const id = nextToastId();
        set((curr) => {
          const next = [...curr.toasts, { id, ...toast }];
          return {
            toasts: next.length > MAX_TOASTS ? next.slice(-MAX_TOASTS) : next,
          };
        });
        return id;
      },

      dismissToast: (id) => {
        set((curr) => ({
          toasts: curr.toasts.filter((t) => t.id !== id),
        }));
      },

      clearError: () => {
        set({ error: null });
      },

      createNewCase: async (body, idempotencyKey) => {
        if (!sessionActive || get().isPreview || get().appMode === 'fixture') {
          return null;
        }
        const mySession = sessionGeneration;
        try {
          const created = await client.createCase(body, idempotencyKey);
          if (mySession !== sessionGeneration) return null;
          set((curr) => ({
            cases: curr.cases.some((c) => c.id === created.id)
              ? curr.cases.map((c) => (c.id === created.id ? { ...c, ...created } : c))
              : [...curr.cases, { ...created, source_count: 0, open_review_count: 0, updated_at_ts: null }],
          }));
          return created;
        } catch (err) {
          if (mySession === sessionGeneration) pushErrorToast(err);
          return null;
        }
      },

      removeCase: async (caseId) => {
        const { appMode, isPreview, cases } = get();
        const entry = cases.find(candidate => candidate.id === caseId);
        if (!sessionActive || appMode !== 'live' || isPreview || !entry || entry.read_only || entry.is_sample) {
          return null;
        }
        const mySession = sessionGeneration;
        try {
          await client.deleteCase(caseId);
        } catch (err) {
          if (mySession !== sessionGeneration) return null;
          if (err instanceof ApiError && err.status === 404 && err.code === 'not_found') {
            clearUnavailableCase(caseId);
            return null;
          }
          if (err instanceof ApiError && err.code === 'invalid_state' &&
            err.details?.reason === 'case_deletion_pending') observeCaseDeletionPending(caseId);
          else if (err instanceof ApiError && err.code === 'network_error') void recheckCaseDeletion(caseId);
          return err instanceof ApiError && err.status === 409 && err.code === 'invalid_state' &&
            err.details?.reason === 'case_busy' ? workspace.caseDeleteBusy : workspace.caseDeleteError;
        }
        if (mySession !== sessionGeneration) return null;
        clearUnavailableCase(caseId);
        get().pushToast({ level: 'success', text: workspace.caseDeleted });
        return null;
      },

      renameCase: async (caseId, name) => {
        const state = get();
        const trimmed = name.trim();
        if (!sessionActive || !canEditCase(state, caseId) || !state.snapshot || state.snapshot.case.is_sample ||
          !trimmed || [...trimmed].length > MAX_CASE_NAME_LENGTH) {
          return false;
        }
        if (trimmed === state.snapshot.case.name) return true;

        const mySession = sessionGeneration;
        try {
          const { version } = await client.renameCase(caseId, { name: trimmed });
          if (mySession !== sessionGeneration) return false;
          const refreshToken = caseSelectToken;
          const caseIsOpen = get().snapshot?.case.id === caseId;
          const latest = caseNameRevisions.get(caseId);
          if (!latest || version > latest.version) {
            caseNameRevisions.set(caseId, { version, name: trimmed });
            set((curr) => {
              const snapshot = curr.snapshot;
              return {
                cases: curr.cases.map((entry) => entry.id === caseId ? { ...entry, name: trimmed } : entry),
                ...(snapshot?.case.id === caseId
                  ? { snapshot: { ...snapshot, case: { ...snapshot.case, name: trimmed } } }
                  : {}),
              };
            });
          }
          if (caseIsOpen && refreshToken === caseSelectToken) {
            pendingTargetVersion = Math.max(version, pendingTargetVersion ?? 0);
            await Promise.all([get().refreshSnapshot(true), refreshDecisionsForCase(caseId, version)]);
            if (refreshToken === caseSelectToken) {
              get().pushToast({ level: 'success', text: workspace.caseRenamed });
            }
          }
          return mySession === sessionGeneration;
        } catch {
          return false;
        }
      },

      patchCase: async (caseId, body) => {
        if (!sessionActive || !canEditCase(get(), caseId)) return null;
        const myToken = caseSelectToken;
        const isActive = () => myToken === caseSelectToken && get().activeCaseId === caseId;
        try {
          const result = await client.patchCase(caseId, body);
          if (!isActive()) return null;
          if (result.brief) commitBrief(caseId, myToken, result.brief);
          await Promise.all([
            refreshSnapshotAfterWrite(result.version),
            refreshDecisionsForCase(caseId, result.version, true),
          ]);
          if (!isActive()) return null;
          get().pushToast({ level: 'success', text: workspace.caseSaved });
          return result;
        } catch (err) {
          if (isActive()) throw err;
          return null;
        }
      },

      refreshCaseEdit: async (caseId, targetVersion) => {
        if (!sessionActive || !canEditCase(get(), caseId)) return;
        await Promise.all([
          get().refreshSnapshot(true, { targetVersion }),
          refreshBriefForCase(caseId),
        ]);
      },

      updateBrief: async (input) => {
        const caseId = get().activeCaseId;
        if (!caseId || get().isPreview) {
          return null;
        }
        const myToken = caseSelectToken;
        const body: UpdateBriefRequest =
          typeof input === 'string' ? { text: input } : input;
        try {
          const brief = await client.updateCaseBrief(caseId, body);
          if (!commitBrief(caseId, myToken, brief)) return null;
          await refreshDecisionsForCase(caseId, undefined, true);
          if (myToken !== caseSelectToken || get().activeCaseId !== caseId) return null;
          get().pushToast({ level: 'success', text: workspace.briefSaved });
          return brief;
        } catch (err) {
          if (myToken === caseSelectToken && get().activeCaseId === caseId) {
            pushErrorToast(err);
          }
          return null;
        }
      },

      updateSettings: async (body) => {
        if (!sessionActive || !canEditCase(get())) return false;
        const res = await runMutation(
          (caseId) => client.updateCaseSettings(caseId, body),
          { successToast: workspace.settingsSaved, refreshOnStale: 'case' },
        );
        return res !== null;
      },

      submitDocumentOrNote: async (body, idempotencyKey) => {
        return runMutation(
          (caseId) => client.createSource(caseId, body, idempotencyKey),
          {
            successToast: intake.queuedSource,
            refreshDecisions: false,
          },
        );
      },

      submitUrlSource: async (body, idempotencyKey) => {
        const state = get();
        const caseId = state.activeCaseId;
        if (!sessionActive || !caseId || !canEditCase(state) || !client.createSourceFromUrl) return null;
        const token = caseSelectToken;
        const current = () => token === caseSelectToken && get().activeCaseId === caseId;
        set({ error: null });
        try {
          const result = await client.createSourceFromUrl(caseId, body, idempotencyKey);
          if (!current()) return null;
          void get().refreshSources({ coalesce: true });
          get().pushToast({ level: 'success', text: intake.queuedSource });
          return result;
        } catch (err) {
          if (!current()) return null;
          if (err instanceof ApiError && err.status === 409 && err.code === 'duplicate_source') {
            void get().refreshSources({ coalesce: true });
          }
          const error = err instanceof ApiError && err.code === 'invalid_state'
            ? importError(err)
            : formatLocalizedError(err).text;
          set({ error });
          return null;
        }
      },

      patchSourceTitle: async (caseId, id, body) => {
        const state = get();
        if (!sessionActive || !canEditCase(state, caseId) || !Object.hasOwn(state.sourceById, id)) return null;
        return runMutation(() => client.patchSourceTitle(caseId, id, body), {
          refreshOnStale: 'case', throwError: true, successToast: objectBrowser.sourceEdit.saved,
        });
      },

      updateImageDraft: async (draftId, body, options) => {
        const caseId = get().activeCaseId;
        if (!caseId || get().isPreview) {
          return null;
        }
        const myToken = caseSelectToken;
        try {
          const updated = await client.updateImageDraft(draftId, body);
          if (myToken !== caseSelectToken || get().activeCaseId !== caseId) {
            return null;
          }
          set((curr) => ({
            drafts: curr.drafts.some((d) => d.id === updated.id)
              ? curr.drafts.map((d) => (d.id === updated.id ? updated : d))
              : [...curr.drafts, updated],
          }));
          get().pushToast({ level: 'success', text: intake.draftTextSaved });
          return updated;
        } catch (err) {
          if (myToken === caseSelectToken && get().activeCaseId === caseId) {
            if (options?.rethrow) throw err;
            pushErrorToast(err);
          }
          return null;
        }
      },

      confirmImageDraft: async (draftId, body, idempotencyKey, options) => {
        return runMutation(
          () => client.confirmImageDraft(draftId, body, idempotencyKey),
          {
            successToast: intake.imageDraftConfirmed,
            refreshDecisions: false,
            refreshDrafts: true,
            throwError: options?.rethrow,
          },
        );
      },

      resumeSource: async (sourceId) => {
        const state = get();
        if (state.snapshotRecoverySources !== null) {
          const entry = state.cases.find(item => item.id === state.activeCaseId);
          if (state.appMode !== 'live' || !entry || entry.read_only || entry.is_sample ||
              !state.snapshotRecoverySources.some(source => source.id === sourceId &&
                (source.status === 'failed' || source.status === 'partial'))) return null;
        } else if (!canEditCase(state)) {
          return null;
        }
        return runMutation(
          (caseId) => sourceSync.resumeSource(caseId, sourceId),
          {
            successToast: intake.sourceIntakeResumed,
            refreshDecisions: false,
          },
        );
      },

      saveManualEntity: async (caseId, id, body) => {
        if (!sessionActive || !canEditCase(get(), caseId)) return false;
        const result = await runMutation((activeCaseId) => client.putManualEntity(activeCaseId, id, body), {
          successToast: manualEntityCopy.saved,
          refreshDecisions: false,
        });
        return result !== null;
      },

      updateManualEntity: async (caseId, id, body) => {
        if (!sessionActive || !canEditCase(get(), caseId) || !get().entityById[id]?.manual_metadata) return false;
        const result = await runMutation(() => client.updateManualEntity(caseId, id, body), {
          successToast: manualEntityCopy.saved,
          refreshOnStale: 'case',
        });
        return result !== null;
      },

      createRelation: async (caseId, body) => {
        const state = get();
        const invalidInterval = body.valid_at_ts === undefined ? !body.auto_complete
          : !isValidRelationInterval(body.valid_at_ts, body.invalid_at_ts ?? null);
        if (!sessionActive || !canEditCase(state, caseId) ||
          body.from_entity === body.to_entity || !body.statement.trim() || invalidInterval) return null;
        return runMutation(() => client.createRelation(caseId, body), {
          successToast: zhCN.relation.saved, refreshOnStale: 'case',
        });
      },

      patchRelation: async (caseId, id, body) => {
        const state = get();
        if (!sessionActive || !canEditCase(state, caseId) || !Object.hasOwn(state.relationsById, id)) return null;
        return runMutation(() => client.patchRelation(caseId, id, body), { refreshOnStale: 'object', throwError: true });
      },

      patchRelationTimes: async (caseId, id, body) => {
        const state = get();
        if (!sessionActive || !canEditCase(state, caseId) || !Object.hasOwn(state.relationsById, id)) return null;
        return runMutation(() => client.patchRelationTimes(caseId, id, body), { refreshOnStale: 'object', throwError: true });
      },

      previewObjectDeletion: async (caseId, targets, signal) => {
        const token = caseSelectToken;
        const current = () => sessionActive && token === caseSelectToken && !signal?.aborted &&
          canEditCase(get(), caseId);
        if (!current()) return null;
        const preview = await client.previewObjectDeletion(caseId, targets, signal);
        return current() ? preview : null;
      },

      deleteObjects: async (caseId, req) => {
        if (!sessionActive || !canEditCase(get(), caseId)) return false;
        const token = caseSelectToken;
        const result = await runMutation(async () => {
          const response = await client.deleteObjects(caseId, req);
          if (token === caseSelectToken && get().activeCaseId === caseId) {
            pendingObjectDeletionVersion = Math.max(pendingObjectDeletionVersion ?? 0, response.version);
            // SSE can publish the deletion before the write response arrives.
            reconcileObjectDeletion();
          }
          return response;
        }, {
          successToast: deletionCopy.success,
          refreshOnStale: 'case',
        });
        return result !== null;
      },

      updateVisibility: async (caseId, body) => {
        if (!sessionActive || !canEditCase(get(), caseId) || get().snapshot?.version !== body.version) return 0;
        const entities = body.entities ?? [];
        const relations = body.relations ?? [];
        const token = caseSelectToken;
        let version = body.version;
        let applied = 0;
        for (let offset = 0; offset < Math.max(entities.length, relations.length); offset += 200) {
          if (token !== caseSelectToken || !canEditCase(get(), caseId)) break;
          const entityBatch = entities.slice(offset, offset + 200);
          const relationBatch = relations.slice(offset, offset + 200);
          const current = get();
          if (entityBatch.some(({ id }) => !Object.hasOwn(current.entityById, id)) ||
            relationBatch.some(({ id }) => !Object.hasOwn(current.relationsById, id))) break;
          const result = await runMutation(() => client.updateVisibility(caseId, {
            version, entities: entityBatch, relations: relationBatch,
          }), { refreshOnStale: 'case' });
          if (!result) break;
          applied += entityBatch.length + relationBatch.length;
          version = result.version;
        }
        return applied;
      },

      previewSourceDeletion: async (caseId, id, version, signal, retainRelationIds) => {
        const token = caseSelectToken;
        const current = () => sessionActive && token === caseSelectToken && !signal.aborted &&
          canEditCase(get(), caseId) && get().snapshot?.version === version && Object.hasOwn(get().sourceById, id);
        if (!current()) return null;
        const result = await client.previewSourceDeletion(caseId, id, signal,
          retainRelationIds === undefined ? undefined : { retain_relation_ids: retainRelationIds });
        return current() ? result : null;
      },

      deleteSource: async (caseId, id, expectedVersion, retainRelationIds, onStale) => {
        const state = get();
        if (!sessionActive || !canEditCase(state, caseId) || !Object.hasOwn(state.sourceById, id)) return false;
        if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0 ||
          state.snapshot?.version !== expectedVersion) return false;
        const token = caseSelectToken;
        const result = await runMutation(async () => {
          const response = await client.deleteSource(caseId, id, expectedVersion, retainRelationIds);
          if (token === caseSelectToken && get().activeCaseId === caseId) {
            sourceSync.removeSource(caseId, id);
          }
          return response;
        }, { successToast: objectBrowser.deleteSource.success, refreshOnStale: 'case', onStale });
        return result !== null;
      },

      createManualConflict: async (body) => {
        const state = get();
        const { conflict_relation_ids: ids } = body;
        if (!sessionActive || pendingManualConflict || !canEditCase(state) ||
          ids.length < 2 || new Set(ids).size !== ids.length || !body.reason.trim() ||
          ids.some(id => !Object.hasOwn(state.relationsById, id))) return null;
        const request = Symbol();
        pendingManualConflict = request;
        try {
          const result = await runMutation(caseId => client.createManualConflict(caseId, body),
            { successToast: zhCN.review.conflictCreated, refreshOnStale: 'case' });
          const current = get();
          if (result && canEditCase(current, state.activeCaseId) &&
            current.inspectorHistoryBack === state.inspectorHistoryBack) current.selectReview(result.id);
          return result;
        } finally {
          if (pendingManualConflict === request) pendingManualConflict = null;
        }
      },

      resolveReview: async (reviewId, body) => {
        const state = get();
        if (!sessionActive || !canEditCase(state) || !Object.hasOwn(state.reviewsById, reviewId)) return null;
        return runMutation(caseId => client.resolveReview(caseId, reviewId, body),
          { successToast: zhCN.review.saved, refreshOnStale: 'object' });
      },

      mergeEntities: async (caseId, body) => {
        const state = get();
        const { canonical_id: canonicalId, alias_id: aliasId, alias_ids: aliasIds, version } = body;
        if (!sessionActive || !canEditCase(state, caseId) || !Number.isSafeInteger(version) ||
          state.snapshot?.version !== version || (aliasId === undefined) === (aliasIds === undefined)) return false;
        const ids = [canonicalId, ...(aliasIds ?? (aliasId === undefined ? [] : [aliasId]))];
        if (!matchesMergeSelection(ids, state.selectedEntityIds, state.selectedRelationIds)) return false;
        const roots = mergeRoots(ids, id => Object.hasOwn(state.entityById, id) ? state.entityById[id] : undefined);
        if (!roots || !mergePrimaryOptions(roots).some(({ id }) => id === canonicalId)) return false;

        const versionFloors = mergeVersionFloors;
        const floor = versionFloors.get(caseId);
        if (floor === Infinity) return false;
        if (floor !== undefined && version < floor) {
          await state.refreshSnapshot(true, { targetVersion: floor });
          throw new ApiError(409, 'stale_version', 'Merge confirmation predates the acknowledged revision', { version: floor });
        }
        versionFloors.set(caseId, Infinity);
        const token = caseSelectToken;
        let minimumVersion = 0;
        let uncertain = false;
        let navigationChanged = false;
        const unsubscribe = api.subscribe((current, previous) => {
          if (current.selectedEntityIds !== previous.selectedEntityIds) {
            // Snapshot refresh prunes absorbed roots from the canvas selection.
            const kept = keepIndexedIds(previous.selectedEntityIds, current.entityById);
            const pruned = current.snapshot !== previous.snapshot && kept !== previous.selectedEntityIds &&
              kept.length === current.selectedEntityIds.length &&
              kept.every((id, index) => id === current.selectedEntityIds[index]);
            if (!pruned) navigationChanged = true;
          }
          if (current.selectedRelationIds !== previous.selectedRelationIds ||
            current.inspectorHistoryBack !== previous.inspectorHistoryBack ||
            current.inspectorHistoryForward !== previous.inspectorHistoryForward ||
            current.rightPanelOpen !== previous.rightPanelOpen ||
            current.isPreview !== previous.isPreview) navigationChanged = true;
          if (current.snapshot === previous.snapshot && (
            current.inspectionTarget !== previous.inspectionTarget ||
            current.inspectorGroup !== previous.inspectorGroup ||
            current.selectedSourceId !== previous.selectedSourceId ||
            current.activeReviewId !== previous.activeReviewId ||
            current.pathQuery !== previous.pathQuery || current.inspectorPath !== previous.inspectorPath
          )) navigationChanged = true;
        });

        try {
          const result = await runMutation(async () => {
            try {
              const response = await client.mergeEntities(caseId, body);
              minimumVersion = response.version;
              return response;
            } catch (error) {
              if (!(error instanceof ApiError) || error.status === 408 || error.status >= 500) {
                uncertain = true;
              }
              throw error;
            }
          }, { successToast: zhCN.actions.entitiesMerged, refreshOnStale: 'case', throwError: true });
          const current = get();
          if (result && !navigationChanged && canEditCase(current, caseId)) {
            const target = { kind: 'entity', id: canonicalId } as const;
            current.inspectTarget(target, inspectorVisibility(current)(target));
          }
          return result !== null;
        } catch (error) {
          if (uncertain) {
            if (token === caseSelectToken && get().activeCaseId === caseId) {
              await get().refreshSnapshot(true).catch(() => undefined);
            }
            throw new Error('Merge outcome is unknown', { cause: error });
          }
          throw error;
        } finally {
          unsubscribe();
          const snapshot = get().snapshot;
          if (minimumVersion && (snapshot?.case.id !== caseId || snapshot.version < minimumVersion)) {
            versionFloors.set(caseId, minimumVersion);
          } else {
            versionFloors.delete(caseId);
          }
        }
      },

      patchEntityOverlay: async (caseId, id, body) => {
        const state = get();
        if (!sessionActive || !canEditCase(state, caseId) || !Object.hasOwn(state.entityById, id)) return null;
        return runMutation(() => client.patchEntityOverlay(caseId, id, body), { refreshOnStale: 'case', throwError: true });
      },

      renameEntity: async (caseId, entityId, displayName) => {
        const state = get();
        const snapshot = state.snapshot;
        const entity = Object.hasOwn(state.entityById, entityId) ? state.entityById[entityId] : undefined;
        const name = displayName === null ? null : displayName.trim();
        if (!sessionActive || !canEditCase(state, caseId) || !snapshot || snapshot.case.is_sample ||
          !entity || name === '') {
          return false;
        }
        const res = await runMutation(
          () => client.patchEntityOverlay(caseId, entityId, {
            display_name: name === entity.name.trim() ? null : name,
            version: snapshot.version,
          }),
          { successToast: inlineName.entityRenamed, showErrorToast: false },
        );
        return res !== null;
      },

      splitMerge: async (mergeId) => {
        const state = get();
        if (!sessionActive || state.isPreview) return false;
        if (state.appMode === 'fixture') {
          pushErrorToast(new ApiError(501, 'fixture_read_only', zhCN.errors.fixture_read_only));
          return false;
        }
        const version = state.snapshot?.version;
        if (!sessionActive || !canEditCase(state) || version === undefined) return false;
        const result = await runMutation(caseId => client.splitMerge(caseId, mergeId, { version }),
          { successToast: zhCN.actions.entitySplit, refreshOnStale: 'case' });
        return result !== null;
      },

      undoDecision: async (decisionId) => {
        const state = get();
        const version = state.snapshot?.version;
        if (!sessionActive || !canEditCase(state) || version === undefined) return false;
        const targetDecision = state.decisions.find((d) => d.id === decisionId);
        const isLayoutUndo =
          targetDecision?.object_type === 'layout' ||
          targetDecision?.action === 'layout_update';

        const res = await runMutation(caseId => client.undoDecision(caseId, decisionId, { version }), {
          successToast: zhCN.actions.decisionUndone,
          resetPositionsFromSnapshot: isLayoutUndo,
          refreshOnStale: 'case',
        });
        return res !== null;
      },
    };
  }),
  );
}

export const useWorkbenchStore = createWorkbenchStore();
