// Tests for @apex-psi/mcp-wrap.
// Part 1: JCS canonicalization vectors.
// Part 2: end-to-end — the wrap proxies a real MCP server (fixture), seals
// every tools/call against a stub ledger that behaves like the real
// /notarize + /verify-hash endpoints, chains the entries, and the receipts
// verify. No wrapped-server code changes anywhere.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { jcs } from "../src/jcs.js";

const here = dirname(fileURLToPath(import.meta.url));
const sha256hex = (s) => createHash("sha256").update(s, "utf8").digest("hex");

// ---------- Part 1: JCS ----------
test("jcs: keys sort, undefined drops", () => {
  assert.equal(jcs({ b: 2, a: 1 }), '{"a":1,"b":2}');
  assert.equal(jcs({ a: undefined, b: 1 }), '{"b":1}');
});
test("jcs: numbers follow RFC 8785 (ECMAScript serialization)", () => {
  assert.equal(jcs({ numbers: [1e30, 4.5, 56] }), '{"numbers":[1e+30,4.5,56]}');
  assert.equal(jcs(-0), "0");
});
test("jcs: strings escape control characters, keep unicode literal", () => {
  assert.equal(jcs(""), '"\\u0001"');
  assert.equal(jcs("€"), '"€"');
  assert.equal(jcs([null, true, false]), "[null,true,false]");
});
test("jcs: nested structures canonicalize recursively", () => {
  assert.equal(jcs({ z: [{ b: 1, a: 2 }] }), '{"z":[{"a":2,"b":1}]}');
});

// ---------- Part 2: end-to-end against a stub ledger ----------
function startStubLedger() {
  const sealed = new Map(); // decision_hash -> decision
  let n = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const url = new URL(req.url, "http://stub");
      res.setHeader("Content-Type", "application/json");
      if (req.method === "POST" && url.pathname === "/notarize") {
        const { decision } = JSON.parse(body);
        n += 1;
        const hash = sha256hex(decision);
        sealed.set(hash, decision);
        res.end(JSON.stringify({ receipt_id: `APEX-PSI-STUB-${n}`, decision_hash: `sha256:${hash}` }));
      } else if (req.method === "GET" && url.pathname === "/verify-hash") {
        const hash = (url.searchParams.get("hash") || "").replace(/^sha256:/, "");
        res.end(JSON.stringify({ found: sealed.has(hash), verified: sealed.has(hash) }));
      } else {
        res.statusCode = 404;
        res.end("{}");
      }
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, sealed })));
}

function driveWrap(env, chainPath) {
  const child = spawn(
    process.execPath,
    [join(here, "..", "src", "cli.js"), "--chain", chainPath, "--", process.execPath, join(here, "fixture-server.mjs")],
    { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] },
  );
  const byId = new Map();
  const waiters = new Map();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const msg = JSON.parse(line);
    if (msg.id !== undefined) {
      byId.set(msg.id, msg);
      waiters.get(msg.id)?.(msg);
      waiters.delete(msg.id);
    }
  });
  let id = 0;
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const myId = ++id;
      waiters.set(myId, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: myId, method, params }) + "\n");
    });
  const notify = (method) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");
  return { child, rpc, notify };
}

test("e2e: tool calls through the wrap are sealed, chained and verifiable", async () => {
  const { server, sealed } = await startStubLedger();
  const port = server.address().port;
  const dir = mkdtempSync(join(tmpdir(), "wrap-test-"));
  const chainPath = join(dir, "chain.json");
  const { child, rpc, notify } = driveWrap({ APEX_API_BASE: `http://127.0.0.1:${port}` }, chainPath);
  try {
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    assert.equal(init.result.serverInfo.name, "fixture-mcp-server");
    notify("notifications/initialized");

    const list = await rpc("tools/list", {});
    assert.equal(list.result.tools.length, 2);
    assert.equal(list.result._meta, undefined, "tools/list passes through untouched");

    const call1 = await rpc("tools/call", { name: "add", arguments: { a: 2, b: 3 } });
    assert.equal(call1.result.content[0].text, "5", "the wrapped server's answer is unchanged");
    const r1 = call1.result._meta["apex-psi/receipt"];
    assert.equal(r1.sealed, true);
    assert.equal(r1.receipt_id, "APEX-PSI-STUB-1");
    assert.equal(r1.prev, "", "first entry has no predecessor");

    const call2 = await rpc("tools/call", { name: "echo", arguments: { text: "hello" } });
    const r2 = call2.result._meta["apex-psi/receipt"];
    assert.equal(r2.receipt_id, "APEX-PSI-STUB-2");
    assert.equal(r2.prev, r1.entry_hash, "second entry chains to the first");

    const chainFile = JSON.parse(readFileSync(chainPath, "utf8"));
    assert.equal(chainFile.count, 2);
    assert.equal(chainFile.last, r2.entry_hash);

    assert.equal(sealed.size, 2, "both commitments reached the ledger");
    const v = await fetch(`http://127.0.0.1:${port}/verify-hash?hash=${r1.verify_hash}`).then((x) => x.json());
    assert.equal(v.verified, true, "the receipt verifies against the ledger");
  } finally {
    child.kill();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("e2e: offline mode chains locally and never calls the ledger", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wrap-test-"));
  const chainPath = join(dir, "chain.json");
  const child = spawn(
    process.execPath,
    [join(here, "..", "src", "cli.js"), "--offline", "--chain", chainPath, "--", process.execPath, join(here, "fixture-server.mjs")],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  const waiters = new Map();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const msg = JSON.parse(line);
    if (msg.id !== undefined) waiters.get(msg.id)?.(msg);
  });
  let id = 0;
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const myId = ++id;
      waiters.set(myId, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: myId, method, params }) + "\n");
    });
  try {
    await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    const call = await rpc("tools/call", { name: "add", arguments: { a: 40, b: 2 } });
    assert.equal(call.result.content[0].text, "42");
    const ref = call.result._meta["apex-psi/receipt"];
    assert.equal(ref.sealed, false);
    assert.equal(ref.offline, true);
    assert.ok(ref.entry_hash);
  } finally {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});
