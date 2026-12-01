"""Production ASGI entry point for VeriTrace 2.0."""

from typing import Any

from fastapi import FastAPI

from app.config import Settings, get_settings, validate_shared_auth
from app.v2_main import create_v2_app


def create_app(settings: Settings | None = None, **overrides: Any) -> FastAPI:
    return create_v2_app(settings, **overrides)


cfg = get_settings()
validate_shared_auth(cfg)
app = create_app(cfg)
