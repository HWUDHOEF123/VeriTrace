"""Keep F1 prompt literals and ontology descriptions independent of demo domains."""

import ast
import re
from pathlib import Path

_DOMAIN_TERMS = re.compile(
    r"\b(?:NVIDIA|CEO|Jensen Huang|executive chairman|Rainy Manor)\b"
    r"|英伟达|黄仁勋|董事|雨夜山庄",
    re.IGNORECASE,
)


def test_f1_application_prompt_text_has_no_demo_vocabulary():
    app = Path(__file__).resolve().parents[1] / "app"
    violations = []
    for path in sorted(app.rglob("*.py")):
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if not isinstance(node, ast.Constant) or not isinstance(node.value, str):
                continue
            # Rule 3A sets the sample case ID in config and never sends it as a prompt.
            if path == app / "config.py" and node.value == "scenario-a-nvidia":
                continue
            if match := _DOMAIN_TERMS.search(node.value):
                violations.append(f"{path.relative_to(app)}:{node.lineno}: {match[0]}")
    assert not violations, "\n".join(violations)
