export type PatchRelationTimesRequest = {
  version: number; // expected Relation.version
  valid_at_ts?: number | null; // null clears the start override
  invalid_at_ts?: number | null; // null explicitly sets an open end
};

export interface DecisionResult {
  version: number;
  decision_id: string | null;
}
