// Bounded parent-path walk. docs/mention-bot-design.md §2 "Minimal data model"
// and the Eliza findings (§1): depth cap, cycle check, explicit gap markers.

import type { Audience, BranchPath, Post } from "./types.ts";
import type { Store as StoreClass } from "./store.ts";

export interface WalkOptions {
  /** Default 10: the trigger plus nine ancestors (Eliza's bound). */
  maxDepth?: number;
  /** Requester authorization: private rows are visible only on private scope. */
  requester?: string;
  audience?: Audience;
}

function authorized(p: Post, audience: Audience | undefined): boolean {
  if (!audience) return true;
  // Public requests never see private rows; private scope may read both.
  return audience === "private" ? true : p.audience === "public";
}

/** A post this audience may read right now, or null when missing, deleted or out of audience. */
export function readablePost(store: StoreClass, scope: string, postId: string,
  audience: Audience): Post | null {
  const p = store.getPost(scope, postId);
  return p && p.status === "visible" && authorized(p, audience) ? p : null;
}

/**
 * Walk from `postId` up the parent chain, root-first. A missing, deleted,
 * unauthorized or out-of-depth parent ends the chain with an explicit gap.
 * Never reconstructs missing links from timestamps.
 */
export function walkBranch(store: StoreClass, scope: string, postId: string,
  opts: WalkOptions = {}): BranchPath {
  const maxDepth = opts.maxDepth ?? 10;
  const upward: Post[] = [];
  const seen = new Set<string>();
  let gap: BranchPath["gap"] = null;
  let cycle = false;
  let cursor: string | null = postId;

  while (cursor && upward.length <= maxDepth) {
    if (seen.has(cursor)) {
      cycle = true;
      gap = { afterPostId: upward.length ? upward[upward.length - 1].postId : null,
        reason: "cycle in parent pointers" };
      break;
    }
    seen.add(cursor);
    const post = store.getPost(scope, cursor);
    if (!post) {
      gap = { afterPostId: upward.length ? upward[upward.length - 1].postId : null,
        reason: "parent not stored" };
      break;
    }
    if (post.status !== "visible") {
      gap = { afterPostId: upward.length ? upward[upward.length - 1].postId : null,
        reason: `parent ${post.status}` };
      break;
    }
    if (!authorized(post, opts.audience)) {
      gap = { afterPostId: upward.length ? upward[upward.length - 1].postId : null,
        reason: "parent outside authorized audience" };
      break;
    }
    upward.push(post);
    cursor = post.parentId;
    if (upward.length > maxDepth) {
      gap = { afterPostId: upward[upward.length - 1].postId, reason: "depth cap reached" };
      break;
    }
  }

  return { chain: upward.reverse(), gap, cycle };
}

/** Set of post IDs on the trigger's parent path (authorized prefix). */
export function branchIdSet(path: BranchPath): Set<string> {
  return new Set(path.chain.map((p) => p.postId));
}
