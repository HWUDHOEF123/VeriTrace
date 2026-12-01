"""Export a live VeriTrace case via /api/v1 into a self-contained V2FixtureRepository directory [M3][08].

Usage (from backend/):
    venv/bin/python scripts/export_fixture.py --case-id <case_id> --out-dir ../fixtures/exported_case
    venv/bin/python scripts/export_fixture.py --base-url http://127.0.0.1:8000 --case-id <case_id> --out-dir /tmp/my_fixture --redact-notes --strip-urls
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import sys
import tempfile
from collections.abc import Sequence
from pathlib import Path
from typing import Any

import httpx

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.api.v2_fixture import validate_v2_bundle
from app.config import get_settings
from app.intake.files import detect_image_mime
from scripts.api_auth import authenticate_if_required

DEFAULT_EVIDENCE_BATCH_SIZE = 50
MAX_EVIDENCE_BATCH_SIZE = 50
_URL_RE = re.compile(r"https?://[^\s\)\]>\"']+")
_IMAGE_MIME_TO_EXT: dict[str, str] = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/webp": ".webp",
    "image/gif": ".gif",
}


def ext_for_image_content_type(content_type: str | None) -> str:
    """Return a file extension for an image HTTP ``Content-Type`` header (default ``.png``)."""
    if not content_type:
        return ".png"
    mime = content_type.split(";", 1)[0].strip().lower()
    return _IMAGE_MIME_TO_EXT.get(mime, ".png")


def _atomic_write_bytes(target_path: Path, data: bytes) -> None:
    target_path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{target_path.name}.",
        suffix=".tmp",
        dir=str(target_path.parent),
    )
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, target_path)
    except BaseException:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)
        raise


def _atomic_write_json(target_path: Path, payload: Any) -> None:
    text = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    _atomic_write_bytes(target_path, text.encode("utf-8"))


def _compile_patterns(patterns: Sequence[str]) -> list[re.Pattern[str]]:
    compiled: list[re.Pattern[str]] = []
    for pat in patterns:
        if not pat:
            continue
        try:
            compiled.append(re.compile(pat))
        except re.error:
            compiled.append(re.compile(re.escape(pat)))
    return compiled


def _apply_string_filters(
    value: Any,
    *,
    compiled_patterns: Sequence[re.Pattern[str]],
    strip_urls: bool,
) -> Any:
    if not isinstance(value, str):
        return value
    out = value
    if strip_urls:
        out = _URL_RE.sub("[URL_STRIPPED]", out)
    for pat in compiled_patterns:
        out = pat.sub("[REDACTED]", out)
    return out


def _redact_nested_values(
    value: Any,
    *,
    compiled_patterns: Sequence[re.Pattern[str]],
    strip_urls: bool,
) -> Any:
    if isinstance(value, str):
        return _apply_string_filters(
            value, compiled_patterns=compiled_patterns, strip_urls=strip_urls
        )
    if isinstance(value, list):
        return [
            _redact_nested_values(
                item, compiled_patterns=compiled_patterns, strip_urls=strip_urls
            )
            for item in value
        ]
    if isinstance(value, dict):
        return {
            k: _redact_nested_values(
                v, compiled_patterns=compiled_patterns, strip_urls=strip_urls
            )
            for k, v in value.items()
        }
    return value


async def export_case_to_dir(
    client: httpx.AsyncClient,
    case_id: str,
    out_dir: Path,
    *,
    batch_size: int = DEFAULT_EVIDENCE_BATCH_SIZE,
    redact_notes: bool = False,
    redact_patterns: Sequence[str] = (),
    strip_urls: bool = False,
) -> dict[str, Any]:
    from urllib.parse import quote

    if not 1 <= batch_size <= MAX_EVIDENCE_BATCH_SIZE:
        raise ValueError(f"batch_size must be between 1 and {MAX_EVIDENCE_BATCH_SIZE}")
    if out_dir.is_symlink() or (
        out_dir.exists() and (not out_dir.is_dir() or any(out_dir.iterdir()))
    ):
        raise ValueError(f"Output directory must be absent or empty: {out_dir}")

    case = f"/api/v1/cases/{quote(case_id, safe='')}"
    initial = await client.get(f"{case}/snapshot")
    initial.raise_for_status()
    snapshot = initial.json()
    if snapshot.get("schema_version") != "2.1":
        raise ValueError('Export requires snapshot schema_version "2.1"')
    version = snapshot["version"]

    async def read(path, **kwargs):
        response = await client.get(f"{case}/{path}", **kwargs)
        response.raise_for_status()
        return response.json()

    async def evidence_for(relation_id):
        result = await read(
            f"relations/{quote(relation_id, safe='')}/evidence",
            params={"snapshot_version": version},
        )
        return relation_id, result

    brief, decisions = await asyncio.gather(read("brief"), read("decisions"))
    ids = [relation["id"] for relation in snapshot["relations"]]
    evidence = {}
    for start in range(0, len(ids), batch_size):
        evidence.update(
            await asyncio.gather(
                *(
                    evidence_for(relation_id)
                    for relation_id in ids[start : start + batch_size]
                )
            )
        )

    note_ids = {
        source["id"] for source in snapshot["sources"] if source["kind"] == "note"
    }
    if redact_notes:
        for relation in snapshot["relations"]:
            if relation.get("analyst_record") is not None:
                relation["analyst_record"]["note"] = None
        brief["text"] = "[REDACTED NOTE]" if brief["text"] else ""
        for source in snapshot["sources"]:
            if source["id"] in note_ids:
                source["title"] = "[REDACTED NOTE]"
                for field in ("speaker", "notes", "url", "tier_reason"):
                    source.pop(field, None)
        for relation in snapshot["relations"]:
            details = evidence[relation["id"]]["evidences"]
            summaries = relation["evidences"]
            rows = details + summaries
            if any(row["source_id"] in note_ids for row in rows):
                # The snapshot puts the projected observation first.
                primary = next(iter(summaries), {})
                matches = [row for row in details if row["id"] == primary.get("id")]
                from_non_note = (
                    len(matches) == 1
                    and primary["source_id"] not in note_ids
                    and matches[0]["source_id"] == primary["source_id"]
                    and (
                        relation["statement"],
                        relation["asserted_by"],
                        relation["tags"],
                    )
                    == (
                        matches[0]["statement"],
                        matches[0]["asserted_by"],
                        matches[0]["auto_tags"],
                    )
                )
                if not from_non_note:
                    relation.update(
                        statement="[REDACTED NOTE]", tags=[], asserted_by=None
                    )
            for row in rows:
                if row["source_id"] in note_ids:
                    row.update(excerpt="[REDACTED]", title="[REDACTED NOTE]")
                    if "statement" in row:
                        row.update(
                            statement="[REDACTED NOTE]", asserted_by=None, auto_tags=[]
                        )
        for entity in snapshot["entities"]:
            entity["manual_notes"] = None
            if entity["manual_metadata"] is not None:
                entity["manual_metadata"]["notes"] = None
        for review in snapshot["reviews"]:
            review["resolution_note"] = None
        # Audit payloads can contain copies of user-authored notes and briefs.
        decisions = []

    if strip_urls:
        for source in snapshot["sources"]:
            source.pop("url", None)
    compiled = _compile_patterns(redact_patterns)
    text_fields = {
        "name",
        "display_name",
        "aliases",
        "known_aliases",
        "summary",
        "manual_notes",
        "notes",
        "statement",
        "asserted_by",
        "tags",
        "auto_tags",
        "title",
        "excerpt",
        "speaker",
        "reason",
        "resolution_note",
        "text",
        "url",
        "tier_reason",
        "note",
        "before",
        "after",
        "inputs",
    }

    def redact_content(value):
        if isinstance(value, dict):
            return {
                key: _redact_nested_values(
                    item, compiled_patterns=compiled, strip_urls=strip_urls
                )
                if key in text_fields
                else redact_content(item)
                for key, item in value.items()
            }
        if isinstance(value, list):
            return [redact_content(item) for item in value]
        return value

    if compiled or strip_urls:
        snapshot, evidence, brief, decisions = (
            redact_content(value) for value in (snapshot, evidence, brief, decisions)
        )
    _, responses = validate_v2_bundle(snapshot, evidence)
    evidence = {
        relation_id: response.model_dump(mode="json")
        for relation_id, response in responses.items()
    }

    image_ids = {
        image_id
        for source in snapshot["sources"]
        for image_id in source.get("image_ids", [])
    }
    image_ids.update(
        item["image_id"]
        for response in evidence.values()
        for item in response["evidences"]
        if "image_id" in item
    )
    images = {}
    for image_id in sorted(image_ids):
        if Path(image_id).name != image_id or image_id in {"", ".", ".."}:
            raise ValueError("Invalid image ID in snapshot")
        response = await client.get(f"{case}/images/{quote(image_id, safe='')}")
        response.raise_for_status()
        mime = detect_image_mime(response.content)
        if mime is None:
            raise ValueError(f"Unexpected image bytes for {image_id}")
        images[f"{image_id}{ext_for_image_content_type(mime)}"] = response.content

    # Compare graph and layout pins before publishing any files.
    verified = await client.get(f"{case}/snapshot")
    verified.raise_for_status()
    if (verified.json()["version"], verified.headers.get("etag")) != (
        version,
        initial.headers.get("etag"),
    ):
        raise RuntimeError("Snapshot changed during export")

    out_dir.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(
        prefix=f".{out_dir.name}.", dir=out_dir.parent
    ) as temp_dir:
        staging = Path(temp_dir)
        for name, data in images.items():
            _atomic_write_bytes(staging / "images" / name, data)
        for name, data in (
            ("brief", brief),
            ("decisions", decisions),
            ("evidence", evidence),
            ("snapshot", snapshot),
        ):
            _atomic_write_json(staging / f"{name}.json", data)
        staging.replace(out_dir)

    return {
        "case_id": case_id,
        "version": version,
        "etag": initial.headers.get("etag"),
        "entity_count": len(snapshot["entities"]),
        "relation_count": len(ids),
        "evidence_count": sum(len(row["evidences"]) for row in evidence.values()),
        "image_count": len(images),
        "out_dir": str(out_dir),
    }


async def run_cli(args: argparse.Namespace) -> int:
    base_url = str(args.base_url).rstrip("/")
    out_dir = Path(args.out_dir)
    async with httpx.AsyncClient(
        base_url=base_url,
        timeout=httpx.Timeout(60.0, connect=10.0),
    ) as client:
        await authenticate_if_required(client)
        summary = await export_case_to_dir(
            client,
            args.case_id,
            out_dir,
            batch_size=args.batch_size,
            redact_notes=args.redact_notes,
            redact_patterns=args.redact_patterns,
            strip_urls=args.strip_urls,
        )
    print(
        f"Exported case={summary['case_id']} version={summary['version']} "
        f"entities={summary['entity_count']} relations={summary['relation_count']} "
        f"evidence={summary['evidence_count']} images={summary['image_count']} -> {summary['out_dir']}"
    )
    return 0


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    settings = get_settings()
    default_url = f"http://{settings.api_host}:{settings.api_port}"
    parser = argparse.ArgumentParser(
        description="Export a live VeriTrace case via /api/v1 into a self-contained V2FixtureRepository directory."
    )
    parser.add_argument(
        "--base-url",
        default=default_url,
        help=f"Backend API base URL (default: {default_url}).",
    )
    parser.add_argument(
        "--case-id",
        required=True,
        help="Live case ID to export.",
    )
    parser.add_argument(
        "--out-dir",
        required=True,
        help="Absent or empty target directory for snapshot.json, evidence.json, brief.json, decisions.json, and images/.",
    )
    parser.add_argument(
        "--batch-size",
        type=int,
        default=DEFAULT_EVIDENCE_BATCH_SIZE,
        help=f"Evidence batch size (1-{MAX_EVIDENCE_BATCH_SIZE}, default: {DEFAULT_EVIDENCE_BATCH_SIZE}).",
    )
    parser.add_argument(
        "--redact-notes",
        action="store_true",
        default=False,
        help="Redact analyst notes and relation statements, tags, and attribution derived from them.",
    )
    parser.add_argument(
        "--redact-patterns",
        nargs="*",
        default=[],
        help="Optional regex/literal patterns to replace with [REDACTED] across exported text.",
    )
    parser.add_argument(
        "--strip-urls",
        action="store_true",
        default=False,
        help="Strip source URLs and inline HTTP/HTTPS URLs from exported text.",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        return asyncio.run(run_cli(args))
    except Exception as exc:  # noqa: BLE001
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
