"""Seed a VeriTrace case from a scenario manifest via the HTTP API.

Usage (from backend/):
    venv/bin/python scripts/seed_case.py --case nvidia --through S6
    venv/bin/python scripts/seed_case.py --case rainy_manor
"""

from __future__ import annotations

import argparse
import asyncio
import json
import re
import sys
import time
from collections.abc import Callable
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.config import REPO_DIR, get_settings
from scripts.api_auth import authenticate_if_required

_EPOCH = datetime(1970, 1, 1, tzinfo=UTC)
_STORY_DAY = re.compile(r"第\s*([1-9][0-9]*)\s*天")


def iso_to_ms(iso_str: str) -> int:
    """Convert an ISO-8601 timestamp string to UTC epoch milliseconds."""
    dt = datetime.fromisoformat(iso_str)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    delta = dt.astimezone(UTC) - _EPOCH
    return (delta.days * 86400 + delta.seconds) * 1000 + delta.microseconds // 1000


def with_story_calendar(text: str, manifest: dict[str, Any]) -> str:
    """Add calendar dates to a fresh-case input while retaining the original text."""
    anchor = manifest.get("story_anchor")
    days = sorted({int(day) for day in _STORY_DAY.findall(text)})
    if not anchor or not days:
        return text

    anchor_date = date.fromisoformat(anchor)
    timezone = manifest.get("timezone") or "+08:00"
    dates = "、".join(
        f"第{day}天为{anchor_date + timedelta(days=day - 1)}" for day in days
    )
    return f"时间换算说明（{timezone}）\n{dates}。正文时刻均按所标日期的当地时间理解。\n\n{text}"


def resolve_scenario_dir(case_name: str) -> Path:
    """Find one named scenario, preferring its active fixture over archived inputs."""
    if not case_name or case_name in {".", ".."} or Path(case_name).name != case_name:
        raise ValueError(f"Expected a scenario folder name, got {case_name!r}")
    fixtures_dir = REPO_DIR / "fixtures"
    for root in (fixtures_dir, fixtures_dir / "archive", fixtures_dir / "corpus"):
        scenario_dir = root / case_name
        if (scenario_dir / "manifest.json").is_file():
            return scenario_dir
    raise FileNotFoundError(
        f"Scenario manifest not found in fixtures, archive, or corpus: {case_name}"
    )


def load_manifest(case_name: str) -> tuple[Path, dict[str, Any]]:
    """Load the selected scenario manifest and return its directory and contents."""
    scenario_dir = resolve_scenario_dir(case_name)
    manifest = json.loads((scenario_dir / "manifest.json").read_text(encoding="utf-8"))
    return scenario_dir, manifest


async def wait_for_draft(
    client: httpx.AsyncClient,
    draft_id: str,
    *,
    timeout_s: float = 120.0,
    poll_interval_s: float = 0.5,
) -> dict[str, Any]:
    """Poll ``GET /api/v1/image-drafts/{draft_id}`` until ``awaiting_review``."""
    started = time.monotonic()
    last_status = "unknown"
    while True:
        resp = await client.get(f"/api/v1/image-drafts/{draft_id}")
        resp.raise_for_status()
        draft: dict[str, Any] = resp.json()
        last_status = str(draft.get("status", "unknown"))
        if last_status == "awaiting_review":
            return draft
        if last_status == "failed":
            errors = [
                img.get("error")
                for img in draft.get("images", [])
                if isinstance(img, dict) and img.get("error")
            ]
            detail = (
                "; ".join(str(e) for e in errors) if errors else "transcription failed"
            )
            raise RuntimeError(f"Image draft {draft_id} failed: {detail}")
        if time.monotonic() - started >= timeout_s:
            raise TimeoutError(
                f"Timed out waiting for image draft {draft_id} after {timeout_s:.1f}s "
                f"(last status={last_status})"
            )
        await asyncio.sleep(poll_interval_s)


async def wait_for_source(
    client: httpx.AsyncClient,
    source_id: str,
    *,
    timeout_s: float = 300.0,
    poll_interval_s: float = 1.0,
    on_progress: Callable[[dict[str, Any]], None] | None = None,
) -> dict[str, Any]:
    """Poll ``GET /api/v1/sources/{source_id}`` until ``committed``."""
    started = time.monotonic()
    last_marker: tuple[Any, Any, Any] | None = None
    last_status = "unknown"
    while True:
        resp = await client.get(f"/api/v1/sources/{source_id}")
        resp.raise_for_status()
        source: dict[str, Any] = resp.json()
        last_status = str(source.get("status", "unknown"))
        marker = (
            last_status,
            source.get("current_chunk"),
            source.get("chunk_count"),
        )
        if on_progress is not None and marker != last_marker:
            on_progress(source)
        last_marker = marker

        if last_status == "committed":
            return source
        if last_status in {"failed", "partial"}:
            raise RuntimeError(
                f"Source {source_id} ended with status={last_status}: "
                f"{source.get('error') or 'no error detail'}"
            )
        if time.monotonic() - started >= timeout_s:
            raise TimeoutError(
                f"Timed out waiting for source {source_id} after {timeout_s:.1f}s "
                f"(last status={last_status})"
            )
        await asyncio.sleep(poll_interval_s)


def _format_reviewed_text(draft: dict[str, Any]) -> str:
    parts: list[str] = []
    for img in draft.get("images", []):
        if not isinstance(img, dict):
            continue
        orig = str(img.get("original_text") or "").strip()
        desc = str(img.get("description_zh") or "").strip()
        if orig and desc and desc not in orig:
            parts.append(f"{orig}\n[图像描述] {desc}")
        elif orig:
            parts.append(orig)
        elif desc:
            parts.append(desc)
    return "\n\n".join(parts).strip()


def _extract_existing_source_id(resp: httpx.Response) -> str | None:
    if resp.status_code != 409:
        return None
    try:
        payload = resp.json()
    except ValueError:
        return None
    if payload.get("code") == "duplicate_source":
        details = payload.get("details") or {}
        existing = details.get("existing_source_id")
        if isinstance(existing, str) and existing:
            return existing
    return None


async def submit_manifest_source(
    client: httpx.AsyncClient,
    case_id: str,
    scenario_dir: Path,
    src_entry: dict[str, Any],
    *,
    calendar_manifest: dict[str, Any] | None = None,
    skip_review: bool = False,
    timeout_s: float = 300.0,
    poll_interval_s: float = 1.0,
    on_progress: Callable[[dict[str, Any]], None] | None = None,
) -> dict[str, Any]:
    """Submit a single manifest source (document, note, or image draft) and wait for commit."""
    src_id = str(src_entry["id"])
    kind = str(src_entry["kind"])
    ref_ts = iso_to_ms(str(src_entry["reference_time"]))
    file_path = scenario_dir / str(src_entry["file"])
    if not file_path.is_file():
        raise FileNotFoundError(f"Source file not found for {src_id}: {file_path}")

    idempotency_key = f"seed:{case_id}:{src_id}"

    if kind == "image":
        raw_bytes = file_path.read_bytes()
        upload_resp = await client.post(
            f"/api/v1/cases/{case_id}/image-drafts",
            files=[("files", (file_path.name, raw_bytes, "image/png"))],
        )
        upload_resp.raise_for_status()
        draft_id = str(upload_resp.json()["draft_id"])

        draft = await wait_for_draft(
            client,
            draft_id,
            timeout_s=timeout_s,
            poll_interval_s=min(poll_interval_s, 0.5),
        )

        if not skip_review:
            reviewed_text = _format_reviewed_text(draft)
            put_resp = await client.put(
                f"/api/v1/image-drafts/{draft_id}",
                json={"reviewed_text": reviewed_text},
            )
            put_resp.raise_for_status()
            draft = put_resp.json()

        confirm_payload: dict[str, Any] = {
            "title": src_entry["title"],
            "source_type": src_entry["source_type"],
            "reference_time_ts": ref_ts,
            "reliability_tier": src_entry.get(
                "reliability_tier", src_entry.get("tier")
            ),
            "speaker": src_entry.get("speaker"),
            "synthetic": bool(src_entry.get("synthetic", False)),
            "skip_review": skip_review,
            "expected_review_version": draft.get("review_version"),
        }
        confirm_resp = await client.post(
            f"/api/v1/image-drafts/{draft_id}/confirm",
            headers={"Idempotency-Key": idempotency_key},
            json=confirm_payload,
        )
        confirm_resp.raise_for_status()
        source_id = str(confirm_resp.json()["source_id"])
    else:
        text = file_path.read_text(encoding="utf-8")
        if calendar_manifest is not None:
            text = with_story_calendar(text, calendar_manifest)
        source_payload: dict[str, Any] = {
            "kind": kind,
            "title": src_entry["title"],
            "source_type": src_entry["source_type"],
            "text": text,
            "reference_time_ts": ref_ts,
            "reliability_tier": src_entry.get(
                "reliability_tier", src_entry.get("tier")
            ),
            "speaker": src_entry.get("speaker"),
            "synthetic": bool(src_entry.get("synthetic", False)),
            "url": src_entry.get("url"),
        }
        create_resp = await client.post(
            f"/api/v1/cases/{case_id}/sources",
            headers={"Idempotency-Key": idempotency_key},
            json=source_payload,
        )
        existing_id = _extract_existing_source_id(create_resp)
        if existing_id is not None:
            source_id = existing_id
        else:
            create_resp.raise_for_status()
            source_id = str(create_resp.json()["source_id"])

    return await wait_for_source(
        client,
        source_id,
        timeout_s=timeout_s,
        poll_interval_s=poll_interval_s,
        on_progress=on_progress,
    )


def select_manifest_sources(
    manifest: dict[str, Any], through: str | None = None
) -> list[dict[str, Any]]:
    """Select sources from manifest up to ``through`` (or all non-``live_drop`` sources)."""
    sources: list[dict[str, Any]] = list(manifest.get("sources", []))
    if through is None:
        return [s for s in sources if not s.get("live_drop", False)]

    selected: list[dict[str, Any]] = []
    found = False
    for entry in sources:
        selected.append(entry)
        if entry.get("id") == through:
            found = True
            break
    if not found:
        available = [str(s.get("id")) for s in sources]
        raise ValueError(
            f"Source {through!r} not found in manifest (available: {available})"
        )
    return selected


def build_create_case_payload(
    manifest: dict[str, Any],
    *,
    name: str | None = None,
    brief: str | None = None,
) -> dict[str, Any]:
    """Build the public create payload for a new calendar-time case."""
    payload = {"name": name or manifest["name"], "brief": brief or ""}
    tz = manifest.get("timezone")
    if tz is not None:
        payload["timezone"] = tz
    return payload


async def run_seed(args: argparse.Namespace) -> int:
    scenario_dir, manifest = load_manifest(args.case)
    selected_sources = select_manifest_sources(manifest, through=args.through)

    async with httpx.AsyncClient(
        base_url=args.api_url.rstrip("/"),
        timeout=httpx.Timeout(60.0, connect=10.0),
    ) as client:
        await authenticate_if_required(client)
        if args.case_id:
            case_resp = await client.get(f"/api/v1/cases/{args.case_id}")
            case_resp.raise_for_status()
            case_info = case_resp.json()
            case_id = str(case_info["id"])
            calendar_manifest = manifest
            if args.brief is not None:
                brief_resp = await client.put(
                    f"/api/v1/cases/{case_id}/brief",
                    json={
                        "text": with_story_calendar(args.brief, calendar_manifest)
                        if calendar_manifest is not None
                        else args.brief,
                    },
                )
                brief_resp.raise_for_status()
        else:
            calendar_manifest = manifest
            payload = build_create_case_payload(
                manifest,
                name=args.name,
                brief=with_story_calendar(args.brief or "", manifest),
            )
            create_resp = await client.post("/api/v1/cases", json=payload)
            create_resp.raise_for_status()
            case_id = str(create_resp.json()["id"])

        print(f"case_id={case_id} sources={len(selected_sources)}")
        for entry in selected_sources:
            manifest_id = str(entry["id"])
            t0 = time.monotonic()
            source = await submit_manifest_source(
                client,
                case_id,
                scenario_dir,
                entry,
                calendar_manifest=calendar_manifest,
                skip_review=args.skip_review,
                timeout_s=args.timeout,
                poll_interval_s=args.poll_interval,
            )
            elapsed = time.monotonic() - t0
            print(
                f"  [{manifest_id}] source_id={source['id']} "
                f"status={source['status']} elapsed={elapsed:.2f}s"
            )
    return 0


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    settings = get_settings()
    default_url = f"http://{settings.api_host}:{settings.api_port}"
    parser = argparse.ArgumentParser(
        description="Seed a VeriTrace case from a fixture scenario manifest."
    )
    parser.add_argument(
        "--case",
        required=True,
        help="Scenario folder name under fixtures/, fixtures/archive/, or fixtures/corpus/.",
    )
    parser.add_argument(
        "--through",
        default=None,
        help="Seed sources up to and including this manifest source ID (default: all non-live_drop).",
    )
    parser.add_argument(
        "--api-url",
        default=default_url,
        help=f"Backend API base URL (default: {default_url}).",
    )
    parser.add_argument(
        "--case-id",
        default=None,
        help="Reuse an existing case ID instead of creating a new case.",
    )
    parser.add_argument(
        "--name",
        default=None,
        help="Optional override for the created case name.",
    )
    parser.add_argument(
        "--brief",
        default=None,
        help="Optional initial case brief text.",
    )
    parser.add_argument(
        "--skip-review",
        action="store_true",
        default=False,
        help="Skip PUT /image-drafts/{id} and confirm image drafts with skip_review=True.",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=300.0,
        help="Timeout in seconds per source (default: 300).",
    )
    parser.add_argument(
        "--poll-interval",
        type=float,
        default=1.0,
        help="Polling interval in seconds (default: 1.0).",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        return asyncio.run(run_seed(args))
    except Exception as exc:  # noqa: BLE001 - CLI entrypoint reports clean error
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
