import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Store } from "./store.ts";
import { processJob } from "./bot.ts";
import { runDueSchedules } from "./schedule.ts";
import { Extensions } from "./extensions.ts";
import { readTemplate, validateInstructions } from "./template.ts";
import type { Model, RequestBoundary } from "./types.ts";

export interface App {
  snapshot(): unknown;
  action(op: string, data: Record<string, string>): Promise<unknown>;
}

const bot = "assistant";
const owner = "owner";
const local = "local";

function boundary(scope: string, requester: string, platform: string, id: string, parentId: string | null): RequestBoundary {
  return { scope, bot, platform, triggerId: id, triggerRevision: 1, targetId: id, conversationId: scope,
    parentId, quoteIds: [], requester, audience: "private" };
}

export function openApp(dir: string, home: string, provider: Model | null, modelName: string) {
  const template = readTemplate(dir);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const store = new Store(join(home, "state.db"));
  const db = store.db;
  const extensions = new Extensions(home);
  const instructions = () => [template.identity, template.soul, template.instructions].join("\n\n");
  db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
  try {
    // Preserve grants and due dates only for unchanged definitions.
    store.setInstructions(local, bot, instructions());
    const skills = db.prepare("SELECT * FROM skills WHERE scope=? AND bot=?").all(local, bot);
    db.prepare("DELETE FROM skills WHERE scope=? AND bot=?").run(local, bot);
    for (const s of template.skills) {
      const old = skills.find(r => r.name === s.name && r.body === s.body && r.description === s.description);
      store.putSkill({ ...s, scope: local, bot, enabled: old?.enabled === 1 });
    }
    const routines = db.prepare("SELECT * FROM schedules WHERE scope=? AND bot=?").all(local, bot);
    db.prepare("DELETE FROM schedules WHERE scope=? AND bot=?").run(local, bot);
    for (const r of template.routines) {
      const old = routines.find(s => s.name === r.name && s.prompt === r.prompt && s.every_minutes === r.everyMinutes);
      store.putSchedule({ ...r, scope: local, bot, ownerId: owner, enabled: old?.enabled === 1,
        nextRunAt: old ? String(old.next_run_at) : new Date().toISOString() });
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    store.close();
    throw error;
  }

  function model() {
    if (!provider) throw new Error("No model configured. Run nativebot setup first.");
    return provider;
  }

  function snapshot() {
    const history = db.prepare(`SELECT CASE WHEN author_id=? THEN 'assistant' ELSE 'user' END AS role,
      body AS text FROM posts WHERE scope=? AND status='visible' ORDER BY rowid DESC LIMIT 200`).all(bot, local).reverse();
    const enabled = new Set(store.enabledSkills(local, bot).map(s => s.name));
    const active = new Set(db.prepare("SELECT name FROM schedules WHERE scope=? AND bot=? AND enabled=1").all(local, bot).map(r => r.name));
    return {
      name: template.name, instructions: template.instructions, history, model: modelName,
      memories: store.memoriesFor(boundary(local, owner, local, "", null)),
      skills: template.skills.map(({ name }) => ({ name, enabled: enabled.has(name) })),
      routines: template.routines.map(({ name }) => ({ name, enabled: active.has(name),
        drafts: db.prepare(`SELECT coalesce(draft,error) AS body FROM schedule_runs WHERE scope=? AND bot=? AND name=?
          ORDER BY rowid DESC LIMIT 20`).all(local, bot, name).map(r => String(r.body)) })),
      approvals: extensions.pending(),
    };
  }

  const busy = new Set<string>();
  async function reply(channel: string, user: string, id: string, text: string): Promise<string> {
    const driver = model();
    const scope = channel === local ? local : `${channel}:${user}`;
    if (!text?.trim()) throw new Error("Message required");
    if (busy.has(scope)) throw new Error("Wait for the current reply to finish");
    if (store.getJob(bot, scope, id)) throw new Error("Message already handled");
    busy.add(scope);
    try {
      if (scope !== local) {
        // Channel identities never share private history, owner tool grants or memory.
        store.setInstructions(scope, bot, instructions());
        db.prepare("DELETE FROM skills WHERE scope=? AND bot=?").run(scope, bot);
        db.prepare(`INSERT INTO skills SELECT ?,bot,name,description,body,enabled FROM skills
          WHERE scope=? AND bot=? AND enabled=1`).run(scope, local, bot);
      }
      const last = db.prepare("SELECT post_id FROM posts WHERE scope=? ORDER BY rowid DESC LIMIT 1").get(scope);
      const parent = last ? String(last.post_id) : null;
      const b = boundary(scope, user, channel, id, parent);
      const post = { scope, audience: b.audience, rootId: null, status: 'visible' as const };
      store.upsertPost({ ...post, postId: id, authorId: user, body: text, parentId: parent, createdAt: new Date().toISOString() });
      store.upsertJob(b);
      const result = await processJob(store, bot, scope, id, {
        model: driver, extensions: scope === local ? extensions : undefined,
        // Publishing here means delivery to the private transcript. Channel adapters own network delivery.
        transport: { async deliver(_, body) {
          const postId = randomUUID();
          store.upsertPost({ ...post, postId, authorId: bot, body, parentId: id, createdAt: new Date().toISOString() });
          return { kind: "delivered", externalReplyId: postId };
        } },
      });
      if (result.kind !== "published") throw new Error(result.note);
      return result.draft;
    } finally {
      busy.delete(scope);
    }
  }

  async function action(op: string, data: Record<string, string>) {
    const { text, id, name, enabled } = data;
    switch (op) {
      case "chat": return reply(local, owner, randomUUID(), text);
      case "remember": return store.remember({ scope: local, bot, subject: owner, body: text });
      case "forget": return store.forget(local, bot, owner, Number(id));
      case "instructions": {
        const body = validateInstructions(template, text);
        const tmp = join(dir, `.instructions-${randomUUID()}`);
        writeFileSync(tmp, `${body}\n`, { flag: "wx" });
        renameSync(tmp, join(dir, "INSTRUCTIONS.md"));
        template.instructions = body;
        store.setInstructions(local, bot, instructions());
        return "Saved to INSTRUCTIONS.md";
      }
      case "skill": case "routine": {
        if (enabled !== "true" && enabled !== "false") throw new Error("Expected true or false");
        const sql = op === "skill" ? "UPDATE skills SET enabled=?" : "UPDATE schedules SET enabled=?";
        const result = db.prepare(`${sql} WHERE scope=? AND bot=? AND name=?`).run(Number(enabled === "true"), local, bot, name);
        if (!result.changes) throw new Error(`Unknown ${op}`);
        return enabled === "true" ? "Enabled" : "Paused";
      }
      case "approve": case "deny": return extensions.decide(id, op === "approve");
      default: throw new Error("Unknown operation");
    }
  }
  return { snapshot, action, reply, close: () => store.close(),
    tick: () => runDueSchedules(store, local, bot, { model: model() }) };
}
