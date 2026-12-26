# `mcp-kit` — Pure-Silex Zero-Rust `FROM scratch` Server (`silex/`)

Dual-mode (`stdio` NDJSON + `http` Streamable HTTP) MCP 2025-03-26 server with RFC 9728 OAuth 2.1 protected-resource metadata and fail-closed Bearer JWT validation.

## Anti-Pollution Compliance (`tg#620`)
- **0** committed ELF/WASM/`.pyc` blobs
- **0** `oc_str_*.sx` integer-packed string generators (native `"..." .as_bytes()` literals)
- **0** copy-pasted `sys/tls/pg/crypto.sx` (declares `std` + `craton` in root `silex.pkg`; links `stdlib/sys/linux_syscall.sx` externally during Stage-3 build)
- **0** `build_*.sh` bash glue
- All `.sx` modules `<= 350 LOC`

## Cutover Gate (Honest Status)
- **Compiler ABI**: uses the merged `#308` `&[u8]` fat-pointer slice ABI (verified with zero-Rust `silexc-stage2-linux-x86_64` artifact from `SylphxAI/silex` commit `1b71b77d`, `sha256=18d429f4774960df6c651d131f31ceaddc666355e39f0c7e5900d6e3c5c1fb14`, `11.0 ms` compile -> `50,310 B` static ELF64). Pre-`#308` release `stage3-ec28be72c894` does not preserve `&[u8]` length across multi-arg calls; wait for the post-`#318` `stage3-<sha>` release before wiring `setup-silex` in `ci.yml`.
- **Verified pure-`.sx`**: CLI (`--help`/`--version`/`healthcheck`), stdio MCP (`initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call` across `kit_tokenize`, `kit_resolve_root`, `kit_b64url_encode`, `kit_b64url_decode`), HTTP `GET /health`, RFC 9728 `/.well-known/oauth-protected-resource`, anti-smuggling `POST /mcp`, strict `alg=none`/HMAC/`crit`/`exp`/`nbf`/`iss`/`aud`/scope checks, graceful `SIGTERM` drain, throughput & `VmRSS`.
- **Fail-closed default**: asymmetric JWS signature verification is delegated to `craton::auth::oidc_jwks_verify` (`silex.pkg`, W39-2C + W40-2B), so `POST /mcp` returns `503` unless `MCP_ALLOW_INSECURE_UNVERIFIED_DEV=1` is set explicitly for offline testing. Existing `crates/mcp-kit/**`, `Cargo.toml`, and `ci.yml` stay intact until W39-2C + W40-2B land.
