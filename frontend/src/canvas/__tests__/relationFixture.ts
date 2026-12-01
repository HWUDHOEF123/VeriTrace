import type { Relation } from '../../api/types';
import { makeRelation as makeRelationFixture } from '../../api/__tests__/fixtures';

export function makeRelation(
  overrides: Partial<Relation> & {
    id: string;
    from_entity: string;
    to_entity: string;
  },
): Relation {
  return makeRelationFixture({
    relation_type: 'AFFILIATED_WITH',
    predicate: '任职',
    statement: '担任职务',
    valid_at_ts: 1_700_000_000_000,
    display_valid_at_ts: 1_700_000_000_000,
    confidence: null,
    ...overrides,
  });
}
