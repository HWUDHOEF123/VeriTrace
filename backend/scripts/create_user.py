"""Provision a local VeriTrace account in the configured identity database [13]."""

from __future__ import annotations

import argparse
import asyncio
import sys
from getpass import getpass
from pathlib import Path

from pydantic import ValidationError

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.auth import AuthService
from app.config import get_settings
from app.errors import AppError
from app.v2_schemas import Credentials


async def create_user(credentials: Credentials) -> None:
    service = AuthService(get_settings().auth_db_path)
    await service.ready()
    user = await service.create_user(credentials)
    print(f"Created account {user.username}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("username")
    args = parser.parse_args()
    password = getpass("Password: ")
    if password != getpass("Confirm password: "):
        parser.error("Passwords do not match")
    try:
        credentials = Credentials(username=args.username, password=password)
    except ValidationError:
        parser.error("Invalid username or password")
    try:
        asyncio.run(create_user(credentials))
    except AppError as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
