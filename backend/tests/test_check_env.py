"""Environment preflight checks for local and shared deployments [13]."""

from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import openai
import pytest

from app.config import Settings
from scripts import check_env


def test_deployment_preflight_requires_loopback_and_an_invite_code(monkeypatch):
    settings = Settings(_env_file=None, api_host="0.0.0.0", auth_registration="invite")
    monkeypatch.setattr(check_env, "get_settings", lambda: settings)
    monkeypatch.setattr(check_env, "env_files", lambda: [".env"])
    monkeypatch.setattr(check_env, "os", SimpleNamespace(environ={}))
    monkeypatch.setattr(check_env, "results", [])
    check_env.load_env()
    results = {name: ok for name, ok, _ in check_env.results}
    assert not results["API_HOST"] and not results["AUTH_REGISTRATION"]


def test_https_preflight_requires_secure_private_auth(monkeypatch):
    settings = Settings(
        _env_file=None,
        auth_trusted_origin="https://example.test",
        auth_required=False,
        auth_cookie_secure=False,
        auth_registration="open",
        auth_unlimited_code="hidden",
    )
    monkeypatch.setattr(check_env, "get_settings", lambda: settings)
    monkeypatch.setattr(check_env, "env_files", lambda: [".env"])
    monkeypatch.setattr(check_env, "os", SimpleNamespace(environ={}))
    monkeypatch.setattr(check_env, "results", [])

    check_env.load_env()
    settings.auth_required = True
    settings.auth_cookie_secure = True
    settings.auth_registration = "closed"
    check_env.load_env()
    settings.auth_registration = "limited"
    check_env.load_env()
    settings.auth_trust_proxy_headers = True
    check_env.load_env()

    assert [
        ok for name, ok, _ in check_env.results if name == "HTTPS authentication"
    ] == [
        False,
        True,
        False,
        True,
    ]
    assert "AUTH_UNLIMITED_CODE" not in check_env.os.environ


def test_data_preflight_checks_writability_and_auth_directory_privacy(
    monkeypatch, tmp_path
):
    monkeypatch.setattr(check_env, "results", [])
    auth = tmp_path / "auth"
    check_env.check_data_directory(auth, private=True)
    assert not auth.exists()
    auth.mkdir(mode=0o755)
    check_env.check_data_directory(auth, private=True)
    auth.chmod(0o700)
    check_env.check_data_directory(auth, private=True)
    blocker = tmp_path / "file"
    blocker.touch()
    check_env.check_data_directory(blocker / "data")

    assert [ok for _, ok, _ in check_env.results] == [True, False, True, False]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("profile", "expected_extra_body"),
    [
        ("deepseek", {"thinking": {"type": "disabled"}}),
        ("none", None),
        ("unknown", None),
    ],
)
async def test_check_llm_thinking_profile(monkeypatch, profile, expected_extra_body):
    monkeypatch.setenv("LLM_API_KEY", "fake-key")
    monkeypatch.setenv("LLM_PROVIDER_PROFILE", profile)
    monkeypatch.setenv("LLM_BASE_URL", "http://127.0.0.1:9/v1")
    monkeypatch.setattr(check_env, "results", [])
    create = AsyncMock(
        return_value=SimpleNamespace(
            choices=[SimpleNamespace(message=SimpleNamespace(content='{"ok":true}'))],
            usage=None,
        )
    )
    client = Mock(
        return_value=SimpleNamespace(
            chat=SimpleNamespace(completions=SimpleNamespace(create=create))
        )
    )
    monkeypatch.setattr(openai, "AsyncOpenAI", client)

    await check_env.check_llm()

    [(name, ok, detail)] = check_env.results
    assert name == "llm"
    if profile == "unknown":
        assert not ok
        assert "unknown LLM_PROVIDER_PROFILE='unknown'" == detail
        client.assert_not_called()
    else:
        assert ok
        create.assert_awaited_once()
        assert create.await_args.kwargs["extra_body"] == expected_extra_body
        assert create.await_args.kwargs["response_format"] == {"type": "json_object"}


@pytest.mark.asyncio
async def test_preflight_probes_only_distinct_small_model(monkeypatch):
    settings = Settings(_env_file=None, llm_model="large", llm_small_model="small")
    monkeypatch.setattr(check_env, "get_settings", lambda: settings)
    monkeypatch.setattr(check_env, "load_env", lambda: None)
    monkeypatch.setattr(check_env, "check_graphiti_import", lambda: None)
    monkeypatch.setattr(check_env, "check_data_directory", lambda *args, **kwargs: None)
    monkeypatch.setattr(check_env, "check_neo4j", AsyncMock())
    monkeypatch.setattr(check_env, "check_embedding", AsyncMock())
    monkeypatch.setattr(check_env, "results", [])
    monkeypatch.setenv("LLM_API_KEY", "fake-key")
    monkeypatch.setenv("LLM_MODEL", "large")
    monkeypatch.setenv("LLM_SMALL_MODEL", "small")
    monkeypatch.setenv("LLM_PROVIDER_PROFILE", "none")
    reply = SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content='{"ok":true}'))],
        usage=None,
    )
    create = AsyncMock(
        return_value=reply, side_effect=[reply, RuntimeError("unavailable")]
    )
    monkeypatch.setattr(
        openai,
        "AsyncOpenAI",
        lambda **_: SimpleNamespace(
            chat=SimpleNamespace(completions=SimpleNamespace(create=create))
        ),
    )

    assert await check_env.main() == 1
    assert [call.kwargs["model"] for call in create.await_args_list] == [
        "large",
        "small",
    ]

    check_env.results.clear()
    create.reset_mock(side_effect=True)
    settings.llm_small_model = "large"
    assert await check_env.main() == 0
    create.assert_awaited_once()
