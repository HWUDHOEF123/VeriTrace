import type { EntityType, ReliabilityTier, VerificationState } from '../api/types';
import type { RelationCategory } from './relationColors';

export interface CanvasFilters {
  entityTypes: Record<EntityType, boolean>;
  tiers: Record<ReliabilityTier, boolean>;
  showHistory: boolean;
  verification: 'any' | VerificationState | 'not_refuted';
  review: 'any' | 'pending' | 'conflict' | 'timeline_proposal';
  relationCategory: RelationCategory | null;
  includeUntiered: boolean;
  connectedOnly: boolean;
  showHypotheses: boolean;
  hideSynthetic: boolean;
  hiddenObjects: 'fade' | 'omit';
}

export const DEFAULT_CANVAS_FILTERS: CanvasFilters = {
  entityTypes: {
    Person: true,
    Organization: true,
    Location: true,
    Object: true,
    Event: true,
    Concept: true,
  },
  tiers: {
    1: true,
    2: true,
    3: true,
  },
  showHistory: true,
  verification: 'any',
  review: 'any',
  relationCategory: null,
  includeUntiered: true,
  connectedOnly: false,
  showHypotheses: true,
  hideSynthetic: false,
  hiddenObjects: 'fade',
};
