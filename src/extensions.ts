// Owner-approved external tools: Brave web search and remote MCP servers over
// Streamable HTTP. The model can only queue a request; nothing touches the
// network until the owner approves it, and each approval executes at most once.
// Protocol and owner config: docs/tools.md.

import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const BRAVE_URL = "https://api.search.brave.com/res/v1/web/search";
const PROTOCOL_VERSION = "2025-06-18";
const ACCEPTED_VERSIONS = ["2025-03-26", PROTOCOL_VERSION, "2025-11-25"];
const TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 1_000_000;
const MAX_RESULT_CHARS = 20_000;
const MAX_ARGS_CHARS = 8_000;
const MAX_PENDING = 20;

interface McpServer {
  url: string;
  /** Environment variable holding a bearer token. */
  tokenEnv?: string;
  /** Allowlist: tool name → description shown to the model. */
  tools: Record<string, string>;
}

interface Config {
  webSearch?: { apiKeyEnv: string };
  mcp: Map<string, McpServer>;
}

export interface ExtensionSpec {
  name: string;
  description: string;
  parameters: Record<string, string>;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** Remote text is shown in a terminal: drop control and escape characters. */
const printable = (s: string) => {
  const clean = s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
  return clean.length > MAX_RESULT_CHARS ? `${clean.slice(0, MAX_RESULT_CHARS)}\n[truncated]` : clean;
};

function envSecret(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`environment variable ${name} is not set`);
  return value;
}

/** HTTPS only, except plain HTTP to this machine. */
function checkUrl(raw: unknown, server: string): string {
  const url = typeof raw === "string" ? URL.parse(raw) : null;
  const loopback = url && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!url || !(url.protocol === "https:" || (url.protocol === "http:" && loopback)) ||
    url.username || url.password) {
    throw new Error(`MCP server ${server}: url must be https (or loopback http) without credentials`);
  }
  return url.href;
}

function parseConfig(text: string): Config {
  const raw: unknown = JSON.parse(text);
  if (!isObject(raw)) throw new Error("extensions.json must hold an object");
  const config: Config = { mcp: new Map() };
  if (raw.webSearch !== undefined) {
    if (!isObject(raw.webSearch)) throw new Error("webSearch must be an object");
    const apiKeyEnv = raw.webSearch.apiKeyEnv ?? "BRAVE_API_KEY";
    if (typeof apiKeyEnv !== "string") throw new Error("webSearch.apiKeyEnv must be a string");
    config.webSearch = { apiKeyEnv };
  }
  if (raw.mcpServers !== undefined) {
    if (!isObject(raw.mcpServers)) throw new Error("mcpServers must be an object");
    for (const [name, s] of Object.entries(raw.mcpServers)) {
      if (!isObject(s) || !isObject(s.tools) || !Object.values(s.tools).every((d) => typeof d === "string")) {
        throw new Error(`MCP server ${name}: needs url and a tools object of descriptions`);
      }
      if (s.tokenEnv !== undefined && typeof s.tokenEnv !== "string") {
        throw new Error(`MCP server ${name}: tokenEnv must be a string`);
      }
      config.mcp.set(name, {
        url: checkUrl(s.url, name),
        tokenEnv: s.tokenEnv,
        tools: s.tools as Record<string, string>,
      });
    }
  }
  return config;
}

function allowedServer(config: Config, server: string, tool: string): McpServer {
  const entry = config.mcp.get(server);
  if (!entry || !Object.hasOwn(entry.tools, tool)) {
    throw new Error(`MCP tool ${server}/${tool} is not allowed by the owner config`);
  }
  return entry;
}

export class Extensions {
  private readonly home: string;

  constructor(home: string) {
    this.home = home;
  }

  /** Re-read on every use so revoking a permission takes effect at once. */
  private config(): Config {
    let text: string;
    try {
      text = readFileSync(join(this.home, "extensions.json"), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { mcp: new Map() };
      throw err;
    }
    return parseConfig(text);
  }

  private withDb<T>(fn: (db: DatabaseSync) => T): T {
    mkdirSync(this.home, { recursive: true, mode: 0o700 });
    const path = join(this.home, "approvals.db");
    const db = new DatabaseSync(path, { timeout: 5_000 });
    try {
      chmodSync(path, 0o600);
      db.exec("CREATE TABLE IF NOT EXISTS approvals (id TEXT PRIMARY KEY, tool TEXT NOT NULL, args TEXT NOT NULL)");
      return fn(db);
    } finally {
      db.close();
    }
  }

  /** The tools the owner config enables, for the model-facing catalog. */
  specs(): ExtensionSpec[] {
    const { webSearch, mcp } = this.config();
    const specs: ExtensionSpec[] = [];
    if (webSearch) {
      specs.push({
        name: "web_search",
        description: "Ask the owner to approve a web search. It does not run until approved.",
        parameters: { query: "search text, at most 400 characters" },
      });
    }
    const listed = [...mcp].flatMap(([server, s]) =>
      Object.entries(s.tools).map(([tool, description]) => `${server}/${tool}: ${oneLine(description)}`));
    if (listed.length) {
      specs.push({
        name: "mcp_call",
        description: `Ask the owner to approve one remote tool call. It does not run until approved. Allowed: ${
          listed.join("; ")}`,
        parameters: { server: "server name", tool: "tool name", arguments: "JSON object for the tool" },
      });
    }
    return specs;
  }

  /** Validate a model tool call and queue it for the owner. Returns the approval ID. */
  request(name: string, args: Record<string, unknown>): string {
    const config = this.config();
    let exact: Record<string, unknown>;
    if (name === "web_search" && config.webSearch) {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      if (!query || query.length > 400) throw new Error("query must be 1-400 characters");
      exact = { query };
    } else if (name === "mcp_call") {
      const { server, tool } = args;
      if (typeof server !== "string" || typeof tool !== "string" || !isObject(args.arguments)) {
        throw new Error("mcp_call needs server, tool and an arguments object");
      }
      const { url } = allowedServer(config, server, tool);
      exact = { server, url, tool, arguments: args.arguments };
    } else {
      throw new Error(`${name} is not enabled`);
    }
    const json = JSON.stringify(exact);
    if (json.length > MAX_ARGS_CHARS) throw new Error("arguments are too large");
    return this.withDb((db) => {
      const same = db.prepare("SELECT id FROM approvals WHERE tool = ? AND args = ?").get(name, json) as
        { id: string } | undefined;
      if (same) return same.id;
      const { n } = db.prepare("SELECT count(*) AS n FROM approvals").get() as { n: number };
      if (n >= MAX_PENDING) throw new Error("too many pending approvals; the owner must decide some first");
      const id = randomUUID();
      db.prepare("INSERT INTO approvals (id, tool, args) VALUES (?, ?, ?)").run(id, name, json);
      return id;
    });
  }

  pending(): { id: string; tool: string; args: unknown }[] {
    const rows = this.withDb((db) =>
      db.prepare("SELECT id, tool, args FROM approvals ORDER BY rowid").all()) as
      { id: string; tool: string; args: string }[];
    return rows.map((r) => ({ id: r.id, tool: r.tool, args: JSON.parse(r.args) as unknown }));
  }

  /**
   * Apply the owner's decision. The request is removed before it runs, so a
   * repeat, a concurrent caller or a crash can never execute it a second time.
   */
  async decide(id: string, approved: boolean): Promise<string> {
    const row = this.withDb((db) =>
      db.prepare("DELETE FROM approvals WHERE id = ? RETURNING tool, args").get(id)) as
      { tool: string; args: string } | undefined;
    if (!row) throw new Error(`no pending approval ${id}`);
    if (!approved) return `Denied ${row.tool}; nothing was executed.`;
    const config = this.config();
    const args = JSON.parse(row.args) as
      { query: string; server: string; url: string; tool: string; arguments: Record<string, unknown> };
    if (row.tool === "web_search") {
      if (!config.webSearch) throw new Error("web search is no longer enabled");
      return printable(await braveSearch(envSecret(config.webSearch.apiKeyEnv), args.query));
    }
    const server = allowedServer(config, args.server, args.tool);
    if (server.url !== args.url) {
      throw new Error(`MCP server ${args.server} changed its URL since this request; ask again`);
    }
    const token = server.tokenEnv ? envSecret(server.tokenEnv) : null;
    return printable(await callMcpTool(args.url, token, args.tool, args.arguments));
  }
}

/** Fetch that never follows a redirect (it could carry a credential elsewhere). */
async function send(url: string, init: RequestInit): Promise<Response> {
  const res = await fetch(url, { ...init, redirect: "error" });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`request failed: HTTP ${res.status}`);
  }
  return res;
}

/** Decoded body chunks, bounded in total size. */
async function* chunks(res: Response): AsyncGenerator<string> {
  if (!res.body) return;
  const decoder = new TextDecoder();
  let size = 0;
  for await (const bytes of res.body) {
    size += bytes.byteLength;
    if (size > MAX_RESPONSE_BYTES) throw new Error("response too large");
    yield decoder.decode(bytes, { stream: true });
  }
}

async function readText(res: Response): Promise<string> {
  let text = "";
  for await (const chunk of chunks(res)) text += chunk;
  return text;
}

async function braveSearch(apiKey: string, query: string): Promise<string> {
  const url = `${BRAVE_URL}?${new URLSearchParams({ q: query, count: "5" })}`;
  const res = await send(url, {
    headers: { accept: "application/json", "x-subscription-token": apiKey },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = JSON.parse(await readText(res)) as
    { web?: { results?: { title?: string; url?: string; description?: string }[] } };
  const results = body.web?.results ?? [];
  if (!results.length) return "No results.";
  return results.map((r, i) =>
    `${i + 1}. ${oneLine(r.title ?? "")}\n${r.url ?? ""}\n${oneLine(r.description ?? "")}`).join("\n\n");
}

interface RpcMessage {
  id?: unknown;
  method?: string;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

/** The reply to request `id`, from a JSON body or an SSE stream. */
async function rpcReply(res: Response, id: number): Promise<Record<string, unknown>> {
  const match = (json: string): Record<string, unknown> | null => {
    const msg = JSON.parse(json) as RpcMessage;
    // A server-initiated request may reuse the ID; it carries a method.
    if (msg.id !== id || msg.method !== undefined) return null;
    if (msg.error) throw new Error(`MCP error ${msg.error.code}: ${printable(msg.error.message ?? "")}`);
    if (!msg.result) throw new Error("MCP response has no result");
    return msg.result;
  };
  if (res.headers.get("content-type")?.startsWith("text/event-stream")) {
    let buffer = "";
    for await (const chunk of chunks(res)) {
      buffer += chunk;
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = events.pop()!;
      for (const event of events) {
        const data = event.split(/\r?\n/).filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).replace(/^ /, "")).join("\n");
        const result = data ? match(data) : null;
        if (result) return result; // leaving the loop cancels the stream
      }
    }
  } else {
    const result = match(await readText(res));
    if (result) return result;
  }
  throw new Error("MCP server ended without answering");
}

/** One session: initialize, initialized, tools/call, then end the session. */
async function callMcpTool(url: string, token: string | null, name: string,
  args: Record<string, unknown>): Promise<string> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const headers: Record<string, string> = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
  };
  if (token) headers.authorization = `Bearer ${token}`;
  const post = (message: Record<string, unknown>) =>
    send(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", ...message }), signal });

  const init = await post({
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "native.bot", version: "0.1.0" },
    },
  });
  const session = init.headers.get("mcp-session-id");
  if (session) headers["mcp-session-id"] = session;
  try {
    const { protocolVersion } = await rpcReply(init, 1);
    if (typeof protocolVersion !== "string" || !ACCEPTED_VERSIONS.includes(protocolVersion)) {
      throw new Error("MCP server chose an unsupported protocol version");
    }
    headers["mcp-protocol-version"] = protocolVersion;
    await (await post({ method: "notifications/initialized" })).body?.cancel();
    const result = await rpcReply(await post({ id: 2, method: "tools/call", params: { name, arguments: args } }), 2);
    const content = Array.isArray(result.content) ? result.content as { type?: string; text?: string }[] : [];
    const text = content.map((c) => (c.type === "text" ? c.text ?? "" : `[${c.type} content omitted]`)).join("\n") ||
      JSON.stringify(result.structuredContent ?? null);
    return result.isError ? `Tool reported an error:\n${text}` : text;
  } finally {
    if (session) {
      // Best effort: servers may refuse DELETE, and the result already stands.
      await fetch(url, { method: "DELETE", headers, redirect: "error", signal })
        .then((r) => r.body?.cancel(), () => {});
    }
  }
}
