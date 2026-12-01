import type { EntityType, Tier, WorkbenchStyle } from '../../api/types';
import { DEFAULT_CANVAS_FILTERS, type CanvasFilters } from '../../engine/temporal';
import { relationCategory } from '../../engine/relationColors';

export const UI_STORAGE_KEY = 'veritrace.ui.v1';
export type WorkbenchTheme = 'light' | 'dark';
export type ThemeMode = WorkbenchTheme | 'system';
export type SidebarWidths = { left?: number; right?: number };
export const LEFT_DRAWER_BREAKPOINT = 1024;
export const RIGHT_DOCK_BREAKPOINT = 1280;

export const DEFAULT_FILTERS = DEFAULT_CANVAS_FILTERS;

export interface PersistedUIState {
  workbenchStyle?: WorkbenchStyle;
  workbenchTheme?: WorkbenchTheme;
  themeMode?: ThemeMode;
  sidebarWidths?: SidebarWidths;
  leftPanelOpen?: boolean;
  rightPanelOpen?: boolean;
  caseGuideEnabled?: boolean;
  filters?: CanvasFilters;
  filtersByCase?: Record<string, CanvasFilters>;
  timelineTsByCase?: Record<string, number | null>;
}

const VALID_STYLES: ReadonlySet<string> = new Set<WorkbenchStyle>([
  'temporal_graph',
  'document_canvas',
  'investigation_board',
]);

function cloneDefaultFilters(): CanvasFilters {
  return {
    ...DEFAULT_FILTERS,
    entityTypes: { ...DEFAULT_FILTERS.entityTypes },
    tiers: { ...DEFAULT_FILTERS.tiers },
  };
}

export function normalizeFilters(raw: unknown): CanvasFilters {
  const base = cloneDefaultFilters();
  if (!raw || typeof raw !== 'object') {
    return base;
  }
  const obj = raw as Record<string, unknown>;
  if (obj.entityTypes && typeof obj.entityTypes === 'object') {
    const et = obj.entityTypes as Record<string, unknown>;
    (Object.keys(base.entityTypes) as EntityType[]).forEach((key) => {
      if (typeof et[key] === 'boolean') {
        base.entityTypes[key] = et[key];
      }
    });
  }
  if (obj.tiers && typeof obj.tiers === 'object') {
    const tiers = obj.tiers as Record<string, unknown>;
    ([1, 2, 3] as Tier[]).forEach((tier) => {
      if (typeof tiers[String(tier)] === 'boolean') {
        base.tiers[tier] = tiers[String(tier)] as boolean;
      }
    });
  }
  if (typeof obj.showHistory === 'boolean') base.showHistory = obj.showHistory;
  const { verification, review, relationCategory: category } = obj;
  if (verification === 'any' || verification === 'verified' || verification === 'unverified' ||
    verification === 'refuted' || verification === 'not_refuted') base.verification = verification;
  else if (obj.hideRefuted === true) base.verification = 'not_refuted';
  if (review === 'any' || review === 'pending' || review === 'conflict' || review === 'timeline_proposal') base.review = review;
  else if (obj.conflictsOnly === true) base.review = 'conflict';
  if (typeof category === 'string' && relationCategory(category) === category) base.relationCategory = category;
  if (typeof obj.includeUntiered === 'boolean') base.includeUntiered = obj.includeUntiered;
  if (typeof obj.connectedOnly === 'boolean') base.connectedOnly = obj.connectedOnly;
  if (typeof obj.hideSynthetic === 'boolean') base.hideSynthetic = obj.hideSynthetic;
  if (typeof obj.showHypotheses === 'boolean') base.showHypotheses = obj.showHypotheses;
  if (obj.hideSpeculative === true) base.showHypotheses = false;
  if (obj.hiddenObjects === 'omit') base.hiddenObjects = 'omit';
  return base;
}

function getStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
    if (typeof globalThis !== 'undefined' && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

export function readPersistedUI(key: string): PersistedUIState {
  const storage = getStorage();
  if (!storage) {
    return {};
  }
  try {
    const raw = storage.getItem(key);
    if (!raw) {
      return {};
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') {
      return {};
    }
    return parsed as PersistedUIState;
  } catch {
    return {};
  }
}

export function writePersistedUI(key: string, patch: Partial<PersistedUIState>, removedCaseId?: string): void {
  const storage = getStorage();
  if (!storage) {
    return;
  }
  try {
    const current = readPersistedUI(key);
    const next: PersistedUIState = {
      ...current,
      ...patch,
      sidebarWidths: patch.sidebarWidths
        ? { ...current.sidebarWidths, ...patch.sidebarWidths }
        : current.sidebarWidths,
      filtersByCase: patch.filtersByCase
        ? { ...(current.filtersByCase ?? {}), ...patch.filtersByCase }
        : current.filtersByCase,
      timelineTsByCase: patch.timelineTsByCase
        ? { ...(current.timelineTsByCase ?? {}), ...patch.timelineTsByCase }
        : current.timelineTsByCase,
    };
    if (removedCaseId !== undefined) {
      if (!Object.hasOwn(next.filtersByCase ?? {}, removedCaseId) &&
          !Object.hasOwn(next.timelineTsByCase ?? {}, removedCaseId)) return;
      delete next.filtersByCase?.[removedCaseId];
      delete next.timelineTsByCase?.[removedCaseId];
    }
    storage.setItem(key, JSON.stringify(next));
  } catch {
    // Ignore storage quota / disabled storage errors.
  }
}

export function workspaceStorageKey(accountId?: string | null) {
  return accountId ? `${UI_STORAGE_KEY}.account.${encodeURIComponent(accountId)}` : UI_STORAGE_KEY;
}

export function readThemeMode(persisted: PersistedUIState): ThemeMode {
  const mode = persisted.themeMode;
  if (mode === 'dark' || mode === 'light' || mode === 'system') return mode;
  return persisted.workbenchTheme === 'dark' ? 'dark' : 'light';
}

function validWidth(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function stylePreferences(persisted: PersistedUIState) {
  const left = validWidth(persisted.sidebarWidths?.left);
  const right = validWidth(persisted.sidebarWidths?.right);
  return {
    workbenchStyle: persisted.workbenchStyle && VALID_STYLES.has(persisted.workbenchStyle)
      ? persisted.workbenchStyle
      : 'temporal_graph' as const,
    sidebarWidths: { ...(left !== undefined && { left }), ...(right !== undefined && { right }) },
    leftPanelOpen: typeof persisted.leftPanelOpen === 'boolean' ? persisted.leftPanelOpen : true,
    rightPanelOpen: typeof persisted.rightPanelOpen === 'boolean' ? persisted.rightPanelOpen : true,
    caseGuideEnabled: persisted.caseGuideEnabled !== false,
  };
}

export function hasPanelPreference(preferences: PersistedUIState, side: keyof SidebarWidths): boolean {
  return typeof (side === 'left' ? preferences.leftPanelOpen : preferences.rightPanelOpen) === 'boolean';
}
