// Live end-to-end proof (manual, not part of npm test): wrap the fixture
// MCP server, make one real tool call, and show that the wrap seals it into
// the real APEX PSI ledger and that the receipt verifies — with zero code
// changes in the wrapped server and no account or key.
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const API_BASE = (process.env.APEX_API_BASE || "https://qhtntebpcribjiwrdtdd.supabase.co/functions/v1").replace(/\/$/, "");
const chainPath = join(mkdtempSync(join(tmpdir(), "wrap-live-")), "chain.json");

const child = spawn(
  process.execPath,
  [join(here, "..", "src", "cli.js"), "--chain", chainPath, "--context", "mcp-wrap-live-e2e-29dec", "--", process.execPath, join(here, "fixture-server.mjs")],
  { stdio: ["pipe", "pipe", "inherit"] },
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

await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "live-e2e", version: "1" } });
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
const call = await rpc("tools/call", { name: "add", arguments: { a: 29, b: 12 } });
console.log("wrapped server answered:", call.result.content[0].text);
const ref = call.result._meta["apex-psi/receipt"];
console.log("receipt reference:", JSON.stringify(ref, null, 2));
if (ref?.sealed) {
  const v = await fetch(`${API_BASE}/verify-hash?hash=${ref.verify_hash}`).then((x) => x.json());
  console.log("ledger verify:", JSON.stringify({ found: v.found, verified: v.verified }));
}
child.kill();
process.exit(ref?.sealed ? 0 : 1);
