"""Application error types and HTTP error payload helpers."""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from typing import Any, Literal

ErrorCode = Literal[
    "unauthorized",
    "not_found",
    "duplicate_source",
    "stale_version",
    "invalid_state",
    "internal_error",
    "not_undoable",
    "fixture_read_only",
    "snapshot_busy",
]

StaleVersionReason = Literal[
    "graph_version_changed",
    "stale_graph_version",
    "stale_layout_version",
    "brief_version_changed",
    "relation_version_changed",
    "chunk_attempt_superseded",
    "chunk_publish_plan_changed",
    "conflict_participants_changed",
    "publication_identity_exists",
    "publication_targets_changed",
    "review_participants_changed",
    "review_version_changed",
    "review_trigger_changed",
    "conflict_topology_changed",
    "timeline_proposal_changed",
    "snapshot_changed_during_read",
    "snapshot_version_unavailable",
    "deletion_version_changed",
    "target_revision_changed",
]


class AppError(Exception):
    """Domain/API error serialized as ``{"code": ..., "message": ..., "details": ...}``."""

    def __init__(
        self,
        status_code: int,
        code: ErrorCode,
        message: str,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code: ErrorCode = code
        self.message = message
        self.details = details

    def to_payload(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "code": self.code,
            "message": self.message,
        }
        if self.details is not None:
            payload["details"] = self.details
        return payload

    @classmethod
    def validation_failed(cls, errors: Iterable[Mapping[str, Any]]) -> AppError:
        return cls(
            422,
            "invalid_state",
            "Request validation failed",
            {
                "errors": [
                    {"loc": list(error["loc"]), "type": error["type"]}
                    for error in errors
                ]
            },
        )


def not_found(
    message: str = "Resource not found",
    details: dict[str, Any] | None = None,
) -> AppError:
    return AppError(404, "not_found", message, details)


def duplicate_source(
    existing_source_id: str,
    message: str = "Source with identical content already exists",
) -> AppError:
    return AppError(
        409,
        "duplicate_source",
        message,
        details={"existing_source_id": existing_source_id},
    )


def stale_version(
    message: str = "Version conflict; please refresh and retry",
    *,
    reason: StaleVersionReason,
    version: int | None = None,
    layout_version: int | None = None,
    brief_version: int | None = None,
) -> AppError:
    details: dict[str, Any] = {"reason": reason}
    for key, revision in (
        ("version", version),
        ("layout_version", layout_version),
        ("brief_version", brief_version),
    ):
        if revision is not None:
            details[key] = revision
    return AppError(409, "stale_version", message, details)


def invalid_state(
    message: str = "Operation is not valid in the current state",
    details: dict[str, Any] | None = None,
) -> AppError:
    return AppError(409, "invalid_state", message, details)


def not_undoable(
    message: str = "Decision cannot be undone",
    details: dict[str, Any] | None = None,
) -> AppError:
    return AppError(409, "not_undoable", message, details)


def fixture_read_only(
    message: str = "Mutations are disabled in fixture mode",
) -> AppError:
    return AppError(501, "fixture_read_only", message)


def _snapshot_busy() -> AppError:
    return AppError(503, "snapshot_busy", "Snapshot is updating, please retry")
