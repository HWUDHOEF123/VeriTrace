import { Link2 } from 'lucide-react';
import type { Relation } from '../../api/types';
import { RELATION_CATEGORIES, relationCategory, relationColor } from '../../engine/relationColors';
import { isMergeInternalRelation } from '../../engine/temporal';
import { zhCN } from '../../i18n/zh-CN';
import { reviewCopy } from '../../i18n/zh-CN/review';
import { objectBrowser as copy } from '../../i18n/zh-CN/object-browser';
import { relationTypeLabel } from '../../inspector/relationDisplay';
import { EmptyResult, ScopeSwitch } from './Outline';
import type { RelationResult } from './ResultRow';
import type { BrowserScope, DisclosureState, OutlineNode } from './flattenOutline';

export type RelationGroupBy = keyof typeof copy.relationGroupModes;
const GROUP_MODES = Object.keys(copy.relationGroupModes) as RelationGroupBy[];
export const relationCategoryLabels = Object.fromEntries(
  RELATION_CATEGORIES.map(relation_type => [relation_type, relationTypeLabel({ relation_type })]),
);
const GROUP_LABELS = {
  type: relationCategoryLabels,
  modality: zhCN.modalities,
  verification: {
    verified: zhCN.verificationStates.verified,
    unverified: zhCN.verificationStates.unverified,
    refuted: zhCN.verificationStates.refuted,
  },
  review: { ...zhCN.review.kinds, none: reviewCopy.queue.noPending },
};

export function tripletKey(relation: Relation): string {
  if (isMergeInternalRelation(relation)) {
    return JSON.stringify([relation.raw_from_entity, relation.relation_type, relation.raw_to_entity]);
  }
  return JSON.stringify([relation.from_entity, relation.relation_type, relation.to_entity]);
}

function groupRelationsBy(results: RelationResult[], groupBy: RelationGroupBy) {
  const groups = new Map(Object.entries(GROUP_LABELS[groupBy])
    .map(([key, label]) => [key, { key, label, rows: [] as RelationResult[] }]));
  for (const result of results) {
    const { relation } = result;
    switch (groupBy) {
      case 'type':
        groups.get(relationCategory(relation.relation_type))!.rows.push(result);
        break;
      case 'modality':
        groups.get(relation.modality)!.rows.push(result);
        break;
      case 'verification':
        groups.get(relation.verification_state)!.rows.push(result);
        break;
      case 'review':
        if (relation.has_open_conflict) groups.get('conflict')!.rows.push(result);
        if (relation.has_open_timeline_proposal) groups.get('timeline_proposal')!.rows.push(result);
        if (!relation.has_open_conflict && !relation.has_open_timeline_proposal) groups.get('none')!.rows.push(result);
        break;
    }
  }
  return [...groups.values()].filter(({ rows }) => rows.length > 0);
}

export function relationSection({ all, visible, scope, setScope, groupBy, setGroupBy, disclosure, searching }: {
  all: RelationResult[];
  visible: RelationResult[];
  scope: BrowserScope;
  setScope: (scope: BrowserScope) => void;
  groupBy: RelationGroupBy;
  setGroupBy: (mode: RelationGroupBy) => void;
  disclosure: DisclosureState;
  searching: boolean;
}): OutlineNode {
  const groups = groupRelationsBy(scope === 'visible' ? visible : all, groupBy);
  return {
    kind: 'group', key: 'relations',
    header: { label: copy.relations, count: all.length, icon: <Link2 size={15} aria-hidden="true" />,
      ...disclosure('relations', all.length > 0) },
    children: [
      {
        kind: 'content', key: 'controls', height: 72,
        content: (
          <div className="vt-outline-relation-controls">
            <ScopeSwitch label={copy.relationScope} scope={scope} setScope={setScope}
              visibleCount={visible.length} allCount={all.length} />
            <div role="group" aria-label={copy.relationGrouping} className="vt-ui-segments vt-outline-scope vt-outline-grouping" data-size="sm">
              {GROUP_MODES.map((mode) => (
                <button key={mode} type="button" aria-pressed={groupBy === mode}
                  onClick={() => setGroupBy(mode)}>
                  {copy.relationGroupModes[mode]}
                </button>
              ))}
            </div>
          </div>
        ),
      },
      {
        kind: 'group', key: 'categories', label: copy.relationCategories,
        children: groups.length ? groups.map(({ key, label, rows }) => ({
          kind: 'group', key: groupBy + '-' + key,
          header: {
            label, count: rows.length,
            icon: groupBy === 'type' && <span className="vt-outline-relation-key" aria-hidden="true"
              style={{ backgroundColor: relationColor(key) }} />,
            ...disclosure('relation-' + groupBy + '-' + key, true),
          },
          children: [{ kind: 'results', key: 'matches', rows, relations: true }],
        })) : [{
          kind: 'content', key: 'empty', height: 48,
          content: <EmptyResult>{scope === 'visible' && all.length > 0
            ? copy.noVisibleRelations : searching ? copy.noResults : copy.noRelations}</EmptyResult>,
        }],
      },
    ],
  };
}
