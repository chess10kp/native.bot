// Branch-restricted lexical search: docs/mention-bot-design.md §2
// "Retrieval contract". Exact-key pass first, natural-language term ranking
// second. Candidates are authorized ancestors only, minus the live window and
// prior search echoes; deleted and unauthorized rows never rank.

import type { SearchHit } from "./types.ts";
import type { Store as StoreClass } from "./store.ts";

export interface SearchOptions {
  /** Post IDs already in the prompt window; excluded from ranking. */
  liveWindow: Set<string>;
  /** Post IDs this job already received as search results (echo guard). */
  echoed: Set<string>;
  /** The authorized ancestor set for this request (branch restriction). */
  authorizedAncestors: Set<string>;
  limit?: number;
  excerptChars?: number;
}

/** Punctuation-bearing tokens (IDs like J17.3, dollar amounts) rank first. */
const EXACT_KEY_RE = /[A-Za-z]*[0-9][A-Za-z0-9._$-]*/g;
const TERM_RE = /[A-Za-z0-9_$.-]{2,}/g;

function excerptOf(body: string, needle: string, max: number): string {
  const idx = body.toLowerCase().indexOf(needle.toLowerCase());
  if (idx < 0) return body.slice(0, max);
  const start = Math.max(0, idx - Math.floor(max / 3));
  return (start > 0 ? "…" : "") + body.slice(start, start + max) +
    (start + max < body.length ? "…" : "");
}

/** Lexical relevance of `body` to `query`: exact keys outrank plain terms. Null when nothing matches. */
export function scoreText(body: string, query: string):
  { score: number; why: SearchHit["why"]; needle: string } | null {
  const bodyLower = body.toLowerCase();
  const exactKeys = [...new Set(query.match(EXACT_KEY_RE) ?? [])];
  const matchedKeys = exactKeys.filter((k) => bodyLower.includes(k.toLowerCase()));
  const terms = [...new Set((query.match(TERM_RE) ?? [])
    .filter((t) => !exactKeys.includes(t)))];
  const matchedTerms = terms.filter((t) => bodyLower.includes(t.toLowerCase()));

  if (matchedKeys.length > 0) {
    return { score: 100 * matchedKeys.length + matchedTerms.length, why: "exact-key", needle: matchedKeys[0] };
  }
  if (matchedTerms.length > 0) {
    return { score: matchedTerms.length, why: "terms", needle: matchedTerms[0] };
  }
  return null;
}

/**
 * search_history: up to `limit` matches on authorized ancestors outside the
 * raw window. Returns source ID, author, time and excerpt. A zero-hit search
 * on an incomplete branch is not proof nobody made a statement.
 */
export function searchHistory(store: StoreClass, scope: string, query: string,
  opts: SearchOptions): SearchHit[] {
  const limit = opts.limit ?? 3;
  const excerptChars = opts.excerptChars ?? 200;
  const hits: SearchHit[] = [];

  for (const postId of opts.authorizedAncestors) {
    if (opts.liveWindow.has(postId) || opts.echoed.has(postId)) continue;
    const post = store.getPost(scope, postId);
    if (!post || post.status !== "visible" || post.audience !== "public") continue;

    const match = scoreText(post.body, query);
    if (!match) continue;
    hits.push({
      postId: post.postId,
      authorId: post.authorId,
      createdAt: post.createdAt,
      excerpt: excerptOf(post.body, match.needle, excerptChars),
      score: match.score,
      why: match.why,
    });
  }

  hits.sort((a, b) => b.score - a.score || a.createdAt.localeCompare(b.createdAt));
  return hits.slice(0, limit);
}

/** read_around: an authorized anchor, its parent, and the next post on this branch. */
export function readAround(store: StoreClass, scope: string, anchorId: string,
  authorizedAncestors: Set<string>):
  { anchor: { postId: string; authorId: string; createdAt: string; body: string } | null;
    parent: { postId: string; authorId: string; createdAt: string; body: string } | null;
    next: { postId: string; authorId: string; createdAt: string; body: string } | null } {
  const anchor = store.getPost(scope, anchorId);
  if (!anchor || !authorizedAncestors.has(anchorId) ||
      anchor.status !== "visible" || anchor.audience !== "public") {
    return { anchor: null, parent: null, next: null };
  }
  const parent = anchor.parentId ? store.getPost(scope, anchor.parentId) : null;
  const childRows = store.db.prepare(
    "SELECT post_id FROM posts WHERE scope = ? AND parent_id = ? ORDER BY created_at",
  ).all(scope, anchorId) as { post_id: string }[];
  let next = null;
  for (const c of childRows) {
    const p = store.getPost(scope, c.post_id);
    if (p && p.status === "visible" && p.audience === "public" &&
        authorizedAncestors.has(p.postId)) {
      next = p;
      break;
    }
  }
  return {
    anchor: {
      postId: anchor.postId, authorId: anchor.authorId,
      createdAt: anchor.createdAt, body: anchor.body,
    },
    parent: parent && parent.status === "visible" && parent.audience === "public"
      ? { postId: parent.postId, authorId: parent.authorId, createdAt: parent.createdAt, body: parent.body }
      : null,
    next: next
      ? { postId: next.postId, authorId: next.authorId, createdAt: next.createdAt, body: next.body }
      : null,
  };
}
