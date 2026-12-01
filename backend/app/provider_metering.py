"""Per-attempt accounting at the OpenAI-compatible boundary [08][10]."""

from __future__ import annotations

import asyncio
import json
import logging
import sqlite3
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator
from contextlib import asynccontextmanager, contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Any, Literal, get_args

import httpx
from anyio import CancelScope
from openai import APIConnectionError, APIStatusError, DefaultAsyncHttpxClient

from app.config import Settings
from app.errors import AppError
from app.quota import DEEPSEEK_OUTPUT_WEIGHT, Pool, QuotaLedger

QuotaReason = Literal["deepseek_quota_exhausted", "embedding_quota_exhausted"]
QUOTA_REASONS = get_args(QuotaReason)
_owner: ContextVar[str | None] = ContextVar("provider_billing_owner", default=None)
_sending: ContextVar[_Attempt | None] = ContextVar("provider_attempt", default=None)
logger = logging.getLogger(__name__)

# shortcut: use a fixed visual allowance until the vision gateway exposes an estimator.
_IMAGE_INPUT_UNITS = 16_384
_REFUNDABLE_REJECTION_STATUSES = (400, 401, 403, 404, 413, 422, 429)


@contextmanager
def bill_provider_to(owner_id: str | None) -> Iterator[None]:
    token = _owner.set(owner_id)
    try:
        yield
    finally:
        _owner.reset(token)


def quota_reason(exc: Exception) -> QuotaReason | None:
    if isinstance(exc, AppError) and exc.status_code == 429 and exc.details:
        reason = exc.details.get("reason")
        if reason in QUOTA_REASONS:
            return reason
    return None


def _chat_input_units(kwargs: dict[str, Any]) -> int:
    messages = kwargs["messages"]
    images = 0
    metered_messages = []
    for message in messages:
        content = message.get("content")
        if isinstance(content, list):
            images += sum(part.get("type") == "image_url" for part in content)
            message = {
                **message,
                "content": [
                    part for part in content if part.get("type") != "image_url"
                ],
            }
        metered_messages.append(message)
    prompt = [metered_messages, kwargs.get("tools"), kwargs.get("response_format")]
    # UTF-8 bytes conservatively cover text, structured prompts and tool definitions.
    return (
        len(json.dumps(prompt, ensure_ascii=False).encode("utf-8"))
        + 16 * (1 + len(messages) + len(kwargs.get("tools", ())))
        + images * _IMAGE_INPUT_UNITS
    )


def _embedding_input_units(input_data: Any) -> int:
    if isinstance(input_data, str):
        return 8 + len(input_data.encode("utf-8"))
    if isinstance(input_data, int):
        return 1
    return 8 + sum(_embedding_input_units(item) for item in input_data)


async def _mark_dispatch(_request: httpx.Request) -> None:
    if (attempt := _sending.get()) is not None:
        attempt.dispatched = True


async def _settle_with_retry(
    ledger: QuotaLedger, receipt: str | None, units: int | None
) -> None:
    try:
        await ledger.settle(receipt, units)
    except sqlite3.Error:
        await asyncio.sleep(0.05)
        try:
            await ledger.settle(receipt, units)
        except sqlite3.Error:
            logger.warning("Could not settle provider reservation", exc_info=True)


@dataclass(slots=True)
class _Attempt:
    pool: Pool
    metered: bool
    output_clamped: bool = False
    dispatched: bool = False
    units: int | None = None

    def observe_usage(self, usage: Any) -> None:
        if not self.metered:
            return
        if isinstance(usage, dict):
            prompt = usage.get("prompt_tokens")
            completion = usage.get("completion_tokens")
        else:
            prompt = getattr(usage, "prompt_tokens", None)
            completion = getattr(usage, "completion_tokens", None)
        if self.pool == "embedding":
            completion = 0
        if (
            type(prompt) is int
            and prompt > 0
            and type(completion) is int
            and completion >= 0
        ):
            self.units = prompt + DEEPSEEK_OUTPUT_WEIGHT * completion

    async def send(self, create: Callable[..., Awaitable[Any]], **kwargs: Any) -> Any:
        if not self.metered:
            return await create(**kwargs)
        token = _sending.set(self)
        try:
            response = await create(**kwargs)
        except APIStatusError as exc:
            # Read the original envelope because the SDK unwraps its error field.
            try:
                payload = exc.response.json()
            except (ValueError, httpx.ResponseNotRead):
                payload = None
            if isinstance(payload, dict):
                self.observe_usage(payload.get("usage"))
            if self.units is None and exc.status_code in _REFUNDABLE_REJECTION_STATUSES:
                self.units = 0
            raise
        except APIConnectionError as exc:
            if isinstance(
                exc.__cause__,
                (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout),
            ):
                self.dispatched = False
            raise
        finally:
            _sending.reset(token)
        self.observe_usage(getattr(response, "usage", None))
        if (
            not kwargs.get("stream")
            and (kwargs.get("response_format") or {}).get("type")
            in {"json_object", "json_schema"}
            and (choices := getattr(response, "choices", None))
        ):
            self.check_finish_reason(getattr(choices[0], "finish_reason", None))
        return response

    def check_finish_reason(self, finish_reason: str | None) -> None:
        if self.output_clamped and finish_reason == "length":
            raise AppError(
                429,
                "invalid_state",
                "Provider quota exhausted",
                {"reason": "deepseek_quota_exhausted"},
            )

    async def observe_stream(self, chunks: AsyncIterator[Any]) -> AsyncIterator[Any]:
        async for chunk in chunks:
            self.observe_usage(getattr(chunk, "usage", None))
            yield chunk


class ProviderMeter:
    def __init__(self, settings: Settings | None = None) -> None:
        self._ledger = (
            QuotaLedger(settings)
            if settings and settings.app_mode == "live" and settings.auth_required
            else None
        )

    def client_options(self) -> dict[str, Any]:
        if self._ledger is None:
            return {"timeout": 60, "max_retries": 2}
        return {
            "timeout": 60,
            "max_retries": 0,
            "http_client": DefaultAsyncHttpxClient(
                follow_redirects=False, event_hooks={"request": [_mark_dispatch]}
            ),
        }

    @asynccontextmanager
    async def attempt(
        self, pool: Pool, kwargs: dict[str, Any]
    ) -> AsyncIterator[_Attempt]:
        ledger = self._ledger
        if ledger is None:
            yield _Attempt(pool, metered=False)
            return
        owner_id = _owner.get()
        if not owner_id:
            raise AppError(401, "unauthorized", "Model usage requires an account")
        input_units = (
            _chat_input_units(kwargs)
            if pool == "deepseek"
            else _embedding_input_units(kwargs["input"])
        )
        requested = kwargs.get("max_tokens") or 0
        reservation = asyncio.create_task(
            ledger.reserve(owner_id, pool, input_units, requested)
        )
        try:
            receipt, approved = await asyncio.shield(reservation)
        except asyncio.CancelledError:
            # SQLite may finish reserving after cancellation. No SDK call was made.
            async def refund() -> None:
                try:
                    receipt, _ = await reservation
                    await _settle_with_retry(ledger, receipt, 0)
                except AppError:
                    pass  # Admission was denied.
                except sqlite3.Error:
                    logger.warning("Could not refund canceled provider reservation")

            with CancelScope(shield=True):
                await asyncio.shield(asyncio.create_task(refund()))
            raise
        except sqlite3.Error as exc:
            raise AppError(
                503, "internal_error", "Model accounting is unavailable"
            ) from exc
        attempt = _Attempt(
            pool,
            metered=receipt is not None,
            output_clamped=pool == "deepseek" and approved < requested,
        )
        try:
            if requested > 0:
                kwargs["max_tokens"] = approved
            if attempt.metered and kwargs.get("stream"):
                kwargs["stream_options"] = {"include_usage": True}
            yield attempt
        finally:
            if receipt is not None:
                # The HTTP hook tracks dispatch through response parsing and stream errors.
                units = attempt.units
                if units is None and not attempt.dispatched:
                    units = 0
                with CancelScope(shield=True):
                    await _settle_with_retry(ledger, receipt, units)
