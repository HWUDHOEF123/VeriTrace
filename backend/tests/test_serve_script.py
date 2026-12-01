import json
import re
import subprocess
import sys
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient

from app import __version__
from app.api.routes import system
from app.config import REPO_DIR, Settings
from scripts.serve import create_production_app, validate_deployment


@pytest.mark.parametrize("revision", ["abcd", "a" * 64])
def test_build_revision_uses_deployment_env_without_git(
    tmp_path, monkeypatch, revision
):
    monkeypatch.setattr(system, "REPO_DIR", tmp_path)
    monkeypatch.setenv("VERITRACE_BUILD", revision)

    assert system._build_revision() == revision


@pytest.mark.parametrize("revision", ["", "abc", "a" * 65, "ABCD", "abcd\n"])
def test_build_revision_falls_back_to_git(tmp_path, monkeypatch, revision):
    (tmp_path / ".git").touch()
    monkeypatch.setattr(system, "REPO_DIR", tmp_path)
    monkeypatch.setenv("VERITRACE_BUILD", revision)
    git = Mock(return_value="123abcd\n")
    monkeypatch.setattr(system.subprocess, "check_output", git)

    assert system._build_revision() == "123abcd"
    git.assert_called_once()


def test_build_revision_is_unknown_without_env_or_git(tmp_path, monkeypatch):
    monkeypatch.setattr(system, "REPO_DIR", tmp_path)
    monkeypatch.delenv("VERITRACE_BUILD", raising=False)

    assert system._build_revision() == "unknown"


def test_rejects_non_loopback_even_with_shared_auth_configured():
    result = subprocess.run(
        [sys.executable, "scripts/serve.py"],
        check=False,
        cwd=REPO_DIR / "backend",
        env={
            "APP_MODE": "live",
            "API_HOST": "0.0.0.0",
            "AUTH_REQUIRED": "true",
            "AUTH_COOKIE_SECURE": "true",
            "AUTH_TRUSTED_ORIGIN": "https://workbench.example.com",
        },
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert result.returncode == 2
    assert "API_HOST 只能设置为回环地址" in result.stderr


@pytest.mark.parametrize(
    "override",
    [
        {"app_mode": "fixture"},
        {"auth_required": False},
        {"auth_cookie_secure": False},
        {"auth_trusted_origin": None},
        {"auth_registration": "open"},
    ],
)
def test_shared_deployment_rejects_unsafe_settings(override):
    settings = {
        "auth_required": True,
        "auth_cookie_secure": True,
        "auth_trusted_origin": "https://workbench.example.com",
        "auth_registration": "closed",
    }
    validate_deployment(Settings(**settings), shared=True)
    with pytest.raises(ValueError, match="共享部署"):
        validate_deployment(Settings(**(settings | override)), shared=True)


def test_shared_limited_registration_requires_trusted_proxy():
    settings = Settings(
        _env_file=None,
        auth_required=True,
        auth_cookie_secure=True,
        auth_trusted_origin="https://workbench.example.com",
        auth_registration="limited",
        auth_trust_proxy_headers=False,
    )
    with pytest.raises(ValueError, match="AUTH_TRUST_PROXY_HEADERS"):
        validate_deployment(settings, shared=True)
    settings.auth_trust_proxy_headers = True
    validate_deployment(settings, shared=True)


@pytest.mark.parametrize("port", [-1, 0, 65536])
def test_rejects_invalid_or_ephemeral_listener_ports(port):
    with pytest.raises(ValueError, match="API_PORT"):
        validate_deployment(Settings(app_mode="fixture", api_port=port), shared=False)


def test_serves_built_frontend_and_api_from_one_origin(tmp_path):
    html = "<!doctype html><title>VeriTrace</title>"
    (tmp_path / "index.html").write_text(html)
    (tmp_path / "bundle.js").write_text("export {};")
    app = create_production_app(Settings(app_mode="fixture"), tmp_path)

    with TestClient(app, base_url="http://127.0.0.1") as client:
        for path in ("/", "/cases", "/cases/x"):
            response = client.get(path)
            assert response.status_code == 200
            assert response.text == html
        assert client.head("/cases/x").status_code == 200
        assert client.get("/bundle.js").text == "export {};"
        assert client.get("/missing.js").status_code == 404
        assert client.get("/api/v1/unknown").status_code == 404

        response = client.get("/api/v1/health")
        assert response.status_code == 200
        assert response.json()["version"] == __version__
        assert re.fullmatch(r"[0-9a-f]{4,64}|unknown", response.json()["build"])
        assert client.get("/openapi.json").json()["info"]["version"] == __version__


def test_version_matches_frontend_and_spec_revision():
    manifest = json.loads((REPO_DIR / "frontend/package.json").read_text())
    spec = (REPO_DIR / "docs/requirements/README.md").read_text()
    assert manifest["version"] == __version__
    assert f"Version {__version__} · Current specification" in spec
