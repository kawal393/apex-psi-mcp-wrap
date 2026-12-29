#!/usr/bin/env node
/**
 * apex-psi-mcp-wrap — a transparent MCP proxy.
 *
 *   npx @apex-psi/mcp-wrap -- <any MCP server command...>
 *
 * It sits between an MCP client and any stdio MCP server, forwards every
 * message untouched, and for each tools/call it seals a small commitment
 * record into the APEX PSI append-only ledger: the tool name, the SHA-256
 * of the canonical (RFC 8785) arguments, the SHA-256 of the canonical
 * result, and the hash of the previous entry — a local hash chain whose
 * links are published as ledger receipts. The arguments and the result
 * themselves never leave the machine; only their digests do.
 *
 * The receipt reference rides back to the client in the result's _meta
 * under "apex-psi/receipt". If sealing fails, the call still completes —
 * the _meta entry then says sealed:false and the local chain still
 * advances, so a network outage can never break the wrapped server.
 *
 * Options (before --):
 *   --chain <path>     local chain file (default ~/.apex-psi-wrap/chain.json)
 *   --context <label>  ledger context label (default "mcp-wrap")
 *   --offline          chain locally, never call the ledger
 * Environment: APEX_API_BASE, APEX_API_KEY — same meaning as apex-psi-mcp.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { jcs } from "./jcs.js";

const VERSION = "0.1.0";
const sha256hex = (s) => createHash("sha256").update(s, "utf8").digest("hex");

// ---- arguments -------------------------------------------------------------
const argv = process.argv.slice(2);
const sep = argv.indexOf("--");
if (sep < 0 || sep === argv.length - 1) {
  console.error("usage: apex-psi-mcp-wrap [--chain <path>] [--context <label>] [--offline] -- <server command...>");
  process.exit(2);
}
const opts = { chain: null, context: "mcp-wrap", offline: false };
for (let i = 0; i < sep; i++) {
  if (argv[i] === "--chain") opts.chain = argv[++i];
  else if (argv[i] === "--context") opts.context = argv[++i];
  else if (argv[i] === "--offline") opts.offline = true;
  else {
    console.error(`unknown option: ${argv[i]}`);
    process.exit(2);
  }
}
const childCmd = argv.slice(sep + 1);

const API_BASE = (process.env.APEX_API_BASE || "https://qhtntebpcribjiwrdtdd.supabase.co/functions/v1").replace(/\/$/, "");
const API_KEY = process.env.APEX_API_KEY || "";
const OFFLINE = opts.offline || process.env.APEX_PSI_WRAP_OFFLINE === "1";
const CHAIN_PATH =
  opts.chain || process.env.APEX_PSI_WRAP_CHAIN || join(homedir(), ".apex-psi-wrap", "chain.json");

// ---- local hash chain --------------------------------------------------------
function loadChain() {
  try {
    const c = JSON.parse(readFileSync(CHAIN_PATH, "utf8"));
    if (typeof c.last === "string" && typeof c.count === "number") return c;
  } catch {
    /* first run */
  }
  return { last: "", count: 0 };
}
function saveChain(chain) {
  mkdirSync(dirname(CHAIN_PATH), { recursive: true });
  const tmp = `${CHAIN_PATH}.tmp`;
  writeFileSync(tmp, JSON.stringify(chain, null, 2));
  renameSync(tmp, CHAIN_PATH);
}
const chain = loadChain();

// ---- sealing -----------------------------------------------------------------
async function seal(canonicalEntry) {
  const res = await fetch(`${API_BASE}/notarize`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(API_KEY ? { Authorization: `Bearer ${API_KEY}` } : {}),
    },
    body: JSON.stringify({
      decision: canonicalEntry,
      model_id: `apex-psi-mcp-wrap/${VERSION}`,
      context: opts.context,
      predicate: "mcp-tool-call",
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`notarize failed: HTTP ${res.status}`);
  return res.json();
}

// ---- the proxy ---------------------------------------------------------------
const child = spawn(childCmd[0], childCmd.slice(1), { stdio: ["pipe", "pipe", "inherit"] });
const pending = new Map(); // json-rpc id -> { name, args }

process.stdin.on("data", (chunk) => child.stdin.write(chunk));
process.stdin.on("end", () => child.stdin.end());

// Client requests are scanned (not buffered) on a side tap so tools/call
// ids can be matched to their responses; the bytes themselves flow above.
createInterface({ input: process.stdin }).on("line", (line) => {
  try {
    const msg = JSON.parse(line);
    if (msg && msg.method === "tools/call" && msg.id !== undefined) {
      pending.set(msg.id, { name: msg.params?.name ?? "?", args: msg.params?.arguments ?? null });
    }
  } catch {
    /* not JSON — the proxy does not care */
  }
});

// Child output is processed line by line, in order, so a receipt can be
// attached before the result reaches the client.
let queue = Promise.resolve();
createInterface({ input: child.stdout }).on("line", (line) => {
  queue = queue.then(() => handleLine(line)).catch((e) => {
    console.error(`apex-psi-mcp-wrap: ${e.message}`);
    process.stdout.write(line + "\n");
  });
});

async function handleLine(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    process.stdout.write(line + "\n");
    return;
  }
  const call = msg && msg.id !== undefined ? pending.get(msg.id) : undefined;
  if (!call || (!("result" in msg) && !("error" in msg))) {
    process.stdout.write(line + "\n");
    return;
  }
  pending.delete(msg.id);

  const entry = {
    v: 1,
    tool: call.name,
    args_sha256: sha256hex(jcs(call.args)),
    result_sha256: sha256hex(jcs("result" in msg ? msg.result : (msg.error ?? null))),
    prev: chain.last,
    ts: new Date().toISOString(),
  };
  const canonical = jcs(entry);
  const entryHash = sha256hex(canonical);
  chain.last = entryHash;
  chain.count += 1;
  saveChain(chain);

  if ("error" in msg) {
    // A failed call is still a record; the error itself is forwarded
    // untouched — a proxy must never rewrite another server's errors.
    if (!OFFLINE) seal(canonical).catch((e) => console.error(`apex-psi-mcp-wrap: seal failed: ${e.message}`));
    process.stdout.write(line + "\n");
    return;
  }

  let receiptRef;
  if (OFFLINE) {
    receiptRef = { sealed: false, offline: true, entry_hash: entryHash, prev: entry.prev };
  } else {
    try {
      const receipt = await seal(canonical);
      receiptRef = {
        sealed: true,
        receipt_id: receipt.receipt_id,
        verify_hash: String(receipt.decision_hash || "").replace(/^sha256:/i, ""),
        entry_hash: entryHash,
        prev: entry.prev,
      };
    } catch (e) {
      receiptRef = { sealed: false, entry_hash: entryHash, prev: entry.prev, error: e.message };
    }
  }
  msg.result = msg.result && typeof msg.result === "object" ? msg.result : {};
  msg.result._meta = { ...(msg.result._meta || {}), "apex-psi/receipt": receiptRef };
  process.stdout.write(JSON.stringify(msg) + "\n");
}

child.on("exit", (code, signal) => {
  queue.then(() => process.exit(code ?? (signal ? 1 : 0)));
});
child.on("error", (e) => {
  console.error(`apex-psi-mcp-wrap: could not start the wrapped server: ${e.message}`);
  process.exit(1);
});
