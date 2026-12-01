"""F1/F4 one-to-many claim matching over already recalled, case-scoped candidates."""

import json
from collections.abc import Collection, Sequence
from datetime import UTC, datetime, time, timedelta, tzinfo
from hashlib import sha256
from typing import Literal
from unicodedata import normalize

from app.graph.time_bounds import parse_case_timezone

from .classifier import (
    ModelPairwiseClassifier,
    PairwiseClassifierProtocol,
    _index_judgments,
    classification_thinking,  # noqa: F401 - public import
    parse_pair_judgments,
)
from .models import (
    CandidateRelation,
    ChunkReplayAudit,
    ClaimMatchPlan,
    ConflictProposalPlan,
    IncomingClaim,
    PairJudgment,
    TimelineProposalPlan,
)
from .projection import CONFIDENCE_BY_TIER, derive_confidence

_SYMMETRIC_RELATION_TYPES = frozenset({"SOCIAL_TIE", "COMMUNICATED_WITH", "RELATED_TO"})
_EPOCH = datetime(1970, 1, 1, tzinfo=UTC)


def _claim_text(value: str) -> str:
    return " ".join(normalize("NFC", value).split())


def _semantic_fields(
    claim: IncomingClaim | CandidateRelation,
) -> tuple[str, str | None, int | None]:
    # End dates are reviewed separately from identity (F4).
    return (
        _claim_text(claim.predicate).casefold(),
        _claim_text(claim.asserted_by) if claim.asserted_by is not None else None,
        claim.valid_at_ts,
    )


def _effective_start(relation: IncomingClaim | CandidateRelation) -> int | None:
    if relation.display_valid_at_ts is not None:
        return relation.display_valid_at_ts
    return relation.valid_at_ts


def _segment_compatible(
    claim: IncomingClaim | CandidateRelation,
    candidate: IncomingClaim | CandidateRelation,
    zone: tzinfo,
) -> bool:
    claim_start = _effective_start(claim)
    candidate_start = _effective_start(candidate)
    if (
        candidate.invalid_at_ts is not None
        and claim_start is not None
        and claim_start >= candidate.invalid_at_ts
    ) or (
        claim.invalid_at_ts is not None
        and candidate_start is not None
        and candidate_start >= claim.invalid_at_ts
    ):
        return False
    if (
        claim.valid_at_ts is None
        or candidate.valid_at_ts is None
        or claim.valid_at_ts == candidate.valid_at_ts
    ):
        return True

    # Only a coarser timestamp at the earlier boundary can contain the later one.
    earlier, later = sorted((claim.valid_at_ts, candidate.valid_at_ts))
    start = (_EPOCH + timedelta(milliseconds=earlier)).astimezone(zone)
    if start.time() != time.min:
        return False
    try:
        if start.month == 1 and start.day == 1:
            end = start.replace(year=start.year + 1)
        elif start.day == 1:
            end = (start + timedelta(days=32)).replace(day=1)
        else:
            end = start + timedelta(days=1)
    except (ValueError, OverflowError):
        # The next boundary is beyond the final representable calendar period.
        return True
    return timedelta(milliseconds=later) < end.replace(fold=0) - _EPOCH


def _manually_refuted(relation: IncomingClaim | CandidateRelation) -> bool:
    return (
        isinstance(relation, CandidateRelation)
        and relation.verification_state == "refuted"
        and relation.verification_origin == "manual"
    )


def _timeline_proposal(
    target: IncomingClaim | CandidateRelation,
    trigger_kind: Literal["relation", "evidence"],
    end: int | None,
    pair: PairJudgment,
    *,
    trigger_relation_id: str | None = None,
) -> TimelineProposalPlan:
    diagnostics = [pair.end_date_diagnostic] if pair.end_date_diagnostic else []
    target_start = _effective_start(target)
    if end is None and not diagnostics:
        diagnostics.append("missing_proposed_end")
    elif end is not None and target_start is not None and end <= target_start:
        diagnostics.append("proposed_end_not_after_start")
        end = None
    return TimelineProposalPlan(
        target_relation_id=target.id,
        trigger_kind=trigger_kind,
        trigger_relation_id=trigger_relation_id,
        proposed_invalid_at_ts=end,
        reason=pair.reason,
        diagnostics=diagnostics,
    )


def _suggested_winner(
    trigger: IncomingClaim | CandidateRelation,
    target: CandidateRelation,
    *,
    conflict_check: bool,
) -> str | None:
    if isinstance(trigger, CandidateRelation):
        confidence = trigger.confidence
        tier = trigger.best_source_tier
    else:
        tier = trigger.source_tier
        confidence = (
            trigger.effective_confidence
            if conflict_check
            else derive_confidence(tier, trigger.modality)
        )
    if confidence is None or target.confidence is None:
        return None
    trigger_rank = CONFIDENCE_BY_TIER.index(confidence)
    target_rank = CONFIDENCE_BY_TIER.index(target.confidence)
    if (
        trigger_rank == target_rank
        and tier is not None
        and target.best_source_tier is not None
    ):
        trigger_rank, target_rank = tier, target.best_source_tier
    if trigger_rank == target_rank:
        return None
    return trigger.id if trigger_rank < target_rank else target.id


class RelationMatcher:
    def __init__(
        self,
        classifier: PairwiseClassifierProtocol,
        *,
        model_version: str,
        prompt_version: str,
        symmetric_relation_types: Collection[str] | None = None,
        symmetric_predicates: Collection[str] | None = None,
    ) -> None:
        self._classifier = classifier
        self._model_version = model_version
        self._prompt_version = (
            classifier.prompt_version
            if isinstance(classifier, ModelPairwiseClassifier)
            else prompt_version
        )
        self._symmetric_relation_types = (
            _SYMMETRIC_RELATION_TYPES
            if symmetric_relation_types is None
            else frozenset(symmetric_relation_types)
        )
        self._symmetric_predicates = (
            None
            if symmetric_predicates is None
            else frozenset(
                _claim_text(value).casefold() for value in symmetric_predicates
            )
        )

    def _compatible(
        self,
        claim: IncomingClaim | CandidateRelation,
        candidate: IncomingClaim | CandidateRelation,
    ) -> bool:
        if claim.modality != candidate.modality:
            return False
        original = (claim.raw_from_entity, claim.raw_to_entity)
        target = (candidate.raw_from_entity, candidate.raw_to_entity)
        predicate = _claim_text(claim.predicate).casefold()
        return original == target or (
            original == target[::-1]
            and claim.relation_type == candidate.relation_type
            and claim.relation_type in self._symmetric_relation_types
            and predicate == _claim_text(candidate.predicate).casefold()
            and (
                self._symmetric_predicates is None
                or predicate in self._symmetric_predicates
            )
        )

    def _timeline_gate(
        self,
        target: IncomingClaim | CandidateRelation,
        trigger: IncomingClaim | CandidateRelation,
    ) -> str | None:
        if target.modality != "stated" or trigger.modality != "stated":
            return "timeline_modality_gate"
        trigger_start = _effective_start(trigger)
        if (
            target.invalid_at_ts is not None
            and trigger_start is not None
            and trigger_start >= target.invalid_at_ts
        ):
            return "timeline_target_already_ended"
        if _manually_refuted(target):
            return "timeline_target_refuted"
        if (
            self._compatible(trigger, target)
            and _claim_text(trigger.predicate).casefold()
            == _claim_text(target.predicate).casefold()
            and trigger.statement
            and target.statement
            and _claim_text(trigger.statement) == _claim_text(target.statement)
        ):
            return "timeline_same_state_restart"
        return None

    def is_staged_duplicate(
        self, claim: IncomingClaim, candidate: CandidateRelation, zone: tzinfo
    ) -> bool:
        return (
            self._compatible(claim, candidate)
            and claim.relation_type == candidate.relation_type
            and _semantic_fields(claim)[:2] == _semantic_fields(candidate)[:2]
            and claim.invalid_at_ts == candidate.invalid_at_ts
            and _segment_compatible(claim, candidate, zone)
        )

    async def match(
        self,
        claim: IncomingClaim,
        candidates: Sequence[CandidateRelation],
        *,
        replay_audit: ChunkReplayAudit | None = None,
        conflict_check: bool = False,
        case_timezone: str = "UTC",
        staged_duplicate_id: str | None = None,
    ) -> tuple[ClaimMatchPlan, ChunkReplayAudit]:
        """Plan one claim and return the judgments needed to replay it (F1)."""
        ordered = sorted(candidates, key=lambda candidate: candidate.id)
        zone = parse_case_timezone(case_timezone)
        versions = {candidate.id: candidate.version for candidate in ordered}
        if len(versions) != len(ordered) or claim.id in versions:
            raise ValueError(
                "Candidate IDs must be unique and exclude the reserved claim ID"
            )
        if staged_duplicate_id is not None and staged_duplicate_id not in versions:
            raise ValueError("The staged duplicate must be a candidate")
        payload = {
            "case_timezone": case_timezone,
            "conflict_check": conflict_check,
            "model_version": self._model_version,
            "prompt_version": self._prompt_version,
            "claim": claim.model_dump(mode="json"),
            "candidates": [candidate.model_dump(mode="json") for candidate in ordered],
            "symmetric_relation_types": sorted(self._symmetric_relation_types),
            "symmetric_predicates": None
            if self._symmetric_predicates is None
            else sorted(self._symmetric_predicates),
        }
        if staged_duplicate_id is not None:
            payload["staged_duplicate_id"] = staged_duplicate_id
        fingerprint = sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()
        if (
            replay_audit is not None
            and replay_audit.input_fingerprint == fingerprint
            and replay_audit.assessed_candidate_versions == versions
        ):
            judgments = _index_judgments(replay_audit.pair_judgments, versions)
            return self._plan(
                claim, ordered, judgments, conflict_check, zone, staged_duplicate_id
            ), replay_audit

        judgments = {}
        pending = []
        statement = _claim_text(claim.statement)
        fields = _semantic_fields(claim)
        for candidate in ordered:
            statements = {candidate.statement}
            # Intake can still recognize the same source claim after an analyst edit.
            if not conflict_check:
                statements.add(candidate.base_statement)
            if candidate.id == staged_duplicate_id:
                judgments[candidate.id] = PairJudgment(
                    candidate_id=candidate.id,
                    label="SAME_RELATION",
                    reason="同一摘录中的原始成员与限定主张一致",
                )
            elif (
                self._compatible(claim, candidate)
                and fields == _semantic_fields(candidate)
                and any(
                    text is not None and _claim_text(text) == statement
                    for text in statements
                )
                and _segment_compatible(claim, candidate, zone)
            ):
                judgments[candidate.id] = PairJudgment(
                    candidate_id=candidate.id,
                    label="SAME_RELATION",
                    reason="原始成员与限定主张一致",
                )
            else:
                pending.append(candidate)
        if pending:
            response = await self._classifier.classify_pairs(
                claim.model_copy(update={"case_timezone": case_timezone}),
                tuple(pending),
            )
            for pair in parse_pair_judgments(
                response,
                {candidate.id for candidate in pending},
                case_timezone=case_timezone,
                accept_epoch_end=not isinstance(
                    self._classifier, ModelPairwiseClassifier
                ),
            ):
                judgments[pair.candidate_id] = pair

        plan = self._plan(
            claim, ordered, judgments, conflict_check, zone, staged_duplicate_id
        )
        return plan, ChunkReplayAudit(
            input_fingerprint=fingerprint,
            assessed_candidate_versions=versions,
            pair_judgments=[judgments[candidate.id] for candidate in ordered],
            model_version=self._model_version,
            prompt_version=self._prompt_version,
            diagnostics=plan.diagnostics,
        )

    def _plan(
        self,
        claim: IncomingClaim,
        candidates: Sequence[CandidateRelation],
        judgments: dict[str, PairJudgment],
        conflict_check: bool,
        zone: tzinfo,
        staged_duplicate_id: str | None,
    ) -> ClaimMatchPlan:
        diagnostics = []
        pairs = judgments.copy()
        matches = []
        for candidate in candidates:
            if judgments[candidate.id].label == "SAME_RELATION":
                if not self._compatible(claim, candidate):
                    diagnostics.append(f"incompatible_same_relation:{candidate.id}")
                elif not _segment_compatible(claim, candidate, zone):
                    diagnostics.append(f"same_relation_segment_mismatch:{candidate.id}")
                else:
                    matches.append(candidate)
        attached = None
        if not conflict_check:
            attached = next(
                (match for match in matches if match.id == staged_duplicate_id), None
            )
            if attached is None and len(matches) == 1:
                attached = matches[0]
        possible_duplicate_of = (
            [match.id for match in matches]
            if not conflict_check and attached is None and len(matches) > 1
            else []
        )
        if possible_duplicate_of:
            diagnostics.append(
                "ambiguous_same_relation:" + ",".join(possible_duplicate_of)
            )
        claim_side = claim if conflict_check else (attached or claim)
        conflicts = []
        timelines = []
        for candidate in candidates:
            pair = judgments[candidate.id]
            if pair.label == "CONFLICT":
                if isinstance(self._classifier, ModelPairwiseClassifier) and not (
                    pair.contested_scope and pair.contested_scope.strip()
                ):
                    diagnostics.append(f"conflict_missing_scope:{candidate.id}")
                    pairs[candidate.id] = pair.model_copy(update={"label": "DISTINCT"})
                    continue
                trigger_start = _effective_start(claim_side)
                if (
                    claim_side.invalid_at_ts is not None
                    and claim_side.invalid_at_ts <= candidate.display_valid_at_ts
                ) or (
                    candidate.invalid_at_ts is not None
                    and trigger_start is not None
                    and candidate.invalid_at_ts <= trigger_start
                ):
                    diagnostics.append(f"conflict_disjoint_intervals:{candidate.id}")
                    continue
                if not conflict_check and _manually_refuted(candidate):
                    diagnostics.append(f"conflict_candidate_refuted:{candidate.id}")
                    continue
                if _manually_refuted(claim_side):
                    diagnostics.append(f"conflict_trigger_refuted:{candidate.id}")
                    continue
                conflicts.append(
                    ConflictProposalPlan(
                        member_relation_ids=tuple(
                            sorted((claim_side.id, candidate.id))
                        ),
                        reason=pair.reason,
                        suggested_winner_id=_suggested_winner(
                            claim_side, candidate, conflict_check=conflict_check
                        ),
                    )
                )
            elif pair.label == "TIMELINE_CHANGE":
                start = _effective_start(claim_side)
                target, timeline_trigger = candidate, claim_side
                if start is not None and start < candidate.display_valid_at_ts:
                    target, timeline_trigger = claim_side, candidate
                if diagnostic := self._timeline_gate(target, timeline_trigger):
                    diagnostics.append(f"{diagnostic}:{target.id}")
                    continue
                timelines.append(
                    _timeline_proposal(
                        target,
                        "relation",
                        pair.proposed_invalid_at_ts,
                        pair,
                        trigger_relation_id=timeline_trigger.id,
                    )
                )
            elif candidate is attached:
                end = pair.proposed_invalid_at_ts
                if end is None and claim.invalid_at_ts != candidate.invalid_at_ts:
                    end = claim.invalid_at_ts
                if end is not None or pair.proposes_end or pair.end_date_diagnostic:
                    timelines.append(
                        _timeline_proposal(candidate, "evidence", end, pair)
                    )

        diagnostics.extend(
            f"{diagnostic}:{proposal.target_relation_id}"
            for proposal in timelines
            for diagnostic in proposal.diagnostics
        )
        return ClaimMatchPlan(
            claim_id=claim.id,
            attach_to_relation_id=attached.id if attached else None,
            create_new_relation=not conflict_check and attached is None,
            possible_duplicate_of=possible_duplicate_of,
            conflicts=conflicts,
            timeline_proposals=timelines,
            pair_judgments=[pairs[candidate.id] for candidate in candidates],
            diagnostics=diagnostics,
        )
