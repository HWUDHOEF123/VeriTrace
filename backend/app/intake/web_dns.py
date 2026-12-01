"""Opt-in independent DNS lookup for configured synthetic web-intake addresses [F1]."""

from __future__ import annotations

import asyncio
import re
from collections.abc import Awaitable, Callable, Sequence
from ipaddress import IPv4Address, IPv4Network, IPv6Address, IPv6Network, ip_address

import dns.exception
import dns.message
import httpx

_NAT64_WELL_KNOWN = IPv6Network("64:ff9b::/96")
_NAT64_LOCAL = IPv6Network("64:ff9b:1::/48")
_DNS_MEDIA = "application/dns-message"
_DNS_TIMEOUT = 5
_MAX_DNS_BYTES = 65535
_LOCAL_SUFFIXES = (
    ".alt",
    ".arpa",
    ".example",
    ".example.com",
    ".example.net",
    ".example.org",
    ".invalid",
    ".local",
    ".localhost",
    ".onion",
    ".test",
    ".internal",
    ".intranet",
    ".localdomain",
    ".localnet",
    ".lan",
    ".corp",
    ".home",
    ".private",
    ".i2p",
)


def is_public_address(address: IPv4Address | IPv6Address) -> bool:
    if isinstance(address, IPv6Address) and (
        address in _NAT64_WELL_KNOWN or address in _NAT64_LOCAL
    ):
        embedded = IPv4Address(int(address) & 0xFFFFFFFF)
        # Only the well-known prefix is globally reachable, despite is_reserved.
        return is_public_address(embedded) and address in _NAT64_WELL_KNOWN
    return not (
        not address.is_global
        or address.is_private
        or address.is_loopback
        or address.is_link_local
        or address.is_multicast
        or address.is_reserved
        or address.is_unspecified
        or (isinstance(address, IPv6Address) and address.is_site_local)
    )


def _eligible_hostname(host: str) -> bool:
    name = host.removesuffix(".").lower()
    labels = name.split(".")
    return (
        1 < len(labels)
        and len(name) <= 253
        and labels[-1][:1].isalpha()
        and not ("." + name).endswith(_LOCAL_SUFFIXES)
        and all(
            re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label)
            for label in labels
        )
    )


def _answer_addresses(query: dns.message.QueryMessage, wire: bytes) -> list[str] | None:
    # Preserve individual records so competing CNAMEs cannot coalesce invisibly.
    reply = dns.message.from_wire(wire, one_rr_per_rrset=True)
    if (
        not query.is_response(reply)
        or len(reply.question) != 1
        or reply.flags & dns.flags.TC
    ):
        raise ValueError("Invalid DNS response")
    code = reply.rcode()
    if (
        query.question[0].rdtype == dns.rdatatype.AAAA
        and code in (dns.rcode.SERVFAIL, dns.rcode.REFUSED)
        and not reply.answer
    ):
        return None
    if code != dns.rcode.NOERROR:
        raise ValueError("Invalid DNS response")
    chain = reply.resolve_chaining()
    if chain.answer is None:
        authority_types = {record.rdtype for record in reply.authority}
        if (
            dns.rdatatype.NS in authority_types
            and dns.rdatatype.SOA not in authority_types
        ):
            raise ValueError("DNS referral instead of a resolved answer")
    addresses = []
    for record in reply.answer:
        if record in chain.cnames and _eligible_hostname(record[0].target.to_text()):
            continue
        if (
            record.rdclass != dns.rdataclass.IN
            or record.rdtype != query.question[0].rdtype
            or record.name != chain.canonical_name
        ):
            raise ValueError("Unexpected DNS answer outside the requested chain")
        addresses.append(record[0].address)
    return addresses


async def _query(
    client: httpx.AsyncClient, endpoint: str, host: str, kind: str
) -> list[str] | None:
    query = dns.message.make_query(host, kind)
    async with client.stream(
        "POST",
        endpoint,
        content=query.to_wire(),
        headers={
            "Content-Type": _DNS_MEDIA,
            "Accept": _DNS_MEDIA,
            "Accept-Encoding": "identity",
        },
    ) as response:
        media = (
            response.headers.get("content-type", "").partition(";")[0].strip().lower()
        )
        encoding = response.headers.get("content-encoding", "identity").strip().lower()
        if response.status_code != 200 or media != _DNS_MEDIA or encoding != "identity":
            raise OSError("Invalid DNS HTTP response")
        body = bytearray()
        async for chunk in response.aiter_bytes():
            if len(body) + len(chunk) > _MAX_DNS_BYTES:
                raise OSError("Oversized DNS response")
            body.extend(chunk)
    return _answer_addresses(query, bytes(body))


async def resolve_with_doh(
    host: str,
    port: int,
    *,
    system: Callable[[str, int], Awaitable[Sequence[str]]],
    endpoint: str,
    pools: tuple[IPv4Network, ...],
) -> Sequence[str]:
    addresses = await system(host, port)
    if (
        not addresses
        or not _eligible_hostname(host)
        or not all(
            any(address in pool for pool in pools)
            for address in map(ip_address, addresses)
        )
    ):
        return addresses
    async with (
        asyncio.timeout(_DNS_TIMEOUT),
        httpx.AsyncClient(
            trust_env=False, verify=True, follow_redirects=False, timeout=_DNS_TIMEOUT
        ) as client,
    ):
        try:
            async with asyncio.TaskGroup() as queries:
                ipv4 = queries.create_task(_query(client, endpoint, host, "A"))
                ipv6 = queries.create_task(_query(client, endpoint, host, "AAAA"))
        except* (
            dns.exception.DNSException,
            ValueError,
            OSError,
            httpx.HTTPError,
        ) as exc:
            raise OSError("DNS lookup failed") from exc
        a, aaaa = ipv4.result(), ipv6.result()
        assert a is not None
        if aaaa is None:
            if not a:
                raise OSError("DNS lookup failed")
            return a
        return a + aaaa
