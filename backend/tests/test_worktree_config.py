"""Worktree namespace compatibility and collision handling [M0]."""

from pathlib import Path

import pytest
from pydantic import ValidationError

from app import config


def test_f1_web_dns_settings_are_opt_in_and_accept_csv(monkeypatch):
    monkeypatch.delenv("WEB_FETCH_DOH_URL", raising=False)
    monkeypatch.delenv("WEB_FETCH_FAKE_IP_CIDRS", raising=False)
    settings = config.Settings()
    assert (settings.web_fetch_doh_url, settings.web_fetch_fake_ip_cidrs) == ("", ())
    monkeypatch.setenv(
        "WEB_FETCH_DOH_URL", "https://[2606:4700:4700::1111]:443/dns-query"
    )
    monkeypatch.setenv("WEB_FETCH_FAKE_IP_CIDRS", "198.18.0.0/16, 198.19.0.0/24")
    assert tuple(map(str, config.Settings().web_fetch_fake_ip_cidrs)) == (
        "198.18.0.0/16",
        "198.19.0.0/24",
    )


@pytest.mark.parametrize(
    "endpoint",
    [
        "",
        "http://1.1.1.1/dns-query",
        "https://resolver.net/dns-query",
        "https://127.0.0.1/",
        "https://224.0.0.1/",
        "https://[::1]/",
        "https://[::ffff:10.0.0.1]/",
        "https://[64:ff9b::7f00:1]/",
        "https://u:p@1.1.1.1/",
        "https://@1.1.1.1/",
        "https://1.1.1.1/path?",
        "https://1.1.1.1/#",
        "https://1.1.1.1:65536/",
    ],
)
def test_f1_web_dns_endpoint_must_be_fixed_public_https(endpoint):
    with pytest.raises(ValidationError, match="WEB_FETCH_DOH_URL"):
        config.Settings(
            web_fetch_doh_url=endpoint, web_fetch_fake_ip_cidrs="198.18.0.0/15"
        )


@pytest.mark.parametrize(
    "pools",
    [
        "",
        "198.18.0.0",
        "198.18.0.1/16",
        "198.18.0.0/16,",
        "198.16.0.0/14",
        "127.0.0.0/8",
        "8.8.8.8/32",
        "10.0.0.0/8",
        "::/0",
    ],
)
def test_f1_web_dns_pool_requires_explicit_benchmark_subnets(pools):
    with pytest.raises(ValidationError, match="WEB_FETCH_FAKE_IP_CIDRS"):
        config.Settings(
            web_fetch_doh_url="https://1.1.1.1/dns-query", web_fetch_fake_ip_cidrs=pools
        )


@pytest.mark.parametrize("directory", ["review.v2", "review__v2", "--案卷--"])
def test_linked_worktree_cannot_infer_a_lossy_namespace(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, directory: str
) -> None:
    repo = tmp_path / directory
    repo.mkdir()
    (repo / ".git").write_text("gitdir: ../main/.git/worktrees/linked\n")
    monkeypatch.setattr(config, "REPO_DIR", repo)
    monkeypatch.delenv("CASE_NAMESPACE", raising=False)

    with pytest.raises(ValidationError, match="CASE_NAMESPACE"):
        config.Settings(_env_file=None)

    assert (
        config.Settings(_env_file=None, case_namespace="existing_namespace").group_id(
            "old-case"
        )
        == "existing_namespace__old-case"
    )


@pytest.mark.parametrize(
    ("directory", "linked", "expected"),
    [("review-v2", True, "review-v2"), ("review.v2", False, "review-v2")],
)
def test_existing_implicit_namespace_mapping_is_preserved(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    directory: str,
    linked: bool,
    expected: str,
) -> None:
    repo = tmp_path / directory
    repo.mkdir()
    if linked:
        (repo / ".git").write_text("gitdir: ../main/.git/worktrees/linked\n")
    else:
        (repo / ".git").mkdir()
    monkeypatch.setattr(config, "REPO_DIR", repo)
    monkeypatch.delenv("CASE_NAMESPACE", raising=False)

    assert (
        config.Settings(_env_file=None).group_id("old-case") == f"{expected}__old-case"
    )


def test_bootstrap_namespace_is_distinct_and_bounded(tmp_path: Path) -> None:
    paths = [
        tmp_path / "review.v2",
        tmp_path / "review-v2",
        tmp_path / "other" / "review-v2",
        tmp_path / ("a" * 100 + "-example"),
    ]
    namespaces = [config.new_worktree_namespace(path) for path in paths]

    assert len(set(namespaces)) == len(paths)
    for path, namespace in zip(paths, namespaces, strict=True):
        assert namespace == config.new_worktree_namespace(path)
        assert len(namespace) <= 64
        assert namespace == config._slug(namespace)


@pytest.mark.parametrize("directory", ["legacy-safe", "legacy.lossy"])
def test_linked_settings_do_not_inherit_main_namespace(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, directory: str
) -> None:
    main = tmp_path / "main"
    git_dir = main / ".git" / "worktrees" / "linked"
    git_dir.mkdir(parents=True)
    (git_dir / "commondir").write_text("../..\n")
    main_backend = main / "backend"
    main_backend.mkdir()
    (main_backend / ".env").write_text(
        "CASE_NAMESPACE=main-only\nLLM_MODEL=shared-model\n"
    )

    repo = tmp_path / directory
    backend = repo / "backend"
    backend.mkdir(parents=True)
    (repo / ".git").write_text("gitdir: ../main/.git/worktrees/linked\n")
    local_env = backend / ".env.local"
    local_env.write_text("API_PORT=8011\n")
    monkeypatch.setattr(config, "REPO_DIR", repo)
    monkeypatch.setattr(config, "BACKEND_DIR", backend)
    for key in ("CASE_NAMESPACE", "case_namespace", "API_PORT", "LLM_MODEL"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("GRAPHITI_TELEMETRY_ENABLED", "false")
    monkeypatch.setenv("SEMAPHORE_LIMIT", "4")
    config.get_settings.cache_clear()

    try:
        if directory == "legacy.lossy":
            with pytest.raises(ValidationError, match="CASE_NAMESPACE"):
                config.get_settings()
        else:
            settings = config.get_settings()
            assert settings.namespace == "legacy-safe"
            assert settings.llm_model == "shared-model"
            assert settings.api_port == 8011

        (backend / ".env").write_text("CASE_NAMESPACE=legacy-local\n")
        config.get_settings.cache_clear()
        assert config.get_settings().namespace == "legacy-local"

        local_env.write_text("API_PORT=8011\nCASE_NAMESPACE=legacy-override\n")
        config.get_settings.cache_clear()
        assert config.get_settings().namespace == "legacy-override"

        monkeypatch.setenv("CASE_NAMESPACE", "legacy-process")
        config.get_settings.cache_clear()
        assert config.get_settings().namespace == "legacy-process"
    finally:
        config.get_settings.cache_clear()
