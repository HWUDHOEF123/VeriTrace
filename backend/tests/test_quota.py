"""[08][10][F1][F6] Account metering against the live schema in temporary SQLite."""

import asyncio
import sqlite3
from contextlib import closing

import pytest

from app.auth import AuthService
from app.config import Settings
from app.errors import AppError
from app.quota import QuotaLedger, grant_unlimited, identity_connection
from app.v2_main import create_v2_app


@pytest.fixture
def identity_path(tmp_path, monkeypatch):
    path = tmp_path / "auth" / "identity.sqlite3"
    monkeypatch.setattr(Settings, "auth_db_path", property(lambda _: path))
    path.parent.mkdir(mode=0o700)
    # A pre-rollout account has only its original identity row.
    with closing(sqlite3.connect(path)) as conn, conn:
        conn.executescript("""
            CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL,
                username_key TEXT NOT NULL UNIQUE, salt BLOB NOT NULL, password_key BLOB NOT NULL);
            INSERT INTO users VALUES ('old', 'Legacy', 'legacy', x'01', x'02');
        """)
    return path


def balances(ledger):
    with identity_connection(ledger.db_path) as conn:
        return ledger.status(conn, "old").model_dump()


@pytest.mark.asyncio
async def test_identity_store_enables_wal_and_waits_for_writers(identity_path):
    await AuthService(identity_path).ready()
    with identity_connection(identity_path) as conn:
        assert conn.execute("PRAGMA journal_mode").fetchone() == ("wal",)
        assert conn.execute("PRAGMA synchronous").fetchone() == (1,)
        assert conn.execute("PRAGMA busy_timeout").fetchone() == (10000,)


@pytest.mark.asyncio
async def test_boot_reconciliation_refunds_orphans_once(identity_path):
    await AuthService(identity_path).ready()
    settings = Settings(
        _env_file=None,
        app_mode="live",
        auth_required=True,
        deepseek_quota_points=100,
        embedding_quota_tokens=100,
    )
    ledger = QuotaLedger(settings)
    settled, _ = await ledger.reserve("old", "deepseek", 10)
    await ledger.settle(settled, 7)
    deepseek, _ = await ledger.reserve("old", "deepseek", 13, 2)
    embedding, _ = await ledger.reserve("old", "embedding", 19)
    assert balances(ledger)["deepseek_remaining"] == 72
    assert balances(ledger)["embedding_remaining"] == 81

    app = create_v2_app(
        settings,
        store=object(),
        directory_store=object(),
        case_data_dir=identity_path.parent.parent,
    )
    async with app.router.lifespan_context(app):
        assert balances(ledger)["deepseek_remaining"] == 93
        assert balances(ledger)["embedding_remaining"] == 100

    await ledger.reconcile_stale_reservations()
    await ledger.settle(deepseek, 4)
    await ledger.settle(embedding, 8)
    assert balances(ledger)["deepseek_remaining"] == 93
    assert balances(ledger)["embedding_remaining"] == 100
    with identity_connection(identity_path) as conn:
        assert conn.execute(
            "SELECT count(*) FROM quota_reservations WHERE settled=1 AND actual_units=0"
        ).fetchone() == (2,)


@pytest.mark.asyncio
async def test_quota_migration_and_weighted_receipts(identity_path):
    await AuthService(identity_path).ready()
    assert identity_path.stat().st_mode & 0o777 == 0o600
    settings = Settings(
        _env_file=None, deepseek_quota_points=20, embedding_quota_tokens=10
    )
    ledger = QuotaLedger(settings)
    assert balances(ledger) == {
        "unlimited": False,
        "deepseek_remaining": 20,
        "embedding_remaining": 10,
    }

    receipt, approved = await ledger.reserve("old", "deepseek", 7, 10)
    assert receipt and approved == 3
    assert balances(ledger)["deepseek_remaining"] == 1
    with pytest.raises(AppError) as exc:
        await ledger.reserve("old", "deepseek", 1, 1)
    assert (exc.value.status_code, exc.value.code, exc.value.details) == (
        429,
        "invalid_state",
        {"reason": "deepseek_quota_exhausted"},
    )

    await AuthService(identity_path).ready()
    restarted = QuotaLedger(settings)
    assert balances(restarted)["deepseek_remaining"] == 1
    await asyncio.gather(*(restarted.settle(receipt, 11) for _ in range(4)))
    assert balances(restarted)["deepseek_remaining"] == 9

    receipt, _ = await restarted.reserve("old", "deepseek", 1)
    await restarted.settle(receipt, 12)
    assert balances(restarted)["deepseek_remaining"] == 0
    with pytest.raises(AppError, match="quota exhausted"):
        await restarted.reserve("old", "deepseek", 1)

    receipt, _ = await restarted.reserve("old", "embedding", 4)
    await restarted.settle(receipt, None)
    await restarted.settle(receipt, 0)
    assert balances(restarted)["embedding_remaining"] == 6
    receipt, _ = await restarted.reserve("old", "embedding", 6)
    await restarted.settle(receipt, 0)
    assert balances(restarted)["embedding_remaining"] == 6


@pytest.mark.asyncio
async def test_parallel_quota_admission_and_upgrade(identity_path):
    await AuthService(identity_path).ready()
    settings = Settings(_env_file=None, embedding_quota_tokens=10)
    with pytest.raises(AppError) as exc:
        await QuotaLedger(settings).reserve("missing", "embedding", 1)
    assert exc.value.code == "unauthorized"

    results = await asyncio.gather(
        *(QuotaLedger(settings).reserve("old", "embedding", 6) for _ in range(5)),
        return_exceptions=True,
    )
    accepted = [result for result in results if isinstance(result, tuple)]
    assert len(accepted) == 1 and accepted[0][0] and accepted[0][1] == 0
    assert all(
        isinstance(error, AppError)
        and error.status_code == 429
        and error.details == {"reason": "embedding_quota_exhausted"}
        for error in results
        if not isinstance(error, tuple)
    )

    ledger = QuotaLedger(settings)
    with identity_connection(identity_path) as conn:
        grant_unlimited(conn, "old")
    await ledger.settle(accepted[0][0], 8)
    assert balances(ledger) == {
        "unlimited": True,
        "deepseek_remaining": None,
        "embedding_remaining": None,
    }
    assert await ledger.reserve("old", "deepseek", 1, 10) == (None, 10)
