"""Environment self-check for the VeriTrace backend.

Run from backend/:  venv/bin/python scripts/check_env.py
Loads settings through app.config (so it works in any git worktree) and verifies each
dependency independently, so one missing key does not hide the others.
Exit code 0 only if all pass.
"""

from __future__ import annotations

import asyncio
import os
import sys
from ipaddress import ip_address
from pathlib import Path
from tempfile import TemporaryFile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.config import env_files, get_settings, validate_shared_auth


def load_env() -> None:
    files = env_files()
    if not files:
        print(
            "[FAIL] no backend/.env found here or in the main worktree. Copy .env.example to .env."
        )
        sys.exit(1)
    settings = get_settings()
    try:
        loopback = ip_address(settings.api_host).is_loopback
    except ValueError:
        loopback = settings.api_host.lower() == "localhost"
    record("API_HOST", loopback, f"{settings.api_host} (must be loopback)")
    record(
        "AUTH_REGISTRATION",
        settings.auth_registration != "invite" or bool(settings.auth_invite_code),
        f"{settings.auth_registration} (invite mode requires AUTH_INVITE_CODE)",
    )
    if settings.auth_trusted_origin or settings.auth_trust_proxy_headers:
        try:
            validate_shared_auth(settings)
        except ValueError as exc:
            record("HTTPS authentication", False, str(exc))
        else:
            record("HTTPS authentication", True, "Shared authentication configured")
    for key, value in settings.model_dump(
        exclude={"auth_invite_code", "auth_unlimited_code"}
    ).items():
        text = str(value).lower() if isinstance(value, bool) else str(value)
        os.environ.setdefault(key.upper(), text)
    record(
        "config",
        True,
        f"namespace={settings.namespace} api_port={settings.api_port} "
        f"frontend_port={settings.frontend_port} "
        f"intake_prefetch_depth={settings.intake_prefetch_depth} "
        f"agent_max_active_turns_per_owner={settings.agent_max_active_turns_per_owner} "
        f"auth_trust_proxy_headers={settings.auth_trust_proxy_headers} "
        f"provider_concurrency_limit={settings.provider_concurrency_limit} "
        f"files={[str(f) for f in files]}",
    )


results: list[tuple[str, bool, str]] = []


def record(name: str, ok: bool, detail: str) -> None:
    results.append((name, ok, detail))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}: {detail}")


def check_python() -> None:
    ok = sys.version_info >= (3, 11)
    record("python", ok, sys.version.split()[0])


def check_data_directory(path: Path, *, private: bool = False) -> None:
    try:
        if private and (
            path.is_symlink() or (path.exists() and path.stat().st_mode & 0o077)
        ):
            raise PermissionError("expected a private directory without a symlink")
        # Test the nearest existing parent when startup still needs to create the directory.
        parent = path
        while not parent.exists() and not parent.is_symlink():
            parent = parent.parent
        with TemporaryFile(dir=parent):
            pass
        record("data directory", True, f"{path} (writable from {parent})")
    except OSError as exc:
        record("data directory", False, f"{path}: {exc}")


def check_graphiti_import() -> None:
    # Telemetry must be off before graphiti_core is imported (07-architecture).
    telemetry = os.environ.get("GRAPHITI_TELEMETRY_ENABLED", "true").lower()
    if telemetry not in ("false", "0", "no", "off"):
        record(
            "graphiti telemetry",
            False,
            f"GRAPHITI_TELEMETRY_ENABLED={telemetry}; must be false",
        )
    try:
        from importlib.metadata import version

        from app.graph.extractor import GraphExtractor  # noqa: F401

        v = version("graphiti-core")
        record("graphiti-core", v == "0.31.2", f"version {v} (pinned 0.31.2)")
    except Exception as exc:  # noqa: BLE001 - a diagnostic reports any failure
        record("graphiti-core", False, repr(exc))


async def check_neo4j() -> None:
    from neo4j import AsyncGraphDatabase

    uri = os.environ.get("NEO4J_URI", "")
    try:
        driver = AsyncGraphDatabase.driver(
            uri,
            auth=(
                os.environ.get("NEO4J_USER", ""),
                os.environ.get("NEO4J_PASSWORD", ""),
            ),
        )
        async with driver:
            records, _, _ = await driver.execute_query(
                "CALL dbms.components() YIELD name, versions, edition "
                "RETURN name, versions[0] AS version, edition"
            )
            row = records[0]
            version = row["version"]
            major = int(version.split(".")[0])
            ok = major >= 2025 or tuple(int(p) for p in version.split(".")[:2]) >= (
                5,
                26,
            )
            record("neo4j", ok, f"{row['name']} {version} {row['edition']} at {uri}")
    except Exception as exc:  # noqa: BLE001 - a diagnostic reports any failure
        record("neo4j", False, f"{uri}: {exc!r}")


async def check_llm(model_setting: str = "LLM_MODEL") -> None:
    from openai import AsyncOpenAI

    from app.providers import THINKING_PROFILES, thinking_extra_body

    name = "llm" if model_setting == "LLM_MODEL" else "llm small model"
    key = os.environ.get("LLM_API_KEY", "")
    if not key:
        record(name, False, "LLM_API_KEY is empty")
        return
    model = os.environ.get(model_setting, "")
    profile = os.environ.get("LLM_PROVIDER_PROFILE", "deepseek")
    level = "off"  # the self-check always runs at thinking level off
    if profile not in THINKING_PROFILES:
        record(name, False, f"unknown LLM_PROVIDER_PROFILE={profile!r}")
        return
    extra_body = thinking_extra_body(profile, level)
    try:
        client = AsyncOpenAI(api_key=key, base_url=os.environ.get("LLM_BASE_URL"))
        resp = await client.chat.completions.create(
            model=model,
            messages=[{"role": "user", "content": '只输出 JSON：{"ok": true}'}],
            response_format={"type": "json_object"},
            temperature=0,
            max_tokens=20,
            extra_body=extra_body,
        )
        text = (resp.choices[0].message.content or "").strip()
        details = resp.usage.completion_tokens_details if resp.usage else None
        reasoning = (details.reasoning_tokens or 0) if details else 0
        ok = bool(text) and reasoning == 0
        record(
            name,
            ok,
            f"{model} replied {text[:40]!r} (json_object, profile={profile}, "
            f"thinking={level}, reasoning_tokens={reasoning})",
        )
    except Exception as exc:  # noqa: BLE001 - a diagnostic reports any failure
        record(name, False, f"{model}: {exc!r}")


async def check_embedding() -> None:
    from openai import AsyncOpenAI

    key = os.environ.get("EMBEDDING_API_KEY", "")
    if not key:
        record("embedding", False, "EMBEDDING_API_KEY is empty")
        return
    model = os.environ.get("EMBEDDING_MODEL", "")
    expected = int(os.environ.get("EMBEDDING_DIM", "0") or 0)
    try:
        client = AsyncOpenAI(api_key=key, base_url=os.environ.get("EMBEDDING_BASE_URL"))
        # No `dimensions` argument on purpose: Graphiti's OpenAIEmbedder does not send one and
        # truncates to EMBEDDING_DIM, so the model's native dimension must equal EMBEDDING_DIM.
        resp = await client.embeddings.create(
            model=model, input=["北京大学", "Peking University", "苹果"]
        )
        vecs = [d.embedding for d in resp.data]
        dim = len(vecs[0])

        def cos(a: list[float], b: list[float]) -> float:
            dot = sum(x * y for x, y in zip(a, b))
            na = sum(x * x for x in a) ** 0.5
            nb = sum(y * y for y in b) ** 0.5
            return dot / (na * nb)

        same, other = cos(vecs[0], vecs[1]), cos(vecs[0], vecs[2])
        record(
            "embedding",
            dim == expected,
            f"{model} dim={dim} (expected {expected}); "
            f"cos(北京大学, Peking University)={same:.3f} vs cos(北京大学, 苹果)={other:.3f}",
        )
    except Exception as exc:  # noqa: BLE001 - a diagnostic reports any failure
        record("embedding", False, f"{model}: {exc!r}")


async def main() -> int:
    load_env()
    settings = get_settings()
    check_python()
    check_graphiti_import()
    auth_dir = settings.auth_db_path.parent
    check_data_directory(auth_dir.parent)
    if settings.auth_required:
        check_data_directory(auth_dir, private=True)
    await check_neo4j()
    await check_llm()
    if settings.llm_small_model != settings.llm_model:
        await check_llm("LLM_SMALL_MODEL")
    await check_embedding()
    failed = [name for name, ok, _ in results if not ok]
    print()
    print("ALL PASS" if not failed else f"FAILED: {', '.join(failed)}")
    return 0 if not failed else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
