import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { defaultTemplate, loadTemplate, readTemplate, writeTemplate, type Template } from "../src/template.ts";

const root = mkdtempSync(join(tmpdir(), "template-"));
after(() => rmSync(root, { recursive: true, force: true }));

const sample: Template = {
  ...defaultTemplate("Sample"),
  skills: [{ name: "notes", description: "Write notes", body: "Use bullets.\n" }],
  routines: [{ name: "digest", prompt: "Draft the digest.", everyMinutes: 1440 }],
  examples: ["Q: hi\nA: hello"],
};

let n = 0;
function fresh(): string {
  const dir = join(root, `t${n++}`);
  writeTemplate(dir, sample);
  return dir;
}

type Manifest = {
  schemaVersion: number;
  skills: { name: string }[];
  routines: { enabled?: boolean }[];
  examples: string[];
  hooks?: unknown;
};

function editManifest(dir: string, edit: (m: Manifest) => void): void {
  const m = JSON.parse(readFileSync(join(dir, "bot.yaml"), "utf8"));
  edit(m);
  writeFileSync(join(dir, "bot.yaml"), JSON.stringify(m));
}

test("round trip keeps the definition and leaves private files behind", () => {
  const dir = fresh();
  writeFileSync(join(dir, ".env"), "API_KEY=private-value-123456789");
  writeFileSync(join(dir, "memory.md"), "owner's private note");
  const copy = join(root, "copy");
  writeTemplate(copy, readTemplate(dir));
  assert.deepEqual(readTemplate(copy), sample);
  assert.equal(existsSync(join(copy, ".env")), false);
  assert.equal(existsSync(join(copy, "memory.md")), false);
});

test("an existing directory is never overwritten", () => {
  const dir = fresh();
  assert.throws(() => writeTemplate(dir, defaultTemplate("Other")), /EEXIST/);
  assert.equal(readTemplate(dir).name, "Sample");
});

test("symlinked files and directories are refused", () => {
  writeFileSync(join(root, "outside.md"), "private");
  const file = fresh();
  rmSync(join(file, "SOUL.md"));
  symlinkSync(join(root, "outside.md"), join(file, "SOUL.md"));
  assert.throws(() => readTemplate(file), /symlink/);

  const folder = fresh();
  const elsewhere = fresh();
  rmSync(join(folder, "skills"), { recursive: true });
  symlinkSync(join(elsewhere, "skills"), join(folder, "skills"));
  assert.throws(() => readTemplate(folder), /symlink/);
});

test("manifest rejects traversal, unknown fields and other versions", () => {
  const cases: [(m: Manifest) => void, RegExp][] = [
    [(m) => { m.skills[0].name = "../../etc"; }, /lowercase/],
    [(m) => { m.examples = ["a/b"]; }, /lowercase/],
    [(m) => { m.hooks = { postinstall: "sh" }; }, /unknown field/],
    [(m) => { m.routines[0].enabled = true; }, /unknown field/],
    [(m) => { m.schemaVersion = 2; }, /schemaVersion/],
  ];
  for (const [edit, error] of cases) {
    const dir = fresh();
    editManifest(dir, edit);
    assert.throws(() => readTemplate(dir), error);
  }
});

test("secrets block both import and export without being echoed", () => {
  const secret = "ghp_" + "a1B2".repeat(9);
  const dir = fresh();
  writeFileSync(join(dir, "INSTRUCTIONS.md"), `Use ${secret} to log in.`);
  assert.throws(() => readTemplate(dir), (e: Error) => /GitHub token/.test(e.message) && !e.message.includes(secret));

  const out = join(root, "leak");
  assert.throws(() => writeTemplate(out, { ...sample, soul: "password = hunter2hunter2hunter2" }), /credential/);
  assert.equal(existsSync(out), false);
});

test("oversized files are refused", () => {
  const dir = fresh();
  writeFileSync(join(dir, "SOUL.md"), "x".repeat(40_000));
  assert.throws(() => readTemplate(dir), /too large/);
});

test("GitHub URLs fetch only allowlisted raw files", async (t) => {
  const dir = fresh();
  const base = "https://raw.githubusercontent.com/o/r/v1/bots/s/";
  const seen: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    seen.push(url);
    return new Response(readFileSync(join(dir, url.slice(base.length))));
  });
  assert.deepEqual(await loadTemplate("https://github.com/o/r/tree/v1/bots/s"), sample);
  assert.equal(seen.length, 1 + 3 + 3);
  assert.ok(seen.every((u) => u.startsWith(base)));
});

test("other hosts, credentials and odd URL shapes never reach the network", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(""));
  for (const url of [
    "http://github.com/o/r", "https://github.com.evil.test/o/r", "https://user:pw@github.com/o/r",
    "https://github.com/o/r/blob/main/x", "https://github.com/o/r/tree/main/%2e%2e%2fx", "file:///etc",
  ]) await assert.rejects(loadTemplate(url), /template:/);
  assert.equal(fetch.mock.callCount(), 0);
});

test("bundled examples load", () => {
  const dir = join(import.meta.dirname, "..", "examples");
  const names = readdirSync(dir).sort();
  assert.deepEqual(names, ["code-reviewer", "personal-assistant", "researcher", "social-manager", "startup-founder"]);
  for (const name of names) readTemplate(join(dir, name));
});
