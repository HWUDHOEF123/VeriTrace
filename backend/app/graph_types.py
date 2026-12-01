"""Graphiti-free entity DTO and ontology constants."""

from dataclasses import dataclass

from app.v2_schemas import EntityType

CORE_ENTITY_TYPE_ORDER: tuple[EntityType, ...] = (
    "Person",
    "Organization",
    "Location",
    "Object",
    "Event",
    "Concept",
)

CORE_RELATION_TYPES: tuple[str, ...] = (
    "AFFILIATED_WITH",
    "SOCIAL_TIE",
    "LOCATED_AT",
    "PARTICIPATED_IN",
    "OCCURRED_AT",
    "OWNS",
    "TRANSFERRED",
    "COMMUNICATED_WITH",
    "CAUSED",
    "INVESTIGATES",
    "RELATED_TO",
)


@dataclass(slots=True)
class RawEntity:
    uuid: str
    name: str
    labels: list[str]
    summary: str
    created_at_ms: int
