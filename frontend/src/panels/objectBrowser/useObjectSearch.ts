import { useMemo } from 'react';
import { getEntityDisplayName, type Entity, type Snapshot } from '../../api/types';
import { relationCategory } from '../../engine/relationColors';
import { isMergeInternalRelation } from '../../engine/temporal';
import { zhCN } from '../../i18n/zh-CN';
import { objectBrowser as copy } from '../../i18n/zh-CN/object-browser';
import { rawEndpointName } from '../../inspector/relationDisplay';
import { relationCategoryLabels, tripletKey } from './RelationSection';
import type { EntityResult, RelationResult } from './ResultRow';

type SearchText = string | null | undefined;

export function matches(query: string, ...values: SearchText[]) {
  return !query || values.some((value) => value?.toLowerCase().includes(query));
}

function indexed<T>(result: T, names: SearchText[], aliases: string[], metadata: SearchText[]) {
  const lower = (fields: SearchText[]) => fields.flatMap((text) => text ? [text.toLowerCase()] : []);
  return { result, names: lower(names), aliases: lower(aliases), metadata: lower(metadata) };
}

function findMatches<T>(index: ReturnType<typeof indexed<T>>[], query: string): T[] {
  if (!query) return index.map((record) => record.result);
  const prefix: T[] = [];
  const contains: T[] = [];
  const alias: T[] = [];
  const metadata: T[] = [];
  for (const record of index) {
    if (record.names.some((text) => text.startsWith(query))) prefix.push(record.result);
    else if (record.names.some((text) => text.includes(query))) contains.push(record.result);
    else if (record.aliases.some((text) => text.includes(query))) alias.push(record.result);
    else if (record.metadata.some((text) => text.includes(query))) metadata.push(record.result);
  }
  return prefix.concat(contains, alias, metadata);
}

export function useObjectSearch(snapshot: Snapshot | null, query: string) {
  const entityIndex = useMemo(() => (snapshot?.entities ?? []).map((entity) => {
    const label = getEntityDisplayName(entity);
    return indexed<EntityResult>({ kind: 'entity', key: 'entity-' + entity.id, entity, label },
      [label, entity.name], entity.aliases, [zhCN.entityTypes[entity.type], entity.subtype]);
  }), [snapshot?.entities]);
  const entitiesById = useMemo(() => new Map(entityIndex.map(({ result }) => [result.entity.id, result.entity])),
    [entityIndex]);

  const relationIndex = useMemo(() => (snapshot?.relations ?? []).map((relation) => {
    const from = entitiesById.get(relation.from_entity);
    const to = entitiesById.get(relation.to_entity);
    const internal = isMergeInternalRelation(relation);
    const name = (entity: Entity | undefined, id: string) => entity ? getEntityDisplayName(entity) : id;
    const rawFrom = internal || relation.raw_from_entity !== relation.from_entity
      ? rawEndpointName(relation.raw_from_entity, from) : null;
    const rawTo = internal || relation.raw_to_entity !== relation.to_entity
      ? rawEndpointName(relation.raw_to_entity, to) : null;
    const fromName = internal && rawFrom !== null ? rawFrom : name(from, relation.from_entity);
    const toName = internal && rawTo !== null ? rawTo : name(to, relation.to_entity);
    const categoryKey = relationCategory(relation.relation_type);
    const categoryLabel = relationCategoryLabels[categoryKey];
    const predicate = relation.predicate;
    const category = categoryKey === 'other' && predicate && predicate !== relation.relation_type
      ? copy.otherRelationPredicate(predicate)
      : categoryLabel;
    const verification = zhCN.verificationStates[relation.verification_state];
    const label = `${copy.relationTriplet(fromName, category, toName)} · ${verification}${internal ? ` · ${copy.mergeInternal}` : ''}`;
    const result: RelationResult = {
      kind: 'relation', key: 'relation-' + relation.id, relation, label, fromName, toName, internal, from, to,
    };
    return indexed(result,
      [fromName, toName, from?.name, to?.name, from?.display_name, to?.display_name, rawFrom, rawTo],
      [...(from?.aliases ?? []), ...(to?.aliases ?? [])],
      [relation.statement, predicate, relation.relation_type, categoryLabel, verification,
        zhCN.modalities[relation.modality], relation.is_unsourced_hypothesis ? zhCN.relation.unsourcedHypothesis : null,
        ...relation.tags]);
  }), [snapshot?.relations, entitiesById]);

  const duplicateTriplets = useMemo(() => {
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const relation of snapshot?.relations ?? []) {
      const key = tripletKey(relation);
      if (seen.has(key)) duplicates.add(key);
      seen.add(key);
    }
    return duplicates;
  }, [snapshot?.relations]);

  const entities = useMemo(() => findMatches(entityIndex, query), [entityIndex, query]);
  const relations = useMemo(() => findMatches(relationIndex, query), [relationIndex, query]);
  return { entities, relations, duplicateTriplets };
}
