"""Drop a single source from a scenario manifest into an existing VeriTrace case.

Usage (from backend/):
    venv/bin/python scripts/drop_source.py --case nvidia --source S9
"""

from __future__ import annotations

import argparse
import asyncio
import sys
import time
from pathlib import Path
from typing import Any
from urllib.parse import quote

import httpx

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.config import get_settings
from scripts.api_auth import authenticate_if_required
from scripts.seed_case import load_manifest, submit_manifest_source

A6_TARGET_SECONDS = 180.0


def find_manifest_source(manifest: dict[str, Any], source_id: str) -> dict[str, Any]:
    """Find a source entry in ``manifest`` by its manifest ``id``."""
    for entry in manifest.get("sources", []):
        if entry.get("id") == source_id:
            return dict(entry)
    available = [str(s.get("id")) for s in manifest.get("sources", [])]
    raise ValueError(
        f"Source {source_id!r} not found in manifest (available: {available})"
    )


async def resolve_case_id(
    client: httpx.AsyncClient,
    manifest: dict[str, Any],
    explicit_case_id: str | None = None,
) -> str:
    """Validate an explicit case or find the unique writable case with the manifest name."""
    if explicit_case_id is not None:
        response = await client.get(f"/api/v1/cases/{quote(explicit_case_id, safe='')}")
        response.raise_for_status()
        case = response.json()
        if case.get("read_only") is not False or case.get("deletion_pending"):
            raise RuntimeError(f"Case {explicit_case_id!r} is not writable")
        return explicit_case_id

    resp = await client.get("/api/v1/cases")
    resp.raise_for_status()
    cases: list[dict[str, Any]] = resp.json()

    target_name = str(manifest.get("name", ""))
    name_matches = [
        c
        for c in cases
        if c.get("read_only") is False
        and not c.get("deletion_pending")
        and c.get("name") == target_name
    ]
    if len(name_matches) == 1:
        return str(name_matches[0]["id"])
    if len(name_matches) > 1:
        ids = [str(c.get("id")) for c in name_matches]
        raise RuntimeError(
            f"Ambiguous writable cases matching name {target_name!r}: {ids}; pass --case-id"
        )

    raise RuntimeError(
        f"No writable case matching name {target_name!r}; pass --case-id"
    )


async def drop_manifest_source(
    client: httpx.AsyncClient,
    case_name: str,
    manifest_source_id: str,
    *,
    case_id: str | None = None,
    skip_review: bool = False,
    timeout_s: float = 300.0,
    poll_interval_s: float = 1.0,
) -> dict[str, Any]:
    """Drop one manifest source into a resolved case and record stage transitions."""
    scenario_dir, manifest = load_manifest(case_name)
    src_entry = find_manifest_source(manifest, manifest_source_id)
    resolved_case_id = await resolve_case_id(client, manifest, case_id)
    stages: list[dict[str, Any]] = []
    started = time.monotonic()

    def _on_progress(source: dict[str, Any]) -> None:
        status = str(source.get("status", "unknown"))
        elapsed = round(time.monotonic() - started, 3)
        if not stages or stages[-1]["status"] != status:
            stages.append(
                {
                    "status": status,
                    "current_chunk": source.get("current_chunk"),
                    "chunk_count": source.get("chunk_count"),
                    "elapsed_s": elapsed,
                }
            )

    committed = await submit_manifest_source(
        client,
        resolved_case_id,
        scenario_dir,
        src_entry,
        calendar_manifest=manifest,
        skip_review=skip_review,
        timeout_s=timeout_s,
        poll_interval_s=poll_interval_s,
        on_progress=_on_progress,
    )
    total_elapsed = round(time.monotonic() - started, 3)
    return {
        "case_id": resolved_case_id,
        "manifest_source_id": manifest_source_id,
        "source_id": committed["id"],
        "status": committed["status"],
        "stages": stages,
        "elapsed_s": total_elapsed,
        "within_a6_target": total_elapsed <= A6_TARGET_SECONDS,
    }


async def run_drop(args: argparse.Namespace) -> int:
    async with httpx.AsyncClient(
        base_url=args.api_url.rstrip("/"),
        timeout=httpx.Timeout(60.0, connect=10.0),
    ) as client:
        await authenticate_if_required(client)
        summary = await drop_manifest_source(
            client,
            args.case,
            args.source,
            case_id=args.case_id,
            skip_review=args.skip_review,
            timeout_s=args.timeout,
            poll_interval_s=args.poll_interval,
        )

    stage_names = " -> ".join(s["status"] for s in summary["stages"])
    a6_note = (
        f"PASS (<= {A6_TARGET_SECONDS:.0f}s A6 target)"
        if summary["within_a6_target"]
        else f"EXCEEDED (> {A6_TARGET_SECONDS:.0f}s A6 target)"
    )
    print(f"case_id={summary['case_id']}")
    print(
        f"manifest_source={summary['manifest_source_id']} "
        f"source_id={summary['source_id']} status={summary['status']}"
    )
    print(f"stages={stage_names}")
    print(f"elapsed={summary['elapsed_s']:.2f}s [{a6_note}]")
    return 0


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    settings = get_settings()
    default_url = f"http://{settings.api_host}:{settings.api_port}"
    parser = argparse.ArgumentParser(
        description="Drop a single manifest source into an existing VeriTrace case."
    )
    parser.add_argument(
        "--case",
        required=True,
        choices=["nvidia", "rainy_manor"],
        help="Scenario fixture name under fixtures/.",
    )
    parser.add_argument(
        "--source",
        required=True,
        help="Manifest source ID to drop (e.g. S9).",
    )
    parser.add_argument(
        "--case-id",
        default=None,
        help="Writable case ID (defaults to the unique writable case with the manifest name).",
    )
    parser.add_argument(
        "--api-url",
        default=default_url,
        help=f"Backend API base URL (default: {default_url}).",
    )
    parser.add_argument(
        "--skip-review",
        action="store_true",
        default=False,
        help="Confirm image drafts with skip_review=True.",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=300.0,
        help="Timeout in seconds (default: 300).",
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
        return asyncio.run(run_drop(args))
    except Exception as exc:  # noqa: BLE001 - CLI entrypoint reports clean error
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
