"""Lazy FastAPI wiring for the VeriTrace v2 HTTP surface."""

from __future__ import annotations

import asyncio
from collections import defaultdict
from contextlib import AsyncExitStack, asynccontextmanager
from functools import partial
from pathlib import Path
from typing import TYPE_CHECKING
from urllib.parse import urlsplit

from fastapi import FastAPI
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse
from starlette.middleware.trustedhost import TrustedHostMiddleware

from app import __version__
from app.agent.wiring import build_agent_service
from app.api.access import PrivateAPIResponses, auth_enabled
from app.api.case_directory import CaseDirectoryService
from app.api.decisions import DecisionService
from app.api.layout import LayoutService
from app.api.sse import CaseEventBus
from app.api.v2_fixture import V2_FIXTURES_DIR, V2FixtureRepository
from app.api.v2_routes import public_router, router
from app.api.v2_service import V2CaseService
from app.auth import AuthService
from app.auth import router as auth_router
from app.config import BACKEND_DIR, Settings, get_settings
from app.errors import AppError
from app.intake.files import LocalFileStore
from app.neo4j_store import Neo4jStore
from app.providers import AgentProvider, OpenAICompatProviders
from app.quota import QuotaLedger
from app.review.matcher import ModelPairwiseClassifier, RelationMatcher
from app.snapshot.read_port import V2StoreSnapshotReadPort
from app.snapshot.v2_service import V2SnapshotService
from app.v2_schemas import (
    ErrorResponse,
)
from app.v2_store import V2Neo4jStore

if TYPE_CHECKING:
    from app.intake.v2_pipeline import V2ChunkIngestionPipeline


def create_v2_app(
    settings: Settings | None = None,
    *,
    fixtures_dir: Path | None = None,
    fixture_repo: V2FixtureRepository | None = None,
    store: V2Neo4jStore | None = None,
    directory_store: Neo4jStore | None = None,
    llm_client: AgentProvider | None = None,
    auth_service: AuthService | None = None,
    event_bus: CaseEventBus | None = None,
    case_data_dir: Path | None = None,
    file_store: LocalFileStore | None = None,
    pipeline: V2ChunkIngestionPipeline | None = None,
    intake_provider: OpenAICompatProviders | None = None,
) -> FastAPI:
    cfg = settings or get_settings()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        state = app.state
        state.event_bus = event_bus or CaseEventBus()
        state.fixture_repo = fixture_repo or V2FixtureRepository(
            fixtures_dir or V2_FIXTURES_DIR,
            case_ids=None if cfg.app_mode == "fixture" else cfg.live_sample_case_ids,
        )
        state.auth_service = None
        if cfg.app_mode == "fixture":
            yield
            return

        async with AsyncExitStack() as stack:
            if auth_enabled(cfg):
                state.auth_service = auth_service or AuthService(
                    cfg.auth_db_path,
                    cookie_secure=cfg.auth_cookie_secure,
                    session_ttl_seconds=cfg.auth_session_ttl_seconds,
                    cookie_name=cfg.auth_cookie_name,
                )
                await state.auth_service.ready()
                await QuotaLedger(
                    cfg, db_path=state.auth_service.db_path
                ).reconcile_stale_reservations()
            live_store = store
            if live_store is None:
                live_store = V2Neo4jStore.from_settings(cfg)
                stack.push_async_callback(live_store.close)
                await live_store.ensure_v2_schema()
            metadata = directory_store
            if metadata is None:
                metadata = Neo4jStore.from_settings(cfg, driver=live_store.driver)
                stack.push_async_callback(metadata.close)
                await metadata.ensure_ig_indexes()
            provider = llm_client
            if provider is None:
                provider = OpenAICompatProviders(cfg)
                stack.push_async_callback(provider.close)

            if auth_enabled(cfg) and isinstance(metadata, Neo4jStore):
                metadata.restrict_case_listing_to_owned()
            data_dir = case_data_dir or BACKEND_DIR / "data" / cfg.namespace
            state.directory = CaseDirectoryService(
                metadata,
                cfg,
                data_dir,
                file_store=file_store,
            )
            state.case_locks = defaultdict(asyncio.Lock)
            state.decision_service = DecisionService(cfg, metadata, live_store)
            state.layout_service = LayoutService(metadata, live_store, state.event_bus)
            from app.intake.service import project_source

            source_projector = project_source
            intake_backend = intake_provider
            if isinstance(metadata, Neo4jStore):
                from app.intake.imports import SourceImportService
                from app.intake.service import IntakeService
                from app.intake.web_fetch import fetch_web_source

                if intake_backend is None:
                    if isinstance(provider, OpenAICompatProviders):
                        intake_backend = provider
                    else:
                        intake_backend = OpenAICompatProviders(cfg)
                        stack.push_async_callback(intake_backend.close)
                matcher = _build_matcher(cfg, intake_backend)
                active_pipeline = pipeline
                if active_pipeline is None:
                    active_pipeline = _build_pipeline(cfg, live_store, matcher, stack)
                state.intake_service = IntakeService(
                    settings=cfg,
                    store=metadata,
                    pipeline=active_pipeline,
                    file_store=state.directory.file_store,
                    vision_client=intake_backend,
                    tier_provider=intake_backend,
                    event_publisher=state.event_bus.publish,
                    case_lock_getter=state.case_locks.__getitem__,
                    web_fetcher=partial(fetch_web_source, settings=cfg),
                )
                source_projector = state.intake_service.project_source
                state.import_service = SourceImportService(
                    cfg, metadata, state.intake_service, state.event_bus.publish
                )
                state.intake_service.set_image_draft_ready_hook(
                    state.import_service.draft_ready
                )
                await state.intake_service.start()
                stack.push_async_callback(state.intake_service.stop)
                await state.intake_service.startup_recovery.run(state.import_service)
            else:
                matcher = _build_matcher(cfg, intake_backend or provider)

            state.read_port = V2StoreSnapshotReadPort(
                live_store, metadata, source_projector
            )
            state.snapshot_service = V2SnapshotService(state.read_port)
            classifier = intake_backend or provider
            state.case_service = V2CaseService(
                live_store,
                matcher,
                classifier_provider=classifier
                if hasattr(classifier, "classify_json")
                else None,
                llm_model=cfg.llm_small_model,
            )
            state.agent_service = build_agent_service(cfg, state, live_store, provider)
            stack.push_async_callback(state.agent_service.close)
            yield

    app = FastAPI(title="VeriTrace API", version=__version__, lifespan=lifespan)
    app.state.settings = cfg
    app.add_middleware(GZipMiddleware)
    app.add_middleware(
        PrivateAPIResponses,
        settings=cfg,
        docs_paths={
            app.docs_url,
            app.redoc_url,
            app.openapi_url,
            app.swagger_ui_oauth2_redirect_url,
        }
        - {None},
    )
    origins = [
        f"http://{host}:{cfg.frontend_port}" for host in ("localhost", "127.0.0.1")
    ]
    if cfg.auth_trusted_origin:
        origins.append(cfg.auth_trusted_origin)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=origins,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=["ETag"],
    )

    allowed_hosts = ["localhost", "127.0.0.1", "[::1]"]
    if cfg.auth_trusted_origin:
        host = urlsplit(cfg.auth_trusted_origin).hostname
        if host:
            allowed_hosts.append(f"[{host}]" if ":" in host else host)
    app.add_middleware(
        TrustedHostMiddleware, allowed_hosts=allowed_hosts, www_redirect=False
    )

    @app.exception_handler(AppError)
    async def app_error(_request, exc: AppError):
        return JSONResponse(exc.to_payload(), status_code=exc.status_code)

    @app.exception_handler(RequestValidationError)
    async def invalid_request(_request, exc: RequestValidationError):
        error = AppError.validation_failed(exc.errors())
        return JSONResponse(error.to_payload(), status_code=error.status_code)

    @app.exception_handler(Exception)
    async def internal_error(_request, _exc):
        error = ErrorResponse(code="internal_error", message="Internal server error")
        return JSONResponse(
            error.model_dump(exclude_none=True),
            status_code=500,
            headers={"Cache-Control": "no-store"},
        )

    app.include_router(public_router)
    app.include_router(auth_router, prefix="/api/v1")
    app.include_router(router)
    return app


def _build_matcher(settings, provider) -> RelationMatcher:
    return RelationMatcher(
        ModelPairwiseClassifier(provider, settings.llm_small_model),
        model_version=settings.llm_small_model,
        prompt_version="2.2.0",
    )


def _build_pipeline(settings, store, matcher, stack):
    from app.graph.extractor import GraphExtractor, Neo4jScopedEntityReader
    from app.graph.llm_client import make_embedder, make_llm_client
    from app.intake.v2_pipeline import V2ChunkIngestionPipeline

    llm = make_llm_client(settings)
    embedder = make_embedder(settings)
    stack.push_async_callback(llm.client.close)
    stack.push_async_callback(embedder.client.close)
    return V2ChunkIngestionPipeline(
        store=store,
        extractor=GraphExtractor(
            entity_reader=Neo4jScopedEntityReader(store.driver),
            llm_client=llm,
            embedder=embedder,
        ),
        matcher=matcher,
        embedder=embedder,
    )
