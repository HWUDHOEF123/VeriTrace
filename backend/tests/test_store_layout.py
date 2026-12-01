"""Layout and public surface checks for the graph store package [07]."""

from pathlib import Path

from app.store import V2Neo4jStore

STORE_ROOT = Path(__file__).resolve().parents[1] / "app" / "store"

# Captured from V2Neo4jStore before the split (0502af2).
PUBLIC_MEMBERS = {
    "case_transaction",
    "check_version",
    "claim_chunk",
    "close",
    "create_manual_conflict",
    "create_manual_entity",
    "create_manual_relation",
    "delete_objects",
    "delete_source",
    "driver",
    "ensure_v2_schema",
    "find_merge_member",
    "from_settings",
    "get_active_root_map",
    "get_case_versions",
    "list_decisions",
    "load_nodes",
    "merge_entities",
    "patch_entity_overlay",
    "patch_relation",
    "patch_relation_times",
    "patch_source_title",
    "preview_object_deletion",
    "preview_source_deletion",
    "publish_chunk_plan",
    "publish_relation_conflicts",
    "read_case_graph_raw",
    "read_committed_chunks",
    "read_conflict_check_relation",
    "read_filtered_graph_decisions",
    "read_publication_entities",
    "read_publication_projection_context",
    "read_relation_autocomplete_context",
    "read_relation_evidence_raw",
    "read_relations_evidence_batch_raw",
    "read_review_keys",
    "recall_candidate_relations",
    "resolve_review",
    "save_chunk_replay_audit",
    "set_agent_source_deleted_hook",
    "split_entity_member",
    "split_merge_member",
    "undo_decision",
    "update_visibility",
}


def test_store_public_members_match_baseline():
    assert {
        name for name in dir(V2Neo4jStore) if not name.startswith("_")
    } == PUBLIC_MEMBERS


def test_store_modules_stay_within_line_budget():
    for path in sorted(STORE_ROOT.rglob("*.py")):
        assert len(path.read_text().splitlines()) <= 600, path.name


def test_store_modules_do_not_use_graphiti():
    for path in sorted(STORE_ROOT.rglob("*.py")):
        assert "graphiti_core" not in path.read_text(), path.name
