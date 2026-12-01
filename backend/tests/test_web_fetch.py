"""Offline DNS, streaming and extraction tests for F1 URL intake."""

import asyncio
import socket
from unittest.mock import AsyncMock, Mock

import dns.message
import dns.rrset
import httpx
import pytest

from app.config import Settings
from app.errors import AppError
from app.intake import web_fetch

pytestmark = pytest.mark.asyncio
_URL = "https://publisher.example/news/item"
_PUBLIC_IP = "93.184.216.34"
_BODY = "The inspectors completed the annual survey and submitted their report."


async def _resolve_public(host, port):
    return [_PUBLIC_IP]


async def test_f1_archive_replay_is_fetched_as_ordinary_public_text():
    url = "https://arquivo.pt/noFrame/replay/20090709033948id_/https://if.ufrgs.br/einstein"

    def handler(request):
        assert request.url.host == _PUBLIC_IP
        assert request.headers["Host"] == "arquivo.pt"
        assert request.url.raw_path == httpx.URL(url).raw_path
        return httpx.Response(
            200,
            text=_BODY,
            headers={
                "Content-Type": "text/plain",
                "Memento-Datetime": "Thu, 09 Jul 2009 03:39:48 GMT",
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        doc = await web_fetch.fetch_web_source(
            url, client=client, resolver=_resolve_public
        )
    assert doc == web_fetch.FetchedWebDocument(url, _BODY)


async def _check_error(url, handler, reason, *, resolver=_resolve_public):
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        with pytest.raises(AppError) as caught:
            await web_fetch.fetch_web_source(url, client=client, resolver=resolver)
    assert (caught.value.status_code, caught.value.code, caught.value.details) == (
        422,
        "invalid_state",
        {"reason": reason},
    )


@pytest.mark.parametrize(
    ("url", "addresses"),
    [
        ("http://localhost/", ["127.0.0.1", "::1"]),
        ("http://127.0.0.1/", ["127.0.0.1"]),
        ("http://10.8.0.1/", ["10.8.0.1"]),
        ("http://169.254.169.254/", ["169.254.169.254"]),
        ("http://[::1]/", ["::1"]),
        ("http://[::ffff:127.0.0.1]/", ["::ffff:127.0.0.1"]),
        (_URL, [_PUBLIC_IP, "192.168.1.1"]),
        (_URL, ["ff02::1"]),
    ],
)
async def test_f1_blocks_non_public_dns_answers(url, addresses):
    handler = Mock()
    resolver = AsyncMock(return_value=addresses)
    await _check_error(url, handler, "blocked_url", resolver=resolver)
    handler.assert_not_called()


@pytest.mark.parametrize("address", ["64:ff9b::a00:1", "64:ff9b:1::a00:1"])
async def test_f1_blocks_nat64_private_ipv4(address):
    handler = Mock()
    resolver = AsyncMock(return_value=[address])
    await _check_error(_URL, handler, "blocked_url", resolver=resolver)
    handler.assert_not_called()


async def test_f1_keeps_validated_public_nat64_ipv6_for_connection():
    address = "64:ff9b::808:808"
    resolver = AsyncMock(return_value=[address])

    def handler(request):
        assert request.url.host == address
        assert request.headers["Host"] == "publisher.example"
        return httpx.Response(200, headers={"Content-Type": "text/plain"}, text=_BODY)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        document = await web_fetch.fetch_web_source(
            _URL, client=client, resolver=resolver
        )
    assert document.text == _BODY


@pytest.mark.parametrize(
    "url", ["file:///tmp/page.html", "http:///no-host", "https://["]
)
async def test_f1_rejects_invalid_or_non_http_urls_before_dns(url):
    resolver = AsyncMock()
    handler = Mock()
    await _check_error(url, handler, "invalid_url", resolver=resolver)
    resolver.assert_not_awaited()
    handler.assert_not_called()


async def test_f1_checks_redirect_target_before_connecting():
    resolver = AsyncMock(side_effect=[[_PUBLIC_IP], ["10.0.0.2"]])
    handler = Mock(
        return_value=httpx.Response(
            302, headers={"Location": "http://private.example/"}
        )
    )
    await _check_error(_URL, handler, "blocked_url", resolver=resolver)
    assert [call.args for call in resolver.await_args_list] == [
        ("publisher.example", 443),
        ("private.example", 80),
    ]
    assert handler.call_count == 1


async def test_f1_redirects_are_bounded():
    handler = Mock(return_value=httpx.Response(302, headers={"Location": "/moved"}))
    await _check_error(_URL, handler, "url_fetch_failed")
    assert handler.call_count == 6


async def test_f1_can_fall_back_to_another_validated_address():
    ipv6 = "2606:4700::1111"
    resolver = AsyncMock(return_value=[ipv6, _PUBLIC_IP])
    connected = []

    def handler(request):
        connected.append(request.url.host)
        assert request.url.port == 8443
        assert request.headers["Host"] == "publisher.example:8443"
        if request.url.host == ipv6:
            raise httpx.ConnectError("IPv6 unavailable")
        return httpx.Response(200, headers={"Content-Type": "text/plain"}, text=_BODY)

    url = "https://publisher.example:8443/news/item"
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        document = await web_fetch.fetch_web_source(
            url, client=client, resolver=resolver
        )
    assert document.url == url and connected == [ipv6, _PUBLIC_IP]
    resolver.assert_awaited_once_with("publisher.example", 8443)


async def test_f1_html_extraction_keeps_metadata_and_final_url(monkeypatch):
    html = f"""<!doctype html><html><head><meta charset="utf-8">
    <title>Annual survey</title><meta name="author" content="Li Chen">
    <meta property="article:published_time" content="2024-06-01T09:00:00+08:00">
    </head><body><nav>Homepage | Products | Contact</nav><article>
    <h1>Annual survey</h1><p>{_BODY}</p>
    <p>The report documents recent changes and recommends another review after winter.
    The committee will use the findings to plan the next round of inspections.</p>
    </article></body></html>"""
    resolver = AsyncMock(
        return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, "", (_PUBLIC_IP, 443))]
    )
    monkeypatch.setattr(asyncio.get_running_loop(), "getaddrinfo", resolver)

    def handler(request):
        assert request.url.host == _PUBLIC_IP
        assert request.headers["Host"] == "publisher.example"
        assert request.extensions["sni_hostname"] == "publisher.example"
        if request.url.path == "/news/item":
            return httpx.Response(302, headers={"Location": "./final?print=1"})
        assert request.url.path == "/news/final"
        assert request.url.query == b"print=1"
        return httpx.Response(200, headers={"Content-Type": "text/html"}, text=html)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        document = await web_fetch.fetch_web_source(_URL, client=client)
    assert document.url == "https://publisher.example/news/final?print=1"
    assert (document.title, document.author, document.published_date) == (
        "Annual survey",
        "Li Chen",
        "2024-06-01",
    )
    assert (
        _BODY in document.text and "Homepage | Products | Contact" not in document.text
    )
    assert resolver.await_count == 2
    resolver.assert_awaited_with("publisher.example", 443, type=socket.SOCK_STREAM)


async def test_f1_accepts_trafilatura_dict_results(monkeypatch):
    extract = Mock(return_value={"text": _BODY, "title": "Report"})
    monkeypatch.setattr(web_fetch.trafilatura, "bare_extraction", extract)
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(
            lambda _: httpx.Response(
                200, headers={"Content-Type": "application/xhtml+xml"}, text="<html/>"
            )
        )
    ) as client:
        document = await web_fetch.fetch_web_source(
            _URL, client=client, resolver=_resolve_public
        )
    assert document == web_fetch.FetchedWebDocument(_URL, _BODY, "Report")


@pytest.mark.parametrize("media_type", ["text/plain", "text/markdown"])
async def test_f1_passes_through_plain_text_with_http_charset(media_type):
    text = f"# Résumé\n\n{_BODY}\n"
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(
            lambda _: httpx.Response(
                200,
                headers={"Content-Type": f"{media_type}; charset=iso-8859-1"},
                content=text.encode("iso-8859-1"),
            )
        )
    ) as client:
        document = await web_fetch.fetch_web_source(
            _URL, client=client, resolver=_resolve_public
        )
    assert document == web_fetch.FetchedWebDocument(_URL, text)


@pytest.mark.parametrize(
    ("status", "media", "text", "reason"),
    [
        (200, "text/html", "<html><div id='app'></div></html>", "url_extract_empty"),
        (
            200,
            "text/plain",
            " a b c \n d e f g h i j k l m n o p q r s ",
            "url_extract_empty",
        ),
        (200, "application/pdf", "PDF", "unsupported_url_content"),
        (503, "text/html", "Server error", "url_fetch_failed"),
    ],
)
async def test_f1_unreadable_pages_return_domain_errors(status, media, text, reason):
    def handler(_):
        return httpx.Response(status, headers={"Content-Type": media}, text=text)

    await _check_error(_URL, handler, reason)


@pytest.mark.parametrize("error", [httpx.ConnectTimeout, httpx.ConnectError])
async def test_f1_network_failures_return_domain_errors(error):
    await _check_error(_URL, Mock(side_effect=error("unavailable")), "url_fetch_failed")


async def test_f1_large_responses_stop_streaming_at_cap():
    class LargeBody(httpx.AsyncByteStream):
        read = 0
        closed = False

        async def __aiter__(self):
            for _ in range(10):
                self.read += 1
                yield b"x" * (1024 * 1024)

        async def aclose(self):
            self.closed = True

    stream = LargeBody()

    def handler(_):
        return httpx.Response(
            200, headers={"Content-Type": "text/plain"}, stream=stream
        )

    await _check_error(_URL, handler, "url_fetch_failed")
    assert stream.read == 6 and stream.closed


_DOH = "https://1.1.1.1/dns-query"
_HOST = "publisher.news"


def _repair_settings():
    return Settings(web_fetch_doh_url=_DOH, web_fetch_fake_ip_cidrs="198.18.0.0/16")


def _mock_dns(monkeypatch, answer):
    async def respond(_transport, request):
        assert request.method == "POST" and str(request.url) == _DOH
        assert request.headers["content-type"] == "application/dns-message"
        assert not {"cookie", "authorization", "referer"} & request.headers.keys()
        query = dns.message.from_wire(request.content)
        assert query.question[0].name.to_text() == _HOST + "."
        return await answer(query)

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", respond)


def _reply(message):
    return httpx.Response(
        200,
        content=message.to_wire(),
        headers={"Content-Type": "application/dns-message"},
    )


async def test_f1_fake_ip_rechecks_each_hop_and_pins_terminal_cname(monkeypatch):
    family_calls = []
    both_started = asyncio.Event()

    async def answer(query):
        kind = query.question[0].rdtype.name
        family_calls.append(kind)
        if len(family_calls) % 2 == 0:
            both_started.set()
        await asyncio.wait_for(both_started.wait(), 1)
        response = dns.message.make_response(query)
        response.additional.append(
            dns.rrset.from_text("glue.cdn.net.", 60, "IN", "A", "127.0.0.1")
        )
        response.answer.append(
            dns.rrset.from_text(_HOST + ".", 60, "IN", "CNAME", "edge.cdn.net.")
        )
        if kind == "A":
            response.answer.append(
                dns.rrset.from_text("edge.cdn.net.", 60, "IN", "A", _PUBLIC_IP)
            )
        return _reply(response)

    _mock_dns(monkeypatch, answer)

    def target(request):
        assert request.url.host == _PUBLIC_IP
        assert request.headers["Host"] == request.extensions["sni_hostname"] == _HOST
        if request.url.path == "/start":
            return httpx.Response(302, headers={"location": "/story?secret=token"})
        return httpx.Response(200, headers={"content-type": "text/plain"}, text=_BODY)

    system = AsyncMock(return_value=["198.18.0.1", "198.18.255.9"])
    async with httpx.AsyncClient(transport=httpx.MockTransport(target)) as client:
        doc = await web_fetch.fetch_web_source(
            f"https://{_HOST}/start",
            client=client,
            resolver=system,
            settings=_repair_settings(),
        )
    assert doc.url == f"https://{_HOST}/story?secret=token" and doc.text == _BODY
    assert (
        sorted(family_calls) == ["A", "A", "AAAA", "AAAA"] and system.await_count == 2
    )


async def test_f1_plain_dns_paths_skip_independent_lookup(monkeypatch):
    dns_call = AsyncMock()
    _mock_dns(monkeypatch, dns_call)
    target = Mock(
        return_value=httpx.Response(
            200, headers={"content-type": "text/plain"}, text=_BODY
        )
    )
    async with httpx.AsyncClient(transport=httpx.MockTransport(target)) as client:
        url = f"https://{_HOST}/story"
        doc = await web_fetch.fetch_web_source(
            url, client=client, resolver=_resolve_public, settings=_repair_settings()
        )
        assert doc.text == _BODY and target.call_args.args[0].url.host == _PUBLIC_IP
        with pytest.raises(AppError) as caught:
            await web_fetch.fetch_web_source(
                url,
                client=client,
                resolver=AsyncMock(return_value=["198.18.0.1"]),
                settings=Settings(),
            )
        assert caught.value.details == {"reason": "blocked_url"}
    target.assert_called_once()
    dns_call.assert_not_awaited()


async def test_f1_download_deadline_cancels_both_dns_queries(monkeypatch):
    stopped = []

    async def slow(query):
        try:
            await asyncio.Event().wait()
        finally:
            stopped.append(query.question[0].rdtype.name)

    _mock_dns(monkeypatch, slow)
    monkeypatch.setattr(web_fetch, "_TIMEOUT", 0.2)
    target = Mock()
    async with httpx.AsyncClient(transport=httpx.MockTransport(target)) as client:
        with pytest.raises(AppError) as caught:
            await web_fetch.fetch_web_source(
                f"https://{_HOST}/story",
                client=client,
                resolver=AsyncMock(return_value=["198.18.0.2"]),
                settings=_repair_settings(),
            )
    assert sorted(stopped) == ["A", "AAAA"] and caught.value.details == {
        "reason": "url_fetch_failed"
    }
    target.assert_not_called()


@pytest.mark.parametrize(
    ("host", "answers", "reason"),
    [
        ("printer", ["198.18.0.2"], "blocked_url"),
        ("local.home.arpa", ["198.18.0.2"], "blocked_url"),
        ("office.local.", ["198.18.0.2"], "blocked_url"),
        ("secure.example.com", ["198.18.0.2"], "blocked_url"),
        ("198.18.0.2", ["198.18.0.2"], "blocked_url"),
        (_HOST, ["198.18.0.2", _PUBLIC_IP], "blocked_url"),
        (_HOST, ["198.18.0.2", "10.0.0.1"], "blocked_url"),
        (_HOST, ["198.19.0.1"], "blocked_url"),
        (_HOST, [], "url_fetch_failed"),
        (_HOST, OSError("system DNS failed"), "url_fetch_failed"),
        (_HOST, TimeoutError(), "url_fetch_failed"),
    ],
)
async def test_f1_ineligible_system_results_never_leave_machine(
    monkeypatch, host, answers, reason
):
    dns_call = AsyncMock()
    _mock_dns(monkeypatch, dns_call)
    system = (
        AsyncMock(side_effect=answers)
        if isinstance(answers, Exception)
        else AsyncMock(return_value=answers)
    )
    target = Mock()
    async with httpx.AsyncClient(transport=httpx.MockTransport(target)) as client:
        with pytest.raises(AppError) as caught:
            await web_fetch.fetch_web_source(
                f"https://{host}/",
                client=client,
                resolver=system,
                settings=_repair_settings(),
            )
    assert caught.value.details == {"reason": reason}
    dns_call.assert_not_awaited()
    target.assert_not_called()


@pytest.mark.parametrize(
    "failure",
    [
        "id",
        "question",
        "rcode",
        "truncated",
        "referral",
        "wrong_type",
        "unrelated",
        "ambiguous_cname",
        "loop",
        "private",
        "both_nodata",
        "malformed",
        "oversized",
        "encoding",
        "redirect",
        "timeout",
    ],
)
async def test_f1_bad_doh_answer_closes_fetch(monkeypatch, failure):
    async def answer(query):
        response = dns.message.make_response(query)
        if query.question[0].rdtype.name == "A":
            if failure != "both_nodata":
                response.answer.append(
                    dns.rrset.from_text(_HOST + ".", 60, "IN", "A", _PUBLIC_IP)
                )
        elif failure == "id":
            response.id ^= 1
        elif failure == "question":
            response.question = dns.message.make_query("other.net.", "AAAA").question
        elif failure == "rcode":
            response.set_rcode(dns.rcode.NXDOMAIN)
        elif failure == "truncated":
            response.flags |= dns.flags.TC
        elif failure == "referral":
            response.authority.append(
                dns.rrset.from_text("news.", 60, "IN", "NS", "ns.news.")
            )
        elif failure == "wrong_type":
            response.answer.append(
                dns.rrset.from_text(_HOST + ".", 60, "IN", "A", _PUBLIC_IP)
            )
        elif failure == "unrelated":
            response.answer.append(
                dns.rrset.from_text(
                    "unrelated.net.", 60, "IN", "AAAA", "2606:4700::1111"
                )
            )
        elif failure in {"ambiguous_cname", "loop"}:
            for name in (
                ["first.net.", "second.net."]
                if failure == "ambiguous_cname"
                else [_HOST + "."]
            ):
                response.answer.append(
                    dns.rrset.from_text(_HOST + ".", 60, "IN", "CNAME", name)
                )
        elif failure == "private":
            response.answer.append(
                dns.rrset.from_text(_HOST + ".", 60, "IN", "AAAA", "::1")
            )
        elif failure in {"oversized", "malformed", "encoding"}:
            headers = {"content-type": "application/dns-message"}
            if failure == "encoding":
                headers["content-encoding"] = "identity, identity"
            return httpx.Response(
                200,
                headers=headers,
                content={
                    "oversized": bytes(65536),
                    "malformed": b"x",
                    "encoding": response.to_wire(),
                }[failure],
            )
        elif failure == "redirect":
            return httpx.Response(
                302, headers={"Location": "https://8.8.8.8/dns-query"}
            )
        elif failure == "timeout":
            raise httpx.ReadTimeout("resolver unavailable")
        return _reply(response)

    _mock_dns(monkeypatch, answer)
    target = Mock()
    async with httpx.AsyncClient(transport=httpx.MockTransport(target)) as client:
        with pytest.raises(AppError) as caught:
            await web_fetch.fetch_web_source(
                f"https://{_HOST}/",
                client=client,
                resolver=AsyncMock(return_value=["198.18.1.2"]),
                settings=_repair_settings(),
            )
    assert caught.value.details == {
        "reason": "blocked_url" if failure == "private" else "url_fetch_failed"
    }
    target.assert_not_called()


@pytest.mark.parametrize("code", [dns.rcode.SERVFAIL, dns.rcode.REFUSED])
async def test_f1_aaaa_resolver_failure_falls_back_to_a(monkeypatch, code):
    async def answer(query):
        response = dns.message.make_response(query)
        if query.question[0].rdtype.name == "A":
            response.answer.append(
                dns.rrset.from_text(_HOST + ".", 60, "IN", "A", _PUBLIC_IP)
            )
        else:
            response.set_rcode(code)
        return _reply(response)

    _mock_dns(monkeypatch, answer)

    def target(request):
        assert request.url.host == _PUBLIC_IP
        return httpx.Response(200, headers={"content-type": "text/plain"}, text=_BODY)

    async with httpx.AsyncClient(transport=httpx.MockTransport(target)) as client:
        doc = await web_fetch.fetch_web_source(
            f"https://{_HOST}/",
            client=client,
            resolver=AsyncMock(return_value=["198.18.1.2"]),
            settings=_repair_settings(),
        )
    assert doc.text == _BODY


async def test_f1_connect_timeout_falls_back_and_unknown_charset_decodes():
    attempted = []

    def target(request):
        attempted.append(request.url.host)
        if request.url.host != _PUBLIC_IP:
            raise httpx.ConnectTimeout("address unreachable")
        return httpx.Response(
            200,
            headers={"content-type": "text/plain; charset=base64_codec"},
            content=_BODY.encode(),
        )

    ipv6 = "2606:4700::1111"
    async with httpx.AsyncClient(transport=httpx.MockTransport(target)) as client:
        doc = await web_fetch.fetch_web_source(
            f"https://{_HOST}/",
            client=client,
            resolver=AsyncMock(return_value=[ipv6, _PUBLIC_IP]),
        )
    assert attempted == [ipv6, _PUBLIC_IP]
    assert doc.text == _BODY


async def test_f1_html_extractor_error_is_an_intake_error(monkeypatch):
    monkeypatch.setattr(
        web_fetch.trafilatura, "bare_extraction", Mock(side_effect=ValueError("HTML"))
    )
    target = Mock(
        return_value=httpx.Response(
            200, headers={"content-type": "text/html"}, text=_BODY
        )
    )
    async with httpx.AsyncClient(transport=httpx.MockTransport(target)) as client:
        with pytest.raises(AppError) as caught:
            await web_fetch.fetch_web_source(
                f"https://{_HOST}/", client=client, resolver=_resolve_public
            )
    assert caught.value.details == {"reason": "url_fetch_failed"}
