"""Expose the canonical template wire models to the versioned registry."""

from app.v2_schemas import TemplateConfig
from app.v2_schemas import _TierEntry as TierDescription

__all__ = ["TemplateConfig", "TierDescription"]
