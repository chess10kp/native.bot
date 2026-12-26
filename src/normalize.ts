// Ingest: normalize a platform mention event into the request boundary and the
// first job. docs/mention-bot-design.md §2 "The request boundary".

import type { Audience, Post, RequestBoundary } from "./types.ts";
import type { Store as StoreClass } from "./store.ts";

/** Platform-agnostic mention event as delivered by an adapter. */
export interface MentionEvent {
  bot: string;
  scope: string;
  platform: string;
  post: {
    id: string;
    conversationId: string;
    inReplyToId: string | null;
    authorId: string;
    text: string;
    createdAt: string;
    audience: Audience;
  };
  /** Explicit quote edges on the trigger (quoted post IDs). */
  quotedPostIds?: string[];
}

export type IngestOutcome =
  | { kind: "created"; boundary: RequestBoundary }
  | { kind: "redelivered"; boundary: RequestBoundary }
  | { kind: "ignored"; reason: "self-post" | "not-a-mention" };

const MENTION_RE = /(^|\s)@([A-Za-z0-9_]{1,32})\b/;

function mentionsBot(text: string, botHandle: string): boolean {
  const m = text.match(MENTION_RE);
  return m?.[2].toLowerCase() === botHandle.toLowerCase();
}

export function boundaryOf(job: {
  bot: string; scope: string; platform: string; triggerId: string; triggerRevision: number;
  targetId: string; conversationId: string; parentId: string | null; quoteIds: string[];
  requester: string; audience: Audience;
}): RequestBoundary {
  return {
    bot: job.bot, scope: job.scope, platform: job.platform,
    triggerId: job.triggerId, triggerRevision: job.triggerRevision,
    targetId: job.targetId, conversationId: job.conversationId,
    parentId: job.parentId, quoteIds: job.quoteIds,
    requester: job.requester, audience: job.audience,
  };
}

/**
 * Nearest known root: walk up stored parent pointers. Returns null when the
 * chain is broken (missing ancestor) or cyclic — root stays unresolved.
 */
function resolveRoot(store: StoreClass, scope: string, postId: string): string | null {
  const seen = new Set<string>();
  let current = store.getPost(scope, postId);
  let hops = 0;
  while (current && hops < 100) {
    if (seen.has(current.postId)) return null;
    seen.add(current.postId);
    if (current.rootId) return current.rootId;
    if (!current.parentId) return current.postId;
    current = store.getPost(scope, current.parentId);
    hops += 1;
  }
  return null;
}

/**
 * Store the trigger (and any ancestors the adapter fetched), bind the request
 * boundary, and create the reply job. Redelivery of the same trigger returns
 * the existing job. Self-emitted posts are ignored (no reply loops).
 */
export function ingest(
  store: StoreClass,
  event: MentionEvent,
  opts: { botAuthorIds: string[]; ancestors?: Post[] },
): IngestOutcome {
  const t = event.post;
  if (opts.botAuthorIds.includes(t.authorId)) {
    return { kind: "ignored", reason: "self-post" };
  }
  if (!mentionsBot(t.text, event.bot)) {
    return { kind: "ignored", reason: "not-a-mention" };
  }

  // Ancestors land in the store first so the boundary never references a gap
  // the adapter claims to have fetched.
  for (const a of opts.ancestors ?? []) {
    store.upsertPost(a);
  }

  const stored = store.upsertPost({
    scope: event.scope,
    postId: t.id,
    rootId: null, // patched below once ancestry is known
    parentId: t.inReplyToId,
    authorId: t.authorId,
    audience: t.audience,
    status: "visible",
    createdAt: t.createdAt,
    body: t.text,
  });

  for (const q of event.quotedPostIds ?? []) {
    store.addReference({
      scope: event.scope, sourceId: t.id, kind: "quote", targetId: q,
      sourceRevision: stored.revision,
    });
  }

  const rootId = resolveRoot(store, event.scope, t.id);
  const trigger = rootId ? store.upsertPost({ ...stored, rootId }) : stored;

  const existing = store.getJob(event.bot, event.scope, t.id);
  const job = existing ?? store.upsertJob({
    bot: event.bot,
    scope: event.scope,
    platform: event.platform,
    triggerId: t.id,
    triggerRevision: trigger.revision,
    targetId: t.id, // first reply targets the trigger
    conversationId: t.conversationId,
    parentId: t.inReplyToId,
    quoteIds: [...event.quotedPostIds ?? []],
    requester: t.authorId,
    audience: t.audience,
  });

  const boundary = boundaryOf(job);
  return existing
    ? { kind: "redelivered", boundary }
    : { kind: "created", boundary };
}
