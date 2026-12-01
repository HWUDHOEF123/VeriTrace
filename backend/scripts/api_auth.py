"""Cookie login for CLI clients attached to an existing VeriTrace API."""

from __future__ import annotations

import os

import httpx


async def authenticate_if_required(client: httpx.AsyncClient) -> None:
    health = await client.get("/api/v1/health", follow_redirects=False)
    health.raise_for_status()
    if health.json().get("auth_required") is not True:
        return

    username = os.environ.get("VERITRACE_USERNAME")
    password = os.environ.get("VERITRACE_PASSWORD")
    if not username or not password:
        raise RuntimeError("Set VERITRACE_USERNAME and VERITRACE_PASSWORD for this API")

    url = client.base_url
    if url.scheme != "https" and url.host not in {"localhost", "127.0.0.1", "::1"}:
        raise RuntimeError("Authentication requires HTTPS or a loopback API URL")
    try:
        login = await client.post(
            "/api/v1/auth/login",
            json={"username": username, "password": password},
            follow_redirects=False,
        )
    except httpx.HTTPError:
        raise RuntimeError("Could not reach the API login endpoint") from None
    if login.status_code != 200:
        raise RuntimeError(f"API login failed (HTTP {login.status_code})")
