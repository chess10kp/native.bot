// The model-facing tool surface, bound to one request.
// docs/mention-bot-design.md §2 "Retrieval contract". These are application
// interfaces: every handler rechecks membership and authorization. A small
// fixed set ships; search_public waits for the X search step (milestone 4).

import type { ChatMessage, Model, RequestBoundary } from "./types.ts";
import type { Store as StoreClass } from "./store.ts";
import { readablePost } from "./branch.ts";
import { readAround, searchHistory } from "./search.ts";
import type { Extensions } from "./extensions.ts";

export interface ToolContext {
  store: StoreClass;
  boundary: RequestBoundary;
  authorizedAncestors: Set<string>;
  liveWindow: Set<string>;
  /** Echo guard: post IDs this job already received as search results. */
  echoed: Set<string>;
  /** External tools; set only on the local owner's chat. */
  extensions?: Extensions;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, string>;
  /** Gates both the catalog and dispatch. */
  available(ctx: ToolContext): boolean;
}

/** A scheduled run has no thread: its boundary carries an empty trigger ID. */
const inThread = (ctx: ToolContext) => ctx.boundary.triggerId !== "";
const inPrivateThread = (ctx: ToolContext) => inThread(ctx) && ctx.boundary.audience === "private";

export const TOOL_SPECS: ToolSpec[] = [
  {
    name: "search_history",
    description:
      "Search authorized ancestors of the current thread (outside the posts already shown). " +
      "Returns up to 3 hits with source ID, author, time and excerpt.",
    parameters: { query: "search text; include exact identifiers, numbers or product names" },
    available: inThread,
  },
  {
    name: "read_around",
    description:
      "Given a source ID returned by search_history, read that post with its parent and the " +
      "next post on this branch. Rechecks membership; no sibling expansion.",
    parameters: { post_id: "a post ID from search_history" },
    available: inThread,
  },
  {
    name: "read_reference",
    description: "Read a post directly quoted by the current request.",
    parameters: { ref_id: "a quoted post ID" },
    available: inThread,
  },
  {
    name: "read_skill",
    description: "Load the full text of one of your listed skills.",
    parameters: { name: "a skill name" },
    available: (ctx) => ctx.store.enabledSkills(ctx.boundary.scope, ctx.boundary.bot).length > 0,
  },
  {
    name: "remember",
    description:
      "Save a durable fact the requester stated about themselves, or that they asked you to remember.",
    parameters: {
      fact: "one short sentence",
      quote: "the requester's exact words from the current request that state it",
      until: "optional last valid day, YYYY-MM-DD",
      replaces: "optional memory ID this corrects, e.g. m12",
    },
    available: inPrivateThread,
  },
  {
    name: "forget",
    description: "Delete a fact about the requester when they ask you to.",
    parameters: { id: "memory ID, e.g. m12", quote: "the requester's exact words asking for it" },
    available: inPrivateThread,
  },
];

export type ToolResult =
  | { ok: true; tool: string; payload: unknown }
  | { ok: false; tool: string; error: string };

const memoryId = (v: unknown) => Number(String(v ?? "").replace(/^m/, ""));

/** The requester's own words must appear in the request, so quoted or earlier posts cannot drive memory. */
function quotesRequest(ctx: ToolContext, quote: string): boolean {
  const { scope, triggerId, triggerRevision } = ctx.boundary;
  const trigger = ctx.store.getPost(scope, triggerId);
  return quote.trim().split(/\s+/).length >= 2 && trigger?.revision === triggerRevision &&
    trigger.body.includes(quote.trim());
}

/** Dispatch one model tool call against the bound context. */
export function dispatchTool(ctx: ToolContext, name: string, args: Record<string, unknown>): ToolResult {
  const spec = TOOL_SPECS.find((t) => t.name === name);
  if (!spec) {
    if (!ctx.extensions?.specs().some((s) => s.name === name)) {
      return { ok: false, tool: name, error: `unknown tool ${name}` };
    }
    try {
      const approval = ctx.extensions.request(name, args);
      return { ok: true, tool: name, payload: { approval, status: "waiting for owner approval; not executed" } };
    } catch (err) {
      return { ok: false, tool: name, error: (err as Error).message };
    }
  }
  if (!spec.available(ctx)) return { ok: false, tool: name, error: `${name} is not available on this request` };
  const text = (key: string) => (typeof args[key] === "string" ? args[key] : "");
  const { scope, bot, requester, audience, triggerId, triggerRevision, quoteIds } = ctx.boundary;

  switch (name) {
    case "search_history": {
      const query = text("query");
      if (!query.trim()) return { ok: false, tool: name, error: "query required" };
      const hits = searchHistory(ctx.store, scope, query, {
        liveWindow: ctx.liveWindow,
        echoed: ctx.echoed,
        authorizedAncestors: ctx.authorizedAncestors,
      });
      for (const h of hits) ctx.echoed.add(h.postId); // no repeated echoes
      return { ok: true, tool: name, payload: hits };
    }
    case "read_around": {
      const id = text("post_id");
      if (!id) return { ok: false, tool: name, error: "post_id required" };
      return { ok: true, tool: name, payload: readAround(ctx.store, scope, id, ctx.authorizedAncestors) };
    }
    case "read_reference": {
      const id = text("ref_id");
      const post = quoteIds.includes(id) ? readablePost(ctx.store, scope, id, audience) : null;
      if (!post) return { ok: false, tool: name, error: `reference [${id}] not readable on this request` };
      return {
        ok: true,
        tool: name,
        payload: { postId: post.postId, authorId: post.authorId, createdAt: post.createdAt, body: post.body },
      };
    }
    case "read_skill": {
      const body = ctx.store.skillBody(scope, bot, text("name"));
      return body === null
        ? { ok: false, tool: name, error: `no skill ${text("name")}` }
        : { ok: true, tool: name, payload: body };
    }
    case "remember": {
      if (!quotesRequest(ctx, text("quote"))) {
        return { ok: false, tool: name, error: "quote must be the requester's exact words from this request" };
      }
      let id: number;
      try {
        id = ctx.store.remember({
          scope, bot, subject: requester, body: text("fact"), until: text("until") || null,
          source: { postId: triggerId, revision: triggerRevision },
        });
      } catch (err) {
        return { ok: false, tool: name, error: (err as Error).message };
      }
      const old = memoryId(args.replaces);
      const replaced = old !== id && ctx.store.forget(scope, bot, requester, old);
      return { ok: true, tool: name, payload: { id: `m${id}`, replaced } };
    }
    case "forget": {
      if (!quotesRequest(ctx, text("quote"))) {
        return { ok: false, tool: name, error: "quote must be the requester's exact words from this request" };
      }
      return ctx.store.forget(scope, bot, requester, memoryId(args.id))
        ? { ok: true, tool: name, payload: "forgotten" }
        : { ok: false, tool: name, error: "no such memory about the requester" };
    }
    default:
      return { ok: false, tool: name, error: `unknown tool ${name}` };
  }
}

/** Tool catalog text for the system prompt; empty when nothing is available. */
export function toolCatalog(ctx: ToolContext): string {
  const specs = [...TOOL_SPECS.filter((t) => t.available(ctx)), ...ctx.extensions?.specs() ?? []];
  const lines = specs.map((t) =>
    `- ${t.name}(${Object.entries(t.parameters).map(([k, v]) => `${k}: ${v}`).join(", ")}) — ${t.description}`,
  );
  return lines.length
    ? `Tools. To call one, end your reply with a line \`TOOL <name> <JSON arguments>\`, then wait for the result:\n${lines.join("\n")}`
    : "";
}

function parseArgs(json: string): Record<string, unknown> | null {
  try {
    return JSON.parse(json) as Record<string, unknown>; // the caller's regex guarantees an object shape
  } catch {
    return null;
  }
}

/**
 * Bounded tool loop. `draft` is null when the model still wants a tool after
 * the last round, so a raw call is never treated as a reply.
 */
export async function runWithTools(model: Model, messages: ChatMessage[], ctx: ToolContext,
  limits: { maxRounds: number; maxOutputTokens: number }):
  Promise<{ draft: string | null; toolRefs: string[]; tokensIn: number | null; tokensOut: number | null }> {
  const first = await model.complete(messages, limits.maxOutputTokens);
  let draft = first.text;
  const toolRefs: string[] = [];
  for (let round = 0; round < limits.maxRounds; round += 1) {
    const call = draft.match(/^TOOL (\w+)\s+(\{.*\})\s*$/m);
    if (!call) break;
    const args = parseArgs(call[2]);
    const result: ToolResult = args
      ? dispatchTool(ctx, call[1], args)
      : { ok: false, tool: call[1], error: "arguments must be one line of JSON" };
    toolRefs.push(result.tool);
    messages.push({ role: "assistant", content: draft });
    messages.push({
      role: "user",
      content: `tool ${result.tool} → ${JSON.stringify(result.ok ? result.payload : result.error)}`,
    });
    draft = (await model.complete(messages, limits.maxOutputTokens)).text;
  }
  return {
    draft: /^TOOL \w+/m.test(draft) ? null : draft,
    toolRefs,
    tokensIn: first.tokensIn,
    tokensOut: first.tokensOut,
  };
}
