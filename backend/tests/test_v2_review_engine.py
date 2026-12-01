"""Offline contracts for Rule 1A and F1/F2/F4 relation matching."""

import json
import re
from datetime import datetime

import pytest

from app.intake.tiering import parse_calendar_timestamp
from app.review.matcher import (
    ModelPairwiseClassifier,
    RelationMatcher,
    classification_thinking,
    parse_pair_judgments,
)
from app.review.models import (
    CandidateRelation,
    ChunkReplayAudit,
    EvidenceRecord,
    IncomingClaim,
    RelationStateInput,
)
from app.review.projection import compute_origin_key, project_relation
from app.review.relation_assist import complete_manual_relation


def evidence(id_, tier=2, origin_key=None, modality="stated", **fields):
    return EvidenceRecord.model_validate(
        {
            "id": id_,
            "source_id": f"source-{id_}",
            "origin_key": origin_key or id_,
            "source_tier": tier,
            "chunk_index": 0,
            "episode_id": f"episode-{id_}",
            "raw_from_entity": "member-x",
            "raw_to_entity": "member-y",
            "statement": f"来源 {id_} 的陈述",
            "modality": modality,
            "located": "auto",
            "eligible_for_rule_1a": True,
            "reference_time_ts": 100,
        }
        | fields
    )


def claim(**fields):
    return IncomingClaim.model_validate(
        {
            "id": "new-relation",
            "raw_from_entity": "member-x",
            "raw_to_entity": "member-y",
            "predicate": "affiliation",
            "statement": "担任经理",
            "modality": "stated",
            "valid_at_ts": 100,
            "source_tier": 1,
        }
        | fields
    )


def candidate(id_, **fields):
    return CandidateRelation.model_validate(
        claim().model_dump(exclude={"id", "source_tier"})
        | {"id": id_, "version": 3, "display_valid_at_ts": 100}
        | fields
    )


class Classifier:
    def __init__(self, response=None):
        self.response = response
        self.calls = []

    async def classify_pairs(self, incoming, candidates):
        self.calls.append(tuple(item.id for item in candidates))
        assert self.response is not None, "This match must not call the classifier"
        return self.response


def matcher(classifier, **options):
    return RelationMatcher(
        classifier, model_version="fake-v1", prompt_version="pairs-v1", **options
    )


@pytest.mark.parametrize(
    ("evidences", "modality", "verification", "confidence", "origins"),
    [
        ((evidence("a", 1),), "stated", "verified", "high", 1),
        ((evidence("a", 1, modality="denied"),), "denied", "verified", "high", 1),
        ((evidence("a", 1, modality="planned"),), "planned", "verified", "medium", 1),
        (
            (evidence("a", 1, modality="suspected"),),
            "suspected",
            "unverified",
            "medium",
            1,
        ),
        ((evidence("a"), evidence("b")), "stated", "verified", "medium", 2),
        (
            (evidence("a", origin_key="wire"), evidence("b", origin_key="wire")),
            "stated",
            "unverified",
            "medium",
            1,
        ),
        (
            (evidence("a"), evidence("b", modality="denied")),
            "stated",
            "unverified",
            "medium",
            1,
        ),
        (
            (evidence("a", modality="planned"), evidence("b", modality="denied")),
            "planned",
            "unverified",
            "low",
            1,
        ),
        ((evidence("a", 2), evidence("b", 3)), "stated", "unverified", "medium", 2),
        ((evidence("a", 3, modality="planned"),), "planned", "unverified", "low", 1),
        (
            (evidence("a", 1, eligible_for_rule_1a=False),),
            "stated",
            "unverified",
            "high",
            0,
        ),
        ((evidence("a", 1, located="none"),), "stated", "unverified", "high", 0),
        (
            (evidence("a", 3, origin_key="wire"), evidence("b", 1, origin_key="wire")),
            "stated",
            "verified",
            "high",
            1,
        ),
    ],
)
def test_rule_1a_and_confidence(evidences, modality, verification, confidence, origins):
    projected = project_relation(
        RelationStateInput(origin="extracted", evidences=evidences)
    )
    assert projected.modality == modality
    assert projected.verification_state == verification
    assert projected.confidence == confidence
    assert projected.independent_origin_count == origins
    assert projected.best_source_tier == min(
        item.source_tier for item in evidences if item.modality == modality
    )
    assert projected.evidence_count == len(evidences)


@pytest.mark.parametrize(
    ("modality", "tier", "confidence"),
    [("stated", 2, "medium"), ("planned", 3, "low"), ("suspected", None, None)],
)
def test_rule_1a_source_tier_and_confidence_follow_modality_override(
    modality, tier, confidence
):
    projected = project_relation(
        RelationStateInput(
            origin="extracted",
            modality_override=modality,
            evidences=(
                evidence("strongest", 1, modality="denied"),
                evidence("weaker", 2, modality="stated"),
                evidence("weakest", 3, modality="planned"),
            ),
        )
    )
    assert (projected.best_source_tier, projected.confidence) == (tier, confidence)
    assert projected.verification_state == "unverified"
    assert projected.evidence_count == 3


def test_rule_1a_reimport_shares_lineage_even_with_different_claim_attributions():
    original = evidence("old-1", source_id="old", origin_key="first-speaker")
    second_claim = evidence("old-2", source_id="old", origin_key="other-speaker")
    replacement = evidence("new", lineage_id="old", origin_key="corrected-url")
    unrelated = evidence("unrelated", origin_key="independent-account")

    def project(*observations):
        return project_relation(
            RelationStateInput(origin="extracted", evidences=observations)
        )

    assert project(original, second_claim).independent_origin_count == 1
    for legacy_evidence in (original, second_claim):
        projected = project(legacy_evidence, replacement)
        assert (projected.independent_origin_count, projected.verification_state) == (
            1,
            "unverified",
        )
        corroborated = project(legacy_evidence, replacement, unrelated)
        assert (
            corroborated.independent_origin_count,
            corroborated.verification_state,
        ) == (2, "verified")


@pytest.mark.parametrize(
    ("bridge_fields", "expected"),
    [
        pytest.param({}, (1, "unverified"), id="transitive-source-and-origin"),
        pytest.param({"located": "none"}, (2, "verified"), id="unlocated"),
        pytest.param(
            {"eligible_for_rule_1a": False}, (2, "verified"), id="machine-draft"
        ),
        pytest.param({"modality": "denied"}, (2, "verified"), id="other-modality"),
    ],
)
def test_rule_1a_only_eligible_excerpts_of_the_same_modality_connect(
    bridge_fields, expected
):
    projected = project_relation(
        RelationStateInput(
            origin="extracted",
            modality_override="stated",
            evidences=(
                evidence("first", source_id="document", asserted_by="甲"),
                evidence(
                    "bridge", origin_key="wire", source_id="document", **bridge_fields
                ),
                evidence("last", origin_key="wire"),
            ),
        )
    )
    assert (
        projected.independent_origin_count,
        projected.verification_state,
    ) == expected


@pytest.mark.parametrize(
    ("same_source", "same_origin", "expected"),
    [(True, False, 1), (False, True, 1), (False, False, 2)],
)
def test_rule_1a_deduplicates_documents_and_reprints(
    same_source, same_origin, expected
):
    projected = project_relation(
        RelationStateInput(
            origin="extracted",
            evidences=(
                evidence(
                    "a", source_id="document", origin_key="wire", asserted_by="甲"
                ),
                evidence(
                    "b",
                    source_id="document" if same_source else "reprint",
                    origin_key="wire" if same_origin else "other",
                    asserted_by="乙",
                ),
            ),
        )
    )
    assert projected.independent_origin_count == expected
    assert projected.verification_state == (
        "verified" if expected == 2 else "unverified"
    )


@pytest.mark.parametrize("end", [20, 21])
def test_retrospective_end_uses_the_earliest_excerpt_inferred_start(end):
    projected = project_relation(
        RelationStateInput(
            origin="extracted",
            invalid_at_ts=end,
            evidences=(
                evidence("later", 1, reference_time_ts=100, inferred_start_ts=15),
                evidence("earlier", reference_time_ts=80, inferred_start_ts=10),
            ),
        )
    )
    assert (projected.valid_at_ts, projected.valid_at_inferred) == (None, True)
    assert (projected.display_valid_at_ts, projected.invalid_at_ts) == (10, end)


def test_source_tier_rejects_boolean():
    with pytest.raises(ValueError, match="valid integer"):
        evidence("a", tier=True)


@pytest.mark.parametrize(
    ("origin", "expected"), [("auto", "unverified"), ("manual", "verified")]
)
def test_open_conflict_preserves_manual_verification_only(origin, expected):
    state = RelationStateInput(
        origin="extracted",
        evidences=(evidence("authority", 1),),
        verification_state="verified",
        verification_origin=origin,
        has_material_open_conflict=True,
    )
    projected = project_relation(state)
    assert projected.verification_state == expected
    assert projected.verification_origin == origin
    assert projected.confidence == "high"


def test_unsourced_manual_verification_and_independent_confidence_override():
    state = RelationStateInput(
        origin="manual",
        verification_state="verified",
        verification_origin="manual",
        valid_at_ts=0,
        modality="suspected",
    )
    projected = project_relation(state)
    assert projected.verification_state == "verified"
    assert projected.confidence is None
    assert projected.best_source_tier is None
    assert projected.display_valid_at_ts == 0
    manual_confidence = project_relation(
        state.model_copy(update={"confidence": "high", "confidence_origin": "manual"})
    )
    assert manual_confidence.confidence == "high"
    assert manual_confidence.confidence_origin == "manual"
    assert manual_confidence.verification_state == "verified"


def test_canonical_origin_and_unknown_chain():
    reprints = ["HTTPS://EXAMPLE.ORG:443/article#part", "https://example.org/article"]
    keys = [compute_origin_key(url) for url in reprints]
    assert keys[0] == keys[1] != compute_origin_key("https://example.org/Article")
    assert compute_origin_key("Cafe\u0301   Wire") == compute_origin_key(" CAFÉ Wire ")
    assert (
        compute_origin_key()
        == compute_origin_key("  ")
        == compute_origin_key("https://")
    )
    for origin_key in (keys[0], compute_origin_key()):
        state = RelationStateInput(
            origin="extracted",
            evidences=(
                evidence("a", origin_key=origin_key),
                evidence("b", origin_key=origin_key),
            ),
        )
        assert project_relation(state).verification_state == "unverified"


def test_field_precedence_and_observation_immutability():
    primary = evidence(
        "b",
        1,
        "a",
        auto_tags=["归属"],
        asserted_by="原作者",
        valid_at_ts=150,
        invalid_at_ts=180,
    )
    records = (
        evidence("a", 2, "1"),
        evidence("a", 1, "z"),
        evidence("c", 1, "a"),
        primary,
    )
    state = RelationStateInput(
        origin="extracted",
        statement="旧陈述",
        tags=("旧标签",),
        evidences=records,
        invalid_at_ts=300,
    )
    projected = project_relation(state)
    assert projected == project_relation(
        state.model_copy(update={"evidences": records[::-1]})
    )
    assert projected.statement == primary.statement
    assert projected.asserted_by == "原作者"
    assert projected.tags == ["归属"]
    assert projected.valid_at_ts == 150
    assert projected.invalid_at_ts == 300

    edited = project_relation(
        RelationStateInput.model_validate_json(
            state.model_copy(
                update={
                    "statement_override": "手工陈述",
                    "modality_override": "denied",
                    "asserted_by_override": None,
                    "tags_override": [],
                    "valid_at_ts_override": 120,
                    "invalid_at_ts_override": None,
                }
            ).model_dump_json()
        )
    )
    assert edited.statement == "手工陈述"
    assert edited.modality == "denied"
    assert edited.asserted_by is None
    assert edited.tags == []
    assert edited.display_valid_at_ts == 120
    assert edited.invalid_at_ts is None
    assert edited.verification_state == "unverified"
    assert primary.auto_tags == ("归属",)
    assert primary.invalid_at_ts == 180
    with pytest.raises(ValueError, match="frozen"):
        primary.statement = "修改"


def test_projected_interval_uses_earliest_reference_and_rejects_bad_bounds():
    state = RelationStateInput(
        origin="extracted",
        evidences=(
            evidence("first", 1, reference_time_ts=100),
            evidence("earliest", reference_time_ts=50),
        ),
        invalid_at_ts=51,
    )
    projected = project_relation(state)
    assert projected.valid_at_ts is None
    assert projected.valid_at_inferred
    assert projected.display_valid_at_ts == 50
    for end in (50, 49):
        with pytest.raises(ValueError, match="invalid_at_ts"):
            project_relation(state.model_copy(update={"invalid_at_ts": end}))
    with pytest.raises(ValueError, match="requires display_valid_at_ts"):
        project_relation(RelationStateInput(origin="manual"))


def test_unsourced_inferred_start_preserves_the_stored_display_bound():
    projected = project_relation(
        RelationStateInput(origin="manual", display_valid_at_ts=0, invalid_at_ts=1)
    )
    assert projected.valid_at_ts is None and projected.valid_at_inferred
    assert (projected.display_valid_at_ts, projected.invalid_at_ts) == (0, 1)


def test_preserve_does_not_replace_an_explicit_start_with_the_previous_interval():
    state = RelationStateInput(
        origin="extracted",
        valid_at_ts=100,
        display_valid_at_ts=100,
        invalid_at_ts=150,
        evidences=(evidence("newer", valid_at_ts=200),),
    )
    preserved = project_relation(state)
    assert (preserved.valid_at_ts, preserved.invalid_at_ts) == (100, 150)
    edited = state.model_copy(update={"valid_at_ts_override": 150})
    with pytest.raises(ValueError, match="invalid_at_ts"):
        project_relation(edited)


@pytest.mark.asyncio
async def test_f1_f4_model_pairwise_classifier_requests_json_object():
    midnight = 1_769_875_200_000  # 2026-02-01 UTC+08
    incoming = claim(valid_at_ts=midnight, case_timezone="Asia/Taipei")
    target = candidate(
        "A",
        statement="负责团队管理",
        valid_at_ts=None,
        display_valid_at_ts=midnight,
        invalid_at_ts=midnight + 30 * 60_000,
    )
    response = {"pairs": [{"candidate_id": "A", "label": "DISTINCT"}]}

    class FakeProvider:
        async def classify_json(self, messages, **options):
            system, user = messages
            assert re.search(r"\bjson\b", system["content"], re.IGNORECASE)
            prompt = system["content"]
            assert "SAME_RELATION → TIMELINE_CHANGE → CONFLICT → DISTINCT" in prompt
            assert "invalid_at: null 仅表示结束时间未知" in prompt
            assert "截至来源时间" in prompt
            assert '"end_basis":null' in prompt
            assert "effective_from" in prompt and "through" in prompt
            assert json.loads(user["content"]) == {
                "case_timezone": "Asia/Taipei",
                "claim": incoming.model_dump(
                    mode="json",
                    exclude={"valid_at_ts", "display_valid_at_ts", "invalid_at_ts"},
                )
                | {
                    "valid_at": "2026-02-01",
                    "display_valid_at": None,
                    "invalid_at": None,
                },
                "candidates": [
                    target.model_dump(
                        mode="json",
                        exclude={"valid_at_ts", "display_valid_at_ts", "invalid_at_ts"},
                    )
                    | {
                        "valid_at": None,
                        "display_valid_at": "2026-02-01",
                        "invalid_at": "2026-02-01T00:30:00+08:00",
                    }
                ],
            }
            assert options == {
                "model": "fake-model",
                "temperature": 0,
                "max_tokens": 4096,
                "thinking_level": "medium",
            }
            return response

    classifier = ModelPairwiseClassifier(FakeProvider(), "fake-model")
    token = classification_thinking.set("medium")
    try:
        assert await classifier.classify_pairs(incoming, [target]) == response
    finally:
        classification_thinking.reset(token)


@pytest.mark.asyncio
async def test_model_pairwise_classifier_rejects_legacy_epoch_ends():
    class FakeProvider:
        async def classify_json(self, _messages, **_options):
            return {
                "pairs": [
                    {
                        "candidate_id": "A",
                        "label": "TIMELINE_CHANGE",
                        "proposed_invalid_at_ts": 200,
                    }
                ]
            }

    plan, _ = await matcher(
        ModelPairwiseClassifier(FakeProvider(), "fake-model")
    ).match(claim(), [candidate("A", statement="负责团队管理")])
    (proposal,) = plan.timeline_proposals
    assert proposal.proposed_invalid_at_ts is None
    assert proposal.diagnostics == ["malformed_proposed_end"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "scope", [{}, {"contested_scope": "  "}, {"contested_scope": "15 日是否开放"}]
)
async def test_model_pairwise_classifier_requires_conflict_scope_and_replays(scope):
    quote = "资料甲与资料乙" * 35
    incoming = claim(supporting_excerpt=quote, source_reference_time_ts=0)
    target = candidate(
        "A",
        statement="记录显示当日没有开放",
        supporting_excerpt="当日没有开放。",
        source_reference_time_ts=60_000,
    )

    class FakeProvider:
        calls = 0

        async def classify_json(self, messages, **_options):
            self.calls += 1
            assert "不能同时成立" in messages[0]["content"]
            payload = json.loads(messages[1]["content"])
            assert payload["claim"]["supporting_excerpt"] == quote[:200]
            assert (
                payload["claim"]["source_reference_time"] == "1970-01-01T00:00:00+00:00"
            )
            assert (
                payload["candidates"][0]["source_reference_time"]
                == "1970-01-01T00:01:00+00:00"
            )
            assert (
                payload["candidates"][0]["supporting_excerpt"]
                == target.supporting_excerpt
            )
            return {"pairs": [{"candidate_id": "A", "label": "CONFLICT", **scope}]}

    provider = FakeProvider()
    engine = matcher(ModelPairwiseClassifier(provider, "fake-model"))
    plan, audit = await engine.match(incoming, [target])
    if scope.get("contested_scope", "").strip():
        assert len(plan.conflicts) == 1
        assert plan.pair_judgments[0].contested_scope == scope["contested_scope"]
        assert not plan.diagnostics
    else:
        assert not plan.conflicts and plan.pair_judgments[0].label == "DISTINCT"
        assert plan.diagnostics == ["conflict_missing_scope:A"]
    assert audit.prompt_version == "2.3.0"
    assert await engine.match(incoming, [target], replay_audit=audit) == (plan, audit)
    assert provider.calls == 1


@pytest.mark.asyncio
async def test_zero_candidates_and_exact_match_need_no_classifier():
    classifier = Classifier()
    engine = matcher(classifier)
    created, audit = await engine.match(claim(), [])
    assert created.create_new_relation and created.attach_to_relation_id is None
    assert (
        created.conflicts == created.timeline_proposals == created.pair_judgments == []
    )
    assert audit.assessed_candidate_versions == {}
    attached, _ = await engine.match(claim(), [candidate("A")])
    assert attached.attach_to_relation_id == "A" and not attached.create_new_relation
    assert classifier.calls == []


@pytest.mark.asyncio
async def test_historical_claim_does_not_attach_at_its_exclusive_end():
    classifier = Classifier(
        {"pairs": [{"candidate_id": "later", "label": "SAME_RELATION"}]}
    )
    plan, _ = await matcher(classifier).match(
        claim(valid_at_ts=None, display_valid_at_ts=50, invalid_at_ts=100),
        [candidate("later")],
    )
    assert plan.create_new_relation and plan.attach_to_relation_id is None
    assert plan.diagnostics == ["same_relation_segment_mismatch:later"]


@pytest.mark.parametrize(
    ("start", "display_start", "old_start", "old_end", "attaches"),
    [
        ("1993", "2026-11-23", "1993", "2026-11-23", False),
        ("2026-11-23", "2026-11-23", "1993", None, False),
        ("1993-04-05", "1993-04-05", "1993", None, True),
        ("2026-11-23T13:30", "2026-11-23T13:30", "2026-11-23", None, True),
        ("2026-12-01", "2026-12-01", "2026-11", None, False),
    ],
)
@pytest.mark.asyncio
async def test_f1_f4_segment_guard(start, display_start, old_start, old_end, attaches):
    zone = "Asia/Taipei"
    coarse = {"1993": "1993-01-01", "2026-11": "2026-11-01"}
    start, old_start = coarse.get(start, start), coarse.get(old_start, old_start)
    classifier = Classifier(
        {"pairs": [{"candidate_id": "old", "label": "SAME_RELATION"}]}
    )
    plan, _ = await matcher(classifier).match(
        claim(
            valid_at_ts=parse_calendar_timestamp(start, zone),
            display_valid_at_ts=parse_calendar_timestamp(display_start, zone),
        ),
        [
            candidate(
                "old",
                valid_at_ts=parse_calendar_timestamp(old_start, zone),
                display_valid_at_ts=parse_calendar_timestamp(old_start, zone),
                invalid_at_ts=parse_calendar_timestamp(old_end, zone),
            )
        ],
        case_timezone=zone,
    )
    assert classifier.calls == [("old",)]
    assert plan.attach_to_relation_id == ("old" if attaches else None)
    assert plan.create_new_relation is not attaches
    assert plan.possible_duplicate_of == []
    assert plan.diagnostics == (
        [] if attaches else ["same_relation_segment_mismatch:old"]
    )


@pytest.mark.parametrize(
    ("start", "target", "trigger"),
    [
        (50, "new-relation", "old"),
        (100, "old", "new-relation"),
        (None, "old", "new-relation"),
    ],
)
@pytest.mark.asyncio
async def test_f4_timeline_direction(start, target, trigger):
    classifier = Classifier(
        {
            "pairs": [
                {
                    "candidate_id": "old",
                    "label": "TIMELINE_CHANGE",
                    "proposed_invalid_at_ts": 150,
                }
            ]
        }
    )
    plan, _ = await matcher(classifier).match(
        claim(valid_at_ts=start), [candidate("old", statement="担任助理")]
    )
    [proposal] = plan.timeline_proposals
    assert (proposal.target_relation_id, proposal.trigger_relation_id) == (
        target,
        trigger,
    )
    assert proposal.proposed_invalid_at_ts == 150


@pytest.mark.parametrize(
    ("incoming", "existing", "diagnostic"),
    [
        ({"modality": "planned"}, {}, "timeline_modality_gate"),
        ({}, {"modality": "suspected"}, "timeline_modality_gate"),
        ({"modality": "denied"}, {}, "timeline_modality_gate"),
        ({}, {"invalid_at_ts": 200}, "timeline_target_already_ended"),
        (
            {},
            {"verification_state": "refuted", "verification_origin": "manual"},
            "timeline_target_refuted",
        ),
        (
            {"statement": " 担任经理 "},
            {"statement": "担任经理"},
            "timeline_same_state_restart",
        ),
    ],
)
@pytest.mark.asyncio
async def test_f4_timeline_gates(incoming, existing, diagnostic):
    classifier = Classifier(
        {"pairs": [{"candidate_id": "old", "label": "TIMELINE_CHANGE"}]}
    )
    old = candidate("old", **({"statement": "担任助理"} | existing))
    plan, audit = await matcher(classifier).match(
        claim(valid_at_ts=200, **incoming), [old]
    )
    assert plan.timeline_proposals == []
    assert plan.diagnostics == audit.diagnostics == [f"{diagnostic}:old"]


@pytest.mark.parametrize(
    ("existing", "conflict_check", "diagnostic"),
    [
        ({"invalid_at_ts": 200}, False, "conflict_disjoint_intervals"),
        (
            {"verification_state": "refuted", "verification_origin": "manual"},
            False,
            "conflict_candidate_refuted",
        ),
        (
            {"verification_state": "refuted", "verification_origin": "manual"},
            True,
            None,
        ),
    ],
)
@pytest.mark.asyncio
async def test_f4_conflict_gates(existing, conflict_check, diagnostic):
    classifier = Classifier({"pairs": [{"candidate_id": "old", "label": "CONFLICT"}]})
    plan, _ = await matcher(classifier).match(
        claim(valid_at_ts=200),
        [candidate("old", statement="否认任职", **existing)],
        conflict_check=conflict_check,
    )
    assert len(plan.conflicts) == (diagnostic is None)
    assert plan.diagnostics == ([f"{diagnostic}:old"] if diagnostic else [])


@pytest.mark.asyncio
async def test_attachment_to_manually_refuted_relation_cannot_create_a_conflict():
    refuted = candidate("A", verification_state="refuted", verification_origin="manual")
    opposing = candidate("B", statement="否认任职", modality="denied")
    classifier = Classifier({"pairs": [{"candidate_id": "B", "label": "CONFLICT"}]})
    plan, _ = await matcher(classifier).match(claim(), [refuted, opposing])
    assert plan.attach_to_relation_id == "A"
    assert not plan.conflicts
    assert plan.diagnostics == ["conflict_trigger_refuted:B"]


@pytest.mark.parametrize(
    ("model", "prompt"), [("fake-v2", "pairs-v1"), ("fake-v1", "pairs-v2")]
)
@pytest.mark.asyncio
async def test_f1_replay_fingerprint_includes_matcher_versions(model, prompt):
    classifier = Classifier({"pairs": [{"candidate_id": "old", "label": "DISTINCT"}]})
    candidates = [candidate("old", statement="担任助理")]
    _, audit = await matcher(classifier).match(claim(), candidates)
    _, updated = await RelationMatcher(
        classifier, model_version=model, prompt_version=prompt
    ).match(claim(), candidates, replay_audit=audit)
    assert updated.input_fingerprint != audit.input_fingerprint
    assert (updated.model_version, updated.prompt_version) == (model, prompt)
    assert classifier.calls == [("old",), ("old",)]


def test_f4_review_dedup_keys():
    from app.review.models import review_dedup_key

    assert review_dedup_key(
        {"kind": "conflict", "conflict_relation_ids": ["b", "a"]}
    ) == ("conflict", ("a", "b"))
    timeline = {
        "kind": "timeline_proposal",
        "target_relation_id": "a",
        "proposed_invalid_at_ts": 200,
    }
    assert review_dedup_key(timeline | {"trigger_relation_id": "b"}) == (
        "timeline",
        "a",
        "relation",
        "b",
    )
    assert (
        review_dedup_key(timeline | {"trigger_evidence_id": "e1"})
        == review_dedup_key(timeline | {"trigger_kind": "evidence"})
        == ("timeline", "a", "evidence", 200)
    )


@pytest.mark.asyncio
async def test_attach_conflict_and_timeline_in_one_plan_and_replay():
    a = candidate("A", confidence="high", best_source_tier=1)
    b = candidate("B", statement="并未担任经理", modality="denied", confidence="low")
    c = candidate("C", statement="担任董事", confidence="high", best_source_tier=1)
    d = candidate("D", statement="担任助理")
    classifier = Classifier(
        {
            "properties": {
                "attributes": {
                    "pairs": [
                        {
                            "candidate_id": "D",
                            "label": "TIMELINE_CHANGE",
                            "proposed_invalid_at_ts": 150,
                        },
                        {"candidate_id": "C", "label": "CONFLICT"},
                        {"candidate_id": "B", "label": "CONFLICT"},
                    ]
                }
            }
        }
    )
    engine = matcher(classifier)
    plan, audit = await engine.match(claim(), [c, a, d, b])
    assert classifier.calls == [("B", "C", "D")]
    assert plan.attach_to_relation_id == "A"
    assert not plan.create_new_relation
    assert [item.member_relation_ids for item in plan.conflicts] == [
        ("A", "B"),
        ("A", "C"),
    ]
    assert [item.suggested_winner_id for item in plan.conflicts] == ["A", None]
    assert [
        (item.target_relation_id, item.trigger_kind, item.proposed_invalid_at_ts)
        for item in plan.timeline_proposals
    ] == [("D", "relation", 150)]
    assert audit.assessed_candidate_versions == {"A": 3, "B": 3, "C": 3, "D": 3}
    assert (audit.model_version, audit.prompt_version) == ("fake-v1", "pairs-v1")
    assert [pair.label for pair in audit.pair_judgments] == [
        "SAME_RELATION",
        "CONFLICT",
        "CONFLICT",
        "TIMELINE_CHANGE",
    ]

    persisted = ChunkReplayAudit.model_validate_json(audit.model_dump_json())
    replay, reused = await engine.match(claim(), [d, c, b, a], replay_audit=persisted)
    assert replay == plan and reused == audit
    assert classifier.calls == [("B", "C", "D")]
    _, refreshed = await engine.match(
        claim(), [a, b, c, d.model_copy(update={"version": 4})], replay_audit=persisted
    )
    assert refreshed.input_fingerprint != audit.input_fingerprint
    assert refreshed.assessed_candidate_versions["D"] == 4
    assert len(classifier.calls) == 2


@pytest.mark.asyncio
async def test_pinned_unverified_attachment_can_propose_its_own_end():
    pinned = candidate(
        "A", verification_state="unverified", verification_origin="manual"
    )
    plan, _ = await matcher(Classifier()).match(claim(invalid_at_ts=200), [pinned])
    assert plan.attach_to_relation_id == "A"
    (proposal,) = plan.timeline_proposals
    assert (
        proposal.target_relation_id,
        proposal.trigger_kind,
        proposal.proposed_invalid_at_ts,
    ) == ("A", "evidence", 200)
    assert pinned.verification_state == "unverified"
    assert pinned.invalid_at_ts is None


@pytest.mark.asyncio
async def test_conflict_check_keeps_the_checked_id_and_accepts_unknown_tier():
    existing = candidate("same", invalid_at_ts=160)
    opposing = candidate("opposes", statement="未担任经理", confidence="high")
    later = candidate(
        "later", statement="担任助理", valid_at_ts=200, display_valid_at_ts=200
    )
    classifier = Classifier(
        {
            "pairs": [
                {"candidate_id": "opposes", "label": "CONFLICT"},
                {
                    "candidate_id": "later",
                    "label": "TIMELINE_CHANGE",
                    "proposed_invalid_at_ts": 200,
                },
            ]
        }
    )
    plan, _ = await matcher(classifier).match(
        claim(source_tier=None), [existing, opposing, later], conflict_check=True
    )
    assert plan.attach_to_relation_id is None and not plan.create_new_relation
    (conflict,) = plan.conflicts
    assert conflict.member_relation_ids == ("new-relation", "opposes")
    assert conflict.suggested_winner_id is None
    (timeline,) = plan.timeline_proposals
    assert (timeline.target_relation_id, timeline.trigger_relation_id) == (
        "new-relation",
        "later",
    )


@pytest.mark.parametrize(
    ("end", "diagnostic"),
    [
        (110, None),
        (100, "proposed_end_not_after_start"),
        (99, "proposed_end_not_after_start"),
        (None, "missing_proposed_end"),
        ("稍后", "malformed_proposed_end"),
    ],
)
@pytest.mark.asyncio
async def test_classifier_can_propose_awaiting_or_valid_end_on_attached_target(
    end, diagnostic
):
    classifier = Classifier(
        {
            "pairs": [
                {
                    "candidate_id": "A",
                    "label": "SAME_RELATION",
                    "proposes_end": True,
                    "proposed_invalid_at_ts": end,
                }
            ]
        }
    )
    target = candidate("A", statement="该人担任经理", valid_at_ts=None)
    plan, audit = await matcher(classifier).match(claim(valid_at_ts=None), [target])
    assert plan.attach_to_relation_id == "A"
    (proposal,) = plan.timeline_proposals
    assert proposal.trigger_kind == "evidence"
    assert proposal.proposed_invalid_at_ts == (None if diagnostic else end)
    assert proposal.diagnostics == ([diagnostic] if diagnostic else [])
    assert audit.diagnostics == ([f"{diagnostic}:A"] if diagnostic else [])


@pytest.mark.asyncio
@pytest.mark.parametrize("label", ["SAME_RELATION", "TIMELINE_CHANGE"])
@pytest.mark.parametrize(
    ("value", "expected", "diagnostic"),
    [
        ("2026", "2027-01-01T00:00-05:00", None),
        ("2026-12", "2027-01-01T00:00-05:00", None),
        ("2026-03-08", "2026-03-09T00:00-04:00", None),
        ("2026-03-08T12:30", "2026-03-08T12:30-04:00", None),
        ("2026-03-08T02:30", None, "malformed_proposed_end"),
        ("2026-11-01T01:30", None, "malformed_proposed_end"),
        ("2026-02-30", None, "malformed_proposed_end"),
        ("0000", None, "malformed_proposed_end"),
        (123456, None, "malformed_proposed_end"),
        (None, None, "missing_proposed_end"),
    ],
)
async def test_iso_proposed_end_is_converted_at_source_granularity(
    label, value, expected, diagnostic
):
    classifier = Classifier(
        {
            "pairs": [
                {
                    "candidate_id": "A",
                    "label": label,
                    "proposes_end": True,
                    "proposed_invalid_at": value,
                }
            ]
        }
    )
    plan, audit = await matcher(classifier).match(
        claim(),
        [candidate("A", statement="负责团队管理")],
        case_timezone="America/New_York",
    )
    (proposal,) = plan.timeline_proposals
    assert proposal.trigger_kind == (
        "evidence" if label == "SAME_RELATION" else "relation"
    )
    assert proposal.proposed_invalid_at_ts == (
        int(datetime.fromisoformat(expected).timestamp() * 1000)
        if expected is not None
        else None
    )
    assert proposal.diagnostics == ([diagnostic] if diagnostic else [])
    assert audit.diagnostics == ([f"{diagnostic}:A"] if diagnostic else [])


@pytest.mark.parametrize(
    ("value", "effective_from", "through"),
    [
        ("2026", "2026-01-01T00:00-05:00", "2027-01-01T00:00-05:00"),
        ("2026-11", "2026-11-01T00:00-04:00", "2026-12-01T00:00-05:00"),
        ("2026-11-15", "2026-11-15T00:00-05:00", "2026-11-16T00:00-05:00"),
        ("2026-11-15T12:30", "2026-11-15T12:30-05:00", "2026-11-15T12:30-05:00"),
        ("2026-11-01T01:30", None, None),
    ],
)
def test_f4_end_basis_is_converted_and_not_persisted(value, effective_from, through):
    pair = {
        "candidate_id": "A",
        "label": "TIMELINE_CHANGE",
        "proposed_invalid_at": value,
    }
    for fields, expected in (
        ({"end_basis": "effective_from"}, effective_from),
        ({"end_basis": "through"}, through),
        ({"end_basis": None}, through),
        ({}, through),
        ({"end_basis": "unknown"}, None),
        ({"end_basis": []}, None),
    ):
        [judgment] = parse_pair_judgments(
            {"pairs": [pair | fields]}, ["A"], case_timezone="America/New_York"
        )
        if expected is None:
            assert judgment.proposed_invalid_at_ts is None
            assert judgment.end_date_diagnostic == "malformed_proposed_end"
        else:
            assert judgment.proposed_invalid_at_ts == int(
                datetime.fromisoformat(expected).timestamp() * 1000
            )
            assert judgment.end_date_diagnostic is None
        assert "end_basis" not in judgment.model_dump()


@pytest.mark.parametrize(
    ("value", "basis"), [("2018-11-04", "effective_from"), ("2018-11-03", "through")]
)
def test_f4_end_basis_rejects_a_skipped_local_midnight(value, basis):
    [judgment] = parse_pair_judgments(
        {
            "pairs": [
                {
                    "candidate_id": "A",
                    "label": "TIMELINE_CHANGE",
                    "proposed_invalid_at": value,
                    "end_basis": basis,
                }
            ]
        },
        ["A"],
        case_timezone="America/Sao_Paulo",
    )
    assert judgment.proposed_invalid_at_ts is None
    assert judgment.end_date_diagnostic == "malformed_proposed_end"


def test_f4_unknown_end_basis_is_malformed_without_a_date():
    [judgment] = parse_pair_judgments(
        {
            "pairs": [
                {
                    "candidate_id": "A",
                    "label": "TIMELINE_CHANGE",
                    "proposed_invalid_at": None,
                    "end_basis": "unknown",
                }
            ]
        },
        ["A"],
    )
    assert judgment.proposed_invalid_at_ts is None
    assert judgment.end_date_diagnostic == "malformed_proposed_end"


@pytest.mark.parametrize(
    "fields", [{"raw_from_entity": "merged-member"}, {"modality": "denied"}]
)
@pytest.mark.asyncio
async def test_classifier_cannot_attach_to_incompatible_endpoint_or_modality(fields):
    classifier = Classifier(
        {"pairs": [{"candidate_id": "A", "label": "SAME_RELATION"}]}
    )
    plan, _ = await matcher(classifier).match(claim(), [candidate("A", **fields)])
    assert plan.create_new_relation and plan.attach_to_relation_id is None
    assert plan.diagnostics == ["incompatible_same_relation:A"]


@pytest.mark.asyncio
async def test_reversed_endpoints_require_the_same_symmetric_predicate():
    incoming = claim(relation_type="SOCIAL_TIE", predicate="works_with")
    reverse = candidate(
        "A",
        raw_from_entity="member-y",
        raw_to_entity="member-x",
        relation_type="SOCIAL_TIE",
        predicate="WORKS_WITH",
    )
    plan, _ = await matcher(Classifier()).match(incoming, [reverse])
    assert plan.attach_to_relation_id == "A"
    classifier = Classifier(
        {"pairs": [{"candidate_id": "A", "label": "SAME_RELATION"}]}
    )
    for original, target in (
        (incoming, reverse.model_copy(update={"predicate": "employment"})),
        (incoming, reverse.model_copy(update={"relation_type": "COMMUNICATED_WITH"})),
        (
            incoming.model_copy(update={"relation_type": "AFFILIATED_WITH"}),
            reverse.model_copy(update={"relation_type": "AFFILIATED_WITH"}),
        ),
    ):
        plan, _ = await matcher(classifier).match(original, [target])
        assert plan.attach_to_relation_id is None


@pytest.mark.asyncio
async def test_f2_e11_default_symmetric_predicates_allow_an_explicit_empty_set():
    incoming = claim(relation_type="RELATED_TO", predicate="collaborates_with")
    reverse = candidate(
        "A",
        raw_from_entity="member-y",
        raw_to_entity="member-x",
        relation_type=incoming.relation_type,
        predicate=incoming.predicate,
    )
    classifier = Classifier(
        {"pairs": [{"candidate_id": "A", "label": "SAME_RELATION"}]}
    )
    for options, expected in (({}, "A"), ({"symmetric_relation_types": set()}, None)):
        result, _ = await matcher(classifier, **options).match(incoming, [reverse])
        assert result.attach_to_relation_id == expected


@pytest.mark.asyncio
async def test_exact_and_classified_same_relation_are_ambiguous_together():
    classifier = Classifier(
        {"pairs": [{"candidate_id": "B", "label": "SAME_RELATION"}]}
    )
    plan, _ = await matcher(classifier).match(
        claim(), [candidate("B", statement="为经理"), candidate("A")]
    )
    assert classifier.calls == [("B",)]
    assert plan.create_new_relation and plan.attach_to_relation_id is None
    assert plan.diagnostics == ["ambiguous_same_relation:A,B"]


@pytest.mark.asyncio
@pytest.mark.parametrize("candidate_ids", [("A",), ("B", "A"), ("C", "B", "A")])
async def test_match_plan_lists_duplicate_candidates_only_for_ambiguous_identity(
    candidate_ids,
):
    engine = matcher(Classifier())
    candidates = [candidate(candidate_id) for candidate_id in candidate_ids]
    plan, audit = await engine.match(claim(), candidates)
    assert plan.possible_duplicate_of == (
        sorted(candidate_ids) if len(candidate_ids) > 1 else []
    )
    assert plan.create_new_relation is (len(candidate_ids) > 1)
    replay, _ = await engine.match(
        claim(), list(reversed(candidates)), replay_audit=audit
    )
    assert replay == plan


@pytest.mark.parametrize(
    ("raw", "error"),
    [
        (
            {
                "pairs": [
                    {"candidate_id": "A", "label": "DISTINCT"},
                    {"candidate_id": "foreign", "label": "DISTINCT"},
                ]
            },
            "Foreign candidate ID",
        ),
        ({"pairs": []}, "Missing candidate IDs"),
        (
            {"pairs": [{"candidate_id": "A", "label": "DISTINCT"}] * 2},
            "Duplicate candidate ID",
        ),
        ({"pairs": [{"candidate_id": "A", "label": "UNKNOWN"}]}, "label"),
        ({"pairs": [{"label": "DISTINCT"}]}, "candidate_id"),
        ({"attributes": {"properties": {"attributes": {"pairs": []}}}}, "pairs list"),
        (
            '{"pairs":[{"candidate_id":"foreign","candidate_id":"A","label":"DISTINCT"}]}',
            "Duplicate key",
        ),
    ],
)
def test_classifier_response_rejects_malformed_or_missing_pairs(raw, error):
    with pytest.raises(ValueError, match=error):
        parse_pair_judgments(raw, {"A"})


def test_classifier_unwraps_schema_metadata_on_envelope_and_pair():
    raw = {
        "title": "Judgments",
        "type": "object",
        "properties": {
            "required": ["pairs"],
            "attributes": {
                "pairs": [
                    {
                        "description": "Judgment",
                        "attributes": {
                            "$schema": "draft",
                            "properties": {"candidate_id": "A", "label": "DISTINCT"},
                        },
                    }
                ]
            },
        },
    }
    (pair,) = parse_pair_judgments(raw, {"A"})
    assert (pair.candidate_id, pair.label) == ("A", "DISTINCT")


@pytest.mark.parametrize(
    ("start", "end", "expected_start", "expected_end"),
    [
        ("2025", "2025", "2025-01-01", "2026-01-01"),
        ("2026-02", "2026-02", "2026-02-01", "2026-03-01"),
        ("2026-02-03", "2026-02-03", "2026-02-03", "2026-02-04"),
        ("2026-02-03", "2026-02-03T12:00", "2026-02-03", "2026-02-03T12:00"),
    ],
)
@pytest.mark.asyncio
async def test_manual_relation_completion_uses_half_open_calendar_bounds(
    start, end, expected_start, expected_end
):
    class Provider:
        async def classify_json(self, _messages, **_options):
            return {"valid_at": start, "invalid_at": end}

    zone = "Asia/Taipei"
    completed = await complete_manual_relation(
        Provider(),
        model="fake",
        from_name="甲",
        to_name="乙",
        statement="甲任职于乙",
        case_timezone=zone,
        fallback_valid_at_ts=0,
    )
    assert completed.valid_at_ts == parse_calendar_timestamp(expected_start, zone)
    assert completed.invalid_at_ts == parse_calendar_timestamp(expected_end, zone)
