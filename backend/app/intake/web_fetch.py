"""Fetch public web text and extract source metadata for URL intake [F1]."""

from __future__ import annotations

import asyncio
import codecs
import socket
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from functools import partial
from ipaddress import IPv6Address, ip_address

import httpx
import trafilatura

from app.config import Settings
from app.errors import AppError
from app.intake.web_dns import is_public_address, resolve_with_doh

_TIMEOUT = 15
_MAX_BODY_BYTES = 5 * 1024 * 1024
_MAX_REDIRECTS = 5
_HTML_TYPES = {"text/html", "application/xhtml+xml"}
_PLAIN_TYPES = {"text/plain", "text/markdown"}
_HEADERS = {
    "User-Agent": "VeriTrace/2.1 (+https://veritrace.local)",
    "Accept-Encoding": "identity",
}
_DnsResolver = Callable[[str, int], Awaitable[Sequence[str]]]


@dataclass(frozen=True, slots=True)
class FetchedWebDocument:
    url: str
    text: str
    title: str | None = None
    author: str | None = None
    published_date: str | None = None


def _error(reason: str, message: str) -> AppError:
    return AppError(422, "invalid_state", message, {"reason": reason})


def _parse_url(value: str | httpx.URL) -> httpx.URL:
    try:
        url = httpx.URL(value)
        if (
            url.scheme in {"http", "https"}
            and url.raw_host
            and b"%" not in url.raw_host
            and not url.userinfo
            and (url.port is None or 1 <= url.port <= 65535)
        ):
            return url.copy_with(fragment=None)
    except httpx.InvalidURL:
        pass
    raise _error("invalid_url", "请输入有效的 http:// 或 https:// 网页链接。")


async def _resolve_host(host: str, port: int) -> list[str]:
    results = await asyncio.get_running_loop().getaddrinfo(
        host, port, type=socket.SOCK_STREAM
    )
    return [result[4][0] for result in results]


async def _public_addresses(url: httpx.URL, resolver: _DnsResolver) -> list[str]:
    port = url.port or (443 if url.scheme == "https" else 80)
    addresses = await resolver(url.raw_host.decode("ascii"), port)
    if not addresses:
        raise OSError("No addresses returned for web source")
    public: dict[str, None] = {}
    for value in addresses:
        address = ip_address(value)
        if isinstance(address, IPv6Address) and address.ipv4_mapped is not None:
            address = address.ipv4_mapped
        if not is_public_address(address):
            raise _error("blocked_url", "出于安全限制，不支持抓取内网或本机地址。")
        public[str(address)] = None
    return list(public)


async def _download(
    url: httpx.URL, client: httpx.AsyncClient, resolver: _DnsResolver
) -> tuple[str, str, str, bytes]:
    for redirect_count in range(_MAX_REDIRECTS + 1):
        response = await _connect(url, client, resolver)
        try:
            if response.has_redirect_location:
                if redirect_count == _MAX_REDIRECTS:
                    raise _error("url_fetch_failed", "网页重定向次数过多，无法读取。")
                url = _parse_url(url.join(response.headers["location"]))
                continue
            if response.status_code == 403:
                raise AppError(
                    422,
                    "invalid_state",
                    "网页服务器拒绝访问。",
                    {"reason": "url_fetch_failed", "upstream_status": 403},
                )
            response.raise_for_status()
            media_type = (
                response.headers.get("content-type", "")
                .partition(";")[0]
                .strip()
                .lower()
            )
            if media_type not in _HTML_TYPES | _PLAIN_TYPES:
                raise _error(
                    "unsupported_url_content",
                    "该链接不是网页文本内容，请下载文件后使用「导入文件」导入。",
                )
            # shortcut: require identity encoding until decompression can enforce the byte cap.
            if (
                response.headers.get("content-encoding", "identity").strip().lower()
                != "identity"
            ):
                raise _error("url_fetch_failed", "网页服务器返回了不支持的压缩内容。")
            body = bytearray()
            async for chunk in response.aiter_bytes():
                if len(body) + len(chunk) > _MAX_BODY_BYTES:
                    raise _error("url_fetch_failed", "网页内容超过 5 MiB，无法读取。")
                body.extend(chunk)
            return str(url), media_type, response.encoding or "utf-8", bytes(body)
        finally:
            await response.aclose()
    raise AssertionError("Redirect limit was not enforced")


async def _connect(
    url: httpx.URL, client: httpx.AsyncClient, resolver: _DnsResolver
) -> httpx.Response:
    addresses = await _public_addresses(url, resolver)
    for index, address in enumerate(addresses):
        # Use the checked IP for TCP and retain the hostname for HTTP and TLS.
        request = httpx.Request(
            "GET",
            url.copy_with(host=address),
            headers={**_HEADERS, "Host": url.netloc.decode("ascii")},
            extensions={"sni_hostname": url.raw_host.decode("ascii")},
        )
        try:
            return await client.send(request, stream=True, follow_redirects=False)
        except (httpx.ConnectError, httpx.ConnectTimeout):
            if index == len(addresses) - 1:
                raise
    raise AssertionError("Expected a validated address")


def _extract_html(url: str, body: bytes) -> FetchedWebDocument:
    result = trafilatura.bare_extraction(
        body, url=url, include_comments=False, with_metadata=True
    )
    fields = (
        result
        if isinstance(result, dict)
        else {
            key: getattr(result, key, None)
            for key in ("text", "title", "author", "date")
        }
    )
    return FetchedWebDocument(
        url,
        fields.get("text") or "",
        fields.get("title"),
        fields.get("author"),
        fields.get("date"),
    )


async def fetch_web_source(
    url: str,
    *,
    client: httpx.AsyncClient | None = None,
    resolver: _DnsResolver = _resolve_host,
    settings: Settings | None = None,
) -> FetchedWebDocument:
    """Follow only validated redirects and extract bounded text off the event loop."""
    address = _parse_url(url.strip())
    if settings is not None and settings.web_fetch_doh_url:
        resolver = partial(
            resolve_with_doh,
            system=resolver,
            endpoint=settings.web_fetch_doh_url,
            pools=settings.web_fetch_fake_ip_cidrs,
        )
    try:
        async with asyncio.timeout(_TIMEOUT):
            if client is None:
                # Environment proxies and shared IP connection reuse bypass hostname checks.
                async with httpx.AsyncClient(
                    timeout=httpx.Timeout(_TIMEOUT, connect=_TIMEOUT / 2),
                    trust_env=False,
                    limits=httpx.Limits(max_keepalive_connections=0),
                ) as direct_client:
                    downloaded = await _download(address, direct_client, resolver)
            else:
                downloaded = await _download(address, client, resolver)
            final_url, media_type, encoding, body = downloaded
            if media_type in _HTML_TYPES:
                try:
                    document = await asyncio.to_thread(_extract_html, final_url, body)
                except Exception as exc:
                    raise _error("url_fetch_failed", "无法解析该网页。") from exc
            else:
                try:
                    codecs.lookup(encoding)
                    plain_text = body.decode(encoding, errors="replace")
                except LookupError:
                    plain_text = body.decode("utf-8", errors="replace")
                document = FetchedWebDocument(final_url, plain_text)
    except (TimeoutError, httpx.TimeoutException) as exc:
        raise _error("url_fetch_failed", "读取网页超时，请稍后重试。") from exc
    except (httpx.HTTPError, httpx.InvalidURL, OSError) as exc:
        raise _error(
            "url_fetch_failed", "无法读取该网页，请检查链接是否可访问。"
        ) from exc

    if sum(not char.isspace() for char in document.text) < 20:
        raise _error(
            "url_extract_empty",
            "无法从该网页提取有效正文（可能需要登录、动态渲染或存在访问限制），请复制正文后切至「粘贴文本」导入。",
        )
    return document
