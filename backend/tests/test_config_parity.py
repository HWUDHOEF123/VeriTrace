"""Keep the documented deployment settings aligned with Settings [13]."""

import re

from app.config import BACKEND_DIR, Settings


def test_env_example_matches_settings():
    text = (BACKEND_DIR / ".env.example").read_text()
    keys = set(re.findall(r"^(?:# )?([A-Z][A-Z0-9_]*)=", text, re.MULTILINE))
    replay_only = {"AGENT_PROVIDER", "AGENT_SCRIPT_PATH"}
    assert (
        keys - replay_only - {"VERITRACE_BUILD"}
        == {field.upper() for field in Settings.model_fields} - replay_only
    )
