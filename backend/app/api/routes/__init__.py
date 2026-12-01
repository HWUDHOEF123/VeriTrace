"""Shared access policy and declarations for the v2 route modules [08]."""

from typing import Annotated

from fastapi import APIRouter, Header, Request, Response
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, Field

from app.api.access import auth_enabled, request_owner_id
from app.api.gateways import FixtureGateway, LiveGateway
from app.auth import get_request_user, require_trusted_origin
from app.errors import AppError, fixture_read_only, not_found
from app.provider_metering import bill_provider_to
from app.v2_schemas import ErrorResponse, VersionResponse

CASE_PATH = "/cases/{case_id}"


IdempotencyKey = Annotated[str | None, Header(alias="Idempotency-Key")]


_ERRORS = {
    422: {
        "model": ErrorResponse,
        "description": "Validation failed (invalid_state)",
    }
}


class CaseRevision(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    version: int = Field(ge=0)


class CreatedObject(VersionResponse):
    id: str


class DecisionResult(VersionResponse):
    decision_id: str | None


class V2AccessRoute(APIRoute):
    """Authorize the case and enforce read-only mode before parsing request bodies."""

    def get_route_handler(self):
        handle = super().get_route_handler()
        is_agent = "/agent/" in self.path
        is_readonly_batch = self.methods == {"POST"} and self.path.endswith(
            CASE_PATH + "/relations/evidence-batch"
        )

        async def guarded(request: Request) -> Response:
            state = request.app.state
            fixture_mode = state.settings.app_mode == "fixture"
            request.state.fixture_mode = fixture_mode
            if fixture_mode and is_agent:
                raise fixture_read_only("The investigation agent requires live mode")
            if not fixture_mode:
                require_trusted_origin(request)
                if auth_enabled(state.settings):
                    user = await get_request_user(request)
                    if user is None:
                        raise AppError(401, "unauthorized", "Authentication required")
                    request.state.owner_id = user.id

            case_id = request.path_params.get("case_id")
            repo = state.fixture_repo
            sample = case_id is not None and repo.has_case(case_id)
            if (
                request.method not in {"GET", "HEAD", "OPTIONS"}
                and not is_readonly_batch
                and (fixture_mode or (sample and not is_agent))
            ):
                raise fixture_read_only()
            if sample:
                request.state.case_reads = FixtureGateway(repo, case_id)
            elif case_id is not None:
                if fixture_mode:
                    raise not_found()
                owner = request_owner_id(request)
                if request.method == "DELETE" and self.path.endswith(CASE_PATH):
                    await state.directory.require_deletion_scope(case_id, owner)
                else:
                    case = await state.directory.require_case(case_id, owner)
                    request.state.case_info = case
                    request.state.case_reads = LiveGateway(state, case)
            if case_id is None and not fixture_mode:
                for kind in ("source", "draft"):
                    resource = request.path_params.get(f"{kind}_id")
                    if resource is not None:
                        request.state.resource_case = (
                            await state.directory.resolve_resource(
                                kind, resource, request_owner_id(request)
                            )
                        )
            with bill_provider_to(request_owner_id(request)):
                return await handle(request)

        return guarded


def case_router() -> APIRouter:
    return APIRouter(route_class=V2AccessRoute, responses=_ERRORS)
