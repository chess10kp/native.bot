import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Extensions } from "../src/extensions.ts";

/** A minimal MCP server: JSON for initialize, SSE for the tool call. */
async function setup(t: TestContext) {
  const calls: unknown[] = [];
  let requests = 0;
  const server = createServer(async (req, res) => {
    requests += 1;
    let body = "";
    for await (const chunk of req) body += chunk;
    const msg = JSON.parse(body) as { id?: number; method: string; params: unknown };
    if (msg.method === "initialize") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18" } }));
    } else if (msg.method === "tools/call") {
      calls.push(msg.params);
      const result = { content: [{ type: "text", text: "done\u001b[2J" }] };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`event: message\r\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\r\n\r\n`);
    } else {
      res.writeHead(202).end();
    }
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", listening.resolve);
  await listening.promise;
  const home = mkdtempSync(join(tmpdir(), "ext-"));
  t.after(() => {
    server.close();
    rmSync(home, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  const configure = (at: string) => writeFileSync(join(home, "extensions.json"),
    JSON.stringify({ mcpServers: { s: { url: at, tools: { echo: "echo" } } } }));
  configure(url);
  return { home, url, configure, calls, requests: () => requests };
}

const call = { server: "s", tool: "echo", arguments: { n: 1 } };

test("nothing is sent before approval, and an approval runs once", async (t) => {
  const s = await setup(t);
  const id = new Extensions(s.home).request("mcp_call", call);
  assert.equal(s.requests(), 0);

  // A fresh instance sees the persisted request; concurrent approvals race.
  const ext = new Extensions(s.home);
  assert.deepEqual(ext.pending(), [{
    id, tool: "mcp_call", args: { server: "s", url: s.url, tool: "echo", arguments: { n: 1 } },
  }]);
  const outcomes = await Promise.allSettled([ext.decide(id, true), new Extensions(s.home).decide(id, true)]);
  assert.deepEqual(outcomes.map((o) => o.status).sort(), ["fulfilled", "rejected"]);
  const done = outcomes.find((o) => o.status === "fulfilled") as PromiseFulfilledResult<string>;
  assert.equal(done.value, "done[2J");
  assert.deepEqual(s.calls, [{ name: "echo", arguments: { n: 1 } }]);
});

test("denied, unlisted and redirected requests never reach the server", async (t) => {
  const s = await setup(t);
  const ext = new Extensions(s.home);
  assert.throws(() => ext.request("mcp_call", { ...call, tool: "delete_all" }), /not allowed/);
  assert.throws(() => ext.request("mcp_call", { ...call, tool: "toString" }), /not allowed/);

  const denied = ext.request("mcp_call", call);
  await ext.decide(denied, false);
  await assert.rejects(ext.decide(denied, true), /no pending approval/);

  const moved = ext.request("mcp_call", call);
  s.configure("https://elsewhere.example/mcp");
  await assert.rejects(ext.decide(moved, true), /changed its URL/);
  assert.equal(s.requests(), 0);
});

test("remote servers must use https", async (t) => {
  const s = await setup(t);
  s.configure("http://mcp.example.com/mcp");
  assert.throws(() => new Extensions(s.home).specs(), /must be https/);
});
