#!/usr/bin/env python3
"""E2E parity, OAuth/RFC9728 security, stdio MCP, SIGTERM & throughput/VmRSS verifier for mcp-kit-sx."""
from __future__ import annotations

import argparse
import base64
import json
import pathlib
import signal
import socket
import subprocess
import time


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def b64u(obj: dict | bytes) -> str:
    raw = obj if isinstance(obj, bytes) else json.dumps(obj, separators=(",", ":")).encode()
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def make_jwt(hdr: dict, claims: dict, sig: bytes = b"\x01" * 64) -> str:
    return f"{b64u(hdr)}.{b64u(claims)}.{b64u(sig)}"


def http_raw(port: int, payload: bytes) -> tuple[int, dict[str, str], bytes]:
    with socket.create_connection(("127.0.0.1", port), timeout=5.0) as s:
        s.sendall(payload)
        buf = bytearray()
        while True:
            d = s.recv(65536)
            if not d:
                break
            buf.extend(d)
    head, sep, body = bytes(buf).partition(b"\r\n\r\n")
    assert sep, buf[:120]
    lines = head.decode("latin1").split("\r\n")
    st = int(lines[0].split()[1])
    hdrs = {}
    for ln in lines[1:]:
        k, _, v = ln.partition(":")
        hdrs[k.strip().lower()] = v.strip()
    return st, hdrs, body


def http_req(port: int, method: str, path: str, body: bytes = b"", headers: dict[str, str] | None = None):
    hdr = f"{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n"
    if body:
        hdr += f"Content-Type: application/json\r\nContent-Length: {len(body)}\r\n"
    for k, v in (headers or {}).items():
        hdr += f"{k}: {v}\r\n"
    return http_raw(port, hdr.encode() + b"\r\n" + body)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--bin", required=True)
    ap.add_argument("--bench-n", type=int, default=2000)
    args = ap.parse_args()
    bin_path = str(pathlib.Path(args.bin).resolve())
    rev = "cafebabe9999"
    base_env = {"PATH": "/usr/bin:/bin", "SYLPHX_GIT_COMMIT_SHA": rev}

    # 1. CLI --help / --version
    hp = subprocess.run([bin_path, "--help"], env=base_env, capture_output=True, text=True, check=True)
    assert f"mcp-kit-sx 0.1.0 (rev {rev})" in hp.stdout

    # 2. Full stdio MCP session
    stdio_in = "\n".join([
        json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}}),
        json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}),
        json.dumps({"jsonrpc": "2.0", "id": 2, "method": "ping"}),
        json.dumps({"jsonrpc": "2.0", "id": 3, "method": "tools/list"}),
        json.dumps({"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "kit_tokenize", "arguments": {"text": "parseHTTPResponse user_id XMLParser v2"}}}),
        json.dumps({"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "kit_resolve_root", "arguments": {"uri": "file:///a%20b/c"}}}),
        json.dumps({"jsonrpc": "2.0", "id": 6, "method": "tools/call", "params": {"name": "kit_resolve_root", "arguments": {"uri": "file:///a/../etc/passwd"}}}),
        json.dumps({"jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": {"name": "kit_b64url_encode", "arguments": {"text": "hello?"}}}),
        json.dumps({"jsonrpc": "2.0", "id": 8, "method": "tools/call", "params": {"name": "kit_b64url_decode", "arguments": {"token": "aGVsbG8_"}}}),
        json.dumps({"jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": {"name": "kit_b64url_decode", "arguments": {"token": "AB"}}}),  # invalid pad bits!
    ]) + "\n"
    sp = subprocess.run([bin_path, "stdio"], input=stdio_in, env=base_env, capture_output=True, text=True, check=True)
    msgs = [json.loads(ln) for ln in sp.stdout.strip().splitlines()]
    assert len(msgs) == 9, msgs
    assert msgs[0]["result"]["serverInfo"]["name"] == "mcp-kit-sx"
    assert msgs[1]["result"] == {}
    assert len(msgs[2]["result"]["tools"]) == 4
    toks = json.loads(msgs[3]["result"]["content"][0]["text"])
    for want in ["parsehttpresponse", "parse", "http", "response", "user_id", "user", "id", "xmlparser", "xml", "parser", "v2"]:
        assert want in toks, (want, toks)
    assert msgs[4]["result"]["content"][0]["text"] == "/a b/c" and not msgs[4]["result"]["isError"]
    assert msgs[5]["result"]["isError"] is True
    assert msgs[6]["result"]["content"][0]["text"] == "aGVsbG8_"
    assert msgs[7]["result"]["content"][0]["text"] == "hello?"
    assert msgs[8]["result"]["isError"] is True

    # 3. Fail-closed default HTTP server (no MCP_ALLOW_INSECURE_UNVERIFIED_DEV -> 503 on bearer token!)
    port_fc = free_port()
    fc_env = {**base_env, "PORT": str(port_fc), "MCP_RESOURCE": "https://example.com/mcp", "MCP_ISSUER": "https://auth.example.com", "MCP_SCOPES": "read write", "MCP_REQUIRED_SCOPES": "read"}
    p_fc = subprocess.Popen([bin_path, "http"], env=fc_env)
    try:
        for _ in range(100):
            try:
                if http_req(port_fc, "GET", "/health")[0] == 200:
                    break
            except OSError:
                time.sleep(0.005)
        now = int(time.time())
        good = make_jwt({"alg": "EdDSA", "kid": "k1"}, {"iss": "https://auth.example.com", "aud": "https://example.com/mcp", "sub": "u1", "scope": "read write", "exp": now + 300})
        st, h, b = http_req(port_fc, "POST", "/mcp", b'{"jsonrpc":"2.0","id":1,"method":"ping"}', {"Authorization": f"Bearer {good}"})
        assert st == 503 and b"jwks_verifier_unavailable" in b, (st, b)
        st, h, _ = http_req(port_fc, "POST", "/mcp", b'{"jsonrpc":"2.0","id":1,"method":"ping"}')
        assert st == 401 and "oauth-protected-resource/mcp" in h["www-authenticate"]
    finally:
        p_fc.terminate(); assert p_fc.wait(timeout=5) == 0

    # 4. Full HTTP Streamable MCP + OAuth claims/scope/alg-confusion + anti-smuggling + bench
    port = free_port()
    env = {**fc_env, "PORT": str(port), "MCP_ALLOW_INSECURE_UNVERIFIED_DEV": "1"}
    t0 = time.perf_counter()
    proc = subprocess.Popen([bin_path, "http"], env=env)
    try:
        while True:
            try:
                st, h, b = http_req(port, "GET", "/health")
                if st == 200:
                    cold_ms = (time.perf_counter() - t0) * 1000.0
                    break
            except OSError:
                time.sleep(0.005)
        assert json.loads(b) == {"ok": True, "service": "mcp-kit", "version": "0.1.0", "revision": rev}
        hc = subprocess.run([bin_path, "healthcheck"], env=env, timeout=5)
        assert hc.returncode == 0

        # RFC 9728 metadata (both bare and /mcp suffix)
        for p in ("/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"):
            st, h, b = http_req(port, "GET", p)
            assert st == 200 and h["access-control-allow-origin"] == "*" and "max-age=3600" in h["cache-control"]
            doc = json.loads(b)
            assert doc["resource"] == "https://example.com/mcp" and doc["authorization_servers"] == ["https://auth.example.com"] and doc["scopes_supported"] == ["read", "write"]

        now = int(time.time())
        base_claims = {"iss": "https://auth.example.com", "aud": "https://example.com/mcp", "sub": "user-1", "scope": "read write", "exp": now + 300}
        good = make_jwt({"alg": "EdDSA"}, base_claims)
        st, _, b = http_req(port, "POST", "/mcp", b'{"jsonrpc":"2.0","id":1,"method":"ping"}', {"Authorization": f"bearer {good}"})
        assert st == 200 and json.loads(b)["result"] == {}
        st, _, _ = http_req(port, "POST", "/mcp", b'{"jsonrpc":"2.0","method":"notifications/initialized"}', {"Authorization": f"Bearer {good}"})
        assert st == 202

        # Rejects: alg=none, HS256, crit header, wrong iss, wrong aud, expired, future nbf, missing scope
        bad_401 = [
            make_jwt({"alg": "none"}, base_claims),
            make_jwt({"alg": "HS256"}, base_claims),
            make_jwt({"alg": "EdDSA", "crit": ["exp"]}, base_claims),
            make_jwt({"alg": "EdDSA"}, {**base_claims, "iss": "https://evil"}),
            make_jwt({"alg": "EdDSA"}, {**base_claims, "aud": "https://other"}),
            make_jwt({"alg": "EdDSA"}, {**base_claims, "exp": now - 120}),
            make_jwt({"alg": "EdDSA"}, {**base_claims, "nbf": now + 120}),
        ]
        for tok in bad_401:
            st, h, _ = http_req(port, "POST", "/mcp", b'{"jsonrpc":"2.0","id":1,"method":"ping"}', {"Authorization": f"Bearer {tok}"})
            assert st == 401 and "invalid_token" in h["www-authenticate"], (st, h)
        no_scope = make_jwt({"alg": "EdDSA"}, {**base_claims, "scope": "other"})
        st, h, _ = http_req(port, "POST", "/mcp", b'{"jsonrpc":"2.0","id":1,"method":"ping"}', {"Authorization": f"Bearer {no_scope}"})
        assert st == 403 and "insufficient_scope" in h["www-authenticate"]
        # Anti-smuggling
        st, _, _ = http_raw(port, b"POST /mcp HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n")
        assert st == 400

        vmrss_kb = 0
        for ln in pathlib.Path(f"/proc/{proc.pid}/status").read_text().splitlines():
            if ln.startswith("VmRSS:"):
                vmrss_kb = int(ln.split()[1])

        def bench(req: bytes, n: int):
            lats = []
            ts0 = time.perf_counter()
            done = 0
            while done < n:
                with socket.create_connection(("127.0.0.1", port), timeout=5.0) as s:
                    for _ in range(min(64, n - done)):
                        t = time.perf_counter()
                        s.sendall(req)
                        d = bytearray()
                        while b"\r\n\r\n" not in d:
                            d.extend(s.recv(4096))
                        hd, _, rst = bytes(d).partition(b"\r\n\r\n")
                        cl = 0
                        for ln in hd.decode("latin1").split("\r\n")[1:]:
                            if ln.lower().startswith("content-length:"):
                                cl = int(ln.split(":", 1)[1].strip())
                        while len(rst) < cl:
                            rst += s.recv(65536)
                        lats.append((time.perf_counter() - t) * 1000.0)
                        done += 1
            dur = time.perf_counter() - ts0
            lats.sort()
            return n / dur, lats[len(lats) // 2], lats[int(len(lats) * 0.99)]

        h_rps, h_p50, h_p99 = bench(f"GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: keep-alive\r\n\r\n".encode(), args.bench_n)
        ping_b = b'{"jsonrpc":"2.0","id":1,"method":"ping"}'
        m_rps, m_p50, m_p99 = bench(f"POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {good}\r\nContent-Length: {len(ping_b)}\r\nConnection: keep-alive\r\n\r\n".encode() + ping_b, args.bench_n)

        proc.send_signal(signal.SIGTERM)
        rc = proc.wait(timeout=5)
        assert rc == 0
    finally:
        if proc.poll() is None:
            proc.kill(); proc.wait(timeout=5)

    print(json.dumps({
        "e2e_ok": True,
        "stdio_msgs": 9,
        "oauth_rejects": "7x401+1x403+1x503_fail_closed",
        "cold_start_ms": round(cold_ms, 2),
        "vmrss_kb": vmrss_kb,
        "health_rps": round(h_rps, 1),
        "health_p50_ms": round(h_p50, 3),
        "health_p99_ms": round(h_p99, 3),
        "mcp_ping_rps": round(m_rps, 1),
        "mcp_ping_p50_ms": round(m_p50, 3),
        "mcp_ping_p99_ms": round(m_p99, 3),
        "sigterm_rc": rc,
    }, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
