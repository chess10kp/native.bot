// Portable bot definitions. A template is an allowlist: only bot.yaml, the three
// persona files and the files the manifest names are ever read or written, so
// private state sitting next to them never travels. Loading runs nothing.

import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export interface Template {
  name: string;
  identity: string;
  soul: string;
  instructions: string;
  skills: { name: string; description: string; body: string }[];
  routines: { name: string; prompt: string; everyMinutes: number }[];
  examples: string[];
}

const SCHEMA_VERSION = 1;
const MANIFEST = "bot.yaml";
const MAX_FILE_BYTES = 32 * 1024;
const MAX_ENTRIES = 20;
const MAX_MINUTES = 525_600;
const FETCH_TIMEOUT_MS = 15_000;
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
// C0 controls except tab and newline, DEL, C1, and bidi overrides that can hide text from a preview.
const UNSAFE_CHARS = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/;

const SECRETS: [string, RegExp][] = [
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["model API key", /\bsk-[A-Za-z0-9_-]{20,}/],
  ["GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/],
  ["Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["AWS access key", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ["Google API key", /\bAIza[A-Za-z0-9_-]{35}/],
  ["Telegram bot token", /(?<!\d)\d{8,10}:[A-Za-z0-9_-]{35}/],
  ["JSON web token", /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/],
  ["bearer token", /\bbearer\s+(?=[A-Za-z._~+/-]*\d)[A-Za-z0-9._~+/-]{20,}/i],
  ["URL with password", /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i],
  // The value needs a digit so that prose such as "password: ask-the-owner-first" passes.
  ["credential assignment", /(?:api[_-]?key|secret|token|passw(?:or)?d)["']?\s*[:=]\s*["']?(?=[A-Za-z_+/.-]*\d)[A-Za-z0-9_+/.-]{16,}/i],
];

/** Validate one text field; errors name the field and never echo its content. */
function text(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`template: ${field} must be a string`);
  if (Buffer.byteLength(value) > MAX_FILE_BYTES) throw new Error(`template: ${field} is too large`);
  if (UNSAFE_CHARS.test(value)) throw new Error(`template: ${field} contains control characters`);
  for (const [kind, pattern] of SECRETS) {
    if (pattern.test(value)) throw new Error(`template: ${field} looks like it contains a ${kind}`);
  }
  return value;
}

function line(value: unknown, field: string, max: number): string {
  const s = text(value, field);
  if (!s.trim() || s.length > max || /[\n\t]/.test(s)) {
    throw new Error(`template: ${field} must be one line of 1-${max} characters`);
  }
  return s;
}

function object(value: unknown, keys: string[], field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`template: ${field} must be an object`);
  }
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) throw new Error(`template: ${field} has an unknown field`);
  }
  return value as Record<string, unknown>;
}

function list(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value) || value.length > MAX_ENTRIES) {
    throw new Error(`template: ${field} must be a list of at most ${MAX_ENTRIES}`);
  }
  return value;
}

function slug(value: unknown, field: string, seen: Set<string>): string {
  if (typeof value !== "string" || !SLUG.test(value)) {
    throw new Error(`template: ${field} must be lowercase letters, digits and hyphens`);
  }
  if (seen.has(value)) throw new Error(`template: ${field} is a duplicate`);
  seen.add(value);
  return text(value, field);
}

function minutes(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > MAX_MINUTES) {
    throw new Error(`template: everyMinutes must be a whole number from 1 to ${MAX_MINUTES}`);
  }
  return value as number;
}

interface Manifest {
  name: string;
  skills: { name: string; description: string }[];
  routines: { name: string; everyMinutes: number }[];
  examples: string[];
}

function parseManifest(source: string): Manifest {
  let json: unknown;
  try {
    json = JSON.parse(source);
  } catch {
    // JSON.parse messages quote the input, which may hold a secret.
    throw new Error(`template: ${MANIFEST} must be JSON`);
  }
  const m = object(json, ["schemaVersion", "name", "skills", "routines", "examples"], MANIFEST);
  if (m.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(`template: unsupported schemaVersion, expected ${SCHEMA_VERSION}`);
  }
  const skills = new Set<string>(), routines = new Set<string>(), examples = new Set<string>();
  return {
    name: line(m.name, "name", 64),
    skills: list(m.skills, "skills").map((v) => {
      const s = object(v, ["name", "description"], "skill");
      return { name: slug(s.name, "skill name", skills), description: line(s.description, "skill description", 200) };
    }),
    routines: list(m.routines, "routines").map((v) => {
      const r = object(v, ["name", "everyMinutes"], "routine");
      return { name: slug(r.name, "routine name", routines), everyMinutes: minutes(r.everyMinutes) };
    }),
    examples: list(m.examples, "examples").map((v) => slug(v, "example name", examples)),
  };
}

/** Every file a manifest refers to. Paths are built from validated slugs only. */
function filesOf(m: Manifest): string[] {
  return [
    "IDENTITY.md", "SOUL.md", "INSTRUCTIONS.md",
    ...m.skills.map((s) => `skills/${s.name}/SKILL.md`),
    ...m.routines.map((r) => `routines/${r.name}.md`),
    ...m.examples.map((e) => `examples/${e}.md`),
  ];
}

/** `bodies` is parallel to `filesOf(m)`. */
function assemble(m: Manifest, bodies: string[]): Template {
  const files = filesOf(m);
  let i = 0;
  const next = () => {
    const at = i++;
    return text(bodies[at].replaceAll("\r\n", "\n").replace(/\n$/, ""), files[at]);
  };
  if (bodies.slice(0, 3).join("\n\n").trimEnd().length > 3000) {
    throw new Error("template: identity, soul and instructions together exceed 3000 characters");
  }
  if (bodies.slice(3, 3 + m.skills.length).some(body => body.trimEnd().length > 16000)) {
    throw new Error("template: skill exceeds 16000 characters");
  }
  return {
    name: m.name,
    identity: next(),
    soul: next(),
    instructions: next(),
    skills: m.skills.map((s) => ({ ...s, body: next() })),
    routines: m.routines.map((r) => ({ name: r.name, prompt: next(), everyMinutes: r.everyMinutes })),
    examples: m.examples.map(next),
  };
}

function decode(bytes: Uint8Array, path: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`template: ${path} is not UTF-8 text`);
  }
}

/** Read a regular file below `dir`, refusing symlinks at every level of `path`. */
function readInside(dir: string, path: string): string {
  let full = dir;
  for (const part of path.split("/")) {
    full = join(full, part);
    if (lstatSync(full).isSymbolicLink()) throw new Error(`template: ${path} must not be a symlink`);
  }
  // NONBLOCK keeps a FIFO from hanging the open; fstat then rejects it.
  const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`template: ${path} must be a regular file`);
    if (stat.size > MAX_FILE_BYTES + 1) throw new Error(`template: ${path} is too large`);
    return decode(readFileSync(fd), path);
  } finally {
    closeSync(fd);
  }
}

export function validateInstructions(t: Template, value: string): string {
  const body = text(value, "instructions");
  if ([t.identity, t.soul, body].join("\n\n").length > 3000) throw new Error("Combined instructions exceed 3000 characters");
  return body;
}

export function readTemplate(dir: string): Template {
  const manifest = parseManifest(readInside(dir, MANIFEST));
  return assemble(manifest, filesOf(manifest).map((path) => readInside(dir, path)));
}

/** Write `t` into `dir`, which must not exist yet. Nothing is written if `t` is invalid. */
export function writeTemplate(dir: string, t: Template): void {
  const manifest = parseManifest(JSON.stringify({
    schemaVersion: SCHEMA_VERSION,
    name: t.name,
    skills: t.skills.map((s) => ({ name: s.name, description: s.description })),
    routines: t.routines.map((r) => ({ name: r.name, everyMinutes: r.everyMinutes })),
    examples: t.examples.map((_, i) => `example-${i + 1}`),
  }));
  const bodies = [
    t.identity, t.soul, t.instructions,
    ...t.skills.map((s) => s.body),
    ...t.routines.map((r) => r.prompt),
    ...t.examples,
  ];
  assemble(manifest, bodies);
  const files = filesOf(manifest).map((path, i): [string, string] => [path, `${text(bodies[i], path)}\n`]);
  files.push([MANIFEST, `${JSON.stringify({ schemaVersion: SCHEMA_VERSION, ...manifest }, null, 2)}\n`]);

  mkdirSync(dirname(resolve(dir)), { recursive: true });
  mkdirSync(dir); // throws if it exists, so nothing is ever overwritten
  try {
    for (const [path, body] of files) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), body, { flag: "wx" });
    }
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

/** `https://github.com/owner/repo[/tree/ref[/path]]` to its raw-content base URL. */
function rawBase(source: string): string {
  const url = new URL(source);
  if (url.protocol !== "https:" || url.host !== "github.com" || url.username || url.password || url.search || url.hash) {
    throw new Error("template: only plain https://github.com/ URLs are supported");
  }
  const parts = url.pathname.split("/").filter(Boolean);
  const [owner, repo, tree, ref = "HEAD", ...path] = parts;
  const safe = parts.every((p) => /^[A-Za-z0-9._-]+$/.test(p));
  if (!safe || !owner || !repo || (tree !== undefined && (tree !== "tree" || parts.length < 4))) {
    throw new Error("template: expected https://github.com/owner/repo[/tree/ref[/path]]");
  }
  return `https://raw.githubusercontent.com/${[owner, repo.replace(/\.git$/, ""), ref, ...path].join("/")}/`;
}

async function fetchFile(base: string, path: string, signal: AbortSignal): Promise<string> {
  const res = await fetch(base + path, { redirect: "error", signal });
  if (!res.ok || !res.body) {
    await res.body?.cancel();
    throw new Error(`template: could not fetch ${path} (HTTP ${res.status})`);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.byteLength;
    if (size > MAX_FILE_BYTES + 1) throw new Error(`template: ${path} is too large`);
    chunks.push(chunk);
  }
  return decode(Buffer.concat(chunks), path);
}

/** Load from a local folder or a GitHub URL. Only the allowlisted files are fetched. */
export async function loadTemplate(source: string): Promise<Template> {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(source)) return readTemplate(source);
  const base = rawBase(source);
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const manifest = parseManifest(await fetchFile(base, MANIFEST, signal));
  const bodies: string[] = [];
  for (const path of filesOf(manifest)) bodies.push(await fetchFile(base, path, signal));
  return assemble(manifest, bodies);
}

export function defaultTemplate(name: string): Template {
  return {
    name: line(name, "name", 64),
    identity: `You are ${name}, a personal assistant run by your owner.`,
    soul: "Be direct, honest and brief. Say when you do not know.",
    instructions: "Help with what the owner asks. Draft anything meant for other people and let the owner send it.",
    skills: [],
    routines: [],
    examples: [],
  };
}
