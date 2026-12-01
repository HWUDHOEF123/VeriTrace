import { describe, expect, it } from 'vitest';
import { makeRelation } from '../../api/__tests__/fixtures';
import { analyzeConflictSuccession, isSuccessionDecision } from '../reviewSuccession';

const first = makeRelation({ id: 'first', from_entity: 'a', to_entity: 'b', display_valid_at_ts: 1000 });
const second = makeRelation({ ...first, id: 'second', display_valid_at_ts: 2000, invalid_at_ts: 4000 });
const latest = makeRelation({ ...first, id: 'latest', display_valid_at_ts: 3000 });

describe('time succession [F4]', () => {
  it('finds a unique latest start across two or three members in review order', () => {
    const relations = { first, second, latest };
    expect(analyzeConflictSuccession(['latest', 'first'], relations)).toEqual({
      eligible: true, latest, earlier: [first],
    });
    expect(analyzeConflictSuccession(['second', 'latest', 'first'], relations)).toEqual({
      eligible: true, latest, earlier: [second, first],
    });
  });

  it('allows ties among earlier members', () => {
    const alsoEarly = { ...second, display_valid_at_ts: first.display_valid_at_ts };
    expect(analyzeConflictSuccession(['first', 'second', 'latest'], { first, second: alsoEarly, latest }))
      .toEqual({ eligible: true, latest, earlier: [first, alsoEarly] });
  });

  it('rejects ties at the latest start, missing members and single-member conflicts', () => {
    const relations = { first, second: { ...second, display_valid_at_ts: latest.display_valid_at_ts }, latest };
    expect(analyzeConflictSuccession(['first', 'second', 'latest'], relations)).toEqual({ eligible: false });
    expect(analyzeConflictSuccession(['first', 'missing'], relations)).toEqual({ eligible: false });
    expect(analyzeConflictSuccession(['first'], relations)).toEqual({ eligible: false });
  });

  it.each([2500, 3000])('rejects an earlier member that ended at %s', invalid_at_ts => {
    expect(analyzeConflictSuccession(['first', 'second', 'latest'], {
      first, second: { ...second, invalid_at_ts }, latest,
    })).toEqual({ eligible: false });
  });

  it('recognizes adjudications with a recorded non-null end timestamp', () => {
    const after = { relations: { first: { verification_state: 'verified', invalid_at_ts: 0 }, latest: null } };
    expect(isSuccessionDecision({ action: 'adjudicate', after })).toBe(true);
    expect(isSuccessionDecision({ action: 'approve', after })).toBe(false);
  });

  it.each([null, {}, { relations: null }, { relations: [{ invalid_at_ts: 1000 }] }, {
    relations: { first: { verification_state: 'verified' }, second: { invalid_at_ts: null }, latest: 'invalid' },
  }])('leaves plain adjudication history intact for %j', after => {
    expect(isSuccessionDecision({ action: 'adjudicate', after })).toBe(false);
  });
});
