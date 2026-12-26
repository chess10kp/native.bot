import assert from "node:assert/strict";
import { once } from "node:events";
import { request, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { serve } from "../src/web.ts";

async function start(t: TestContext) {
  const log = t.mock.method(console, "log", () => {});
  const actions: unknown[] = [];
  const server = await serve(
    {
      snapshot: () => ({ name: "bot" }),
      action: async (op, data) => {
        actions.push([op, data]);
        return "ok";
      },
    },
    0,
    "127.0.0.1",
  );
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const token = String(log.mock.calls[0].arguments[0]).split("#token=")[1];
  const host = `127.0.0.1:${port}`;

  async function call(path: string, headers: Record<string, string> = {}, body?: string) {
    const req = request({
      port,
      host: "127.0.0.1",
      path,
      method: body === undefined ? "GET" : "POST",
      headers: { host, authorization: `Bearer ${token}`, ...headers },
    });
    req.end(body);
    const [res] = await once(req, "response");
    let text = "";
    for await (const chunk of res) text += chunk;
    return { status: res.statusCode as number, headers: res.headers as IncomingHttpHeaders, text };
  }
  return { actions, call, host, port };
}

const json = { "content-type": "application/json" };
const chat = JSON.stringify({ op: "chat", data: { text: "hi" } });

test("rejects rebound Host names, including for the page", async (t) => {
  const { call, port } = await start(t);
  for (const host of [`evil.example:${port}`, `127.0.0.1.evil.example:${port}`, "127.0.0.1:1", `user@127.0.0.1:${port}`]) {
    assert.equal((await call("/", { host })).status, 421, host);
    assert.equal((await call("/api/snapshot", { host })).status, 421, host);
  }
  assert.equal((await call("/api/snapshot", { host: `localhost:${port}` })).status, 200);
});

test("requires the token for state and never embeds it in the page", async (t) => {
  const { call } = await start(t);
  for (const authorization of ["", "Bearer wrong"]) {
    assert.equal((await call("/api/snapshot", { authorization })).status, 401);
    assert.equal((await call("/api/action", { ...json, authorization }, chat)).status, 401);
  }
  const page = await call("/", { authorization: "" });
  assert.equal(page.status, 200);
  assert.match(String(page.headers["content-security-policy"]), /frame-ancestors 'none'/);
  assert.doesNotMatch(page.text, /__NONCE__/);
});

test("refuses cross-site, simple-form and malformed actions without running them", async (t) => {
  const { actions, call, host } = await start(t);
  const refused: [Record<string, string>, string, number][] = [
    [{ ...json, origin: "http://evil.example" }, chat, 403],
    [{ ...json, origin: "null" }, chat, 403],
    [{ ...json, "sec-fetch-site": "same-site" }, chat, 403],
    [{ "content-type": "text/plain" }, chat, 415],
    [json, "{", 400],
    [json, JSON.stringify({ op: "toString", data: {} }), 400],
    [json, JSON.stringify({ op: "forget", data: { id: 1 } }), 400],
    [json, "x".repeat(1024 * 1024 + 1), 413],
  ];
  for (const [headers, body, status] of refused) {
    assert.equal((await call("/api/action", headers, body)).status, status);
  }
  assert.deepEqual(actions, []);

  const accepted = await call("/api/action", { ...json, origin: `http://${host}` }, chat);
  assert.deepEqual(JSON.parse(accepted.text), { result: "ok" });
  assert.deepEqual(actions, [["chat", { text: "hi" }]]);
});
