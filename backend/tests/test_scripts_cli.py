"""Verify the worktree bootstrap and live source-drop CLI contracts."""

import os
import shutil
import subprocess
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from uuid import uuid4

import httpx
import pytest

from scripts.drop_source import resolve_case_id


def _case(case_id, name="Scenario A", *, read_only=False, deletion_pending=False):
    return {
        "id": case_id,
        "name": name,
        "template": "general",
        "read_only": read_only,
        "deletion_pending": deletion_pending,
    }


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("cases", "case_id", "expected", "error"),
    [
        ([_case("sample", read_only=True), _case("live")], None, "live", None),
        ([_case("sample", read_only=True)], None, None, "No writable case"),
        ([_case("unrelated", "Different name")], None, None, "No writable case"),
        ([_case("a"), _case("b")], None, None, "Ambiguous writable cases"),
        ([_case("deleting", deletion_pending=True)], None, None, "No writable case"),
        ([_case("sample", read_only=True)], "sample", None, "is not writable"),
        ([_case("a", "Different name")], "a", "a", None),
    ],
)
async def test_drop_source_resolves_only_the_intended_writable_case(
    cases, case_id, expected, error
):
    requests = []

    def handle(request):
        requests.append(request.url.path)
        assert request.method == "GET"
        if request.url.path == "/api/v1/cases":
            return httpx.Response(200, json=cases)
        matches = [
            case for case in cases if request.url.path.endswith("/" + case["id"])
        ]
        assert len(matches) == 1
        return httpx.Response(200, json=matches[0])

    manifest = {"name": "Scenario A", "template": "general"}
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(handle), base_url="https://example.test"
    ) as client:
        if error:
            with pytest.raises(RuntimeError, match=error):
                await resolve_case_id(client, manifest, case_id)
        else:
            assert await resolve_case_id(client, manifest, case_id) == expected
    path = f"/api/v1/cases/{case_id}" if case_id else "/api/v1/cases"
    assert requests == [path]


@pytest.mark.parametrize("exhausted", [False, True])
def test_bootstrap_port_allocation(tmp_path, exhausted):
    script = Path(__file__).resolve().parents[1] / "scripts" / "bootstrap_worktree.sh"
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    commands = {
        "uv": "exit 0",
        "id": f"echo test-{uuid4().hex}",
        "lsof": 'case "$2" in -iTCP:8001|-iTCP:5174) exit 1;; esac\nexit 0'
        if exhausted
        else "exit 1",
        "git": 'sleep 0.2\ncat "$VERITRACE_TEST_WORKTREES"',
    }
    for name, command in commands.items():
        tool = bin_dir / name
        tool.write_text(f"#!/bin/sh\n{command}\n")
        tool.chmod(0o755)

    worktrees = [tmp_path / "first worktree", tmp_path / "second worktree"]
    worktree_list = tmp_path / "worktrees"
    worktree_list.write_text("".join(f"worktree {path}\n\n" for path in worktrees))
    for worktree in worktrees:
        backend = worktree / "backend"
        backend.joinpath("scripts").mkdir(parents=True)
        worktree.joinpath(".git").touch()
        shutil.copyfile(script, backend / "scripts" / script.name)
        python = backend / "venv" / "bin" / "python"
        python.parent.mkdir(parents=True)
        python.write_text("#!/bin/sh\nexit 0\n")
        python.chmod(0o755)

    def bootstrap(worktree):
        return subprocess.run(
            ["bash", f"backend/scripts/{script.name}"],
            cwd=worktree,
            env=os.environ
            | {
                "PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}",
                "VERITRACE_TEST_WORKTREES": str(worktree_list),
            },
            capture_output=True,
            check=False,
            text=True,
            timeout=15,
        )

    if exhausted:
        (worktrees[1] / "backend" / ".env.local").write_text("FRONTEND_PORT=5174\n")
        result = bootstrap(worktrees[0])
        assert result.returncode != 0
        assert "No free worktree port pair" in result.stderr
        assert not (worktrees[0] / "backend" / ".env.local").exists()
    else:
        with ThreadPoolExecutor(max_workers=2) as executor:
            results = list(executor.map(bootstrap, worktrees))
        assert all(result.returncode == 0 for result in results), results
        ports = {
            tuple(
                line
                for line in (path / "backend" / ".env.local").read_text().splitlines()
                if line.startswith(("API_PORT=", "FRONTEND_PORT="))
            )
            for path in worktrees
        }
        assert ports == {
            ("API_PORT=8001", "FRONTEND_PORT=5174"),
            ("API_PORT=8002", "FRONTEND_PORT=5175"),
        }
