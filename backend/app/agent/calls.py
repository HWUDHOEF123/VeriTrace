"""Validate the shared F6 function schemas before dispatch."""

import json
from dataclasses import dataclass
from typing import Any

from app.agent.tools.base import ToolError, ToolSpec
from app.agent.tools.specs import ACT_ARGUMENT_SCHEMAS

_TYPES = {"object": dict, "array": list, "string": str, "boolean": bool, "integer": int}


def _matches(value: Any, schema: dict) -> bool:
    if variants := schema.get("anyOf"):
        return any(_matches(value, variant) for variant in variants)
    if type(value) is not _TYPES[schema["type"]]:
        return False
    if "enum" in schema and value not in schema["enum"]:
        return False
    if isinstance(value, int) and type(value) is not bool:
        if "minimum" in schema and value < schema["minimum"]:
            return False
        if "maximum" in schema and value > schema["maximum"]:
            return False
    if isinstance(value, dict):
        properties = schema["properties"]
        return set(
            schema.get("required", ())
        ) <= value.keys() <= properties.keys() and all(
            _matches(item, properties[key]) for key, item in value.items()
        )
    if isinstance(value, list):
        return all(_matches(item, schema["items"]) for item in value)
    return True


def _bad_constant(value: str) -> None:
    raise ValueError(f"Non-JSON constant {value}")


@dataclass(frozen=True)
class Call:
    id: str
    name: str
    args: dict
    error: ToolError | None

    @classmethod
    def parse(cls, native: dict, specs: dict[str, ToolSpec]) -> "Call":
        function = native["function"]
        name = function["name"]
        args = {}
        error = None
        try:
            spec = specs.get(name)
            if spec is None:
                error = ToolError(
                    code="unavailable_tool",
                    message="Tool unavailable",
                    summary_zh="工具不可用。",
                )
            else:
                value = json.loads(function["arguments"], parse_constant=_bad_constant)
                if not _matches(value, spec.parameters):
                    raise ValueError("Invalid tool parameters")
                if name == "act" and not _matches(
                    value["args"], ACT_ARGUMENT_SCHEMAS[value["kind"]]
                ):
                    raise ValueError("Invalid operation parameters")
                args = value
        except (ValueError, RecursionError):
            error = ToolError(
                code="invalid_arguments",
                message="Invalid tool arguments",
                summary_zh="工具参数无效。",
            )
        return cls(native["id"], name, args, error)


def function_specs(specs: dict[str, ToolSpec]) -> list[dict]:
    return [
        {
            "type": "function",
            "function": {
                "name": spec.name,
                "description": spec.description,
                "parameters": spec.parameters,
            },
        }
        for spec in specs.values()
    ]
