"""VeriTrace core POLE+ entity and relation ontology."""

from __future__ import annotations

from collections.abc import Collection

from pydantic import BaseModel, Field

from app.graph_types import CORE_ENTITY_TYPE_ORDER, CORE_RELATION_TYPES

DEFAULT_GRAPHITI_EDGE_NAME = "RELATES_TO"
MAX_AUTO_TAGS = 3
MAX_AUTO_TAG_LENGTH = 24

VALID_MODALITIES: frozenset[str] = frozenset(
    {"stated", "planned", "denied", "suspected"}
)


def canonicalize_relation_name(
    name: str | None,
    allowed_relations: Collection[str] | None = None,
) -> str:
    """Normalize Graphiti edge names to canonical VeriTrace SCREAMING_SNAKE_CASE."""
    cleaned = (name or "").strip().upper()
    if not cleaned or cleaned == DEFAULT_GRAPHITI_EDGE_NAME:
        return "RELATED_TO"
    if allowed_relations is not None and cleaned not in allowed_relations:
        return "RELATED_TO"
    return cleaned


# ---------------------------------------------------------------------------
# Core entity types (fieldless per M0 finding #1 to avoid per-entity LLM
# extract_attributes calls and Neo4j nested-map CypherTypeError).
# ---------------------------------------------------------------------------


class Person(BaseModel):
    """Individuals such as staff, officials, witnesses, participants, or named characters."""


class Organization(BaseModel):
    """Institutions, authorities, companies, agencies, families, or other organized groups."""


class Location(BaseModel):
    """Places such as jurisdictions, cities, sites, buildings, rooms, or physical addresses."""


class Object(BaseModel):
    """Physical or digital items: equipment, hosts, IP addresses, domains, accounts, processes, files, hashes, contracts, assets, or exhibits."""


class Event(BaseModel):
    """Actions, meetings, transactions, investigations, incidents, or transitions."""


class Concept(BaseModel):
    """Abstract topics, policies, technologies, motives, obligations, rules, or contract clauses."""


CORE_ENTITY_TYPES: dict[str, type[BaseModel]] = {
    "Person": Person,
    "Organization": Organization,
    "Location": Location,
    "Object": Object,
    "Event": Event,
    "Concept": Concept,
}
assert tuple(CORE_ENTITY_TYPES.keys()) == CORE_ENTITY_TYPE_ORDER


# ---------------------------------------------------------------------------
# Core edge attribute models
# ---------------------------------------------------------------------------


class AffiliatedWith(BaseModel):
    """Role or membership linking a person or organization to an organization."""

    role: str | None = Field(
        default=None,
        description="Role, title, or membership (e.g. representative, officer, member).",
    )


class SocialTie(BaseModel):
    """Personal, familial, romantic, friendly, hostile, or business-partner tie."""

    kind: str | None = Field(
        default=None,
        description="Relationship kind (family, romantic, friendship, enmity, business partner).",
    )


class LocatedAt(BaseModel):
    """Whereabouts of a person or object at a location during the event-time interval."""


class ParticipatedIn(BaseModel):
    """Participation of an entity in an event."""

    role: str | None = Field(
        default=None,
        description="Participation role (initiator, victim, witness, party, speaker).",
    )


class OccurredAt(BaseModel):
    """Location where an event took place."""


class Owns(BaseModel):
    """Ownership, control, or possession of an asset, object, or organization."""


class Transferred(BaseModel):
    """Flow or transfer of money, goods, shares, or information."""

    item: str | None = Field(default=None, description="Item or asset transferred.")
    amount: str | None = Field(
        default=None, description="Amount or quantity transferred."
    )


class CommunicatedWith(BaseModel):
    """Direct contact or communication between parties."""

    channel: str | None = Field(
        default=None,
        description="Communication channel (meeting, phone, letter, email, summons).",
    )


class Caused(BaseModel):
    """Causal link between events or conditions."""


class Investigates(BaseModel):
    """Formal or informal investigation, inquiry, or review of a party or event."""


class RelatedTo(BaseModel):
    """Fallback general relation when no more specific relation type applies."""


CORE_EDGE_TYPES: dict[str, type[BaseModel]] = {
    "AFFILIATED_WITH": AffiliatedWith,
    "SOCIAL_TIE": SocialTie,
    "LOCATED_AT": LocatedAt,
    "PARTICIPATED_IN": ParticipatedIn,
    "OCCURRED_AT": OccurredAt,
    "OWNS": Owns,
    "TRANSFERRED": Transferred,
    "COMMUNICATED_WITH": CommunicatedWith,
    "CAUSED": Caused,
    "INVESTIGATES": Investigates,
    "RELATED_TO": RelatedTo,
}
assert tuple(CORE_EDGE_TYPES.keys()) == CORE_RELATION_TYPES

_ENTITY_ENTITY_CORE_RELATIONS: tuple[str, ...] = tuple(
    rel for rel in CORE_RELATION_TYPES if rel not in ("PARTICIPATED_IN", "OCCURRED_AT")
)

CORE_EDGE_TYPE_MAP: dict[tuple[str, str], list[str]] = {
    ("Entity", "Entity"): list(_ENTITY_ENTITY_CORE_RELATIONS),
    ("Person", "Event"): ["PARTICIPATED_IN"],
    ("Organization", "Event"): ["PARTICIPATED_IN"],
    ("Object", "Event"): ["PARTICIPATED_IN"],
    ("Event", "Location"): ["OCCURRED_AT"],
    ("Event", "Organization"): ["OCCURRED_AT"],
}
