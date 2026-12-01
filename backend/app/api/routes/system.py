"""Health, provider settings, and template discovery [08]."""

from __future__ import annotations

import os
import re
import subprocess
from urllib.parse import urlparse

from fastapi import APIRouter, Request

from app import __version__
from app.api.access import auth_enabled
from app.api.routes import (
    case_router,
)
from app.config import REPO_DIR
from app.providers import supported_thinking_levels
from app.templates import list_templates
from app.v2_schemas import (
    HealthResponse,
    ProviderLLMInfo,
    TemplateConfig,
)

public_router = APIRouter()
router = case_router()
_BUILD_PATTERN = re.compile(r"[0-9a-f]{4,64}")


def _build_revision() -> str:
    injected = os.getenv("VERITRACE_BUILD", "")
    if _BUILD_PATTERN.fullmatch(injected):
        return injected
    if not (REPO_DIR / ".git").exists():
        return "unknown"
    try:
        revision = subprocess.check_output(
            ["git", "rev-parse", "--short", "HEAD"],
            cwd=REPO_DIR,
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=2,
        ).strip()
    except (OSError, subprocess.SubprocessError):
        return "unknown"
    return revision if _BUILD_PATTERN.fullmatch(revision) else "unknown"


_BUILD_REVISION = _build_revision()


@public_router.get("/health")
async def health(request: Request) -> HealthResponse:
    cfg = request.app.state.settings
    return HealthResponse(
        status="ok",
        app_mode=cfg.app_mode,
        auth_required=auth_enabled(cfg),
        version=__version__,
        build=_BUILD_REVISION,
    )


@router.get("/providers/llm")
async def provider_llm(request: Request) -> ProviderLLMInfo:
    cfg = request.app.state.settings
    hosts = dict.fromkeys(
        host
        for url in (cfg.llm_base_url, cfg.embedding_base_url)
        if url and (host := urlparse(str(url)).hostname)
    )
    return ProviderLLMInfo(
        model=cfg.llm_model,
        embedding_model=cfg.embedding_model or None,
        thinking_levels=supported_thinking_levels(cfg.llm_provider_profile),
        recipient_hosts=list(hosts),
    )


@router.get("/templates")
async def templates() -> list[TemplateConfig]:
    return list_templates()
