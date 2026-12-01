"""Stable F1 failure reasons shared by source jobs and image drafts."""

import json
from dataclasses import dataclass

from openai import APIConnectionError, APIStatusError, APITimeoutError, RateLimitError

from app.graph.extractor_types import MetadataEnvelopeError
from app.provider_metering import quota_reason


@dataclass(frozen=True, slots=True)
class IntakeFailure:
    reason: str
    retryable: bool
    delay_s: float | None


class ProviderUnavailable(Exception):
    """A metadata assessment could not obtain a provider result."""


def classify(exc: Exception) -> IntakeFailure:
    if reason := quota_reason(exc):
        return IntakeFailure(reason, False, None)
    name = type(exc).__name__
    if isinstance(exc, RateLimitError) or name == "RateLimitError":
        return IntakeFailure("provider_rate_limited", True, 30)
    if isinstance(exc, (APITimeoutError, TimeoutError)):
        return IntakeFailure("provider_timeout", True, 30)
    if isinstance(exc, MetadataEnvelopeError):
        return IntakeFailure("invalid_metadata_envelope", True, 30)
    if isinstance(exc, json.JSONDecodeError):
        return IntakeFailure("provider_unavailable", True, 30)
    if (
        isinstance(exc, APIConnectionError)
        or isinstance(exc, APIStatusError)
        and exc.status_code >= 500
        or name == "EmptyResponseError"
    ):
        return IntakeFailure("provider_unavailable", True, 30)
    return IntakeFailure("ingestion_failed", False, None)
