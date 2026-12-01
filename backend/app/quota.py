"""[08][10][F1][F6] Durable per-account provider usage in the identity database."""

from __future__ import annotations

import asyncio
import sqlite3
from collections.abc import Iterator
from contextlib import closing, contextmanager
from pathlib import Path
from typing import Literal
from uuid import uuid4

from pydantic import BaseModel

from app.config import Settings
from app.errors import AppError

Pool = Literal["deepseek", "embedding"]
DEEPSEEK_OUTPUT_WEIGHT = 4

QUOTA_SCHEMA = """
    CREATE TABLE IF NOT EXISTS account_quota (
        user_id TEXT PRIMARY KEY REFERENCES users(id),
        unlimited INTEGER NOT NULL DEFAULT 0,
        deepseek_used INTEGER NOT NULL DEFAULT 0,
        embedding_used INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS quota_reservations (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES account_quota(user_id),
        pool TEXT NOT NULL CHECK (pool IN ('deepseek', 'embedding')),
        estimated_units INTEGER NOT NULL,
        actual_units INTEGER,
        settled INTEGER NOT NULL DEFAULT 0
    );
"""


class QuotaStatus(BaseModel):
    unlimited: bool
    deepseek_remaining: int | None
    embedding_remaining: int | None


@contextmanager
def identity_connection(path: Path) -> Iterator[sqlite3.Connection]:
    with closing(sqlite3.connect(path, timeout=10.0)) as conn, conn:
        conn.execute("PRAGMA busy_timeout=10000")
        conn.execute("PRAGMA synchronous=NORMAL")
        conn.execute("PRAGMA foreign_keys=ON")
        yield conn


def grant_unlimited(conn: sqlite3.Connection, owner_id: str) -> None:
    conn.execute(
        """
        INSERT INTO account_quota(user_id, unlimited) VALUES(?, 1)
        ON CONFLICT(user_id) DO UPDATE SET unlimited=1
        """,
        (owner_id,),
    )


def _account_usage(conn: sqlite3.Connection, owner_id: str) -> tuple[int, int, int]:
    row = conn.execute(
        """
        SELECT coalesce(q.unlimited, 0), coalesce(q.deepseek_used, 0),
               coalesce(q.embedding_used, 0)
        FROM users u LEFT JOIN account_quota q ON q.user_id=u.id WHERE u.id=?
        """,
        (owner_id,),
    ).fetchone()
    if row is None:
        raise AppError(401, "unauthorized", "Authentication required")
    return row


class QuotaLedger:
    """Reserve under a write lock and reconcile through a single receipt transition."""

    def __init__(self, settings: Settings, *, db_path: Path | None = None):
        self.db_path = settings.auth_db_path if db_path is None else db_path
        self.deepseek_points = settings.deepseek_quota_points
        self.embedding_tokens = settings.embedding_quota_tokens

    async def reconcile_stale_reservations(self) -> None:
        """Refund unfinished reservations before the namespace's sole API process serves."""
        await asyncio.to_thread(self._refund_unsettled)

    def _refund_unsettled(self) -> None:
        with identity_connection(self.db_path) as conn:
            conn.execute("BEGIN IMMEDIATE")
            for pool in ("deepseek", "embedding"):
                conn.execute(
                    f"""
                    UPDATE account_quota SET {pool}_used={pool}_used-stale.units
                    FROM (
                        SELECT user_id, sum(estimated_units) AS units
                        FROM quota_reservations
                        WHERE settled=0 AND pool=?
                        GROUP BY user_id
                    ) AS stale
                    WHERE account_quota.user_id=stale.user_id
                    """,
                    (pool,),
                )
            conn.execute(
                "UPDATE quota_reservations SET settled=1, actual_units=0 WHERE settled=0"
            )

    def status(self, conn: sqlite3.Connection, owner_id: str) -> QuotaStatus:
        unlimited, deepseek_used, embedding_used = _account_usage(conn, owner_id)
        return QuotaStatus(
            unlimited=bool(unlimited),
            deepseek_remaining=None
            if unlimited
            else max(0, self.deepseek_points - deepseek_used),
            embedding_remaining=None
            if unlimited
            else max(0, self.embedding_tokens - embedding_used),
        )

    async def reserve(
        self, owner_id: str, pool: Pool, input_units: int, max_output_tokens: int = 0
    ) -> tuple[str | None, int]:
        if pool not in ("deepseek", "embedding"):
            raise ValueError("Unknown quota pool")
        if (
            input_units < 0
            or max_output_tokens < 0
            or (pool == "embedding" and max_output_tokens)
        ):
            raise ValueError("Invalid quota reservation units")
        return await asyncio.to_thread(
            self._reserve, owner_id, pool, input_units, max_output_tokens
        )

    def _reserve(
        self, owner_id: str, pool: Pool, input_units: int, max_output_tokens: int
    ) -> tuple[str | None, int]:
        with identity_connection(self.db_path) as conn:
            conn.execute("BEGIN IMMEDIATE")
            unlimited, deepseek_used, embedding_used = _account_usage(conn, owner_id)
            if unlimited:
                return None, max_output_tokens

            available = (
                self.deepseek_points - deepseek_used
                if pool == "deepseek"
                else self.embedding_tokens - embedding_used
            )
            minimum = input_units + (DEEPSEEK_OUTPUT_WEIGHT if max_output_tokens else 0)
            if available < minimum:
                raise AppError(
                    429,
                    "invalid_state",
                    "Provider quota exhausted",
                    {"reason": f"{pool}_quota_exhausted"},
                )
            approved = min(
                max_output_tokens, (available - input_units) // DEEPSEEK_OUTPUT_WEIGHT
            )
            estimated = input_units + DEEPSEEK_OUTPUT_WEIGHT * approved
            receipt_id = uuid4().hex
            conn.execute(
                "INSERT INTO account_quota(user_id) VALUES(?) ON CONFLICT DO NOTHING",
                (owner_id,),
            )
            conn.execute(
                f"UPDATE account_quota SET {pool}_used={pool}_used+? WHERE user_id=?",
                (estimated, owner_id),
            )
            conn.execute(
                "INSERT INTO quota_reservations(id, user_id, pool, estimated_units) VALUES(?, ?, ?, ?)",
                (receipt_id, owner_id, pool, estimated),
            )
            return receipt_id, approved

    async def settle(self, receipt_id: str | None, actual_units: int | None) -> None:
        if actual_units is not None and actual_units < 0:
            raise ValueError("Invalid quota settlement units")
        if receipt_id is not None:
            await asyncio.to_thread(self._settle, receipt_id, actual_units)

    def _settle(self, receipt_id: str, actual_units: int | None) -> None:
        with identity_connection(self.db_path) as conn:
            row = conn.execute(
                """
                UPDATE quota_reservations SET settled=1, actual_units=?
                WHERE id=? AND settled=0 RETURNING user_id, pool, estimated_units
                """,
                (actual_units, receipt_id),
            ).fetchone()
            if row is not None and actual_units is not None:
                owner_id, pool, estimated_units = row
                conn.execute(
                    f"UPDATE account_quota SET {pool}_used={pool}_used+? WHERE user_id=?",
                    (actual_units - estimated_units, owner_id),
                )
