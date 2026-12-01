import type { objectBrowser } from '../i18n/zh-CN/object-browser';

const NEUTRAL_RELATION_COLOR = 'var(--vt-relation-slate)';
const relationColors = {
  AFFILIATED_WITH: 'var(--vt-relation-violet)',
  SOCIAL_TIE: 'var(--vt-relation-pink)',
  LOCATED_AT: 'var(--vt-relation-blue)',
  PARTICIPATED_IN: 'var(--vt-relation-emerald)',
  OCCURRED_AT: 'var(--vt-relation-cyan)',
  OWNS: 'var(--vt-relation-ochre)',
  TRANSFERRED: 'var(--vt-relation-orange)',
  COMMUNICATED_WITH: 'var(--vt-relation-magenta)',
  CAUSED: 'var(--vt-relation-coral)',
  INVESTIGATES: 'var(--vt-relation-lime)',
  RELATED_TO: NEUTRAL_RELATION_COLOR,
} satisfies Record<keyof typeof objectBrowser.relationTypes, string>;

export type RelationCategory = keyof typeof relationColors | 'other';

export const RELATION_CATEGORIES = [...Object.keys(relationColors) as Array<keyof typeof relationColors>, 'other'] as const;

export function relationCategory(type: string): RelationCategory {
  return Object.hasOwn(relationColors, type) ? type as keyof typeof relationColors : 'other';
}

export function relationColor(relation: string): string {
  const category = relationCategory(relation);
  return category === 'other' ? NEUTRAL_RELATION_COLOR : relationColors[category];
}
