import assert from "node:assert/strict";
import { test } from "node:test";

import { processJob } from "../src/bot.ts";
import { ingest } from "../src/normalize.ts";
import { runDueSchedules } from "../src/schedule.ts";
import { Store } from "../src/store.ts";
import type { Audience, ChatMessage, Model, Post, Transport } from "../src/types.ts";

const SCOPE = "t/x";
const BOT = "bot";

/** Answers with the scripted replies in order (then "ok") and keeps every prompt. */
function scripted(...replies: string[]) {
  const calls: ChatMessage[][] = [];
  const model: Model = {
    async complete(messages) {
      calls.push(messages.map((m) => ({ ...m })));
      return { text: replies.shift() ?? "ok", tokensIn: 1, tokensOut: 1 };
    },
  };
  const all = () => calls.map((c) => c.map((m) => m.content).join("\n")).join("\n");
  return { model, calls, all };
}

function post(id: string, body: string, over: Partial<Post> = {}): Omit<Post, "revision"> {
  return {
    scope: SCOPE, postId: id, rootId: null, parentId: null, authorId: "ann",
    audience: "public", status: "visible", createdAt: "2026-12-01T00:00:00.000Z", body, ...over,
  };
}

let seq = 0;
/** Ingest one mention and run it; returns what the model saw and what was delivered. */
async function ask(store: Store, text: string, over: {
  author?: string; audience?: Audience; parent?: string; quotes?: string[]; replies?: string[]; id?: string;
} = {}) {
  seq += 1;
  const id = over.id ?? `q${seq}`;
  ingest(store, {
    bot: BOT, scope: SCOPE, platform: "x", quotedPostIds: over.quotes,
    post: {
      id, conversationId: "c", inReplyToId: over.parent ?? null, authorId: over.author ?? "ann",
      text, createdAt: "2026-12-02T00:00:00.000Z", audience: over.audience ?? "public",
    },
  }, { botAuthorIds: ["bot"] });
  const script = scripted(...over.replies ?? []);
  const delivered: string[] = [];
  const transport: Transport = {
    async deliver(_b, reply) {
      delivered.push(reply);
      return { kind: "delivered", externalReplyId: `r${id}` };
    },
  };
  const outcome = await processJob(store, BOT, SCOPE, id, { model: script.model, transport });
  return { id, outcome, delivered, seen: script.all(), calls: script.calls };
}

const call = (name: string, args: object) => `TOOL ${name} ${JSON.stringify(args)}`;
const toolResult = (r: { calls: ChatMessage[][] }) => r.calls[1].at(-1)!.content;

test("personal memory is private to its user; bot memory is public", async () => {
  const store = new Store(":memory:");
  store.remember({ scope: SCOPE, bot: BOT, subject: null, body: "Releases ship on Fridays" });
  const saved = await ask(store, "@bot remember I am vegetarian", {
    audience: "private",
    replies: [call("remember", { fact: "Ann is vegetarian", quote: "I am vegetarian" })],
  });
  assert.match(toolResult(saved), /"replaced":false/);

  const own = await ask(store, "@bot what should I eat", { audience: "private" });
  assert.match(own.seen, /\(about the requester\) Ann is vegetarian/);
  const other = await ask(store, "@bot what should I eat", { audience: "private", author: "bo" });
  const open = await ask(store, "@bot what should I eat");
  for (const r of [other, open]) {
    assert.doesNotMatch(r.seen, /vegetarian/);
    assert.match(r.seen, /\(bot knowledge\) Releases ship on Fridays/);
  }
});

test("memory writes are gated", async () => {
  const store = new Store(":memory:");
  const remember = call("remember", { fact: "likes tea", quote: "I like tea" });

  const open = await ask(store, "@bot I like tea", { replies: [remember] });
  assert.match(toolResult(open), /not available/);
  assert.doesNotMatch(open.calls[0][0].content, /- remember\(/);

  const injected = await ask(store, "@bot summarise that", { audience: "private", replies: [remember] });
  assert.match(toolResult(injected), /exact words/);

  const anns = store.remember({ scope: SCOPE, bot: BOT, subject: "ann", body: "Ann lives in Ghent" });
  const botWide = store.remember({ scope: SCOPE, bot: BOT, subject: null, body: "Office is closed Sunday" });
  for (const id of [anns, botWide]) {
    const theft = await ask(store, "@bot please forget it", {
      author: "bo", audience: "private", replies: [call("forget", { id: `m${id}`, quote: "forget it" })],
    });
    assert.match(toolResult(theft), /no such memory/);
  }

  const mine = await ask(store, "@bot please forget it", {
    audience: "private", replies: [call("forget", { id: `m${anns}`, quote: "forget it" })],
  });
  assert.match(toolResult(mine), /forgotten/);
  const after = await ask(store, "@bot where do I live", { audience: "private" });
  assert.doesNotMatch(after.seen, /Ghent/);
});

test("replace, expiry and source deletion", async () => {
  const store = new Store(":memory:");
  const old = store.remember({ scope: SCOPE, bot: BOT, subject: "ann", body: "Ann lives in Porto" });
  store.remember({ scope: SCOPE, bot: BOT, subject: "ann", body: "Ann is travelling", until: "2020-01-01" });
  assert.throws(
    () => store.remember({ scope: SCOPE, bot: BOT, subject: "ann", body: "x", until: "2026-02-30" }),
    /YYYY-MM-DD/,
  );
  const moved = await ask(store, "@bot I moved to Ghent", {
    audience: "private",
    replies: [call("remember", { fact: "Ann lives in Ghent", quote: "I moved to Ghent", replaces: `m${old}` })],
  });
  const now = await ask(store, "@bot where am I", { audience: "private" });
  assert.match(now.seen, /Ann lives in Ghent/);
  assert.doesNotMatch(now.seen, /Ann lives in Porto|travelling/);

  store.upsertPost({ ...store.getPost(SCOPE, moved.id)!, status: "deleted" });
  const gone = await ask(store, "@bot where am I", { audience: "private" });
  assert.doesNotMatch(gone.seen, /Ann lives in Ghent/);
});

test("instructions and skills", async () => {
  const store = new Store(":memory:");
  store.setInstructions(SCOPE, BOT, "Answer in French.");
  store.putSkill({ scope: SCOPE, bot: BOT, name: "triage", description: "Sort bugs", body: "STEP-ONE", enabled: true });
  store.putSkill({ scope: SCOPE, bot: BOT, name: "draft", description: "Not reviewed", body: "HIDDEN" });

  const r = await ask(store, "@bot triage this", { replies: [call("read_skill", { name: "triage" })] });
  const system = r.calls[0][0].content;
  assert.match(system, /Answer in French\./);
  assert.match(system, /- triage: Sort bugs/);
  assert.doesNotMatch(system, /Not reviewed/);
  assert.match(toolResult(r), /STEP-ONE/);

  const off = await ask(store, "@bot draft it", { replies: [call("read_skill", { name: "draft" })] });
  assert.match(toolResult(off), /no skill draft/);
});

test("branch recall reaches old posts on this branch only", async () => {
  const store = new Store(":memory:");
  store.upsertPost(post("p0", "Comparing two benchmarks"));
  store.upsertPost(post("p1", "J17 ran with 32 concurrent requests", { parentId: "p0" }));
  store.upsertPost(post("sib", "J17 ran with 999 concurrent requests", { parentId: "p0" }));
  let parent = "p1";
  for (let i = 2; i <= 20; i += 1) {
    store.upsertPost(post(`p${i}`, `filler number ${i}`, { parentId: parent }));
    parent = `p${i}`;
  }
  const r = await ask(store, "@bot what was J17 concurrency", { parent });
  assert.match(r.seen, /earlier on this branch:\nsearch hit \[p1\]/);
  assert.match(r.seen, /root: \[p0\]/);
  assert.match(r.seen, /earlier posts on this branch are not shown/);
  assert.doesNotMatch(r.seen, /999/);
});

test("a tight window drops the oldest path posts first", async () => {
  const store = new Store(":memory:");
  store.upsertPost(post("r", "root"));
  store.upsertPost(post("old", `OLDEST ${"x".repeat(4000)}`, { parentId: "r" }));
  store.upsertPost(post("new", "NEWEST", { parentId: "old" }));
  store.upsertPost(post("par", "parent", { parentId: "new" }));
  ingest(store, {
    bot: BOT, scope: SCOPE, platform: "x",
    post: { id: "t", conversationId: "c", inReplyToId: "par", authorId: "ann", text: "@bot hi",
      createdAt: "2026-12-02T00:00:00.000Z", audience: "public" },
  }, { botAuthorIds: ["bot"] });
  const script = scripted();
  await processJob(store, BOT, SCOPE, "t", {
    model: script.model, modelWindow: 800, outputReservation: 50, safetyMargin: 10,
    transport: { deliver: async () => ({ kind: "delivered", externalReplyId: "x" }) },
  });
  assert.match(script.all(), /NEWEST/);
  assert.doesNotMatch(script.all(), /OLDEST/);
});

test("private and deleted parent or quote stay out of a public prompt", async () => {
  const store = new Store(":memory:");
  store.upsertPost(post("secret", "PRIVATE-TEXT", { audience: "private" }));
  store.upsertPost(post("removed", "DELETED-TEXT", { status: "deleted" }));
  store.upsertPost(post("visible", "PUBLIC-QUOTE"));
  const visible = await ask(store, "@bot explain", { quotes: ["visible"] });
  assert.match(visible.seen, /PUBLIC-QUOTE/);
  for (const hidden of ["secret", "removed"]) {
    const r = await ask(store, "@bot explain", {
      parent: hidden, quotes: [hidden], replies: [call("read_reference", { ref_id: hidden })],
    });
    assert.doesNotMatch(r.seen, /PRIVATE-TEXT|DELETED-TEXT/);
    assert.match(toolResult(r), /not readable/);
  }
});

test("tool calls are never published", async () => {
  const store = new Store(":memory:");
  const search = call("search_history", { query: "x" });
  const loop = await ask(store, "@bot hi", { replies: [search, search, search] });
  assert.equal(loop.outcome.kind, "failed");
  assert.deepEqual(loop.delivered, []);
  assert.equal(store.getJob(BOT, SCOPE, loop.id)!.status, "failed");

  const broken = await ask(store, "@bot hi", { replies: ["TOOL search_history {nope}", "answer"] });
  assert.deepEqual(broken.delivered, ["answer"]);

  const twoLine = await ask(store, "@bot hi", { replies: ['TOOL search_history\n{"query":"x"}', "done"] });
  assert.deepEqual(twoLine.delivered, ["done"]);

  const multiline = await ask(store, "@bot hi", { replies: ['TOOL search_history {\n"query":"x"}'] });
  assert.deepEqual(multiline.delivered, []);
});

test("schedules run once when due, save drafts and record failures", async () => {
  const store = new Store(":memory:");
  store.remember({ scope: SCOPE, bot: BOT, subject: "ann", body: "Ann wants bullet points" });
  store.remember({ scope: SCOPE, bot: BOT, subject: "bo", body: "BO-SECRET" });
  const base = { scope: SCOPE, bot: BOT, ownerId: "ann", everyMinutes: 60, nextRunAt: "2026-12-25T08:00:00Z" };
  store.putSchedule({ ...base, name: "off", prompt: "never" });
  store.putSchedule({ ...base, name: "digest", prompt: "Write the digest", enabled: true });
  const now = new Date("2026-12-25T10:30:00Z");

  const script = scripted("DRAFT");
  const runs = await runDueSchedules(store, SCOPE, BOT, { model: script.model, now });
  assert.deepEqual(runs, [{ dueAt: "2026-12-25T08:00:00.000Z", draft: "DRAFT", error: null }]);
  assert.deepEqual(store.scheduleRuns(SCOPE, BOT, "digest"), runs);
  assert.match(script.all(), /bullet points/);
  assert.doesNotMatch(script.all(), /BO-SECRET|- remember\(|- search_history\(/);
  assert.deepEqual(await runDueSchedules(store, SCOPE, BOT, { model: script.model, now }), []);

  const failing: Model = { complete: async () => { throw new Error("provider down"); } };
  const later = new Date("2026-12-25T11:00:00Z");
  const failed = await runDueSchedules(store, SCOPE, BOT, { model: failing, now: later });
  assert.deepEqual(failed, [{ dueAt: "2026-12-25T11:00:00.000Z", draft: null, error: "provider down" }]);
});
