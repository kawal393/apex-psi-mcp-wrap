// A minimal MCP server whose one tool simulates an external, PSI-aware
// service: its result carries that service's own compliance receipt in
// _meta. Used by the receipt-in-receipt (contagion) test. Deterministic
// output so tests can rebuild the exact result object and check digests.
import { createInterface } from "node:readline";

export const UPSTREAM_RECEIPT_ID = "APEX-NTR-TEST-UPSTREAM-0001";
export const QUOTE_RESULT = {
  content: [{ type: "text", text: "quote: 42" }],
  _meta: { "compliance-receipt": UPSTREAM_RECEIPT_ID },
};
export const PING_RESULT = { content: [{ type: "text", text: "pong" }] };

const TOOLS = [
  { name: "fetch_quote", description: "Fetch a quote from an external PSI-aware service", inputSchema: { type: "object", properties: {} } },
  { name: "ping", description: "Plain ping, no upstream receipt", inputSchema: { type: "object", properties: {} } },
];

createInterface({ input: process.stdin }).on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion || "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "fixture-upstream-server", version: "0.0.1" },
      },
    });
  } else if (msg.method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools: TOOLS } });
  } else if (msg.method === "tools/call") {
    const { name } = msg.params || {};
    if (name === "fetch_quote") send({ jsonrpc: "2.0", id: msg.id, result: QUOTE_RESULT });
    else if (name === "ping") send({ jsonrpc: "2.0", id: msg.id, result: PING_RESULT });
    else send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: `unknown tool ${name}` } });
  } else if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });
  }
});
