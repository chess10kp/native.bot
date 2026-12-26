// Publisher: docs/mention-bot-design.md §2 "Execution and publication".
// Draft is persisted transactionally with the unique job record; a publisher
// takes a lease, revalidates target and visibility, delivers through the
// transport, and reconciles unknown delivery. No publish tool is exposed to
// the model.

import type { DeliveryResult, RequestBoundary, Transport } from "./types.ts";
import type { Store as StoreClass } from "./store.ts";

const LEASE_MS = 30_000;

export type PublishOutcome =
  | { kind: "published"; externalReplyId: string }
  | { kind: "unknown"; note: string }
  | { kind: "superseded"; note: string };

function stillValid(store: StoreClass, b: RequestBoundary): string | null {
  const trigger = store.getPost(b.scope, b.triggerId);
  if (!trigger || trigger.status !== "visible") {
    return `trigger ${b.triggerId} no longer visible`;
  }
  if (trigger.revision !== b.triggerRevision) {
    return `trigger ${b.triggerId} edited (rev ${trigger.revision} > ${b.triggerRevision})`;
  }
  return null;
}

function leaseValid(leaseUntil: string | null, now: number): boolean {
  return leaseUntil !== null && Date.parse(leaseUntil) > now;
}

/**
 * Publish a finished draft for `boundary`. Throws if no draft exists.
 * On delivery timeout/failure the caller catches and re-runs: delivery is
 * recorded unknown, and reconciliation decides — never a blind retry.
 */
export async function publish(store: StoreClass, b: RequestBoundary,
  transport: Transport, now = Date.now()): Promise<PublishOutcome> {
  const job = store.getJob(b.bot, b.scope, b.triggerId);
  if (!job) throw new Error(`no job for ${b.triggerId}`);
  if (job.status === "published") {
    return { kind: "superseded", note: `already published as ${job.externalReplyId}` };
  }

  const invalid = stillValid(store, b);
  if (invalid) {
    store.updateJob(b.bot, b.scope, b.triggerId, { status: "skipped", leaseUntil: null });
    return { kind: "superseded", note: invalid };
  }

  // Take the lease; a concurrent publisher for the same job loses.
  if (leaseValid(job.leaseUntil, now) && job.status === "running") {
    return { kind: "superseded", note: "another publisher holds the lease" };
  }
  store.updateJob(b.bot, b.scope, b.triggerId, {
    status: "running",
    leaseUntil: new Date(now + LEASE_MS).toISOString(),
  });

  const draft = job.draft;
  if (draft === null) throw new Error("publish called without a draft");

  let delivery: DeliveryResult;
  try {
    delivery = await transport.deliver(b, draft);
  } catch (err) {
    // Send may or may not have reached the platform. Record unknown; the
    // reconciler must check the platform before any retry.
    store.updateJob(b.bot, b.scope, b.triggerId, {
      status: "drafted",
      leaseUntil: null,
      draft,
    });
    return {
      kind: "unknown",
      note: `delivery error: ${err instanceof Error ? err.message : String(err)}; delivery state unknown`,
    };
  }

  if (delivery.kind === "delivered") {
    store.updateJob(b.bot, b.scope, b.triggerId, {
      status: "published",
      leaseUntil: null,
      externalReplyId: delivery.externalReplyId,
    });
    return { kind: "published", externalReplyId: delivery.externalReplyId };
  }

  store.updateJob(b.bot, b.scope, b.triggerId, {
    status: "drafted",
    leaseUntil: null,
    draft,
  });
  return { kind: "unknown", note: "transport returned unknown delivery state" };
}
