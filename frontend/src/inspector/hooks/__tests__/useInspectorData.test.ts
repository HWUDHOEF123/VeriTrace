import { act, renderHook } from '@testing-library/react';
import { expect, test } from 'vitest';
import { makeSnapshot, setSnapshot, source } from '../../__tests__/harness';
import { useEntity, useEntityName, useRelation, useSourceTitle } from '../useInspectorData';

test('indexed lookups follow snapshot replacement and fall back to IDs for missing labels', () => {
  const { result } = renderHook(() => ({
    entity: useEntity('ent-a'), relation: useRelation('r-1'), name: useEntityName('ent-a'), title: useSourceTitle(source.id),
  }));
  expect(result.current).toMatchObject({ entity: { id: 'ent-a' }, relation: { id: 'r-1' }, name: '张伟', title: source.title });
  const snapshot = makeSnapshot();
  act(() => setSnapshot({ ...snapshot, entities: [{ ...snapshot.entities[0], display_name: '张先生' }] }));
  expect(result.current.name).toBe('张先生');
  act(() => setSnapshot({ ...snapshot, entities: [], relations: [], sources: [] }));
  expect(result.current).toEqual({ entity: undefined, relation: undefined, name: 'ent-a', title: source.id });
});
