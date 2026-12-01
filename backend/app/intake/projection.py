"""Read projections for durable F1 source and draft rows."""

import json
from typing import Any

from app.intake.drafts.vision import format_draft_text
from app.intake.files import compute_sha256_text
from app.v2_schemas import ImageDraft, SourceStage, SourceV2


def project_source(
    row: dict[str, Any], *, stage: SourceStage | None = None
) -> SourceV2:
    fields = {
        key: row[key] for key in SourceV2.model_fields if row.get(key) is not None
    }
    if (title := row.get("display_title")) is not None:
        fields["title"] = title
    if isinstance(warnings := fields.get("warnings"), str):
        fields["warnings"] = json.loads(warnings)
    fields.setdefault("reliability_tier", row.get("tier"))
    fields["stage"] = stage
    return SourceV2.model_validate(fields)


def project_draft(row: dict[str, Any]) -> ImageDraft:
    fields = {
        key: row[key] for key in ImageDraft.model_fields if row.get(key) is not None
    }
    fields["images"] = [
        {
            key: image[key]
            for key in (
                "image_id",
                "original_text",
                "description_zh",
                "detected_dates",
                "error",
            )
            if key in image
        }
        for image in row.get("images", [])
    ]
    fields["machine_text"] = format_draft_text(row.get("images", []))
    draft = ImageDraft.model_validate(fields)
    # Bind the token to the displayed review input without adding persisted state.
    draft.review_version = compute_sha256_text(
        draft.model_dump_json(include={"id", "status", "images", "reviewed_text"})
    )
    return draft
