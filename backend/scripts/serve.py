"""Serve the VeriTrace API and a built frontend from a single loopback origin [13]."""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

import uvicorn
from fastapi import FastAPI
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import ValidationError

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.config import REPO_DIR, Settings, get_settings, validate_shared_auth
from app.v2_main import create_v2_app


def validate_deployment(settings: Settings, *, shared: bool) -> None:
    if settings.api_host != "127.0.0.1":
        raise ValueError("API_HOST 只能设置为回环地址 127.0.0.1。")
    if not 1 <= settings.api_port <= 65535:
        raise ValueError("API_PORT 必须为 1 至 65535 之间的端口号。")
    validate_shared_auth(settings, shared=shared)


def create_production_app(settings: Settings, frontend_dist: Path) -> FastAPI:
    index = frontend_dist / "index.html"
    if not index.is_file():
        raise ValueError(f"找不到前端构建产物 {index}。请在 frontend 运行 pnpm build。")

    app = create_v2_app(settings)

    @app.api_route("/cases", methods=["GET", "HEAD"], include_in_schema=False)
    @app.api_route(
        "/cases/{case_path:path}", methods=["GET", "HEAD"], include_in_schema=False
    )
    async def case_page() -> FileResponse:
        return FileResponse(index)

    app.mount("/", StaticFiles(directory=frontend_dist, html=True))
    return app


def main() -> int:
    parser = argparse.ArgumentParser(description="启动 VeriTrace 同源服务。")
    parser.add_argument(
        "--frontend-dist", type=Path, default=REPO_DIR / "frontend" / "dist"
    )
    parser.add_argument("--shared", action="store_true", help="强制校验共享部署配置。")
    args = parser.parse_args()

    try:
        settings = get_settings()
        validate_deployment(settings, shared=args.shared)
        app = create_production_app(settings, args.frontend_dist.resolve())
    except ValidationError as exc:
        fields = ", ".join(
            str(error["loc"][0]).upper() for error in exc.errors(include_input=False)
        )
        parser.error(f"配置无效，请检查以下环境变量：{fields}。")
    except ValueError as exc:
        parser.error(str(exc))

    server = uvicorn.Server(
        uvicorn.Config(
            app,
            host=settings.api_host,
            port=settings.api_port,
            workers=1,
            proxy_headers=False,
            timeout_graceful_shutdown=10,
        )
    )
    try:
        server.run()
    except SystemExit:
        if server.started:
            raise
    if server.started:
        return 0
    print("VeriTrace 启动失败，请检查端口占用与 Neo4j 连接。", file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
