"""Backend settings, shared by the app and scripts.

Resolution order (highest priority first), so that git worktrees work without copying secrets:
  1. process environment variables
  2. <this worktree>/backend/.env.local   per-worktree overrides (ports, namespace, concurrency)
  3. <this worktree>/backend/.env
  4. <main worktree>/backend/.env         shared settings except CASE_NAMESPACE
See docs/requirements/13-setup.md ("Parallel worktrees").
"""

from __future__ import annotations

import hashlib
import json
import os
import re
from functools import lru_cache
from ipaddress import IPv4Network, ip_address
from pathlib import Path
from typing import Annotated, Any, Literal

import httpx
from pydantic import Field, HttpUrl, SecretStr, ValidationInfo, field_validator
from pydantic_settings import (
    BaseSettings,
    DotEnvSettingsSource,
    EnvSettingsSource,
    NoDecode,
    SettingsConfigDict,
)

BACKEND_DIR = Path(__file__).resolve().parents[1]
REPO_DIR = BACKEND_DIR.parent
SESSION_COOKIE_NAME = "veritrace_session"


def main_worktree_dir(repo_dir: Path = REPO_DIR) -> Path:
    """Return the main worktree for a linked worktree, else repo_dir itself."""
    git = repo_dir / ".git"
    if not git.is_file():  # main worktree (a .git directory) or not a git checkout
        return repo_dir
    gitdir = Path(git.read_text(encoding="utf-8").split("gitdir:", 1)[1].strip())
    if not gitdir.is_absolute():
        gitdir = (repo_dir / gitdir).resolve()
    commondir = gitdir / "commondir"
    common = (
        (gitdir / commondir.read_text(encoding="utf-8").strip()).resolve()
        if commondir.exists()
        else gitdir
    )
    return common.parent


def env_files() -> list[Path]:
    """Existing env files, lowest priority first (later files override earlier ones)."""
    candidates = [
        main_worktree_dir(REPO_DIR) / "backend" / ".env",
        BACKEND_DIR / ".env",
        BACKEND_DIR / ".env.local",
    ]
    unique = list(dict.fromkeys(p.resolve() for p in candidates))
    return [p for p in unique if p.is_file()]


class Settings(BaseSettings):
    model_config = SettingsConfigDict(extra="ignore", hide_input_in_errors=True)

    app_mode: Literal["live", "fixture"] = "live"
    api_host: str = "127.0.0.1"
    api_port: int = 8000
    frontend_port: int = 5173
    auth_trust_proxy_headers: bool = False
    auth_required: bool = True
    auth_registration: Literal["open", "limited", "invite", "closed"] = "open"
    auth_invite_code: SecretStr = SecretStr("")
    auth_unlimited_code: SecretStr = SecretStr("")
    deepseek_quota_points: int = Field(default=1_000_000, ge=0)
    embedding_quota_tokens: int = Field(default=2_000_000, ge=0)
    auth_cookie_secure: bool = False
    auth_session_ttl_seconds: int = Field(default=7 * 86400, gt=0, le=30 * 86400)
    auth_trusted_origin: str | None = None
    # Stable prefix for Graphiti group_ids and the per-namespace auth database.
    case_namespace: str = ""

    neo4j_uri: str = "bolt://127.0.0.1:7687"
    neo4j_user: str = "neo4j"
    neo4j_password: str = ""
    graphiti_telemetry_enabled: bool = False
    semaphore_limit: int = Field(default=4, ge=1)
    intake_prefetch_depth: int = Field(default=2, ge=0)
    web_fetch_doh_url: str = ""
    web_fetch_fake_ip_cidrs: Annotated[tuple[IPv4Network, ...], NoDecode] = ()
    provider_concurrency_limit: int = Field(default=8, gt=0)

    llm_base_url: str = "https://api.deepseek.com"
    llm_api_key: str = ""
    llm_model: str = "deepseek-flash"
    llm_small_model: str = "deepseek-flash"
    llm_structured_output: str = "json_object"
    llm_provider_profile: str = "deepseek"
    agent_max_active_turns_per_owner: int = Field(default=2, gt=0)
    agent_max_steps: int = Field(default=16, gt=0)
    agent_max_completion_tokens: int = Field(default=4096, gt=0)
    agent_turn_timeout_s: float = Field(default=180, gt=0, allow_inf_nan=False)
    agent_history_budget: int = Field(default=12000, gt=0)
    agent_dossier_budget: int = Field(default=6000, gt=0)
    agent_fulltext_budget: int = Field(default=12000, ge=0)
    agent_retrieval_candidate: bool = False
    agent_request_token_budget: int = Field(default=64000, gt=0)
    agent_provider: Literal["default", "scripted"] = "default"
    agent_script_path: Path | None = None

    embedding_base_url: str = ""
    embedding_api_key: str = ""
    embedding_model: str = ""
    embedding_dim: int = Field(default=1024, ge=1)

    live_sample_case_ids: Annotated[tuple[str, ...], NoDecode] = (
        "scenario-a-nvidia",
        "scenario-b-lk99",
    )

    @field_validator("api_port", "frontend_port")
    @classmethod
    def _listener_port(cls, value: int, info: ValidationInfo) -> int:
        if not 1 <= value <= 65535:
            raise ValueError(f"{info.field_name.upper()} must be between 1 and 65535")
        return value

    @field_validator("web_fetch_fake_ip_cidrs", mode="before")
    @classmethod
    def _web_fetch_pools(
        cls, value: Any, info: ValidationInfo
    ) -> tuple[IPv4Network, ...]:
        if isinstance(value, str):
            value = value.split(",") if value.strip() else ()
        try:
            pools = []
            for item in value:
                cidr = str(item).strip()
                if not re.fullmatch(r"[0-9.]+/[0-9]+", cidr):
                    raise ValueError
                pool = IPv4Network(cidr)
                if not pool.subnet_of(IPv4Network("198.18.0.0/15")):
                    raise ValueError
                pools.append(pool)
        except (TypeError, ValueError) as exc:
            raise ValueError(
                "WEB_FETCH_FAKE_IP_CIDRS must list comma-separated IPv4 CIDRs within 198.18.0.0/15"
            ) from exc
        if "web_fetch_doh_url" in info.data and bool(
            info.data["web_fetch_doh_url"]
        ) != bool(pools):
            raise ValueError(
                "Set both WEB_FETCH_DOH_URL and WEB_FETCH_FAKE_IP_CIDRS, or leave both empty"
            )
        return tuple(pools)

    @field_validator("web_fetch_doh_url")
    @classmethod
    def _web_fetch_endpoint(cls, value: str) -> str:
        if not value:
            return value
        from app.intake.web_dns import is_public_address

        try:
            url = httpx.URL(value)
            if not re.fullmatch(
                r"https://(?:[0-9.]+|\[[a-fA-F0-9:.]+\])(?::[0-9]{1,5})?(?:/[^\s\\?#]*)?",
                value,
            ):
                raise ValueError
            if url.port is not None and not 1 <= url.port <= 65535:
                raise ValueError
            if not is_public_address(ip_address(url.host)):
                raise ValueError
        except (ValueError, httpx.InvalidURL) as exc:
            raise ValueError(
                "WEB_FETCH_DOH_URL must be an HTTPS URL with a public IP literal and no credentials, query or fragment"
            ) from exc
        return value

    @field_validator("case_namespace")
    @classmethod
    def _require_unambiguous_worktree_namespace(cls, value: str) -> str:
        name = REPO_DIR.name
        if not value and (REPO_DIR / ".git").is_file() and _slug(name) != name:
            raise ValueError(
                f"Cannot infer CASE_NAMESPACE from linked worktree name {name!r}. "
                "Set a unique CASE_NAMESPACE explicitly. To keep existing data, "
                f"use the previous namespace {_slug(name)!r}."
            )
        return value

    @field_validator("live_sample_case_ids", mode="before")
    @classmethod
    def _parse_live_sample_case_ids(cls, value: Any) -> tuple[str, ...]:
        if value is None:
            return ()
        if isinstance(value, str):
            stripped = value.strip()
            if not stripped:
                return ()
            if stripped.startswith("["):
                parsed = json.loads(stripped)
                if not isinstance(parsed, list):
                    raise ValueError("live_sample_case_ids JSON value must be a list")
                return tuple(str(item).strip() for item in parsed if str(item).strip())
            return tuple(part.strip() for part in stripped.split(",") if part.strip())
        return tuple(str(item).strip() for item in value if str(item).strip())

    @field_validator("auth_unlimited_code")
    @classmethod
    def _separate_invitation_codes(
        cls, value: SecretStr, info: ValidationInfo
    ) -> SecretStr:
        if value and value == info.data.get("auth_invite_code"):
            raise ValueError("AUTH_UNLIMITED_CODE and AUTH_INVITE_CODE must differ")
        return value

    @field_validator("auth_trusted_origin")
    @classmethod
    def _https_origin(cls, value: str | None) -> str | None:
        if value is None or not value.strip():
            return None
        if not re.fullmatch(
            r"https://(?:[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*|\[[0-9a-fA-F:]+\])(?::[0-9]{1,5})?",
            value,
        ):
            raise ValueError("auth_trusted_origin must be an exact HTTPS origin")
        return str(HttpUrl(value)).rstrip("/")

    @property
    def auth_db_path(self) -> Path:
        return BACKEND_DIR / "data" / self.namespace / "auth" / "identity.sqlite3"

    @property
    def auth_cookie_name(self) -> str:
        suffix = hashlib.sha256(self.namespace.encode("utf-8")).hexdigest()[:20]
        return f"{SESSION_COOKIE_NAME}_{suffix}"

    @field_validator("graphiti_telemetry_enabled")
    @classmethod
    def _reject_telemetry(cls, value: bool) -> bool:
        if value:
            raise ValueError("graphiti_telemetry_enabled must remain False")
        return value

    @property
    def namespace(self) -> str:
        return _slug(self.case_namespace or REPO_DIR.name)

    def group_id(self, case_id: str) -> str:
        """Graphiti group_id for a case: '<namespace>__<case_id>' (letters, digits, '_' and '-')."""
        return f"{self.namespace}__{_slug(case_id)}"


def validate_shared_auth(settings: Settings, *, shared: bool = False) -> None:
    if not (
        shared or settings.auth_trusted_origin or settings.auth_trust_proxy_headers
    ):
        return
    if not (
        settings.app_mode == "live"
        and settings.auth_required
        and settings.auth_cookie_secure
        and settings.auth_trusted_origin
    ):
        raise ValueError(
            "共享部署需要 APP_MODE=live、AUTH_REQUIRED=true、"
            "AUTH_COOKIE_SECURE=true，并设置 AUTH_TRUSTED_ORIGIN。"
        )
    if settings.auth_registration == "open" or (
        settings.auth_registration == "invite" and not settings.auth_invite_code
    ):
        raise ValueError(
            "共享部署请使用 AUTH_REGISTRATION=limited、closed，"
            "或使用 invite 并配置 AUTH_INVITE_CODE。"
        )
    if (
        settings.auth_registration == "limited"
        and not settings.auth_trust_proxy_headers
    ):
        raise ValueError(
            "共享部署使用 limited 注册时需要 AUTH_TRUST_PROXY_HEADERS=true。"
        )


def _slug(value: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9_-]+", "-", value)
    cleaned = re.sub(r"_{2,}", "_", cleaned)
    return cleaned.strip("-_") or "default"


def new_worktree_namespace(repo_dir: Path = REPO_DIR) -> str:
    """Generate a bounded namespace for bootstrap to persist in a new worktree."""
    path = repo_dir.resolve()
    suffix = hashlib.sha256(os.fsencode(path)).hexdigest()[:24]
    prefix = _slug(path.name)[:39].rstrip("-_")
    return f"{prefix}-{suffix}"


def _worktree_case_namespace(local_files: list[Path]) -> str:
    """Read CASE_NAMESPACE with the usual precedence, excluding the shared dotenv."""
    field = Settings.model_fields["case_namespace"]
    process_value, _, _ = EnvSettingsSource(Settings).get_field_value(
        field, "case_namespace"
    )
    if process_value is not None:
        return process_value
    file_value, _, _ = DotEnvSettingsSource(
        Settings, env_file=local_files
    ).get_field_value(field, "case_namespace")
    return file_value or ""


@lru_cache
def get_settings() -> Settings:
    # Graphiti reads these from os.environ at import / construction time.
    # Overwrite unconditionally so ambient GRAPHITI_TELEMETRY_ENABLED=true cannot enable telemetry.
    os.environ["GRAPHITI_TELEMETRY_ENABLED"] = "false"
    files = env_files()
    main = main_worktree_dir(REPO_DIR)
    shared_file = (main / "backend" / ".env").resolve()
    if main != REPO_DIR and shared_file in files:
        namespace = _worktree_case_namespace(
            [path for path in files if path != shared_file]
        )
        settings = Settings(_env_file=files, case_namespace=namespace)  # type: ignore[call-arg]
    else:
        settings = Settings(_env_file=files)  # type: ignore[call-arg]
    os.environ.setdefault("SEMAPHORE_LIMIT", str(settings.semaphore_limit))
    return settings
