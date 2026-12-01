"""Published verification and timeline projections for Rule 1A and F4."""

import pytest

from app.review.models import IndependentExcerpt
from app.review.projection import independent_chains
from app.snapshot.v2_builder import build_v2_snapshot
from tests.test_v2_snapshot import evidence, graph, relation, review, source


@pytest.mark.parametrize(
    ("opponents", "creation_origin", "legacy_material", "verification"),
    [
        (["refuted", "refuted"], "auto", None, "verified"),
        (["refuted", "hypothesis"], "auto", None, "verified"),
        (["hypothesis", "hypothesis"], "auto", None, "verified"),
        (["refuted", "auto-refuted"], "auto", None, "unverified"),
        (["refuted", "retained"], "auto", None, "unverified"),
        (["refuted", "hypothesis"], "manual", None, "unverified"),
        (["refuted", "hypothesis"], None, False, "verified"),
        (["refuted", "hypothesis"], None, None, "unverified"),
    ],
)
def test_open_conflict_blocks_only_when_an_opposing_member_is_material(
    opponents, creation_origin, legacy_material, verification
):
    ids = [f"opponent-{index}" for index in range(len(opponents))]
    relations = [relation("fact")]
    for identity, state in zip(ids, opponents, strict=True):
        relations.append(
            relation(
                identity,
                origin="extracted" if state == "auto-refuted" else "manual",
                analyst_record={
                    "id": f"record-{identity}",
                    "modality": "stated",
                    "statement": "调查员记录",
                },
                verification_origin="auto" if state == "auto-refuted" else "manual",
                verification_state="refuted" if "refuted" in state else "unverified",
                evidence_deleted=state == "retained",
            )
        )
    snapshot = build_v2_snapshot(
        graph(
            relations=relations,
            evidences=[evidence("t1", "fact")],
            reviews=[
                review(
                    "open",
                    "conflict",
                    creation_origin=creation_origin,
                    material=legacy_material,
                    conflict_relation_ids=["fact", *ids],
                )
            ],
        )
    )
    fact = next(row for row in snapshot.relations if row.id == "fact")
    assert fact.verification_state == verification
    assert all(row.has_open_conflict for row in snapshot.relations)
    assert snapshot.reviews[0].status == "open"


@pytest.mark.parametrize(
    "has_excerpt", [False, True], ids=["lineage-only", "excerpt-attached"]
)
def test_lineage_does_not_count_as_evidence_and_retained_record_is_never_a_hypothesis(
    has_excerpt,
):
    [projected] = build_v2_snapshot(
        graph(
            relations=[
                relation(
                    "retained",
                    origin="manual",
                    evidence_deleted=True,
                    analyst_record={
                        "id": "retained-record",
                        "modality": "stated",
                        "statement": "调查员记录",
                    },
                    verification_origin="manual",
                    verification_state="unverified",
                    derived_from=[{"kind": "source", "id": "source"}],
                )
            ],
            evidences=[evidence("excerpt", "retained")] if has_excerpt else [],
        )
    ).relations
    assert projected.derived_from[0].id == "source"
    assert (
        projected.independent_origin_count
        == projected.evidence_count
        == int(has_excerpt)
    )
    assert projected.verification_state == "unverified"
    assert not projected.is_unsourced_hypothesis


def test_display_excerpts_can_deduplicate_a_transitive_provenance_chain():
    snapshot = build_v2_snapshot(
        graph(
            relations=[relation("fact")],
            sources=[source("document", 1), source("reprint", 2)],
            evidences=[
                evidence("best", "fact", source_id="document", origin_key="interview"),
                evidence(
                    "bridge",
                    "fact",
                    source_id="document",
                    origin_key="wire",
                    located="none",
                    eligible_for_rule_1a=False,
                ),
                evidence(
                    "reprinted",
                    "fact",
                    source_id="reprint",
                    origin_key="wire",
                    source_tier=2,
                ),
            ],
        )
    )
    [fact] = snapshot.relations
    assert fact.independent_origin_count == 2
    representatives = independent_chains(
        IndependentExcerpt(
            id=excerpt.id,
            source_id=excerpt.source_id,
            origin_key=excerpt.origin_key,
            source_tier=excerpt.reliability_tier,
            modality=fact.modality,
        )
        for excerpt in fact.evidences
    )
    assert representatives == {"best": 1}
