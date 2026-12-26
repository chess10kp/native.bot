// Job pipeline: revalidate → assemble → run model → persist draft → publish.
// One call per job; concurrency across jobs is the caller's scheduler.

import type { Model, RequestBoundary, Transport } from "./types.ts";
import type { Store as StoreClass } from "./store.ts";
import { walkBranch } from "./branch.ts";
import { searchHistory } from "./search.ts";
import { assemble, PROMPT_VERSION } from "./prompt.ts";
import { runWithTools, toolCatalog, type ToolContext } from "./tools.ts";
import type { Extensions } from "./extensions.ts";
import { publish, type PublishOutcome } from "./publisher.ts";

export interface RunOptions {
  model: Model;
  transport: Transport;
  modelWindow?: number;       // default 32k
  outputReservation?: number; // default 2k
  safetyMargin?: number;      // default 1k
  maxToolRounds?: number;     // default 2
  /** Owner-approved web search and MCP tools; pass only for the local owner's chat. */
  extensions?: Extensions;
  /** Test seam: deterministic hook after draft, before publish. */
  beforePublish?: (boundary: RequestBoundary, draft: string) => Promise<void> | void;
}

export type JobOutcome =
  | { kind: "published"; externalReplyId: string; draft: string }
  | { kind: "unknown_delivery"; note: string; draft: string }
  | { kind: "too_large"; note: string }
  | { kind: "stale"; note: string }
  | { kind: "skipped"; note: string }
  | { kind: "failed"; note: string };

export type { PublishOutcome, Transport };

/** Ancestors placed in the prompt besides the root and the request; older ones are searchable. */
const LIVE_TAIL = 8;
/** Longest parent path walked for authorization and search. */
const MAX_BRANCH_DEPTH = 200;
function boundaryOfJob(bot: string, scope: string, triggerId: string,
  store: StoreClass): RequestBoundary | null {
  const job = store.getJob(bot, scope, triggerId);
  if (!job) return null;
  return {
    bot: job.bot, scope: job.scope, platform: job.platform,
    triggerId: job.triggerId, triggerRevision: job.triggerRevision,
    targetId: job.targetId, conversationId: job.conversationId,
    parentId: job.parentId, quoteIds: job.quoteIds,
    requester: job.requester, audience: job.audience,
  };
}

/**
 * Process one mention job to a published reply (or a stated skip/stop).
 * Revalidates the trigger before and after generation; a trigger edited or
 * deleted while work is pending invalidates the draft — never a second reply
 * to a published job, never a draft built on a stale revision.
 */
export async function processJob(store: StoreClass, bot: string, scope: string,
  triggerId: string, opts: RunOptions): Promise<JobOutcome> {
  const current = store.getJob(bot, scope, triggerId);
  if (!current) return { kind: "skipped", note: `no job for ${triggerId}` };
  if (current.status === "published") {
    return { kind: "stale", note: `already published as ${current.externalReplyId}` };
  }
  let boundary = boundaryOfJob(bot, scope, triggerId, store)!;

  // Revalidate trigger revision and visibility before doing work.
  const trigger = store.getPost(scope, triggerId);
  if (!trigger || trigger.status !== "visible") {
    store.updateJob(bot, scope, triggerId, { status: "skipped" });
    return { kind: "skipped", note: `trigger ${triggerId} deleted or hidden` };
  }
  if (trigger.revision !== boundary.triggerRevision) {
    // Edited while pending: rebuild against the latest revision.
    boundary = { ...boundary, triggerRevision: trigger.revision };
    store.updateJob(bot, scope, triggerId, {
      triggerRevision: trigger.revision,
      draft: null,
      status: "queued",
    });
  }

  store.updateJob(bot, scope, triggerId, { status: "running" });

  const path = walkBranch(store, scope, triggerId, {
    audience: boundary.audience, maxDepth: MAX_BRANCH_DEPTH,
  });
  const { chain } = path;
  const live = chain.length > LIVE_TAIL + 2 ? [chain[0], ...chain.slice(-(LIVE_TAIL + 1))] : chain;
  const authorizedAncestors = new Set(chain.map((p) => p.postId));
  const liveWindow = new Set(live.map((p) => p.postId));

  // Prefetch: a high-specificity key in the request → fetch from the archive.
  const echoed = new Set<string>();
  const recall = searchHistory(store, scope, trigger.body, {
    liveWindow, echoed, authorizedAncestors,
  });
  const toolCtx: ToolContext = {
    store, boundary, authorizedAncestors, liveWindow, echoed, extensions: opts.extensions,
  };

  const assembled = assemble(store, boundary, { ...path, chain: live }, {
    modelWindow: opts.modelWindow ?? 32_000,
    outputReservation: opts.outputReservation ?? 2_000,
    safetyMargin: opts.safetyMargin ?? 1_000,
    recall,
    memories: store.memoriesFor(boundary),
    instructions: store.instructionsFor(scope, bot),
    skills: store.enabledSkills(scope, bot),
    toolCatalog: toolCatalog(toolCtx),
    omittedPosts: chain.length - live.length,
  });

  if (assembled.outcome === "too_large") {
    store.updateJob(bot, scope, triggerId, { status: "failed", leaseUntil: null });
    store.addRun({
      jobBot: bot, jobScope: scope, jobTrigger: triggerId, attempt: 1,
      promptVersion: PROMPT_VERSION, selected: [], exclusions: [], checkpointId: null,
      toolRefs: [], tokensIn: assembled.tokens, tokensOut: null, latencyMs: null,
      outcome: "too_large",
    });
    const note = `request needs ${assembled.tokens} tokens over the ${assembled.hardLimit} hard limit`;
    return { kind: "too_large", note };
  }

  const started = Date.now();
  const reply = await runWithTools(opts.model, [...assembled.messages], toolCtx, {
    maxRounds: opts.maxToolRounds ?? 2,
    maxOutputTokens: opts.outputReservation ?? 2_000,
  });
  const { draft, toolRefs } = reply;

  // Persist the draft transactionally with the unique job row, then publish.
  store.updateJob(bot, scope, triggerId, {
    status: draft === null ? "failed" : "drafted", draft, leaseUntil: null,
  });
  store.addRun({
    jobBot: bot, jobScope: scope, jobTrigger: triggerId, attempt: 1,
    promptVersion: PROMPT_VERSION,
    selected: assembled.selected,
    exclusions: assembled.exclusions,
    checkpointId: null,
    toolRefs,
    tokensIn: reply.tokensIn,
    tokensOut: reply.tokensOut,
    latencyMs: Date.now() - started,
    outcome: draft === null ? "tool_limit" : "drafted",
  });
  if (draft === null) return { kind: "failed", note: "model did not finish within the tool call limit" };

  if (opts.beforePublish) await opts.beforePublish(boundary, draft);

  const outcome = await publish(store, boundary, opts.transport);
  if (outcome.kind === "published") {
    return { kind: "published", externalReplyId: outcome.externalReplyId, draft };
  }
  if (outcome.kind === "unknown") {
    return { kind: "unknown_delivery", note: outcome.note, draft };
  }
  return { kind: "stale", note: outcome.note };
}
