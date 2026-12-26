import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { openApp } from "../src/app.ts";
import { modelFromEnv } from "../src/model.ts";
import { readTemplate, writeTemplate } from "../src/template.ts";

const base = resolve("examples/personal-assistant");

test("two owners and a DM cannot inherit private state or routine grants through export", async t => {
  const root = mkdtempSync(join(tmpdir(), "nativebot-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "definition");
  writeTemplate(dir, readTemplate(base));
  const prompts: string[] = [];
  const server = createServer(async (req, res) => {
    assert.equal(req.url, "/v1/chat/completions");
    assert.equal(req.headers.authorization, undefined);
    let body = "";
    for await (const chunk of req) body += chunk;
    prompts.push(body);
    res.end(JSON.stringify({ choices: [{ message: { content: `answer ${prompts.length}` } }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/`;
  const model = modelFromEnv({ MODEL_BASE_URL: url, MODEL_ID: "local" });
  const alice = join(root, "alice");
  const app = openApp(dir, alice, model, "local");
  await app.action("instructions", { text: "Always use bullets" });
  await app.action("remember", { text: "private-canary" });
  await app.action("skill", { name: "daily-plan", enabled: "true" });
  await app.action("routine", { name: "morning-plan", enabled: "true" });
  assert.equal(await app.action("chat", { text: "private-message" }), "answer 1");
  assert.match(prompts[0], /private-canary/);
  assert.match(prompts[0], /Always use bullets/);
  await app.reply("telegram", "32", "32:1", "remote-question");
  assert.doesNotMatch(prompts[1], /private-canary|private-message/);
  await assert.rejects(app.reply("telegram", "32", "32:1", "duplicate"), /already handled/);
  assert.equal((await app.tick())[0].draft, "answer 3");
  app.close();
  const restarted = openApp(dir, alice, model, "local");
  assert.deepEqual(await restarted.tick(), []);
  await restarted.action("chat", { text: "follow up" });
  assert.match(prompts[3], /answer 1/);
  assert.doesNotMatch(prompts[3], /remote-question/);
  assert.equal(restarted.snapshot().skills[0].enabled, true);
  restarted.close();
  writeFileSync(join(dir, ".env"), "PRIVATE_CANARY=owner");
  const fork = join(root, "fork");
  writeTemplate(fork, readTemplate(dir));
  const bob = openApp(fork, join(root, "bob"), model, "local");
  const state = bob.snapshot();
  assert.deepEqual(state.history, []);
  assert.deepEqual(state.memories, []);
  assert.equal(state.instructions, "Always use bullets");
  assert.ok(state.skills.every(s => !s.enabled));
  assert.ok(state.routines.every(s => !s.enabled && !s.drafts.length));
  bob.close();
});

test("CLI backups restore memory separately from a public export", t => {
  const root = mkdtempSync(join(tmpdir(), "nativebot-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cli = resolve("src/cli.ts");
  function run(workspace: string, ...args: string[]) {
    return execFileSync(process.execPath, [cli, ...args], { cwd: root, encoding: "utf8",
      env: { HOME: root, NATIVEBOT_DIR: join(root, workspace) } });
  }
  run(".", "fork", "example:researcher", "first");
  run("first", "remember", "private-canary");
  run("first", "export", "public");
  run("first", "backup", "private");
  run(".", "restore", "private", "recovered");
  assert.doesNotMatch(run("public", "status"), /private-canary/);
  assert.match(run("recovered", "status"), /private-canary/);
});
