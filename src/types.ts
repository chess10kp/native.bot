// Request boundary and data shapes from docs/mention-bot-design.md §2.
// All external IDs are strings. Revisions start at 1 and increase on edit.

export type Audience = "public" | "private";
export type PostStatus = "visible" | "deleted" | "hidden";

/** One stored post. `scope` + `post_id` is the primary key. */
export interface Post {
  scope: string;
  postId: string;
  rootId: string | null;
  parentId: string | null;
  authorId: string;
  revision: number;
  audience: Audience;
  status: PostStatus;
  createdAt: string; // ISO 8601
  body: string;
}

/** Quoted or linked material attached to a post (never reply ancestry). */
export interface ReferenceEdge {
  scope: string;
  sourceId: string;
  kind: "quote" | "link" | "media";
  targetId: string;
  sourceRevision: number;
}

/**
 * The request boundary: bound once per mention, before inference. Server-owned;
 * no model tool may replace identity or widen authorization.
 */
export interface RequestBoundary {
  bot: string;
  scope: string;
  platform: string;
  triggerId: string;
  triggerRevision: number;
  /** Always the trigger for the first reply to this job. */
  targetId: string;
  conversationId: string;
  /** The post the trigger replies to; may be absent. */
  parentId: string | null;
  /** Explicit quotes bind additional evidence, not wider permission. */
  quoteIds: string[];
  requester: string;
  audience: Audience;
}

export type JobStatus =
  | "queued"
  | "running"
  | "drafted"
  | "published"
  | "failed"
  | "skipped";

export interface Job {
  bot: string;
  scope: string;
  platform: string;
  triggerId: string;
  triggerRevision: number;
  targetId: string;
  conversationId: string;
  parentId: string | null;
  quoteIds: string[];
  requester: string;
  audience: Audience;
  status: JobStatus;
  leaseUntil: string | null;
  draft: string | null;
  externalReplyId: string | null;
  createdAt: string;
  updatedAt: string;
}

/** One generation attempt against a job. Raw sensitive text stays out. */
export interface RunRecord {
  id: number;
  jobBot: string;
  jobScope: string;
  jobTrigger: string;
  attempt: number;
  promptVersion: string;
  selected: { postId: string; revision: number }[];
  exclusions: { postId: string; reason: string }[];
  checkpointId: number | null;
  toolRefs: string[];
  tokensIn: number | null;
  tokensOut: number | null;
  latencyMs: number | null;
  outcome: string;
  createdAt: string;
}

/**
 * A checkpoint is a versioned description of a conversation prefix (claims,
 * open questions, corrections) with exact source IDs. It never replaces the
 * raw posts and is never shared across branches.
 */
export interface Checkpoint {
  id: number;
  scope: string;
  bot: string;
  throughPostId: string;
  policyVersion: string;
  sourceDigest: string;
  state: CheckpointState;
  status: "active" | "invalid" | "regenerating";
  createdAt: string;
}

export interface CheckpointState {
  claims: {
    key: string;
    speaker: string;
    value: string;
    source: string;
    supersedes?: string;
    status: "current" | "superseded";
  }[];
  openQuestions: { text: string; source: string }[];
}

/** Result of the bounded walk from a trigger up its parent path. */
export interface BranchPath {
  /** Root-first chronological chain of visible, authorized posts. */
  chain: Post[];
  /** Gap where a parent was missing, unauthorized, deleted, or beyond depth. */
  gap: { afterPostId: string | null; reason: string } | null;
  /** True when parent pointers loop. */
  cycle: boolean;
}

export interface SearchHit {
  postId: string;
  authorId: string;
  createdAt: string;
  excerpt: string;
  score: number;
  why: "exact-key" | "terms";
}

// ---------------------------------------------------------------------------
// Model + transport interfaces (provider-agnostic).
// ---------------------------------------------------------------------------

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
}

export interface ModelReply {
  text: string;
  tokensIn: number | null;
  tokensOut: number | null;
}

export interface Model {
  complete(messages: ChatMessage[], maxOutputTokens: number): Promise<ModelReply>;
}

export type DeliveryResult =
  | { kind: "delivered"; externalReplyId: string }
  | { kind: "unknown" };

/** Platform transport. The X adapter is a later milestone; tests inject fakes. */
export interface Transport {
  deliver(boundary: RequestBoundary, text: string): Promise<DeliveryResult>;
}

/** A durable fact. `subject` null is bot-wide and may appear in public replies;
 * otherwise it belongs to that user and only their private requests see it. */
export interface Memory {
  id: number;
  subject: string | null;
  body: string;
  /** Last day the fact holds (YYYY-MM-DD). */
  until: string | null;
}

export interface Skill {
  scope: string;
  bot: string;
  name: string;
  description: string;
  body: string;
  enabled: boolean;
}

export interface Schedule {
  scope: string;
  bot: string;
  name: string;
  /** The user whose private memory the run may read and who the draft is for. */
  ownerId: string;
  prompt: string;
  everyMinutes: number;
  nextRunAt: string; // ISO 8601
  enabled: boolean;
}

export interface ScheduleRun {
  dueAt: string;
  draft: string | null;
  error: string | null;
}
