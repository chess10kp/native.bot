import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP, type AddressInfo } from "node:net";
import type { App } from "./app.ts";

const MAX_BODY = 1024 * 1024;
const OPS: Record<string, true> = { chat: true, instructions: true, remember: true, forget: true, skill: true, routine: true, approve: true, deny: true };

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Starts the owner dashboard and prints its one-time-per-process access link.
 * The token travels only in the URL fragment and the Authorization header.
 */
export async function serve(app: App, port: number, host: string): Promise<Server> {
  const page = await readFile(new URL("./dashboard.html", import.meta.url), "utf8");
  const token = randomBytes(32).toString("base64url");
  const expected = digest(`Bearer ${token}`);
  const bind = host.replace(/^\[|\]$/g, "").toLowerCase();
  const wildcard = bind === "0.0.0.0" || bind === "::";
  const loopback = bind === "localhost" || bind === "::1" || (isIP(bind) === 4 && bind.startsWith("127."));
  let boundPort = port;

  // DNS rebinding needs an attacker-controlled name in Host, so only known names
  // (or, when listening on every interface, literal addresses) are accepted.
  function allowedHost(header: string): boolean {
    if (!/^(\[[0-9a-f:.]+\]|[a-z0-9._-]+)(:\d{1,5})?$/.test(header)) return false;
    let url: URL;
    try {
      url = new URL(`http://${header}`);
    } catch {
      return false;
    }
    if (Number(url.port || 80) !== boundPort) return false;
    const name = url.hostname.replace(/^\[|\]$/g, "");
    if (name === bind) return true;
    if (wildcard) return name === "localhost" || isIP(name) !== 0;
    return loopback && (name === "localhost" || name === "127.0.0.1" || name === "::1");
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const hostHeader = (req.headers.host ?? "").toLowerCase();
    if (!allowedHost(hostHeader)) throw new HttpError(421, "Unrecognized Host header");

    if (req.method === "GET" && req.url === "/") {
      const nonce = randomBytes(18).toString("base64");
      res.setHeader(
        "Content-Security-Policy",
        `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; img-src data:; ` +
          "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      );
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(page.replaceAll("__NONCE__", nonce));
      return;
    }

    const snapshot = req.url === "/api/snapshot";
    if (!snapshot && req.url !== "/api/action") throw new HttpError(404, "Not found");

    const origin = req.headers.origin;
    const site = req.headers["sec-fetch-site"];
    if ((origin !== undefined && origin.toLowerCase() !== `http://${hostHeader}`) || site === "cross-site" || site === "same-site") {
      throw new HttpError(403, "Cross-origin request refused");
    }
    if (!timingSafeEqual(digest(req.headers.authorization ?? ""), expected)) {
      throw new HttpError(401, "Missing or invalid access token");
    }
    if (req.method !== (snapshot ? "GET" : "POST")) throw new HttpError(405, "Method not allowed");
    if (snapshot) return send(res, 200, await app.snapshot());

    if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
      throw new HttpError(415, "Content-Type must be application/json");
    }
    const { op, data } = parseAction(await readBody(req));
    send(res, 200, { result: (await app.action(op, data)) ?? null });
  }

  const server = createServer((req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    handle(req, res).catch((error: unknown) => {
      // Refused requests may still have an unread body; do not reuse the connection.
      res.setHeader("Connection", "close");
      send(res, error instanceof HttpError ? error.status : 400, {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  });

  server.listen(port, bind);
  await once(server, "listening");
  boundPort = (server.address() as AddressInfo).port;
  const shown = bind === "0.0.0.0" ? "127.0.0.1" : bind === "::" ? "::1" : bind;
  console.log(`Dashboard: http://${shown.includes(":") ? `[${shown}]` : shown}:${boundPort}/#token=${token}`);
  return server;
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(json);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  // Keep draining an oversized body so the client can still read the refusal.
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size <= MAX_BODY) chunks.push(chunk);
  }
  if (size > MAX_BODY) throw new HttpError(413, "Request is too large");
  return Buffer.concat(chunks).toString("utf8");
}

function parseAction(body: string): { op: string; data: Record<string, string> } {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new HttpError(400, "Body must be JSON");
  }
  const { op, data } = (value ?? {}) as { op?: unknown; data?: unknown };
  if (typeof op !== "string" || !Object.hasOwn(OPS, op)) throw new HttpError(400, "Unknown operation");
  if (typeof data !== "object" || data === null || Array.isArray(data) || Object.values(data).some((v) => typeof v !== "string")) {
    throw new HttpError(400, "Operation data must be an object of strings");
  }
  return { op, data: data as Record<string, string> };
}
