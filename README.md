# @apex-psi/mcp-wrap

**One command. Every tool call sealed.**

```bash
npx @apex-psi/mcp-wrap -- npx @modelcontextprotocol/server-filesystem /path/to/dir
```

`mcp-wrap` is a transparent proxy that sits between an MCP client and any stdio MCP server. It forwards every message untouched — the wrapped server needs **no code changes** — and for each `tools/call` it seals a small commitment record into the [APEX PSI](https://www.ai-governance-standard.com/mcp) append-only ledger:

- the tool name,
- the SHA-256 of the canonical (RFC 8785) arguments,
- the SHA-256 of the canonical result,
- the hash of the previous entry — a local hash chain, each link published as a ledger receipt.

The arguments and result themselves **never leave the machine**; only their digests do. The receipt reference returns to the client in the result's `_meta` under `apex-psi/receipt`, so any client or log can later check the call against the ledger — verification is free forever, with no account.

```json
"_meta": {
  "apex-psi/receipt": {
    "sealed": true,
    "receipt_id": "APEX-PSI-…",
    "verify_hash": "…",
    "entry_hash": "…",
    "prev": "…"
  }
}
```

If sealing fails (network down, ledger unreachable), the tool call still completes: the `_meta` entry says `sealed: false` and the local chain still advances. A proxy must never break the server it wraps.

## Options

| Option | Meaning |
|---|---|
| `--chain <path>` | Local chain file (default `~/.apex-psi-wrap/chain.json`; env `APEX_PSI_WRAP_CHAIN`) |
| `--context <label>` | Ledger context label for the seals (default `mcp-wrap`) |
| `--offline` | Chain locally, never call the ledger (env `APEX_PSI_WRAP_OFFLINE=1`) |

Environment: `APEX_API_BASE`, `APEX_API_KEY` — same meaning as in `apex-psi-mcp`. No key is required; the free allowance is 20 operations/minute, 100/day.

## What a receipt proves — and what it does not

A receipt proves that this exact tool call, with these exact arguments, produced this exact result, at this time, in this chain order. It never proves the call was wise, authorised, or that its contents are true. Proof of record, not proof of truth. Mandates are enforced by the companion `gate`/`agent` exports of `apex-psi-mcp`; the wrap records, the gate decides.

## Licence

MIT
